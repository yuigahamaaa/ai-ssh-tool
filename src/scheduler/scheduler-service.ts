
import { createHash, randomUUID } from "crypto"
import type {
  CwdSource,
  ScheduleRequest,
  ScheduleDecision,
  ScheduledTask,
  ScheduledTaskSummary,
  ScheduledTaskStatus,
  CommandClassification,
  QueueStatus,
  AgentIdentity,
  HostIdentity,
  TaskRunner,
  TaskRunHandle,
  TaskRunResult,
  SchedulerLock,
  LockScope,
  SchedulerEvent,
  AgentRecord,
  TaskOutputResult,
  ExecutionGateOutcome,
  TaskExecutionGate,
  EventType,
} from "./types.js"
import { toSummary } from "./types.js"
import { classifyCommand } from "./command-classifier.js"
import { PersistenceStore, TaskCommitUncertainError, isSafeTaskId } from "./persistence-store.js"
import { VirtualCwdStore } from "./virtual-cwd-store.js"
import { OutputStore } from "./output-store.js"
import { EventLog } from "./event-log.js"
import { LockManager } from "./lock-manager.js"
import { checkAdmission } from "./admission.js"
import { TaskIndex } from "./task-index.js"

const FINISHED_TASK_TTL_MS = 60 * 60 * 1000
const EVICT_BATCH_SIZE = 100
const IDLE_EVICT_INTERVAL_MS = 5 * 60 * 1000
const TERMINAL_TASK_STATUSES = new Set<ScheduledTaskStatus>(["completed", "failed", "cancelled", "timeout", "stale"])

function requestIdentity(req: ScheduleRequest, effectiveCwd: string | undefined): string {
  const normalized = JSON.stringify([
    req.agent.id, req.agent.clientType, req.agent.name,
    req.host.id, req.host.profileKey, req.host.targetHost, req.host.targetUser, req.host.displayName,
    req.sessionId, req.command, effectiveCwd, req.reason, req.intent, req.cost, req.urgency,
    req.ifBusy, req.scheduler ?? "auto", req.timeoutMs, req.force === true, req.background === true,
  ])
  return createHash("sha256").update(normalized).digest("hex")
}

function duplicateDecision(task: ScheduledTask, reason: string): ScheduleDecision {
  if (task.submissionRejected) {
    return {
      action: "rejected",
      taskId: task.id,
      effectiveCwd: task.effectiveCwd,
      classification: task.classification,
      reason: task.decisionReason ?? reason,
      status: task.submissionUncertain ? "unknown" : task.status,
      deduplicated: true,
    }
  }
  if (task.status === "queued") {
    return {
      action: "queued",
      taskId: task.id,
      queuePosition: task.queuePosition,
      effectiveCwd: task.effectiveCwd,
      classification: task.classification,
      reason,
      deduplicated: true,
    }
  }
  return {
    action: "run_now",
    taskId: task.id,
    status: task.status,
    effectiveCwd: task.effectiveCwd,
    classification: task.classification,
    reason,
    deduplicated: true,
  }
}

export interface SchedulerServiceOptions {
  persistence?: PersistenceStore
  runner?: TaskRunner
  outputStore?: OutputStore
  eventLog?: EventLog
  maxQueueSize?: number
  maxTotalRunning?: number
  maxLargeRunning?: number
  outputCleanupThrottleMs?: number
  /** Returns true only when the exact connection configuration that owned a
   *  restored queued task is currently bound and healthy. */
  isConnectionReady?: (task: ScheduledTask) => boolean
  /** Optional pre-execution gate (remote coordination). When omitted the
   *  scheduler keeps its original synchronous dispatch contract and makes no
   *  extra network calls. */
  executionGate?: TaskExecutionGate
  /**
   * Lifecycle hooks for cross-system integration (e.g. the legacy
   * ExecTaskManager facade listens to these so its read paths can
   * surface tasks that were created via the scheduler). All hooks
   * are best-effort and exceptions are swallowed.
   */
  hooks?: {
    onTaskCreated?: (task: ScheduledTask) => void
    onTaskStarted?: (task: ScheduledTask) => void
    onTaskFinished?: (task: ScheduledTask) => void
  }
}

interface FinalizeTaskOptions {
  status: ScheduledTaskStatus
  exitCode?: number | null
  signal?: string | null
  decisionReason?: string
  eventType?: EventType
  eventData?: Record<string, unknown>
  pump?: boolean
  persist?: boolean
  releaseLocks?: boolean
  addToFinished?: boolean
  submissionRejected?: true
  submissionUncertain?: true
  deleteOnPersistFail?: boolean
  cleanupThrottle?: boolean
  evict?: boolean
  invokeHook?: boolean
  finalizeOutput?: () => void
}

export class SchedulerService {
  private persistence: PersistenceStore
  private virtualCwdStore: VirtualCwdStore
  private outputStore: OutputStore
  private eventLog: EventLog
  private lockManager: LockManager
  private runner: TaskRunner
  private taskRunners = new Map<string, TaskRunner>()
  private hooks: SchedulerServiceOptions["hooks"]

  private maxQueueSize: number
  private maxTotalRunning: number
  private maxLargeRunning: number

  private tasks = new Map<string, ScheduledTask>()
  private waitResolvers = new Map<string, { resolve: (task: ScheduledTask) => void; timer: ReturnType<typeof setTimeout> }[]>()
  private agents = new Map<string, AgentRecord>()
  private streamedOutputTasks = new Map<string, { stdout: boolean; stderr: boolean }>()
  private lastOutputCleanupAt = 0
  private outputCleanupThrottleMs: number
  private pumpingHosts = new Set<string>()
  private cancelling = new Set<string>()
  private disposing = false
  private isConnectionReady?: (task: ScheduledTask) => boolean
  private executionGate?: TaskExecutionGate
  private gateAborted = new Set<string>()
  private gatePending = new Set<string>()

  private taskIndex: TaskIndex
  // Map from running taskId -> lockIds the task owns. Used for periodic
  // lock renewal (see #1: long-running tasks would otherwise lose their
  // locks when DEFAULT_TTL expires). Entries are added on task start and
  // removed on task finish.
  private taskLockIds = new Map<string, string[]>()
  private lockRenewTimer: ReturnType<typeof setInterval> | null = null
  private lastEvictAt = 0
  private idleEvictTimer: ReturnType<typeof setInterval> | null = null
  // Map from running background taskId -> stop() controller returned by
  // runner.startBackground. Allows cancelTask and dispose() to stop
  // background streams without the daemon maintaining its own parallel
  // backgroundTaskHandles map.
  private backgroundTaskControllers = new Map<string, { stop: () => void }>()
  // Map from running foreground taskId -> stop() controller returned by
  // runner.start. This lets scheduler-owned cancellation stop foreground
  // streams without relying on the older optional runner.cancel hook.
  private foregroundTaskControllers = new Map<string, { stop: () => void }>()

