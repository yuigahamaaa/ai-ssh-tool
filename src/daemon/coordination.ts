import type { Client } from "ssh2"
import { randomUUID } from "crypto"
import { execRemote } from "../remote-shell.js"
import { getDialect } from "../remote-dialect/index.js"
import type { ClientIdentity } from "../coordinator/protocol.js"
import type { CoordinationWorkspaceSource } from "../coordinator/task-scope.js"
import {
  CoordinatorClientRegistrar,
  createSshCoordinationGate,
  isCoordinatorEnabled,
  sanitizeCoordinationSummary,
} from "../coordinator/coordination-gate.js"
import {
  runCoordinatedTransfer,
  type CoordinatedTransferOutcome,
  type CoordinatedTransferOptions,
} from "../coordinator/transfer-coordinator.js"
import { TransferDeadline } from "../transfer-publication.js"
import type {
  ExecutionGateDecision,
  ExecutionGateOutcome,
  ScheduledTask,
  TaskExecutionGate,
} from "../scheduler/types.js"

export interface TaskConnectionLike {
  getFinalClient(): Client
  getHostId?(): string
}

export interface DaemonCoordinationOptions {
  enabled: boolean
  resolveConnection: (task: ScheduledTask) => TaskConnectionLike | undefined
  identity?: ClientIdentity
  timeoutMs?: number
}

function coordinationTimeoutMs(override?: number): number {
  if (override && Number.isFinite(override) && override > 0) return Math.min(override, 30_000)
  const raw = Number(process.env.SSH_TOOL_COORDINATION_TIMEOUT_MS)
  return Number.isFinite(raw) && raw > 0 ? Math.min(raw, 30_000) : 3000
}

function kindForTask(task: ScheduledTask): "write" | "build" | "service" {
  if (task.classification.intent === "build") return "build"
  if (task.classification.intent === "deploy" || task.classification.intent === "server") return "service"
  return "write"
}

