import type { CoordinatorBeginTaskData, CoordinationConflict, TaskIntent, TaskKind, TaskOutcome } from "./protocol.js"
import type { RemoteCoordinatorClient } from "./client.js"

export type CoordinationWorkspaceSource =
  | "explicit"
  | "virtual"
  | "remote-cwd"
  | "transfer-path"
  | "unknown"

export type CoordinationState =
  | "pending"
  | "acquired"
  | "needs_confirmation"
  | "unavailable"
  | "released"

export interface CoordinationMetadata {
  available: boolean
  coordinationUnavailable?: boolean
  warning?: string
  taskId?: string
  workspace?: string
  workspaceSource?: CoordinationWorkspaceSource
  conflicts?: CoordinationConflict[]
  observed?: Array<Record<string, unknown>>
  totalConflicts?: number
  conflictsOmitted?: number
  totalObserved?: number
  observedOmitted?: number
  state?: CoordinationState
  summary?: string
  force?: boolean
  releaseOutcome?: TaskOutcome
  heartbeatError?: string
  heartbeatIntervalMs?: number
  ttlMs?: number
  /** Set when a bounded coordination wait timed out; transfer code uses this
   *  to distinguish an independent coordination timeout from the total
   *  transfer deadline. */
  timedOutBy?: "coordination" | "total_deadline"
}

// Compatible with old responses (which had only taskId/leaseToken/conflicts/
// observed) and B-v3 responses carrying explicit totals/omitted counts.
type BeginTaskData = { taskId: string; leaseToken: string } &
  Partial<Omit<CoordinatorBeginTaskData, "taskId" | "leaseToken" | "observed">> & {
    observed?: Array<Record<string, unknown>>
  }

function nonNegativeCount(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback
}