  constructor(opts?: SchedulerServiceOptions) {
    this.persistence = opts?.persistence ?? new PersistenceStore()
    this.runner = opts?.runner ?? {
      start: async () => ({ code: 0, stdout: "", stderr: "" }),
      startBackground: () => {},
    }
    this.hooks = opts?.hooks
    this.isConnectionReady = opts?.isConnectionReady
    this.executionGate = opts?.executionGate && opts.executionGate.enabled !== false
      ? opts.executionGate
      : undefined
    this.maxQueueSize = opts?.maxQueueSize ?? 50
    this.maxTotalRunning = opts?.maxTotalRunning ?? 4
    this.maxLargeRunning = opts?.maxLargeRunning ?? 1

    this.virtualCwdStore = new VirtualCwdStore(this.persistence)
    this.outputStore = opts?.outputStore ?? new OutputStore()
    this.eventLog = opts?.eventLog ?? new EventLog()
    this.lockManager = new LockManager()
    this.outputCleanupThrottleMs = opts?.outputCleanupThrottleMs ?? 5 * 60 * 1000
    this.taskIndex = new TaskIndex({ lookup: (taskId) => this.tasks.get(taskId) })

    this.restore()
    this.cleanupOutputs()

    // Idle eviction: periodically clean up finished tasks even when scheduler is idle.
    // The handle is stored so dispose() can clear the timer and prevent the timer
    // from keeping the process alive in tests and short-lived callers.
    this.idleEvictTimer = setInterval(() => {
      this.evictOldTasks()
    }, IDLE_EVICT_INTERVAL_MS)
    // Periodic lock renewal (#1): long-running tasks renew their locks every
    // 10 minutes (DEFAULT_TTL is 30 minutes) so they don't expire while running.
    const LOCK_RENEW_INTERVAL_MS = 10 * 60 * 1000
    this.lockRenewTimer = setInterval(() => {
      for (const [taskId, lockIds] of this.taskLockIds.entries()) {
        for (const lockId of lockIds) {
          this.lockManager.renew(lockId)
        }
      }
    }, LOCK_RENEW_INTERVAL_MS)
  }

  /**
   * Release scheduler-owned resources (idle eviction timer, debounced virtual
   * CWD writes). Safe to call multiple times; subsequent calls are no-ops.
   * After dispose(), the scheduler should not be expected to process new
   * tasks (callers should treat it as terminated).
   */
  dispose(): void {
    this.persistence.stopStartupCleanup()
    this.disposing = true
    if (this.idleEvictTimer) {
      clearInterval(this.idleEvictTimer)
      this.idleEvictTimer = null
    }
    if (this.lockRenewTimer) {
      clearInterval(this.lockRenewTimer)
      this.lockRenewTimer = null
    }
    // Stop any foreground/background streams started by the runner. Each
    // controller.stop() is best-effort and must not throw — we loop through
    // all of them and clear the maps so dispose() is idempotent.
    const pendingGateIds = Array.from(this.gatePending)
    for (const taskId of pendingGateIds) {
      this.gateAborted.add(taskId)
      const task = this.tasks.get(taskId)
      if (task && task.status === "running") {
        try {
          this.finalizeTask(task, {
            status: "cancelled",
            decisionReason: "Cancelled because the scheduler was disposed before execution started.",
            eventType: "task_cancelled",
            eventData: { exitCode: task.exitCode ?? null },
            pump: false,
            cleanupThrottle: false,
            evict: false,
          })
        } catch { /* best-effort shutdown */ }
      }
    }
    for (const [taskId, controller] of this.foregroundTaskControllers) {
      try { controller.stop() } catch { /* best-effort */ }
      this.foregroundTaskControllers.delete(taskId)
    }
    for (const [taskId, controller] of this.backgroundTaskControllers) {
      try { controller.stop() } catch { /* best-effort */ }
      this.backgroundTaskControllers.delete(taskId)
    }
    this.virtualCwdStore.dispose()
    // Drain any pending scheduler-event writes (EventLog uses 200ms debounce)
    // and pending task writes (BatchedPersistenceStore uses 100ms debounce)
    // so no data is lost on shutdown.
    this.eventLog.flushSync()
    if (typeof this.persistence.flushSync === "function") this.persistence.flushSync()
    // Flush any scheduler-output bytes still in the coalescing queue so a
    // shutdown never strands task output that was appended but not yet written.
    this.outputStore.flushAll()
  }

  /**
   * Best-effort hook invocation. Hooks are an integration surface for the
   * legacy ExecTaskManager facade and similar cross-system bridges; we
   * never let a throwing hook break the scheduler's own flow.
   */
  private invokeHook(name: "onTaskCreated" | "onTaskStarted" | "onTaskFinished", task: ScheduledTask): void {
    const fn = this.hooks?.[name]
    if (typeof fn !== "function") return
    try {
      fn(task)
    } catch {
      // hook errors are non-fatal; swallow to keep scheduler healthy
    }
  }

  private restore(): void {
    const { queued, stale } = this.persistence.restore({ cleanup: true })
    for (const task of stale) {
      this.tasks.set(task.id, task)
      this.addToIndex(task)
    }
    for (const task of queued) {
      task.awaitingConnection = true
      task.recoveryState = task.connectionKey ? "awaiting_connection" : "needs_review"
      if (!task.connectionKey) {
        task.decisionReason = "Restored queued task has no connection binding; manual review is required before it can run."
      } else if (!task.decisionReason) {
        task.decisionReason = "Restored queued task is waiting for its original connection binding."
      }
      this.tasks.set(task.id, task)
      this.addToIndex(task)
    }
  }

  /**
   * Wake restored queued tasks whose original connection binding just became
   * ready. Repeating this call is harmless because dispatched tasks are no
   * longer queued, and tasks for other configurations are never matched.
   */
  notifyConnectionReady(connectionKey: string): void {
    if (!connectionKey) return
    const hosts = new Set<string>()
    for (const task of this.getQueuedTasks()) {
      if (task.awaitingConnection && task.connectionKey === connectionKey && this.isRecoveredTaskReady(task)) {
        hosts.add(task.hostId)
      }
    }
    for (const hostId of hosts) this.pumpQueue(hostId)
  }

  registerAgent(agent: AgentIdentity): AgentRecord {
    const existing = this.agents.get(agent.id)
    if (existing) {
      existing.lastSeenAt = Date.now()
      return existing
    }

    const record: AgentRecord = {
      id: agent.id,
      name: agent.name,
      clientType: agent.clientType,
      startedAt: Date.now(),
      lastSeenAt: Date.now(),
    }
    this.agents.set(agent.id, record)
    return record
  }

