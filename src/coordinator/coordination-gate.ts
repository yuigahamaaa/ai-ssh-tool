import { randomUUID } from "crypto"
import type { Client } from "ssh2"
import type {
  ClientIdentity,
  CoordinationConflict,
  CoordinatorResponse,
  TaskIntent,
  TaskKind,
  TaskOutcome,
} from "./protocol.js"
import { RemoteCoordinatorClient, SshExecCoordinatorTransport } from "./client.js"
import {
  CoordinatorTaskScope,
  type CoordinationMetadata,
  type CoordinationWorkspaceSource,
} from "./task-scope.js"

export const DEFAULT_COORDINATION_TIMEOUT_MS = 3000
export const MAX_COORDINATION_SUMMARY_BYTES = 512

export interface CoordinationDeadline {
  /** Exact monotonic remaining time in ms; must throw when expired. */
  remaining(stage: string): number
  isExpired?(): boolean
}

export interface CoordinationGateOptions {
  identity?: ClientIdentity
  registrar?: CoordinatorClientRegistrar
  registrationKey?: string
  timeoutMs?: number
  heartbeatMs?: number
  /** Optional total deadline that owns phase-limited waits. When a phase is
   *  limited by this deadline and times out, metadata.timedOutBy is set to
   *  "total_deadline" so callers do not start side effects on a rounded
   *  millisecond fragment. */
  deadline?: CoordinationDeadline
}

export interface CoordinationGateTask {
  workspace: string
  workspaceSource?: CoordinationWorkspaceSource
  kind: TaskKind
  summary: string
  ttlMs: number
  pid?: number
  force?: boolean
}

export interface CoordinationLease {
  finish(outcome: TaskOutcome): Promise<void>
  getMetadata?(): CoordinationMetadata
}

export interface CoordinationGateResult {
  execute: boolean
  reason?: string
  summary?: string
  conflicts?: CoordinationConflict[]
  metadata: CoordinationMetadata
  lease: CoordinationLease
}

export function isCoordinatorEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.SSH_TOOL_ENABLE_COORDINATOR === "1"
}

export function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value) <= maxBytes) return value
  const buf = Buffer.from(value, "utf8")
  let end = maxBytes
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--
  return buf.subarray(0, end).toString("utf8")
}

export function sanitizeCoordinationSummary(value: string | undefined, fallback = "remote task"): string {
  const singleLine = (value ?? "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim()
  const text = singleLine || fallback
  // Do not persist the full shell command or credential-looking assignments.
  const scrubbed = text
    .replace(/(password|passwd|token|secret|api[_-]?key)\s*=\s*\S+/gi, "$1=[redacted]")
    .replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g, "[redacted-key]")
  return truncateUtf8(scrubbed, MAX_COORDINATION_SUMMARY_BYTES)
}

export function formatConflictSummary(
  workspace: string,
  conflicts: CoordinationConflict[],
  totalConflicts = conflicts.length,
  conflictsOmitted = 0,
): string {
  const total = Math.max(totalConflicts, conflicts.length)
  const omitted = Math.max(conflictsOmitted, total - conflicts.length)
  if (conflicts.length === 0) {
    return `Coordination conflict in ${workspace}: ${total} active task(s) reported (${omitted} omitted by coordinator response budget). ` +
      `The task was not executed. Confirm with the user, then retry with force=true.`
  }
  const details = conflicts.slice(0, 5).map(conflict => {
    const source = conflict.source ? `, source ${conflict.source}` : ""
    return `${conflict.kind} task ${conflict.taskId.slice(0, 8)} by ${conflict.operatorLabel} in ${conflict.workspace}${source}, confidence ${conflict.confidence}`
  })
  const more = total > details.length
    ? ` and ${total - details.length} more (${omitted} omitted by coordinator response budget; ${total} total)`
    : omitted > 0 ? ` (${omitted} omitted by coordinator response budget; ${total} total)` : ""
  return `Coordination conflict in ${workspace}: ${total} active task(s): ${details.join("; ")}${more}. ` +
    `The task was not executed. Confirm with the user, then retry with force=true.`
}

