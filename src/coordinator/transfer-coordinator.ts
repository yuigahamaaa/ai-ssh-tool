import { posix as pathPosix } from "path"
import type { Client } from "ssh2"
import type { ClientIdentity, CoordinationConflict, TaskOutcome } from "./protocol.js"
import type { CoordinationMetadata, CoordinationWorkspaceSource } from "./task-scope.js"
import {
  CoordinationGate,
  CoordinatorClientRegistrar,
  createSshCoordinationGate,
  sanitizeCoordinationSummary,
} from "./coordination-gate.js"
import { getDialect } from "../remote-dialect/index.js"
import { TransferDeadline } from "../transfer-publication.js"

export interface TransferBudget {
  remaining(stage: string): number
  run<T>(stage: string, start: (signal: AbortSignal) => Promise<T>): Promise<T>
}

export interface CoordinatedTransferOptions<T extends { success?: boolean; coordination?: CoordinationMetadata }> {
  enabled: boolean
  client: Client
  sessionKey?: string
  identity: ClientIdentity
  registrar: CoordinatorClientRegistrar
  registrationKey: string
  direction: "upload" | "download"
  remotePath: string
  force?: boolean
  timeoutMs?: number
  /** Total deadline shared with path checks and the transfer itself. */
  budget?: TransferBudget
  /** Called as soon as a lease release promise starts, before it settles. */
  onRelease?: (promise: Promise<void>) => void
  execute: (remainingMs?: number) => Promise<T>
}

export type CoordinatedTransferOutcome<T> =
  | { status: "executed"; result: T; coordination?: CoordinationMetadata }
  | {
      status: "needs_confirmation"
      action: "needs_confirmation"
      reason: string
      summary: string
      coordination: CoordinationMetadata
      conflicts?: CoordinationConflict[]
    }

function coordinationTimeoutMs(): number {
  const raw = Number(process.env.SSH_TOOL_COORDINATION_TIMEOUT_MS)
  return Number.isFinite(raw) && raw > 0 ? Math.min(raw, 30_000) : 3000
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

interface RemoteCwdProbeResult {
  code: number
  stdout: string
  stderr: string
  timedOut?: boolean
}

/**
 * Single-timer read-only cwd probe using the same dialect wrapper as execRemote.
 * The timer is the only timeout authority for this phase; on timeout the
 * remote channel is closed, and the caller attributes the timeout either to
 * the total transfer budget or to the independent probe limit.
 */
function probeRemoteCwd(
  client: Client,
  sessionKey: string | undefined,
  timeoutMs: number,
): Promise<RemoteCwdProbeResult> {
  const dialect = getDialect(sessionKey)
  const command = dialect.buildExec(dialect.buildCwdResolve())
  return new Promise(resolve => {
    let settled = false
    let streamRef: any = null
    const finish = (result: RemoteCwdProbeResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      if (settled) return
      try { streamRef?.close?.() } catch { /* best-effort abort */ }
      finish({ code: 124, stdout: "", stderr: "", timedOut: true })
    }, Math.max(0, timeoutMs))
    timer.unref?.()
    try {
      client.exec(command, (error, stream) => {
        if (error) {
          finish({ code: 1, stdout: "", stderr: error.message })
          return
        }
        streamRef = stream
        if (settled) {
          try { stream.close?.() } catch {}
          return
        }
        let stdout = ""
        let stderr = ""
        stream.on("data", (chunk: Buffer | string) => {
          if (!settled) stdout += chunk.toString()
        })
        stream.stderr?.on("data", (chunk: Buffer | string) => {
          if (!settled) stderr += chunk.toString()
        })
        stream.on("error", (streamError: Error) => {
          finish({ code: 1, stdout, stderr: streamError.message })
        })
        stream.on("close", (code?: number) => {
          finish({ code: code ?? 1, stdout, stderr })
        })
      })
    } catch (error) {
      finish({ code: 1, stdout: "", stderr: errorMessage(error) })
    }
  })
}

/**
 * Resolve a transfer's remote resource to the absolute POSIX workspace path
 * used for coordination. Relative paths are resolved against the actual
 * remote working directory. A probe that was bounded by the remaining total
 * deadline throws the deadline error instead of degrading into execution; an
 * independent shorter probe limit may explicitly degrade while valid total
 * time remains.
 */
export async function resolveTransferWorkspace(
  client: Client,
  remotePath: string,
  sessionKey: string | undefined,
  budget?: TransferBudget,
): Promise<{ workspace?: string; source: CoordinationWorkspaceSource; warning?: string }> {
  const dialect = getDialect(sessionKey)
  if (!remotePath || remotePath.trim().length === 0) {
    return {
      source: "unknown",
      warning: "Coordination degraded: remote transfer path is empty; transfer continues without coordination.",
    }
  }
  if (dialect.kind === "posix" && remotePath.startsWith("/")) {
    return { workspace: pathPosix.resolve(remotePath), source: "transfer-path" }
  }
  const stage = "transfer workspace resolution"
  const remaining = budget ? budget.remaining(stage) : 1500
  const probeLimitMs = Math.min(1500, remaining)
  const probeLimitedByTotal = budget !== undefined && remaining <= 1500
  const probe = await probeRemoteCwd(client, sessionKey, probeLimitMs)
  if (probe.timedOut) {
    if (probeLimitedByTotal) {
      throw new Error(`${stage} timed out (transfer deadline exhausted)`)
    }
    if (budget) budget.remaining("transfer")
    return {
      source: "unknown",
      warning: `Coordination degraded: bounded remote working directory probe timed out after ${probeLimitMs}ms; transfer continues without coordination.`,
    }
  }
  // Any total-budget expiry after the probe (including a response landing just
  // past the deadline) prevents degraded execution.
  if (budget) budget.remaining("transfer")
  if (probe.code !== 0) {
    return {
      source: "unknown",
      warning: `Coordination degraded: could not resolve the remote working directory for relative path (exit ${probe.code}); transfer continues without coordination.`,
    }
  }
  const cwd = probe.stdout.replace(/\r?\n$/, "").trim()
  if (!cwd || !dialect.isValidAbsPath(cwd)) {
    return {
      source: "unknown",
      warning: "Coordination degraded: remote working directory is unknown for relative transfer path; transfer continues without coordination.",
    }
  }
  if (dialect.kind !== "posix" || !cwd.startsWith("/")) {
    return {
      source: "unknown",
      warning: "Coordination degraded: transfer path resolved to a non-POSIX workspace; transfer continues without coordination.",
    }
  }
  return { workspace: pathPosix.resolve(cwd, remotePath), source: "transfer-path" }
}