  /**
   * Register a task that is being executed outside the scheduler's
   * TaskRunner (e.g. by the legacy ExecTaskManager that holds a raw
   * ssh2 Client). The task is added to the in-memory map and the
   * onTaskCreated hook fires, but no runner is invoked. The caller is
   * responsible for calling finishExternalTask() when the work is
   * done. Stage 2 / Task 2.1 — bridge path for the dual-track merge.
   */
  registerExternal(req: ScheduleRequest): ScheduledTask {
    this.registerAgent(req.agent)
    const effectiveCwd = this.virtualCwdStore.resolve(req.agent.id, req.host.id, req.cwd)
    const classification = classifyCommand(req.command, {
      intent: req.intent,
      cost: req.cost,
      force: req.force,
    })
    const task = this.createTask(req, effectiveCwd, classification)
    const admission = this.findBlockers(task)
    if (admission) throw new Error(admission.reason)
    if (this.getTask(task.id)) throw new Error(`Task id ${task.id} already exists`)
    task.status = "running"
    task.queuePosition = undefined
    task.startedAt = Date.now()
    task.updatedAt = Date.now()
    this.tasks.set(task.id, task)
    this.addToIndex(task)
    const extLocks: string[] = []
    if (task.classification.cost === "exclusive") {
      const hostLock = this.lockManager.acquire("host", task.hostId, task.hostId, task.agentId, task.id, "exclusive external task")
      if (hostLock) extLocks.push(hostLock.id)
    } else if (task.classification.mutates && task.effectiveCwd) {
      const workdirLock = this.lockManager.acquire("workdir", task.effectiveCwd, task.hostId, task.agentId, task.id, "mutating external task in workdir")
      if (workdirLock) extLocks.push(workdirLock.id)
    }
    if (extLocks.length > 0) {
      this.taskLockIds.set(task.id, extLocks)
    }
    this.persistence.saveTask(task)
    this.outputStore.create(task.id)
    this.eventLog.log("task_created_external", {
      taskId: task.id,
      hostId: task.hostId,
      agentId: task.agentId,
      data: { command: task.command },
    })
    this.invokeHook("onTaskCreated", task)
    this.invokeHook("onTaskStarted", task)
    return task
  }

  /**
   * Mark an externally-driven task as finished. Stage 2 / Task 2.1.
   */
  finishExternalTask(
    taskId: string,
    result: { code: number; stdout: string; stderr: string; signal?: string; status?: string },
  ): void {
    const task = this.tasks.get(taskId)
    if (!task) return
    if (task.status !== "running") return
    this.finalizeTask(task, {
      status: (result.status as ScheduledTaskStatus | undefined) ?? (result.code === 0 ? "completed" : "failed"),
      exitCode: result.code,
      signal: result.signal ?? null,
      eventType: "task_finished_external",
      eventData: { code: result.code, signal: result.signal ?? null },
      finalizeOutput: () => {
        if (result.stdout) this.outputStore.appendStdout(taskId, result.stdout)
        if (result.stderr) this.outputStore.appendStderr(taskId, result.stderr)
        this.syncTaskOutputSnapshot(taskId, task)
      },
      pump: true,
      cleanupThrottle: true,
      evict: true,
      invokeHook: true,
    })
  }

  appendExternalOutput(taskId: string, stdout: string, stderr: string): void {
    const task = this.tasks.get(taskId)
    if (!task || task.status !== "running") return
    if (stdout) this.outputStore.appendStdout(taskId, stdout)
    if (stderr) this.outputStore.appendStderr(taskId, stderr)
    if (this.syncTaskOutputSnapshot(taskId, task)) {
      task.updatedAt = Date.now()
      this.persistence.saveTask(task)
    }
  }

  heartbeat(agentId: string): void {
    const agent = this.agents.get(agentId)
    if (agent) {
      agent.lastSeenAt = Date.now()
    }
  }

  /**
   * Schedule one task with a caller-provided runner while preserving all
   * scheduler-owned lifecycle, output, locking, and persistence behavior.
   * This is the narrow bridge used by compatibility facades that already
   * hold execution resources (for example a raw ssh2 Client) but should not
   * maintain a parallel task store.
   */
  runWithRunner(req: ScheduleRequest, runner: TaskRunner): ScheduleDecision {
    const taskId = req.id ?? `t_${randomUUID().slice(0, 10)}`
    req = { ...req, id: taskId }
    if (!this.tasks.has(taskId) && !this.getTask(taskId)) {
      this.taskRunners.set(taskId, runner)
    }
    const decision = this.schedule(req)
    if (!decision.taskId) this.taskRunners.delete(taskId)
    return decision
  }

  schedule(req: ScheduleRequest, connectionKey?: string): ScheduleDecision {
    this.registerAgent(req.agent)

    // Idempotency: a client may retry with the same task id after an IPC
    // timeout or daemon restart. Return the existing task state instead of
    // creating/re-executing a duplicate. A different request reusing the
    // same id is rejected rather than silently returning another command's
    // result.
    const effectiveCwd = this.virtualCwdStore.resolve(req.agent.id, req.host.id, req.cwd)
    const identity = requestIdentity(req, effectiveCwd)
    if (req.id) {
      if (!isSafeTaskId(req.id)) throw new Error("Invalid schedule task id")
      const existing = this.getTask(req.id)
      if (existing) {
        if (existing.requestIdentity !== identity) {
          const classification = classifyCommand(req.command, req)
          return {
            action: "rejected",
            taskId: existing.id,
            effectiveCwd,
            classification,
            reason: `Task id ${existing.id} already exists for a different request; not scheduled.`,
            deduplicated: true,
          }
        }
        return duplicateDecision(
          existing,
          existing.status === "queued" || existing.status === "running"
            ? `Duplicate task id ${existing.id}; existing ${existing.status} task returned without re-execution.`
            : `Duplicate task id ${existing.id}; existing task is already ${existing.status} and was not executed again.`,
        )
      }
    }

    const classification = classifyCommand(req.command, {
      intent: req.intent,
      cost: req.cost,
      force: req.force,
    })

    if (classification.risky && !req.force) {
      return {
        action: "needs_confirmation",
        effectiveCwd,
        classification,
        reason: "Command may modify critical state. Pass force=true to execute.",
        recommendedNextStep: "Confirm risk and retry with force=true.",
      }
    }

    // A ready restored task must be admitted before a newly submitted task on
    // the same host, even if another compatibility path forgot to wake it.
    this.pumpReadyRecovered(req.host.id)

    const task = this.createTask(req, effectiveCwd, classification)
    task.connectionKey = connectionKey
    task.requestIdentity = identity
    this.tasks.set(task.id, task)
    this.outputStore.create(task.id)
    this.eventLog.log("task_created", { taskId: task.id, hostId: task.hostId, agentId: task.agentId, data: { command: task.command } })
    this.invokeHook("onTaskCreated", task)

    const admission = this.findBlockers(task)
    if (!admission) {
      const started = this.startTask(task)
      return {
        action: started ? "run_now" : "rejected",
        taskId: task.id,
        effectiveCwd,
        classification,
        ...(started ? {} : { status: task.submissionUncertain ? "unknown" as const : task.status }),
        ...(started && this.executionGate ? { preExecution: { state: "pending" as const } } : {}),
        reason: started ? "Host has capacity; started execution." : task.decisionReason ?? "Unable to start task.",
      }
    }

    const blockers = admission.taskIds.flatMap(id => {
      const blocker = this.tasks.get(id)
      return blocker ? [toSummary(blocker)] : []
    })
    const ifBusy = req.ifBusy ?? this.defaultIfBusy(classification)
    const effectiveIfBusy = ifBusy === "run_anyway" ? "queue" : ifBusy

    if (effectiveIfBusy === "fail") {
      this.rejectUnacceptedTask(task, "Host is busy.")
      return {
        action: "rejected",
        effectiveCwd,
        classification,
        blockers,
        reason: "Host busy and if_busy=fail.",
      }
    }

    if (effectiveIfBusy === "wait") {
      this.rejectUnacceptedTask(task, "Host is busy.")
      return {
        action: "wait_recommended",
        effectiveCwd,
        classification,
        blockers,
        reason: "Host has conflicting tasks; consider waiting.",
        recommendedNextStep: "Use ssh_wait_task to wait for a blocker, or retry later.",
      }
    }

    const enqueued = this.enqueue(task)
    if (!enqueued) {
      return {
        action: "rejected",
        effectiveCwd,
        classification,
        blockers,
        taskId: task.id,
        status: task.submissionUncertain ? "unknown" : task.status,
        reason: task.decisionReason ?? "Could not queue task.",
      }
    }
    return {
      action: "queued",
      taskId: task.id,
      queuePosition: task.queuePosition,
      effectiveCwd,
      classification,
      blockers,
      ...(this.executionGate ? { preExecution: { state: "pending" as const } } : {}),
      reason: `${admission.reason} Command queued.`,
      recommendedNextStep: "Do unrelated read-only work; call ssh_wait_task or ssh_queue_status later.",
    }
  }