export function formatObservedSummary(
  observed: Array<Record<string, unknown>>,
  totalObserved = observed.length,
  observedOmitted = 0,
): string {
  const total = Math.max(totalObserved, observed.length)
  const omitted = Math.max(observedOmitted, total - observed.length)
  const counts = omitted > 0 ? `${total} total, ${omitted} omitted by coordinator response budget` : `${total} total`
  if (observed.length === 0) {
    return `Observed low-confidence workspace activity (${counts}); observation details omitted by coordinator response budget.`
  }
  const sample = observed.slice(0, 3).map(item => {
    const source = typeof item.source === "string" ? item.source : "observer"
    const risk = typeof item.riskKind === "string" ? item.riskKind : "activity"
    const user = typeof item.username === "string" ? item.username : "unknown"
    return `${source} ${risk} by ${user}`
  }).filter(Boolean).join("; ")
  return `Observed low-confidence workspace activity (${counts}): ${sample}${observed.length > 3 ? "; ..." : ""}`
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function appendWarning(current: string | undefined, extra: string): string {
  if (!current) return extra
  if (current.includes(extra)) return current
  return `${current}; ${extra}`
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutFactory: () => T,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    return await Promise.race([
      promise,
      new Promise<T>(resolve => {
        timer = setTimeout(() => resolve(timeoutFactory()), Math.max(0, timeoutMs))
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Caches successful registerClient calls per remote target while retrying
 * every later task after a failure.
 */

function scopeUnavailableMetadata(
  _client: RemoteCoordinatorClient,
  request: CoordinationGateTask,
  workspace: string,
  workspaceSource: CoordinationWorkspaceSource,
  force: boolean,
  registrationWarning: string | undefined,
  timedOutByTotal: boolean,
  independentTimeoutMs: number,
): CoordinationGateResult {
  const warning = appendWarning(
    registrationWarning,
    timedOutByTotal
      ? "Coordination unavailable: total transfer deadline expired before begin; transfer not started."
      : `Coordination unavailable: bounded coordination wait expired before begin after ${independentTimeoutMs}ms; task continues without coordination.`,
  )
  const metadata: CoordinationMetadata = {
    available: false,
    coordinationUnavailable: true,
    state: "unavailable",
    workspace,
    workspaceSource,
    warning,
    force: force || undefined,
    timedOutBy: timedOutByTotal ? "total_deadline" : "coordination",
  }
  return {
    execute: true,
    reason: warning,
    metadata,
    lease: { finish: async () => {} },
  }
}

export class CoordinatorClientRegistrar {
  private readonly registered = new Set<string>()
  private readonly pending = new Map<string, Promise<{ ok: boolean; message?: string }>>()

  constructor(
    private readonly identity: ClientIdentity,
    private readonly timeoutMs = 1000,
  ) {}

  has(key: string): boolean {
    return this.registered.has(key)
  }

  async ensure(client: RemoteCoordinatorClient, key: string, timeoutMs?: number): Promise<{ ok: boolean; message?: string }> {
    if (!key) return { ok: false, message: "missing registration key" }
    if (this.registered.has(key)) return { ok: true }
    const inflight = this.pending.get(key)
    if (inflight) return inflight
    const budgetMs = Math.max(1, timeoutMs ?? this.timeoutMs)
    const task = (async (): Promise<{ ok: boolean; message?: string }> => {
      try {
        const response = await withTimeout(
          client.registerClient(this.identity),
          budgetMs,
          () => ({ ok: false, errorCode: "COORDINATION_UNAVAILABLE", message: "client registration timed out" }) as CoordinatorResponse,
        )
        if (response.ok) {
          this.registered.add(key)
          return { ok: true }
        }
        return { ok: false, message: response.message }
      } catch (error) {
        return { ok: false, message: errorMessage(error) }
      } finally {
        this.pending.delete(key)
      }
    })()
    this.pending.set(key, task)
    return task
  }
}

export class CoordinationGate {
  private readonly identity: ClientIdentity
  private readonly timeoutMs: number
  private readonly heartbeatMs: number | undefined
  private readonly registrar: CoordinatorClientRegistrar
  private readonly registrationKey: string
  private readonly ownsRegistrar: boolean
  private readonly deadline: CoordinationDeadline | undefined

  constructor(
    private readonly client: RemoteCoordinatorClient,
    options: CoordinationGateOptions = {},
  ) {
    this.identity = options.identity ?? {
      clientId: randomUUID(),
      installationId: randomUUID(),
      operatorLabel: "ssh-tool",
      sshUser: "unknown",
      toolVersion: "ssh-tool",
    }
    this.timeoutMs = options.timeoutMs ?? DEFAULT_COORDINATION_TIMEOUT_MS
    this.heartbeatMs = options.heartbeatMs
    this.deadline = options.deadline
    this.ownsRegistrar = !options.registrar
    this.registrar = options.registrar ?? new CoordinatorClientRegistrar(this.identity, Math.min(1000, this.timeoutMs))
    this.registrationKey = options.registrationKey ?? this.identity.clientId
  }

  getIdentity(): ClientIdentity {
    return this.identity
  }

  getRegistrar(): CoordinatorClientRegistrar {
    return this.registrar
  }

  async acquire(request: CoordinationGateTask): Promise<CoordinationGateResult> {
    const workspace = request.workspace
    const workspaceSource = request.workspaceSource ?? "explicit"
    const force = request.force === true
    const summary = sanitizeCoordinationSummary(request.summary)
    let registrationWarning: string | undefined

    if (!workspace || workspace === "unknown") {
      const metadata: CoordinationMetadata = {
        available: false,
        coordinationUnavailable: true,
        state: "unavailable",
        workspace,
        workspaceSource: "unknown",
        warning: "Coordination degraded: workspace is unknown; task continues without coordination.",
        force: force || undefined,
      }
      return { execute: true, metadata, lease: { finish: async () => {} } }
    }

    // One monotonic phase budget: min(independent coordination timeout,
    // remaining total deadline). When the total deadline is the shorter
    // authority, its timeout is attributed explicitly ("total_deadline").
    const independentTimeoutMs = this.timeoutMs
    let phaseBudgetMs = independentTimeoutMs
    let budgetLimited = false
    if (this.deadline) {
      let remainingTotal: number
      try {
        remainingTotal = this.deadline.remaining("coordination")
      } catch (error) {
        const metadata: CoordinationMetadata = {
          available: false,
          coordinationUnavailable: true,
          state: "unavailable",
          workspace,
          workspaceSource,
          warning: `Coordination unavailable: ${errorMessage(error)}; transfer not started.`,
          force: force || undefined,
          timedOutBy: "total_deadline",
        }
        return { execute: true, reason: metadata.warning, metadata, lease: { finish: async () => {} } }
      }
      if (remainingTotal <= independentTimeoutMs) {
        budgetLimited = true
        phaseBudgetMs = Math.max(0, remainingTotal)
      }
    }
    const phaseEnd = performance.now() + phaseBudgetMs
    const phaseRemaining = (): number => Math.max(0, phaseEnd - performance.now())
    const totalDeadlineExpired = (): boolean => {
      if (this.deadline?.isExpired?.()) return true
      if (!this.deadline) return false
      try {
        this.deadline.remaining("coordination")
        return false
      } catch {
        return true
      }
    }

    // Registration is best-effort and recoverable; it must respect the same
    // bounded phase budget as the begin call.
    const registrationBudget = Math.min(1000, Math.max(1, Math.floor(phaseBudgetMs / 3)))
    const registration = await withTimeout(
      this.registrar.ensure(this.client, this.registrationKey, registrationBudget),
      registrationBudget,
      () => ({ ok: false, message: "client registration timed out" }),
    )
    if (!registration.ok) {
      registrationWarning = `client registration failed: ${registration.message ?? "unknown error"}`
    }
    const remainingBeforeBegin = phaseRemaining()
    if (remainingBeforeBegin <= 0) {
      const byTotal = budgetLimited || totalDeadlineExpired()
      const metadata = scopeUnavailableMetadata(this.client, request, workspace, workspaceSource, force, registrationWarning, byTotal, independentTimeoutMs)
      return metadata
    }
    const task: TaskIntent = {
      clientId: this.identity.clientId,
      workspace,
      kind: request.kind,
      summary,
      ttlMs: request.ttlMs,
      ...(request.pid !== undefined ? { pid: request.pid } : {}),
      source: "ssh-tool",
    }
    const scope = new CoordinatorTaskScope(
      this.client,
      task,
      force,
      this.heartbeatMs,
      workspaceSource,
    )
    const begin = scope.begin().then(
      metadata => ({ kind: "ok" as const, metadata }),
      error => ({ kind: "error" as const, error }),
    )
    const raced = await withTimeout<
      | { kind: "ok"; metadata: CoordinationMetadata }
      | { kind: "error"; error: unknown }
      | { kind: "timeout" }
    >(
      begin,
      remainingBeforeBegin,
      () => ({ kind: "timeout" as const }),
    )
    const lease: CoordinationLease = {
      finish: (outcome) => scope.finish(outcome),
      getMetadata: () => scope.getMetadata(),
    }

    if (raced.kind === "timeout") {
      const byTotal = budgetLimited || totalDeadlineExpired()
      const warning = appendWarning(
        registrationWarning,
        byTotal
          ? "Coordination unavailable: total transfer deadline expired during begin; task was not started."
          : `Coordination unavailable: begin timed out after ${independentTimeoutMs}ms; task continues without a lease.`,
      )
      const metadata = scope.getMetadata()
      metadata.available = false
      metadata.coordinationUnavailable = true
      metadata.state = "unavailable"
      metadata.warning = warning
      metadata.workspace = workspace
      metadata.workspaceSource = workspaceSource
      metadata.timedOutBy = byTotal ? "total_deadline" : "coordination"
      return { execute: true, reason: warning, metadata, lease }
    }

    if (raced.kind === "error") {
      const warning = appendWarning(
        registrationWarning,
        `Coordination unavailable: ${errorMessage(raced.error)}`,
      )
      const metadata = scope.getMetadata()
      metadata.available = false
      metadata.coordinationUnavailable = true
      metadata.state = "unavailable"
      metadata.warning = warning
      metadata.workspace = workspace
      metadata.workspaceSource = workspaceSource
      return { execute: true, reason: warning, metadata, lease }
    }

    const metadata = raced.metadata
    metadata.workspace = workspace
    metadata.workspaceSource = workspaceSource
    metadata.force = force || undefined
    if (registrationWarning) metadata.warning = appendWarning(registrationWarning, metadata.warning ?? "")

    const conflicts = metadata.conflicts ?? []
    const observed = metadata.observed ?? []
    const totalConflicts = Math.max(conflicts.length, metadata.totalConflicts ?? conflicts.length)
    const conflictsOmitted = Math.max(
      totalConflicts - conflicts.length,
      metadata.conflictsOmitted ?? Math.max(0, totalConflicts - conflicts.length),
    )
    const totalObserved = Math.max(observed.length, metadata.totalObserved ?? observed.length)
    const observedOmitted = Math.max(
      totalObserved - observed.length,
      metadata.observedOmitted ?? Math.max(0, totalObserved - observed.length),
    )
    if (metadata.totalConflicts === undefined) metadata.totalConflicts = totalConflicts
    if (metadata.conflictsOmitted === undefined) metadata.conflictsOmitted = conflictsOmitted
    if (metadata.totalObserved === undefined) metadata.totalObserved = totalObserved
    if (metadata.observedOmitted === undefined) metadata.observedOmitted = observedOmitted

    if (!metadata.available) {
      metadata.coordinationUnavailable = true
      metadata.state = "unavailable"
      const warning = appendWarning(metadata.warning, "Coordination unavailable; task continues without coordination.")
      metadata.warning = warning
      metadata.workspace = workspace
      metadata.workspaceSource = workspaceSource
      return { execute: true, reason: warning, metadata, lease }
    }

    const hasConflicts = totalConflicts > 0 || conflicts.length > 0
    if (hasConflicts && !force) {
      const summaryText = formatConflictSummary(workspace, conflicts, totalConflicts, conflictsOmitted)
      metadata.state = "needs_confirmation"
      metadata.summary = summaryText
      metadata.warning = appendWarning(metadata.warning, summaryText)
      if (totalObserved > 0 || observed.length > 0) {
        metadata.warning = appendWarning(metadata.warning, formatObservedSummary(observed, totalObserved, observedOmitted))
      }
      // Do not keep the lease active while waiting for human confirmation.
      await scope.finish("cancelled")
      // Conflict metadata does not advertise an active lease id.
      delete metadata.taskId
      return {
        execute: false,
        reason: summaryText,
        summary: summaryText,
        conflicts,
        metadata,
        lease,
      }
    }

    metadata.state = "acquired"
    if (hasConflicts && force) {
      const conflictSummary = formatConflictSummary(workspace, conflicts, totalConflicts, conflictsOmitted)
      metadata.summary = conflictSummary
      metadata.warning = appendWarning(metadata.warning, `force override accepted; ${conflictSummary}`)
    }
    if (totalObserved > 0 || observed.length > 0) {
      metadata.warning = appendWarning(metadata.warning, formatObservedSummary(observed, totalObserved, observedOmitted))
    }
    return {
      execute: true,
      metadata,
      ...(hasConflicts ? { conflicts } : {}),
      lease,
    }
  }
}

export function createSshCoordinationGate(
  client: Client,
  options: CoordinationGateOptions & { helperCommand?: string; transportTimeoutMs?: number } = {},
): CoordinationGate {
  const gateTimeoutMs = options.timeoutMs ?? DEFAULT_COORDINATION_TIMEOUT_MS
  // Keep the underlying helper channel alive slightly longer than the gate's
  // bounded wait so a late lease that arrives after degradation/cancellation
  // can still be observed and released exactly once with the real outcome.
  const transportTimeoutMs = options.transportTimeoutMs ?? Math.min(gateTimeoutMs + 1000, 60_000)
  const transport = new SshExecCoordinatorTransport(
    client,
    options.helperCommand,
    transportTimeoutMs,
  )
  return new CoordinationGate(new RemoteCoordinatorClient(transport), options)
}