function appendWarning(current: string | undefined, extra: string): string {
  if (!current) return extra
  if (current.includes(extra)) return current
  return `${current}; ${extra}`
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Owns exactly one coordinator lease. The lease can be acquired after the
 * owning task was already cancelled/finished: in that case it is released
 * once with the real terminal outcome and never left active.
 */
export class CoordinatorTaskScope {
  private taskId: string | undefined
  private leaseToken: string | undefined
  private heartbeatTimer: NodeJS.Timeout | null = null
  private finished = false
  private finalOutcome: TaskOutcome | null = null
  private beginPromise: Promise<CoordinationMetadata> | null = null
  private releasePromise: Promise<void> | null = null
  private readonly heartbeatMs: number
  private readonly workspaceSource: CoordinationWorkspaceSource
  private metadata: CoordinationMetadata

  constructor(
    private readonly client: RemoteCoordinatorClient,
    private readonly task: TaskIntent,
    private readonly force = false,
    heartbeatMs = 30_000,
    workspaceSource?: CoordinationWorkspaceSource,
  ) {
    const ttlMs = Number.isFinite(task.ttlMs) && task.ttlMs > 0 ? task.ttlMs : 30_000
    // The lease must outlive at least one renewal interval.
    const maxSafeInterval = Math.max(1, Math.floor(ttlMs / 2))
    this.heartbeatMs = Math.max(1, Math.min(heartbeatMs, maxSafeInterval))
    this.workspaceSource = workspaceSource ?? "explicit"
    this.metadata = {
      available: false,
      state: "pending",
      workspace: task.workspace,
      workspaceSource: this.workspaceSource,
      force: force || undefined,
      heartbeatIntervalMs: this.heartbeatMs,
      ttlMs,
    }
  }

  /** Exposed for tests and diagnostics: renewal is always shorter than TTL. */
  getHeartbeatIntervalMs(): number {
    return this.heartbeatMs
  }

  async begin(): Promise<CoordinationMetadata> {
    if (this.finished && !this.beginPromise) {
      this.metadata = {
        ...this.metadata,
        state: "released",
        warning: appendWarning(this.metadata.warning, "task finished before coordinator begin was requested"),
      }
      return this.metadata
    }
    if (this.beginPromise) return this.beginPromise
    this.beginPromise = this.beginInternal()
    return this.beginPromise
  }

  private async beginInternal(): Promise<CoordinationMetadata> {
    let response
    try {
      response = await this.client.beginTask(this.task, this.force)
    } catch (error) {
      this.metadata = {
        ...this.metadata,
        available: false,
        coordinationUnavailable: true,
        state: "unavailable",
        warning: `Coordination unavailable: ${errorMessage(error)}`,
      }
      return this.metadata
    }
    if (!response.ok) {
      this.metadata = {
        ...this.metadata,
        available: false,
        coordinationUnavailable: true,
        state: "unavailable",
        warning: response.message,
      }
      return this.metadata
    }
    const data = response.data as BeginTaskData
    this.taskId = data.taskId
    this.leaseToken = data.leaseToken
    const conflicts = data.conflicts ?? []
    const observed = (data.observed ?? []) as Array<Record<string, unknown>>
    const totalConflicts = Math.max(conflicts.length, nonNegativeCount(data.totalConflicts, conflicts.length))
    const conflictsOmitted = Math.max(
      totalConflicts - conflicts.length,
      nonNegativeCount(data.conflictsOmitted, totalConflicts - conflicts.length),
    )
    const totalObserved = Math.max(observed.length, nonNegativeCount(data.totalObserved, observed.length))
    const observedOmitted = Math.max(
      totalObserved - observed.length,
      nonNegativeCount(data.observedOmitted, totalObserved - observed.length),
    )
    if (this.finished) {
      const outcome = this.finalOutcome ?? "cancelled"
      this.metadata = {
        ...this.metadata,
        available: true,
        taskId: data.taskId,
        conflicts,
        observed,
        totalConflicts,
        conflictsOmitted,
        totalObserved,
        observedOmitted,
        state: "released",
        releaseOutcome: outcome,
        warning: appendWarning(this.metadata.warning, `task finished before coordinator lease was acquired (${outcome})`),
      }
      await this.releaseOnce(outcome)
      return this.metadata
    }
    this.metadata = {
      ...this.metadata,
      available: true,
      taskId: data.taskId,
      conflicts,
      observed,
      totalConflicts,
      conflictsOmitted,
      totalObserved,
      observedOmitted,
      state: "acquired",
    }
    this.startHeartbeat()
    return this.metadata
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer || this.finished) return
    this.heartbeatTimer = setInterval(() => {
      void this.heartbeat()
    }, this.heartbeatMs)
    this.heartbeatTimer.unref()
  }

  getMetadata(): CoordinationMetadata {
    return this.metadata
  }

  async heartbeat(): Promise<void> {
    if (this.finished || !this.taskId || !this.leaseToken) return
    try {
      const response = await this.client.heartbeat(this.taskId, this.leaseToken)
      if (!response.ok) {
        this.metadata.heartbeatError = response.message
        this.metadata.warning = appendWarning(this.metadata.warning, `coordinator heartbeat failed: ${response.message}`)
        if (response.errorCode === "LEASE_EXPIRED" || response.errorCode === "LEASE_TOKEN_MISMATCH") {
          if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
          this.heartbeatTimer = null
        }
        return
      }
      delete this.metadata.heartbeatError
    } catch (error) {
      this.metadata.heartbeatError = errorMessage(error)
      this.metadata.warning = appendWarning(this.metadata.warning, `coordinator heartbeat failed: ${errorMessage(error)}`)
    }
  }

  async finish(outcome: TaskOutcome): Promise<void> {
    if (!this.finished) {
      this.finished = true
      this.finalOutcome = outcome
      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
      if (this.metadata.state !== "needs_confirmation" && this.metadata.state !== "unavailable") {
        this.metadata.state = "released"
      }
      this.metadata.releaseOutcome = outcome
    }
    await this.releaseOnce(this.finalOutcome ?? outcome)
  }

  async dispose(): Promise<void> {
    await this.finish("cancelled")
  }

  private releaseOnce(outcome: TaskOutcome): Promise<void> {
    if (!this.taskId || !this.leaseToken) return Promise.resolve()
    if (this.releasePromise) return this.releasePromise
    const taskId = this.taskId
    const leaseToken = this.leaseToken
    this.releasePromise = (async () => {
      try {
        const response = await this.client.finishTask(taskId, leaseToken, outcome)
        if (!response.ok) {
          this.metadata.warning = appendWarning(this.metadata.warning, `coordinator finish failed: ${response.message}`)
        }
      } catch (error) {
        this.metadata.warning = appendWarning(this.metadata.warning, `coordinator finish failed: ${errorMessage(error)}`)
      }
      this.metadata.releaseOutcome = outcome
    })()
    return this.releasePromise
  }
}

export type { TaskKind }