  queueStatus(
    hostIdOrFilter?: string | { hostId?: string; limit?: number; agentId?: string; hostname?: string },
    limitArg = 20,
    agentIdArg?: string,
    hostnameArg?: string,
  ): QueueStatus & { locks?: SchedulerLock[]; events?: SchedulerEvent[] } {
    const filter = typeof hostIdOrFilter === "object" && hostIdOrFilter !== null
      ? hostIdOrFilter
      : { hostId: hostIdOrFilter, limit: limitArg, agentId: agentIdArg, hostname: hostnameArg }
    const hostId = filter.hostId
    const limit = filter.limit ?? 20
    const agentId = filter.agentId
    const hostname = filter.hostname
    const matchesHostname = (task: ScheduledTask) => !hostname || task.hostname === hostname
    const running = this.getRunningTasks(hostId).filter(matchesHostname).slice(0, limit).map(toSummary)
    const queued = this.getQueuedTasks(hostId).filter(matchesHostname).slice(0, limit).map(toSummary)
    const recent = this.getFinishedTasks(hostId, limit, hostname)

    return {
      hostId,
      running,
      queued,
      recent,
      virtualCwd: hostId && agentId ? this.virtualCwdStore.resolve(agentId, hostId) : undefined,
      limits: {
        maxQueueSize: this.maxQueueSize,
        maxTotalRunning: this.maxTotalRunning,
        maxLargeRunning: this.maxLargeRunning,
      },
      locks: hostId ? this.lockManager.getLocksForHost(hostId) : undefined,
      events: hostId ? this.eventLog.getRecent(limit, hostId) : undefined,
    }
  }

  getRecentEvents(limit = 100, hostId?: string): SchedulerEvent[] {
    return this.eventLog.getRecent(limit, hostId)
  }

  getTaskOutput(taskId: string, mode: "tail" | "full" = "tail"): TaskOutputResult {
    const task = this.getTask(taskId)
    const persisted = task
      ? {
        logicalBytes: { stdout: task.stdoutBytes ?? 0, stderr: task.stderrBytes ?? 0 },
        ...(task.stdoutStoredBytes !== undefined || task.stderrStoredBytes !== undefined
          ? { storedBytes: { stdout: task.stdoutStoredBytes ?? 0, stderr: task.stderrStoredBytes ?? 0 } }
          : {}),
        ...(task.stdoutFileTruncated !== undefined || task.stderrFileTruncated !== undefined
          ? { fileTruncated: { stdout: task.stdoutFileTruncated ?? false, stderr: task.stderrFileTruncated ?? false } }
          : {}),
        ...(task.outputIncomplete ? { outputIncomplete: task.outputIncomplete } : {}),
      }
      : undefined
    const output = this.outputStore.getOutput(taskId, mode, undefined, persisted)
    if (output.outputIncomplete) return output
    const incomplete = task?.outputIncomplete
    if (!incomplete) return output
    return {
      ...output,
      outputIncomplete: incomplete,
      truncated: true,
      ...(incomplete.stdout && { stdoutBytes: task.stdoutBytes, stdoutTruncated: true, stdoutFileTruncated: true }),
      ...(incomplete.stderr && { stderrBytes: task.stderrBytes, stderrTruncated: true, stderrFileTruncated: true }),
    }
  }

  waitTask(taskId: string, timeoutMs = 30000): Promise<ScheduledTask> {
    const task = this.getTask(taskId)
    if (!task) return Promise.reject(new Error(`Task ${taskId} not found`))
    if (task.status !== "queued" && task.status !== "running") return Promise.resolve(task)

    return new Promise((resolve, reject) => {
      let entry: { resolve: (task: ScheduledTask) => void; timer: ReturnType<typeof setTimeout> }
      const timer = setTimeout(() => {
        this.removeWaitResolver(taskId, entry)
        const current = this.getTask(taskId)
        if (current) {
          resolve(current)
        } else {
          reject(new Error("Task not found after timeout"))
        }
      }, timeoutMs)

      entry = { resolve: (t) => { clearTimeout(timer); resolve(t) }, timer }
      const resolvers = this.waitResolvers.get(taskId) ?? []
      resolvers.push(entry)
      this.waitResolvers.set(taskId, resolvers)
    })
  }

  dequeueTask(taskId: string): boolean {
    const task = this.tasks.get(taskId)
    if (!task || task.status !== "queued") return false

    const hostId = task.hostId
    const persisted = this.cancelQueuedTask(task, "Removed from queue by dequeue request.")
    this.eventLog.log("task_dequeued", { taskId, hostId, agentId: task.agentId })
    this.recomputeQueuePositions(hostId)
    return persisted
  }