/**
 * Runs upload/download under the same coordination gate used by scheduled
 * commands. Disabled coordination performs no extra SSH channel or network
 * request. A conflict performs zero transfer side effects. Registration,
 * begin, relative-path probing and the transfer itself all share one total
 * deadline when provided.
 */
export async function runCoordinatedTransfer<T extends { success?: boolean; coordination?: CoordinationMetadata }>(
  options: CoordinatedTransferOptions<T>,
): Promise<CoordinatedTransferOutcome<T>> {
  const budget: TransferBudget | undefined = options.budget
    ?? (options.timeoutMs !== undefined ? new TransferDeadline(options.timeoutMs) : undefined)
  const checkBudget = (stage: string): number | undefined => budget ? budget.remaining(stage) : undefined

  if (!options.enabled) {
    return { status: "executed", result: await options.execute(checkBudget("transfer")) }
  }

  // Even before registration/begin, refuse to touch the remote resource when
  // the total deadline is already exhausted.
  checkBudget("coordination")
  const resolved = await resolveTransferWorkspace(options.client, options.remotePath, options.sessionKey, budget)
  if (!resolved.workspace) {
    const metadata: CoordinationMetadata = {
      available: false,
      coordinationUnavailable: true,
      state: "unavailable",
      workspaceSource: "unknown",
      warning: resolved.warning ?? "Coordination degraded: transfer workspace is unknown; transfer continues without coordination.",
    }
    const remaining = checkBudget("transfer")
    const result = await options.execute(remaining)
    result.coordination = metadata
    return { status: "executed", result, coordination: metadata }
  }

  checkBudget("coordination")
  const gateTimeoutMs = coordinationTimeoutMs()
  const ttlMs = Math.min(Math.max(options.timeoutMs ?? 120_000, 120_000), 24 * 60 * 60 * 1000)
  const gate = createSshCoordinationGate(options.client, {
    identity: options.identity,
    registrar: options.registrar,
    registrationKey: options.registrationKey,
    timeoutMs: gateTimeoutMs,
    deadline: budget,
  })
  const acquired = await gate.acquire({
    workspace: resolved.workspace,
    workspaceSource: resolved.source,
    kind: "transfer",
    summary: sanitizeCoordinationSummary(`${options.direction} transfer`, "transfer"),
    ttlMs,
    force: options.force === true,
  })

  const finishLease = (outcome: TaskOutcome): Promise<void> => {
    const promise = Promise.resolve(acquired.lease.finish(outcome))
    options.onRelease?.(promise)
    return promise
  }

  // If the gate's bounded wait was limited by the total transfer deadline and
  // timed out, do not start the transfer even if a sub-millisecond fragment
  // remains after rounding. Release any late lease exactly once.
  if (acquired.metadata.timedOutBy === "total_deadline") {
    try {
      if (acquired.execute) await finishLease("cancelled")
    } catch { /* preserve the deadline error */ }
    if (budget) {
      try { budget.remaining("transfer") } catch (error) { throw error }
    }
    throw new Error("Coordination timed out (transfer deadline exhausted)")
  }

  // Coordination (including registration/begin) is part of the total transfer
  // deadline. If it consumed the budget, release any lease and do not start
  // any transfer side effect.
  if (budget) {
    try {
      budget.remaining("transfer")
    } catch (error) {
      if (acquired.execute) await finishLease("cancelled")
      throw error
    }
  }

  if (!acquired.execute) {
    const reason = acquired.reason ?? acquired.summary ?? "Coordination conflict requires confirmation."
    return {
      status: "needs_confirmation",
      action: "needs_confirmation",
      reason,
      summary: acquired.summary ?? reason,
      coordination: acquired.metadata,
      ...(acquired.conflicts ? { conflicts: acquired.conflicts } : {}),
    }
  }
  let remainingForTransfer: number | undefined
  try {
    remainingForTransfer = checkBudget("transfer")
  } catch (error) {
    await finishLease("cancelled")
    throw error
  }
  try {
    const result = await options.execute(remainingForTransfer)
    const outcome: TaskOutcome = result.success === false ? "failed" : "success"
    await finishLease(outcome)
    result.coordination = acquired.metadata
    return { status: "executed", result, coordination: acquired.metadata }
  } catch (error) {
    await finishLease("failed")
    throw error
  }
}

export { CoordinationGate }