function isReadOnlyTask(task: ScheduledTask): boolean {
  return task.classification.intent === "inspect" || task.classification.intent === "search"
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export class DaemonCoordination implements TaskExecutionGate {
  readonly enabled: boolean
  private readonly identity: ClientIdentity
  private readonly registrar: CoordinatorClientRegistrar
  private readonly resolveConnection: (task: ScheduledTask) => TaskConnectionLike | undefined
  private readonly timeoutMs: number
  private readonly leases = new Map<string, { finish: (outcome: "success" | "failed" | "cancelled") => Promise<void>; targetKey: string }>()
  /** Outstanding coordinator lease releases keyed by target identity. */
  private readonly pendingReleases = new Map<string, Set<Promise<void>>>()

  constructor(options: DaemonCoordinationOptions) {
    this.enabled = options.enabled
    this.resolveConnection = options.resolveConnection
    this.identity = options.identity ?? {
      clientId: randomUUID(),
      installationId: randomUUID(),
      operatorLabel: "ssh-tool",
      sshUser: "unknown",
      toolVersion: "ssh-tool",
    }
    this.timeoutMs = coordinationTimeoutMs(options.timeoutMs)
    this.registrar = new CoordinatorClientRegistrar(this.identity, Math.min(1000, this.timeoutMs))
  }

  getIdentity(): ClientIdentity {
    return this.identity
  }

  getRegistrar(): CoordinatorClientRegistrar {
    return this.registrar
  }

  private trackRelease(targetKey: string, promise: Promise<void>): void {
    const key = targetKey || "unknown"
    let tracked: Promise<void>
    tracked = Promise.resolve(promise).catch(() => {}).finally(() => {
      const set = this.pendingReleases.get(key)
      if (!set) return
      set.delete(tracked)
      if (set.size === 0) this.pendingReleases.delete(key)
    })
    let set = this.pendingReleases.get(key)
    if (!set) {
      set = new Set()
      this.pendingReleases.set(key, set)
    }
    set.add(tracked)
  }

  private async waitForPendingReleases(targetKey: string, timeoutMs: number): Promise<boolean> {
    const key = targetKey || "unknown"
    const deadline = performance.now() + Math.max(0, timeoutMs)
    while (true) {
      const set = this.pendingReleases.get(key)
      if (!set || set.size === 0) return true
      const remaining = deadline - performance.now()
      if (remaining <= 0) return false
      const snapshot = Array.from(set)
      let timer: ReturnType<typeof setTimeout> | null = null
      try {
        const timeout = new Promise<boolean>(resolve => {
          timer = setTimeout(() => resolve(false), Math.max(0, remaining))
          timer.unref?.()
        })
        const settled = await Promise.race([
          Promise.allSettled(snapshot).then(() => true),
          timeout,
        ])
        if (!settled) return false
      } finally {
        if (timer) clearTimeout(timer)
      }
    }
  }

  getPendingReleaseCount(targetKey?: string): number {
    if (targetKey !== undefined) return this.pendingReleases.get(targetKey)?.size ?? 0
    let total = 0
    for (const set of this.pendingReleases.values()) total += set.size
    return total
  }

  private async resolveWorkspace(
    task: ScheduledTask,
    client: Client,
    sessionKey: string,
  ): Promise<{ workspace: string; source: CoordinationWorkspaceSource } | undefined> {
    if (task.effectiveCwd) {
      return {
        workspace: task.effectiveCwd,
        source: task.cwdSource === "virtual" ? "virtual" : "explicit",
      }
    }
    // Prefer the real remote working directory. Never substitute "/" because
    // that silently makes unrelated tasks look non-overlapping.
    try {
      const dialect = getDialect(sessionKey)
      const result = await execRemote(client, dialect.buildCwdResolve(), {
        timeout: Math.min(this.timeoutMs, 1500),
        sessionKey,
      })
      if (result.code !== 0) return undefined
      const cwd = result.stdout.replace(/\r?\n$/, "").trim()
      if (!cwd || !dialect.isValidAbsPath(cwd)) return undefined
      return { workspace: cwd, source: "remote-cwd" }
    } catch {
      return undefined
    }
  }

  async beforeExecute(task: ScheduledTask): Promise<ExecutionGateDecision> {
    if (!this.enabled) return { execute: true }
    if (isReadOnlyTask(task)) return { execute: true }
    try {
      const connection = this.resolveConnection(task)
      if (!connection) return { execute: true }
      let client: Client
      try {
        client = connection.getFinalClient()
      } catch {
        return { execute: true }
      }
      const sessionKey = connection.getHostId?.() ?? task.hostId
      const resolved = await this.resolveWorkspace(task, client, sessionKey)
      if (!resolved) {
        const metadata = {
          available: false,
          coordinationUnavailable: true,
          state: "unavailable" as const,
          workspaceSource: "unknown" as const,
          warning: "Coordination degraded: remote working directory is unknown; task continues without coordination.",
        }
        task.coordination = metadata
        return { execute: true, coordination: metadata }
      }
      const ttlMs = Math.min(Math.max(task.timeoutMs ?? 120_000, 120_000), 24 * 60 * 60 * 1000)
      const registrationKey = task.hostId || task.connectionKey || task.sessionId
      // Queue progression/completion callbacks may resolve waiters before the
      // previous lease release reaches the coordinator. Wait for any earlier
      // releases for this exact target, bounded by the coordination budget.
      await this.waitForPendingReleases(registrationKey, this.timeoutMs)
      const gate = createSshCoordinationGate(client, {
        identity: this.identity,
        registrar: this.registrar,
        registrationKey,
        timeoutMs: this.timeoutMs,
      })
      const acquired = await gate.acquire({
        workspace: resolved.workspace,
        workspaceSource: resolved.source,
        kind: kindForTask(task),
        summary: sanitizeCoordinationSummary(task.reason ?? task.classification.reason, "remote task"),
        ttlMs,
        ...(typeof task.pid === "number" ? { pid: task.pid } : {}),
        force: task.force === true,
      })
      this.leases.set(task.id, {
        finish: (outcome) => acquired.lease.finish(outcome),
        targetKey: registrationKey,
      })
      if (!acquired.execute) {
        return {
          execute: false,
          terminalStatus: "failed",
          reason: acquired.reason ?? acquired.summary ?? "Coordination conflict requires confirmation.",
          coordination: acquired.metadata,
        }
      }
      return { execute: true, coordination: acquired.metadata }
    } catch (error) {
      const metadata = {
        available: false,
        coordinationUnavailable: true,
        state: "unavailable" as const,
        warning: `Coordination degraded: ${errorMessage(error)}; task continues without coordination.`,
      }
      task.coordination = metadata
      return { execute: true, coordination: metadata }
    }
  }

  async onTaskFinished(task: ScheduledTask, outcome: ExecutionGateOutcome): Promise<void> {
    const entry = this.leases.get(task.id)
    if (!entry) return
    this.leases.delete(task.id)
    const release = Promise.resolve().then(() => entry.finish(outcome)).catch(() => {})
    this.trackRelease(entry.targetKey, release)
    await release
  }

  async coordinateTransfer<T extends { success?: boolean; coordination?: import("../coordinator/task-scope.js").CoordinationMetadata }>(
    options: Omit<CoordinatedTransferOptions<T>, "enabled" | "identity" | "registrar">,
  ): Promise<CoordinatedTransferOutcome<T>> {
    if (!this.enabled) {
      // Opt-out: no release tracking, no waiting.
      return runCoordinatedTransfer({
        ...options,
        enabled: false,
        identity: this.identity,
        registrar: this.registrar,
      })
    }
    const targetKey = options.registrationKey || "unknown"
    let budget = options.budget
    if (!budget && options.timeoutMs !== undefined) budget = new TransferDeadline(options.timeoutMs)
    if (budget) {
      const remaining = budget.remaining("coordination")
      const waitLimitedByBudget = remaining <= this.timeoutMs
      const drained = await this.waitForPendingReleases(targetKey, Math.min(this.timeoutMs, remaining))
      if (!drained && waitLimitedByBudget) {
        // The release wait itself was bounded by the total transfer deadline
        // and timed out. Attribute explicitly so a tiny residual does not
        // start the transfer on a rounded millisecond fragment.
        throw new Error("coordination release wait timed out (transfer deadline exhausted)")
      }
    } else {
      await this.waitForPendingReleases(targetKey, this.timeoutMs)
    }
    return runCoordinatedTransfer({
      ...options,
      budget,
      enabled: true,
      identity: this.identity,
      registrar: this.registrar,
      onRelease: (promise) => this.trackRelease(targetKey, promise),
    })
  }

  async dispose(): Promise<void> {
    const entries = Array.from(this.leases.entries())
    this.leases.clear()
    const releasing = entries.map(([, entry]) => {
      const promise = Promise.resolve().then(() => entry.finish("cancelled")).catch(() => {})
      this.trackRelease(entry.targetKey, promise)
      return promise
    })
    await Promise.allSettled(releasing)
    await Promise.allSettled(Array.from(this.pendingReleases.values()).flatMap(set => Array.from(set)))
  }
}

export function coordinationEnabledFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return isCoordinatorEnabled(env)
}

export { errorMessage as coordinationErrorMessage }