  cancelTask(taskId: string, pump = true): boolean {
    const task = this.tasks.get(taskId)
    if (!task || this.cancelling.has(taskId)) return false
    if (task.status !== "running" && task.status !== "queued") return false

    const hostId = task.hostId

    if (task.status === "queued") {
      const persisted = this.cancelQueuedTask(task, "Cancelled by cancel request.")
      this.eventLog.log("task_cancelled", { taskId, hostId, agentId: task.agentId })
      if (pump) this.pumpQueue(hostId)
      return persisted
    }

    // Keep the capacity slot occupied while stop() runs. A synchronous
    // close callback cannot finish or replace an in-progress cancellation.
    this.cancelling.add(taskId)
    try {
      const controller = this.foregroundTaskControllers.get(taskId) ?? this.backgroundTaskControllers.get(taskId)
      if (controller) {
        this.foregroundTaskControllers.delete(taskId)
        this.backgroundTaskControllers.delete(taskId)
        try { controller.stop() } catch { /* best-effort */ }
      } else {
        const runner = this.taskRunners.get(taskId) ?? this.runner
        if (!runner.cancel?.(task)) return false
      }
    } finally {
      this.cancelling.delete(taskId)
    }

    return this.finalizeTask(task, {
      status: "cancelled",
      decisionReason: "Cancelled by cancel request.",
      eventType: "task_cancelled",
      eventData: { exitCode: task.exitCode ?? null },
      pump,
      cleanupThrottle: false,
      evict: false,
      invokeHook: true,
    })
  }

  private cancelQueuedTask(task: ScheduledTask, reason: string): boolean {
    task.queuePosition = undefined
    return this.finalizeTask(task, {
      status: "cancelled",
      decisionReason: reason,
      pump: false,
      cleanupThrottle: false,
      evict: false,
      invokeHook: true,
    })
  }

  abortActiveTasks(reason: string): { cancelled: number; cancelFailed: number } {
    let cancelled = 0
    let cancelFailed = 0
    const active = Array.from(this.tasks.values())
      .filter(task => task.status === "queued" || task.status === "running")
      .sort((a, b) => {
        if (a.status === b.status) return 0
        return a.status === "queued" ? -1 : 1
      })

    for (const task of active) {
      const ok = this.cancelTask(task.id, false)
      if (ok) {
        task.decisionReason = reason
        task.updatedAt = Date.now()
        this.persistTerminal(task)
        cancelled++
      } else {
        task.decisionReason = `${reason} Cancel attempt failed.`
        task.updatedAt = Date.now()
        cancelFailed++
      }
    }

    return { cancelled, cancelFailed }
  }

  cleanupOutputs(): { deletedFiles: number; deletedBytes: number; keptFiles: number } {
    const protectedTaskIds = [
      ...this.taskIndex.getRunningIds(),
      ...this.taskIndex.getQueuedIds(),
    ]
    return this.outputStore.cleanup(undefined, protectedTaskIds)
  }

  setCwd(agentId: string, hostId: string, cwd: string): string {
    const state = this.virtualCwdStore.set(agentId, hostId, cwd)
    this.eventLog.log("cwd_changed", { agentId, hostId, data: { cwd } })
    return state.cwd
  }

  getCwdState(agentId: string, hostId: string) {
    return this.virtualCwdStore.get(agentId, hostId)
  }

  resolveCwd(agentId: string, hostId: string, explicitCwd?: string): string | undefined {
    return this.virtualCwdStore.resolve(agentId, hostId, explicitCwd)
  }

  getTask(taskId: string): ScheduledTask | undefined {
    const inMemory = this.tasks.get(taskId)
    if (inMemory) {
      const incomplete = this.outputStore.getIncomplete(taskId)
      if (incomplete) inMemory.outputIncomplete = incomplete
      return inMemory
    }
    if (!isSafeTaskId(taskId)) return undefined
    let persisted: ScheduledTask | null = null
    try {
      persisted = this.persistence.loadTask(taskId)
    } catch {
      return undefined
    }
    if (!persisted || persisted.id !== taskId) return undefined
    if (!TERMINAL_TASK_STATUSES.has(persisted.status)) {
      return {
        ...persisted,
        status: "stale",
        decisionReason: "Execution outcome is unknown; persisted task is not owned by this scheduler.",
      }
    }
    const ts = persisted.finishedAt ?? persisted.updatedAt ?? 0
    if (!ts || Date.now() - ts > FINISHED_TASK_TTL_MS) return undefined
    return persisted
  }

  /**
   * List in-memory tasks, optionally filtered by hostname. Stage 2 / Task 2.2
   * surfaces this for the legacy ExecTaskManager facade.
   */
  listTasks(hostname?: string): ScheduledTask[] {
    const all = Array.from(this.tasks.values())
    if (!hostname) return all
    return all.filter((t) => (t.hostname ?? t.hostId) === hostname)
  }

  getRunner(): TaskRunner {
    return this.runner
  }

  acquireLock(
    scope: LockScope,
    key: string,
    hostId: string,
    agentId: string,
    taskId?: string,
    reason?: string
  ): SchedulerLock | null {
    const lock = this.lockManager.acquire(scope, key, hostId, agentId, taskId, reason)
    if (lock && taskId) {
      const existing = this.taskLockIds.get(taskId) ?? []
      existing.push(lock.id)
      this.taskLockIds.set(taskId, existing)
    }
    if (lock) {
      this.eventLog.log("lock_acquired", { hostId, agentId, data: { lockId: lock.id, scope, key } })
    }
    return lock
  }

  releaseLock(lockId: string): boolean {
    const hostId = this.lockManager.hostForLock(lockId)
    const result = this.lockManager.release(lockId)
    if (result) {
      this.eventLog.log("lock_released", { data: { lockId } })
      if (hostId) this.pumpQueue(hostId)
    }
    return result
  }

  private createTask(req: ScheduleRequest, effectiveCwd: string | undefined, classification: CommandClassification): ScheduledTask {
    const cwdSource: CwdSource = req.cwd ? "explicit" : effectiveCwd ? "virtual" : "none"
    return {
      id: req.id ?? `t_${randomUUID().slice(0, 10)}`,
      agentId: req.agent.id,
      agentName: req.agent.name,
      hostId: req.host.id,
      ...(req.host.targetHost ? { hostname: req.host.targetHost } : {}),
      profileKey: req.host.profileKey,
      sessionId: req.sessionId,
      command: req.command,
      effectiveCwd,
      cwdSource,
      reason: req.reason,
      classification,
      scheduler: req.scheduler ?? "auto",
      status: "queued",
      updatedAt: Date.now(),
      stdoutTail: "",
      stderrTail: "",
      stdoutBytes: 0,
      stderrBytes: 0,
      timeoutMs: req.timeoutMs,
      background: req.background,
      ...(req.force === true ? { force: true } : {}),
    }
  }

  /**
   * Try to start a task. Acquires the appropriate lock first (exclusive → host
   * lock; large mutating → workdir lock), then invokes the runner. Returns
   * `true` if the task was actually started (lock acquired + runner invoked),
   * `false` if the lock could not be acquired and the task was re-enqueued.
   * Callers use the return value to decide whether to run post-start cleanup
   * (e.g. clearing `queuePosition` in pumpQueue) or adjust their decision
   * (e.g. `schedule()` returning "queued" instead of "run_now").
   */
  private startTask(task: ScheduledTask): boolean {
    if (task.status !== "queued") return false
    const acquiredLocks: string[] = []
    if (task.classification.cost === "exclusive") {
      const hostLock = this.lockManager.acquire(
        "host", task.hostId, task.hostId, task.agentId, task.id, "exclusive task"
      )
      if (!hostLock) {
        // Another task or bypass/external task holds this host lock.
        // Re-enqueue so a later pumpQueue can retry.
        if (!task.durableQueue) this.enqueue(task)
        return false
      }
      acquiredLocks.push(hostLock.id)
    } else if (task.classification.mutates && task.effectiveCwd) {
      const workdirLock = this.lockManager.acquire(
        "workdir", task.effectiveCwd, task.hostId, task.agentId, task.id, "mutating task in workdir"
      )
      if (!workdirLock) {
        if (!task.durableQueue) this.enqueue(task)
        return false
      }
      acquiredLocks.push(workdirLock.id)
    }
    if (acquiredLocks.length > 0) {
      this.taskLockIds.set(task.id, acquiredLocks)
    }

    this.removeFromIndex(task)
    task.status = "running"
    task.queuePosition = undefined
    task.startedAt = Date.now()
    task.updatedAt = task.startedAt
    delete task.awaitingConnection
    delete task.recoveryState
    this.addToIndex(task)
    // The queue -> running transition must be durable before the runner is
    // invoked. Otherwise a crash/pre-flush snapshot would still say queued
    // and recovery would dispatch the same task a second time.
    try {
      this.persistence.saveTaskSync(task)
    } catch (err) {
      this.handleStartPersistenceFailure(task, err)
      this.pumpQueue(task.hostId)
      return false
    }
    this.eventLog.log("task_started", { taskId: task.id, hostId: task.hostId, agentId: task.agentId })
    this.invokeHook("onTaskStarted", task)
    if (task.status !== "running") return true

    if (this.executionGate) {
      const gateController = {
        stop: () => {
          this.gateAborted.add(task.id)
        },
      }
      this.gatePending.add(task.id)
      this.foregroundTaskControllers.set(task.id, gateController)
      void this.runGatedExecution(task, gateController)
      return true
    }
    this.launchRunner(task)
    return true
  }

  private async runGatedExecution(
    task: ScheduledTask,
    gateController: { stop: () => void },
  ): Promise<void> {
    const gate = this.executionGate!
    try {
      const decision = await gate.beforeExecute(task)
      if (this.gateAborted.has(task.id) || this.disposing || task.status !== "running") {
        this.gateAborted.delete(task.id)
        this.gatePending.delete(task.id)
        if (this.foregroundTaskControllers.get(task.id) === gateController) {
          this.foregroundTaskControllers.delete(task.id)
        }
        // The task may have been cancelled while the gate was still waiting
        // for its lease. Release any lease that arrived late with the real
        // terminal outcome exactly once.
        if (task.status !== "running") this.notifyGateTaskFinished(task)
        return
      }
      if (this.foregroundTaskControllers.get(task.id) === gateController) {
        this.foregroundTaskControllers.delete(task.id)
      }
      this.gatePending.delete(task.id)
      if (!decision.execute) {
        if (decision.coordination) task.coordination = decision.coordination
        const status = decision.terminalStatus ?? "failed"
        const exitCode = status === "cancelled" ? (typeof task.exitCode === "number" ? task.exitCode : 130) : 1
        this.finalizeTask(task, {
          status,
          exitCode,
          decisionReason: decision.reason ?? "Task was not executed because its pre-execution gate did not allow it.",
          eventType: status === "cancelled" ? "task_cancelled" : "task_failed",
          eventData: { exitCode, reason: decision.reason ?? "pre-execution gate rejected" },
          pump: true,
          cleanupThrottle: true,
          evict: true,
        })
        return
      }
      if (decision.coordination) {
        task.coordination = decision.coordination
        try {
          this.persistence.saveTaskSync(task)
        } catch {
          // Coordination metadata is supplementary; terminal persistence below
          // still reports real failures.
        }
      }
      this.launchRunner(task)
    } catch (err) {
      if (this.gatePending.delete(task.id)) {
        if (this.foregroundTaskControllers.get(task.id) === gateController) {
          this.foregroundTaskControllers.delete(task.id)
        }
      }
      this.gateAborted.delete(task.id)
      if (task.status === "running") {
        const message = err instanceof Error ? err.message : String(err)
        this.finalizeTask(task, {
          status: "failed",
          exitCode: 1,
          decisionReason: `Pre-execution gate failed closed before dispatch: ${message}`,
          eventType: "task_failed",
          eventData: { exitCode: 1, reason: message },
          pump: true,
          cleanupThrottle: true,
          evict: true,
        })
      }
    }
  }

  private launchRunner(task: ScheduledTask): void {
    try {
      const runner = this.taskRunners.get(task.id) ?? this.runner
      if (task.background && runner.startBackground) {
        const controller = runner.startBackground(task,
          (stdout, stderr) => {
            if (task.status !== "running") return
            if (stdout) {
              this.markStreamedOutput(task.id, "stdout")
              this.outputStore.appendStdout(task.id, stdout)
              this.syncTaskOutputSnapshot(task.id)
            }
            if (stderr) {
              this.markStreamedOutput(task.id, "stderr")
              this.outputStore.appendStderr(task.id, stderr)
              this.syncTaskOutputSnapshot(task.id)
            }
          },
          (code, signal, timedOut) => {
            this.backgroundTaskControllers.delete(task.id)
            this.finishTask(task.id, timedOut ? "timeout" : code === 0 ? "completed" : "failed", code, signal)
          }
        )
        if (controller && typeof controller.stop === "function") {
          if (task.status === "running") this.backgroundTaskControllers.set(task.id, controller)
          else if (this.isCancelled(task)) controller.stop()
        }
      } else {
        const onOutput = (stdout: string, stderr: string): void => {
          if (task.status !== "running") return
          if (stdout) {
            this.markStreamedOutput(task.id, "stdout")
            this.outputStore.appendStdout(task.id, stdout)
            this.syncTaskOutputSnapshot(task.id)
          }
          if (stderr) {
            this.markStreamedOutput(task.id, "stderr")
            this.outputStore.appendStderr(task.id, stderr)
            this.syncTaskOutputSnapshot(task.id)
          }
        }
        // try/catch catches synchronous throws from runner.start.
        // Async Promise rejections are handled by the .catch() on the promise.
        const run = runner.start(task, onOutput)
        const runPromise = "promise" in run ? run.promise : run
        const stopFn = (run as Partial<TaskRunHandle>).stop
        if (typeof stopFn === "function") {
          if (task.status === "running") this.foregroundTaskControllers.set(task.id, { stop: stopFn })
          else if (this.isCancelled(task)) stopFn()
        }
        runPromise
          .then((result: TaskRunResult) => this.finishTask(
            task.id, result.timedOut ? "timeout" : result.code === 0 ? "completed" : "failed",
            result.code, result.signal, result.stdout, result.stderr,
          ))
          .catch(err => this.finishTask(task.id, "failed", 1, undefined, "", err instanceof Error ? err.message : String(err)))
          .finally(() => this.foregroundTaskControllers.delete(task.id))
      }
    } catch (err) {
      // Synchronous throw from startBackground or start before returning a Promise
      this.finishTask(
        task.id, "failed", 1, undefined, "",
        err instanceof Error ? err.message : String(err)
      )
    }
  }

  /**
   * A task whose running state could not be persisted must never reach the
   * runner. Release its locks, wake waiters, mark it failed, remove any
   * resumable queued snapshot from disk, and pump queued work.
   */
  private handleStartPersistenceFailure(task: ScheduledTask, err: unknown): void {
    const message = err instanceof Error ? err.message : String(err)
    if (!task.durableQueue) task.submissionRejected = true
    if (err instanceof TaskCommitUncertainError) task.submissionUncertain = true
    this.finalizeTask(task, {
      status: "failed",
      exitCode: 1,
      signal: null,
      decisionReason: `Failed to persist running state before dispatch: ${message}`,
      eventType: "task_failed",
      eventData: { exitCode: 1, reason: `Failed to persist running state before dispatch: ${message}` },
      pump: false,
      deleteOnPersistFail: true,
      cleanupThrottle: true,
      evict: true,
      invokeHook: true,
    })
  }

  private persistTerminal(task: ScheduledTask): boolean {
    try {
      this.persistence.discardPendingTask(task.id)
      this.outputStore.flush(task.id)
      this.syncTaskOutputSnapshot(task.id, task)
      const incomplete = this.outputStore.getIncomplete(task.id)
      if (incomplete) task.outputIncomplete = incomplete
      delete task.persistenceError
      this.persistence.saveTaskSync(task)
      return true
    } catch (err) {
      task.persistenceError = `Terminal state was not saved: ${err instanceof Error ? err.message : String(err)}`
      return false
    }
  }

  private clearTaskLocks(taskId: string): void {
    this.taskLockIds.delete(taskId)
  }

  private finishTask(taskId: string, status: ScheduledTaskStatus, exitCode: number, signal?: string, stdout?: string, stderr?: string): void {
    const task = this.tasks.get(taskId)
    if (!task || this.cancelling.has(taskId)) return
    if (task.status !== "running") return
    const alreadyStreamed = this.streamedOutputTasks.get(taskId)
    const eventType: EventType = status === "completed" ? "task_completed"
      : status === "failed" ? "task_failed"
        : status === "cancelled" ? "task_cancelled"
          : "task_timed_out"
    this.finalizeTask(task, {
      status,
      exitCode,
      signal: signal ?? null,
      finalizeOutput: () => {
        if (stdout && !alreadyStreamed?.stdout) {
          this.outputStore.appendStdout(taskId, stdout)
        }
        if (stderr && !alreadyStreamed?.stderr) {
          this.outputStore.appendStderr(taskId, stderr)
        }
      },
      eventType,
      eventData: { exitCode },
      pump: true,
      cleanupThrottle: true,
      evict: true,
      invokeHook: true,
    })
  }

  /**
   * Single terminal-state pipeline shared by runner completion, cancellation,
   * external task completion, queue rejection and persistence failure.
   */
  private finalizeTask(task: ScheduledTask, options: FinalizeTaskOptions): boolean {
    if (TERMINAL_TASK_STATUSES.has(task.status)) return false
    this.taskRunners.delete(task.id)
    this.gatePending.delete(task.id)
    this.gateAborted.delete(task.id)
    this.removeFromIndex(task)

    const now = Date.now()
    task.status = options.status
    if (options.exitCode !== undefined) task.exitCode = options.exitCode
    if (options.signal !== undefined) task.signal = options.signal
    if (options.decisionReason !== undefined) task.decisionReason = options.decisionReason
    if (options.submissionRejected) task.submissionRejected = true
    if (options.submissionUncertain) task.submissionUncertain = true
    task.finishedAt = now
    task.updatedAt = now
    if (options.addToFinished !== false) this.addToFinishedIndex(task)

    if (options.finalizeOutput) {
      try { options.finalizeOutput() } catch { /* output errors must not block task transition */ }
    }
    this.streamedOutputTasks.delete(task.id)
    try { this.syncTaskOutputSnapshot(task.id, task) } catch { /* best-effort */ }

    if (options.releaseLocks !== false) {
      this.lockManager.releaseForTask(task.id)
      this.clearTaskLocks(task.id)
    }

    let persisted = true
    if (options.persist !== false) {
      persisted = this.persistTerminal(task)
      if (!persisted && options.deleteOnPersistFail) {
        try { this.persistence.deleteTask(task.id) } catch { /* best-effort */ }
      }
    }

    if (options.eventType) {
      try {
        this.eventLog.log(options.eventType, {
          taskId: task.id,
          hostId: task.hostId,
          agentId: task.agentId,
          data: options.eventData ?? { exitCode: task.exitCode ?? null },
        })
      } catch { /* event log failure is non-fatal */ }
    }

    this.notifyGateTaskFinished(task)
    this.resolveWaiters(task.id, task)
    if (options.pump !== false) this.pumpQueue(task.hostId)
    if (options.cleanupThrottle) this.cleanupOutputsThrottled()
    if (options.evict) this.evictOldTasks()
    if (options.invokeHook !== false) this.invokeHook("onTaskFinished", task)
    return persisted
  }

  private notifyGateTaskFinished(task: ScheduledTask): void {
    if (!this.executionGate) return
    const outcome: ExecutionGateOutcome = task.status === "completed"
      ? "success"
      : task.status === "cancelled" ? "cancelled" : "failed"
    try {
      const result = this.executionGate.onTaskFinished(task, outcome)
      if (result && typeof (result as Promise<void>).catch === "function") {
        ;(result as Promise<void>).catch(() => { /* gate cleanup is best-effort */ })
      }
    } catch { /* gate cleanup is best-effort */ }
  }

  private syncTaskOutputSnapshot(taskId: string, task = this.tasks.get(taskId)): boolean {
    if (!task) return false
    const output = this.outputStore.get(taskId)
    if (!output) return false
    task.stdoutTail = output.stdoutTail.toString("utf8")
    task.stdoutBytes = output.stdoutBytes
    task.stderrTail = output.stderrTail.toString("utf8")
    task.stderrBytes = output.stderrBytes
    const metadata = this.outputStore.getStorageMetadata(taskId)
    if (metadata) {
      task.stdoutStoredBytes = metadata.stdoutStoredBytes
      task.stderrStoredBytes = metadata.stderrStoredBytes
      task.stdoutFileTruncated = metadata.stdoutFileTruncated
      task.stderrFileTruncated = metadata.stderrFileTruncated
      if (metadata.outputIncomplete) task.outputIncomplete = { ...metadata.outputIncomplete }
      if (metadata.outputMissing) task.outputMissing = { ...metadata.outputMissing }
    }
    task.updatedAt = Date.now()
    return true
  }

  private isCancelled(task: ScheduledTask): boolean {
    return task.status === "cancelled"
  }

  private findBlockers(task: ScheduledTask, running = this.getRunningTasks(task.hostId)) {
    return checkAdmission(task, running, {
      total: this.maxTotalRunning,
      large: this.maxLargeRunning,
    }, this.lockManager)
  }

  private rejectUnacceptedTask(task: ScheduledTask, reason: string): void {
    this.finalizeTask(task, {
      status: "failed",
      exitCode: 1,
      decisionReason: reason,
      submissionRejected: true,
      pump: false,
      persist: false,
      releaseLocks: false,
      cleanupThrottle: false,
      evict: false,
      invokeHook: true,
    })
  }

  private enqueue(task: ScheduledTask): boolean {
    const queuedCount = this.taskIndex.getQueuedIds(task.hostId).length
    if (queuedCount >= this.maxQueueSize) {
      this.rejectUnacceptedTask(task, "Queue is full. Try again later or remove queued tasks.")
      return false
    }

    task.queuedAt = task.updatedAt = Date.now()
    task.durableQueue = true
    try {
      this.persistence.saveTaskSync(task)
    } catch (err) {
      task.durableQueue = undefined
      if (err instanceof TaskCommitUncertainError) {
        task.submissionUncertain = true
        this.rejectUnacceptedTask(task, "Queue admission could not be confirmed after writing the record. Query the original task ID before retrying.")
      } else {
        this.rejectUnacceptedTask(task, `Could not persist queued task: ${err instanceof Error ? err.message : String(err)}`)
      }
      return false
    }
    this.addToIndex(task)
    this.eventLog.log("task_queued", { taskId: task.id, hostId: task.hostId, agentId: task.agentId })
    this.recomputeQueuePositions(task.hostId)
    return true
  }

  private pumpQueue(hostId: string): void {
    if (this.disposing || this.pumpingHosts.has(hostId)) return
    this.pumpingHosts.add(hostId)
    try {
      while (true) {
        const running = this.getRunningTasks(hostId)
        if (running.length >= this.maxTotalRunning) break
        const task = this.getQueuedTasks(hostId).find(candidate =>
          this.isRecoveredTaskReady(candidate) && !this.findBlockers(candidate, running))
        if (!task) break
        const started = this.startTask(task)
        if (started) this.eventLog.log("task_dequeued", { taskId: task.id, hostId, agentId: task.agentId })
        if (task.status === "queued") break
      }
    } finally {
      this.pumpingHosts.delete(hostId)
      this.recomputeQueuePositions(hostId)
    }
  }

  private isRecoveredTaskReady(task: ScheduledTask): boolean {
    if (!task.awaitingConnection) return true
    if (!task.connectionKey) return false
    if (!this.isConnectionReady) return false
    try {
      return this.isConnectionReady(task) === true
    } catch {
      return false
    }
  }

  private pumpReadyRecovered(hostId: string): void {
    const hasReadyRecovered = this.getQueuedTasks(hostId)
      .some(task => task.awaitingConnection && this.isRecoveredTaskReady(task))
    if (hasReadyRecovered) this.pumpQueue(hostId)
  }

  private getRunningTasks(hostId?: string): ScheduledTask[] {
    return this.taskIndex.getRunningTasks(hostId)
  }

  private getQueuedTasks(hostId?: string): ScheduledTask[] {
    return this.taskIndex.getQueuedTasks(hostId)
  }

  private getFinishedTasks(hostId?: string, limit = 20, hostname?: string): ScheduledTaskSummary[] {
    return this.taskIndex.getFinishedTasks({ hostId, hostname, limit }).map(toSummary)
  }

  private recomputeQueuePositions(hostId: string): void {
    const queued = this.getQueuedTasks(hostId)
    // Fast path: no queued tasks on this host → no work, no allocations.
    if (queued.length === 0) return
    queued.forEach((task, index) => {
      const next = index + 1
      // Only write if the position actually changed; this keeps the task
      // object's reference stable for any downstream subscribers and avoids
      // spurious updates that would otherwise dirty cache layers.
      if (task.queuePosition !== next) {
        task.queuePosition = next
      }
    })
  }

  private addToIndex(task: ScheduledTask): void {
    this.taskIndex.addActiveTask(task)
  }

  private removeFromIndex(task: ScheduledTask): void {
    this.taskIndex.removeActiveTask(task)
  }

  private addToFinishedIndex(task: ScheduledTask): void {
    this.taskIndex.addFinishedTask(task)
  }

  private removeFromFinishedIndex(task: ScheduledTask): void {
    this.taskIndex.removeFinishedTask(task)
  }

  private evictOldTasks(): void {
    const now = Date.now()
    if (now - this.lastEvictAt < 60_000) return
    this.lastEvictAt = now
    const evicted = this.taskIndex.evictExpiredFinished(now, FINISHED_TASK_TTL_MS, EVICT_BATCH_SIZE)
    for (const head of evicted) {
      this.tasks.delete(head.id)
      this.streamedOutputTasks.delete(head.id)
      // Delete the on-disk task file and output files so they don't
      // accumulate forever.
      try { this.persistence.deleteTask(head.id) } catch { /* best-effort */ }
      try { this.outputStore.remove(head.id) } catch { /* best-effort */ }
    }
  }

  private resolveWaiters(taskId: string, task: ScheduledTask): void {
    const resolvers = this.waitResolvers.get(taskId)
    if (!resolvers) return
    for (const r of resolvers) {
      clearTimeout(r.timer)
      r.resolve(task)
    }
    this.waitResolvers.delete(taskId)
  }

  private removeWaitResolver(taskId: string, entry: { resolve: (task: ScheduledTask) => void; timer: ReturnType<typeof setTimeout> }): void {
    const resolvers = this.waitResolvers.get(taskId)
    if (!resolvers) return
    const idx = resolvers.indexOf(entry)
    if (idx !== -1) resolvers.splice(idx, 1)
    if (resolvers.length === 0) this.waitResolvers.delete(taskId)
  }

  private defaultIfBusy(classification: CommandClassification): "run_anyway" | "wait" | "queue" | "fail" {
    if (classification.cost === "exclusive") return "queue"
    if (classification.cost === "large") return "queue"
    if (classification.cost === "medium") return "queue"
    return "run_anyway"
  }

  private markStreamedOutput(taskId: string, stream: "stdout" | "stderr"): void {
    const state = this.streamedOutputTasks.get(taskId) ?? { stdout: false, stderr: false }
    state[stream] = true
    this.streamedOutputTasks.set(taskId, state)
  }

  private cleanupOutputsThrottled(): void {
    const now = Date.now()
    if (now - this.lastOutputCleanupAt < this.outputCleanupThrottleMs) return
    this.lastOutputCleanupAt = now
    this.cleanupOutputs()
  }
}
