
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
} from "./types.js"
import { toSummary } from "./types.js"
import { classifyCommand } from "./command-classifier.js"
import { PersistenceStore, TaskCommitUncertainError, isSafeTaskId } from "./persistence-store.js"
import { VirtualCwdStore } from "./virtual-cwd-store.js"
import { OutputStore } from "./output-store.js"
import { EventLog } from "./event-log.js"
import { LockManager } from "./lock-manager.js"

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

  private runningByHost = new Map<string, Set<string>>()
  private queuedByHost = new Map<string, Set<string>>()
  // Map from running taskId -> lockIds the task owns. Used for periodic
  // lock renewal (see #1: long-running tasks would otherwise lose their
  // locks when DEFAULT_TTL expires). Entries are added on task start and
  // removed on task finish.
  private taskLockIds = new Map<string, string[]>()
  private lockRenewTimer: ReturnType<typeof setInterval> | null = null
  // Sorted index of finished tasks by finishedAt (ascending). Insertion is
  // O(log n) via binary search; eviction scans the head of the array for
  // expired entries only — no need to walk the full `tasks` Map.
  private finishedByTime: ScheduledTask[] = []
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
    this.maxQueueSize = opts?.maxQueueSize ?? 50
    this.maxTotalRunning = opts?.maxTotalRunning ?? 4
    this.maxLargeRunning = opts?.maxLargeRunning ?? 1

    this.virtualCwdStore = new VirtualCwdStore(this.persistence)
    this.outputStore = opts?.outputStore ?? new OutputStore()
    this.eventLog = opts?.eventLog ?? new EventLog()
    this.lockManager = new LockManager()
    this.outputCleanupThrottleMs = opts?.outputCleanupThrottleMs ?? 5 * 60 * 1000

    this.restore()
    // P0-2: Sweep stale task files left behind by previous daemon runs.
    // evictOldTasks only runs while the daemon is alive; without this
    // sweep, files from crashed/killed sessions would accumulate forever.
    this.persistence.cleanupOldTaskFiles()
    this.persistence.cleanupTempFiles()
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
    const { queued, stale } = this.persistence.restore()
    for (const task of stale) {
      this.tasks.set(task.id, task)
      this.addToIndex(task)
    }
    for (const task of queued) {
      this.tasks.set(task.id, task)
      this.addToIndex(task)
    }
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
    task.exitCode = result.code
    task.signal = result.signal ?? null
    task.status = (result.status as ScheduledTaskStatus | undefined) ?? (result.code === 0 ? "completed" : "failed")
    task.finishedAt = Date.now()
    task.updatedAt = Date.now()
    this.removeFromIndex(task)
    this.addToFinishedIndex(task)
    this.lockManager.releaseForTask(taskId)
    this.clearTaskLocks(taskId)
    if (result.stdout) this.outputStore.appendStdout(taskId, result.stdout)
    if (result.stderr) this.outputStore.appendStderr(taskId, result.stderr)
    const output = this.outputStore.get(taskId)
    if (output) {
      task.stdoutTail = output.stdoutTail.toString("utf8")
      task.stderrTail = output.stderrTail.toString("utf8")
      task.stdoutBytes = output.stdoutBytes
      task.stderrBytes = output.stderrBytes
    }
    this.persistTerminal(task)
    this.eventLog.log("task_finished_external", {
      taskId: task.id,
      hostId: task.hostId,
      agentId: task.agentId,
      data: { code: result.code, signal: result.signal ?? null },
    })
    this.resolveWaiters(taskId, task)
    this.pumpQueue(task.hostId)
    this.cleanupOutputsThrottled()
    this.evictOldTasks()
    this.invokeHook("onTaskFinished", task)
  }

  appendExternalOutput(taskId: string, stdout: string, stderr: string): void {
    const task = this.tasks.get(taskId)
    if (!task || task.status !== "running") return
    if (stdout) this.outputStore.appendStdout(taskId, stdout)
    if (stderr) this.outputStore.appendStderr(taskId, stderr)
    const output = this.outputStore.get(taskId)
    if (output) {
      task.stdoutTail = output.stdoutTail.toString("utf8")
      task.stderrTail = output.stderrTail.toString("utf8")
      task.stdoutBytes = output.stdoutBytes
      task.stderrBytes = output.stderrBytes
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

  schedule(req: ScheduleRequest): ScheduleDecision {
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

    const task = this.createTask(req, effectiveCwd, classification)
    task.requestIdentity = identity
    this.tasks.set(task.id, task)
    this.outputStore.create(task.id)
    this.eventLog.log("task_created", { taskId: task.id, hostId: task.hostId, agentId: task.agentId, data: { command: task.command } })
    this.invokeHook("onTaskCreated", task)

    if (req.scheduler === "bypass") {
      const started = this.startTask(task)
      if (started) {
        return {
          action: "run_now",
          taskId: task.id,
          effectiveCwd,
          classification,
          reason: "scheduler=bypass, skipped queue but task is still registered.",
        }
      }
      if (task.status === "failed") {
        return {
          action: "rejected",
          taskId: task.id,
          effectiveCwd,
          classification,
          status: task.submissionUncertain ? "unknown" : task.status,
          reason: task.decisionReason ?? "Failed to persist task state before dispatch.",
        }
      }
      // Lock acquisition failed (another task holds the lock). Task was
      // re-enqueued by startTask; report queued status to caller.
      return {
        action: "queued",
        taskId: task.id,
        effectiveCwd,
        classification,
        reason: "bypass requested but lock unavailable; task queued.",
      }
    }

    const blockers = this.findBlockers(task)
    if (blockers.length === 0) {
      const started = this.startTask(task)
      if (started) {
        return {
          action: "run_now",
          taskId: task.id,
          effectiveCwd,
          classification,
          reason: "No conflicting tasks on this host; started execution.",
        }
      }
      if (task.status === "failed") {
        return {
          action: "rejected",
          taskId: task.id,
          effectiveCwd,
          classification,
          status: task.submissionUncertain ? "unknown" : task.status,
          reason: task.decisionReason ?? "Failed to persist task state before dispatch.",
        }
      }
      // Re-enqueued by startTask (lock race). Report queued status.
      return {
        action: "queued",
        taskId: task.id,
        effectiveCwd,
        classification,
        reason: "Lock unavailable after blocker check; task queued for retry.",
      }
    }

    const ifBusy = req.ifBusy ?? this.defaultIfBusy(classification)

    const hasExclusiveBlocker = blockers.some(b => b.classification?.cost === "exclusive")
    const effectiveIfBusy = (ifBusy === "run_anyway" && hasExclusiveBlocker) ? "queue" : ifBusy

    if (effectiveIfBusy === "run_anyway") {
      const started = this.startTask(task)
      if (started) {
        return {
          action: "run_now",
          taskId: task.id,
          effectiveCwd,
          classification,
          blockers,
          reason: "if_busy=run_anyway, executing despite conflicts.",
        }
      }
      if (task.status === "failed") {
        return {
          action: "rejected",
          taskId: task.id,
          effectiveCwd,
          classification,
          blockers,
          status: task.submissionUncertain ? "unknown" : task.status,
          reason: task.decisionReason ?? "Failed to persist task state before dispatch.",
        }
      }
      return {
        action: "queued",
        taskId: task.id,
        effectiveCwd,
        classification,
        blockers,
        reason: "run_anyway requested but lock unavailable; task queued.",
      }
    }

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
      reason: "Host has conflicting tasks; command queued.",
      recommendedNextStep: "Do unrelated read-only work; call ssh_wait_task or ssh_queue_status later.",
    }
  }

  queueStatus(hostId?: string, limit = 20, agentId?: string): QueueStatus & { locks?: SchedulerLock[]; events?: SchedulerEvent[] } {
    const running = this.getRunningTasks(hostId).slice(0, limit).map(toSummary)
    const queued = this.getQueuedTasks(hostId).slice(0, limit).map(toSummary)
    const recent = this.getFinishedTasks(hostId, limit)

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
    const output = this.outputStore.getOutput(taskId, mode)
    if (output.outputIncomplete) return output
    const task = this.getTask(taskId)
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
    if (!task) return false
    if (task.status !== "running" && task.status !== "queued") return false

    const hostId = task.hostId

    if (task.status === "queued") {
      const persisted = this.cancelQueuedTask(task, "Cancelled by cancel request.")
      this.eventLog.log("task_cancelled", { taskId, hostId, agentId: task.agentId })
      if (pump) this.pumpQueue(hostId)
      return persisted
    }

    // Mark cancelled before stopping the channel: its synchronous close
    // callback must not replace the accepted cancellation with an exit code.
    const updatedAt = task.updatedAt
    const decisionReason = task.decisionReason
    this.removeFromIndex(task)
    task.status = "cancelled"
    task.finishedAt = task.updatedAt = Date.now()
    task.decisionReason = "Cancelled by cancel request."

    const controller = this.foregroundTaskControllers.get(taskId) ?? this.backgroundTaskControllers.get(taskId)
    if (controller) {
      this.foregroundTaskControllers.delete(taskId)
      this.backgroundTaskControllers.delete(taskId)
      try { controller.stop() } catch { /* best-effort */ }
    } else {
      const runner = this.taskRunners.get(taskId) ?? this.runner
      if (!runner.cancel?.(task)) {
        task.status = "running"
        task.updatedAt = updatedAt
        task.finishedAt = undefined
        task.decisionReason = decisionReason
        this.addToIndex(task)
        return false
      }
    }

    this.addToFinishedIndex(task)
    this.taskRunners.delete(taskId)
    this.streamedOutputTasks.delete(taskId)
    this.lockManager.releaseForTask(taskId)
    this.clearTaskLocks(taskId)
    const persisted = this.persistTerminal(task)
    this.eventLog.log("task_cancelled", { taskId, hostId, agentId: task.agentId })

    this.resolveWaiters(taskId, task)

    if (pump) this.pumpQueue(hostId)
    this.invokeHook("onTaskFinished", task)

    return persisted
  }

  private cancelQueuedTask(task: ScheduledTask, reason: string): boolean {
    this.removeFromIndex(task)
    task.status = "cancelled"
    task.finishedAt = task.updatedAt = Date.now()
    task.queuePosition = undefined
    task.decisionReason = reason
    this.addToFinishedIndex(task)
    this.taskRunners.delete(task.id)
    const persisted = this.persistTerminal(task)
    this.resolveWaiters(task.id, task)
    this.invokeHook("onTaskFinished", task)
    return persisted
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
    const protectedTaskIds: string[] = []
    for (const [, ids] of this.runningByHost) {
      for (const id of ids) protectedTaskIds.push(id)
    }
    for (const [, ids] of this.queuedByHost) {
      for (const id of ids) protectedTaskIds.push(id)
    }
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
    return all.filter((t) => t.hostId === hostname)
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
    const result = this.lockManager.release(lockId)
    if (result) {
      this.eventLog.log("lock_released", { data: { lockId } })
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
    // The queue -> running transition must be durable before the runner is
    // invoked. Otherwise a crash/pre-flush snapshot would still say queued
    // and recovery would dispatch the same task a second time.
    try {
      this.persistence.saveTaskSync(task)
    } catch (err) {
      this.handleStartPersistenceFailure(task, err)
      return false
    }
    this.addToIndex(task)
    this.eventLog.log("task_started", { taskId: task.id, hostId: task.hostId, agentId: task.agentId })
    this.invokeHook("onTaskStarted", task)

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
        if (task.status === "running" && controller && typeof controller.stop === "function") {
          this.backgroundTaskControllers.set(task.id, controller)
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
          this.foregroundTaskControllers.set(task.id, { stop: stopFn })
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
    return true
  }

  /**
   * A task whose running state could not be persisted must never reach the
   * runner. Release its locks, wake waiters, mark it failed, remove any
   * resumable queued snapshot from disk, and pump queued work.
   */
  private handleStartPersistenceFailure(task: ScheduledTask, err: unknown): void {
    const now = Date.now()
    const message = err instanceof Error ? err.message : String(err)
    task.status = "failed"
    task.exitCode = 1
    task.signal = null
    task.finishedAt = now
    task.updatedAt = now
    if (!task.durableQueue) task.submissionRejected = true
    if (err instanceof TaskCommitUncertainError) task.submissionUncertain = true
    task.decisionReason = `Failed to persist running state before dispatch: ${message}`
    this.addToFinishedIndex(task)
    this.streamedOutputTasks.delete(task.id)
    this.lockManager.releaseForTask(task.id)
    this.clearTaskLocks(task.id)
    this.taskRunners.delete(task.id)
    if (!this.persistTerminal(task)) {
      try { this.persistence.deleteTask(task.id) } catch { /* best-effort */ }
    }
    try {
      this.eventLog.log("task_failed", {
        taskId: task.id,
        hostId: task.hostId,
        agentId: task.agentId,
        data: { exitCode: 1, reason: task.decisionReason },
      })
    } catch { /* non-fatal */ }
    this.resolveWaiters(task.id, task)
    this.cleanupOutputsThrottled()
    this.evictOldTasks()
    this.invokeHook("onTaskFinished", task)
  }

  private persistTerminal(task: ScheduledTask): boolean {
    try {
      this.persistence.discardPendingTask(task.id)
      this.outputStore.flush(task.id)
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
    if (!task) return
    if (task.status !== "running") return

    this.taskRunners.delete(taskId)
    this.removeFromIndex(task)
    task.status = status
    task.exitCode = exitCode
    task.signal = signal ?? null
    task.finishedAt = Date.now()
    task.updatedAt = Date.now()
    this.addToFinishedIndex(task)

    const alreadyStreamed = this.streamedOutputTasks.get(taskId)
    this.streamedOutputTasks.delete(taskId)

    try {
      if (stdout && !alreadyStreamed?.stdout) {
        this.outputStore.appendStdout(taskId, stdout)
      }
      if (stderr && !alreadyStreamed?.stderr) {
        this.outputStore.appendStderr(taskId, stderr)
      }
      const output = this.outputStore.get(taskId)
      if (output) {
        task.stdoutTail = output.stdoutTail.toString("utf8")
        task.stdoutBytes = output.stdoutBytes
        task.stderrTail = output.stderrTail.toString("utf8")
        task.stderrBytes = output.stderrBytes
      }
    } catch (_err) {
      // Ignore output store errors - task state transitions are more important.
      // The output will be unavailable for this task, but the task itself completes.
    }

    this.lockManager.releaseForTask(taskId)
    this.clearTaskLocks(taskId)

    this.persistTerminal(task)
    try {
      const eventType = status === "completed" ? "task_completed" : status === "failed" ? "task_failed" : status === "cancelled" ? "task_cancelled" : "task_timed_out"
      this.eventLog.log(eventType, { taskId: task.id, hostId: task.hostId, agentId: task.agentId, data: { exitCode } })
    } catch (_err) {
      // Event log failure is non-fatal.
    }

    this.resolveWaiters(taskId, task)

    this.pumpQueue(task.hostId)
    this.cleanupOutputsThrottled()
    this.evictOldTasks()
    this.invokeHook("onTaskFinished", task)
  }

  private syncTaskOutputSnapshot(taskId: string): void {
    const task = this.tasks.get(taskId)
    if (!task) return
    const output = this.outputStore.get(taskId)
    if (!output) return
    task.stdoutTail = output.stdoutTail.toString("utf8")
    task.stdoutBytes = output.stdoutBytes
    task.stderrTail = output.stderrTail.toString("utf8")
    task.stderrBytes = output.stderrBytes
    task.updatedAt = Date.now()
  }

  private findBlockers(task: ScheduledTask): ScheduledTaskSummary[] {
    const runningIds = this.runningByHost.get(task.hostId)
    if (!runningIds || runningIds.size === 0) return []

    const nonBypass: ScheduledTask[] = []
    for (const id of runningIds) {
      const t = this.tasks.get(id)
      if (!t || t.status !== "running") continue
      if (t.scheduler !== "bypass") nonBypass.push(t)
    }

    if (task.classification.cost === "exclusive" || task.classification.cost === "large") {
      if (task.effectiveCwd) {
        const workdirConflicts = this.lockManager.getConflictingLocks("workdir", task.effectiveCwd, task.hostId)
        if (workdirConflicts.length > 0) {
          const blockingTaskIds = workdirConflicts.map(l => l.ownerTaskId).filter(Boolean) as string[]
          return blockingTaskIds
            .map(id => this.tasks.get(id))
            .filter((t): t is ScheduledTask => t !== undefined)
            .map(toSummary)
        }
      }
    }

    switch (task.classification.cost) {
      case "tiny":
        return nonBypass.filter(t => t.classification.cost === "exclusive").map(toSummary)
      case "small":
      case "medium":
        return nonBypass.length >= this.maxTotalRunning ? nonBypass.map(toSummary) : []
      case "large":
        return nonBypass.filter(t => t.classification.cost === "large" || t.classification.cost === "exclusive").map(toSummary)
      case "exclusive":
        return nonBypass.map(toSummary)
    }
  }

  private rejectUnacceptedTask(task: ScheduledTask, reason: string): void {
    this.removeFromIndex(task)
    task.status = "failed"
    task.exitCode = 1
    task.finishedAt = task.updatedAt = Date.now()
    task.decisionReason = reason
    task.submissionRejected = true
    this.taskRunners.delete(task.id)
    this.addToFinishedIndex(task)
    this.resolveWaiters(task.id, task)
    this.invokeHook("onTaskFinished", task)
  }

  private enqueue(task: ScheduledTask): boolean {
    const queuedCount = this.queuedByHost.get(task.hostId)?.size ?? 0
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
    // The non-bypass running snapshot is O(r), so recomputing it per task
    // would turn the queue drain into O(queued × running) — the very
    // thing this refactor is meant to avoid. We recompute the snapshot
    // and the per-cost counters only when a task actually starts, since
    // `startTask` is the only event in the loop body that can grow the
    // running set. Each pass of the loop consumes a known prefix of
    // the queue, and tasks that would no longer fit are skipped on
    // the next pumpQueue invocation (which is cheap — typically
    // immediately, via `finishTask`).
    if (this.pumpingHosts.has(hostId)) return
    this.pumpingHosts.add(hostId)
    try {
    while (true) {
      const nonBypass = this.getNonBypassRunningTasks(hostId)
      const queued = this.getQueuedTasks(hostId)
      if (queued.length === 0) break

      const nonBypassCount = nonBypass.length
      const largeOrExclusiveCount = nonBypass.reduce(
        (n, t) => (t.classification.cost === "large" || t.classification.cost === "exclusive" ? n + 1 : n),
        0,
      )
      const exclusiveCount = nonBypass.reduce(
        (n, t) => (t.classification.cost === "exclusive" ? n + 1 : n),
        0,
      )

      let startedAny = false
      for (const task of queued) {
        if (this.findBlockersWithPrecomputed(task, nonBypass, nonBypassCount, largeOrExclusiveCount, exclusiveCount).length === 0) {
          // startTask returns false if the lock couldn't be acquired (task
          // was re-enqueued). In that case we skip cleanup and let the loop
          // try the next queued task instead.
          const started = this.startTask(task)
          if (started) {
            this.eventLog.log("task_dequeued", { taskId: task.id, hostId: task.hostId, agentId: task.agentId })
          }
          if (task.status !== "queued") {
            startedAny = true
            break // Recompute after every transition, including failed dispatch.
          }
        }
      }
      if (!startedAny) break
    }
    } finally {
      this.pumpingHosts.delete(hostId)
    }
    this.recomputeQueuePositions(hostId)
  }

  /**
   * Snapshot the non-bypass running tasks for a host. Cheap O(r) walk that
   * callers can pass into `findBlockersWithPrecomputed` to amortize across
   * the queue drain.
   */
  private getNonBypassRunningTasks(hostId: string): ScheduledTask[] {
    const runningIds = this.runningByHost.get(hostId)
    if (!runningIds || runningIds.size === 0) return []
    const out: ScheduledTask[] = []
    for (const id of runningIds) {
      const t = this.tasks.get(id)
      if (!t || t.status !== "running") continue
      if (t.scheduler !== "bypass") out.push(t)
    }
    return out
  }

  /**
   * Same blocker check as `findBlockers`, but reuses pre-computed running
   * sets and per-cost counters. Also folds the lock-conflict check (large
   * / exclusive only) inline so the per-task fast path stays O(1) given
   * the precomputed counts.
   */
  private findBlockersWithPrecomputed(
    task: ScheduledTask,
    nonBypass: ScheduledTask[],
    nonBypassCount: number,
    largeOrExclusiveCount: number,
    exclusiveCount: number,
  ): ScheduledTaskSummary[] {
    // Lock conflict check FIRST — bypass/external tasks hold locks but are NOT
    // counted in nonBypass. Without this, `nonBypassCount === 0` would let a
    // queued task start while a bypass/external task holds a conflicting lock.
    if (task.classification.cost === "exclusive" || task.classification.cost === "large") {
      if (task.effectiveCwd) {
        const workdirConflicts = this.lockManager.getConflictingLocks("workdir", task.effectiveCwd, task.hostId)
        if (workdirConflicts.length > 0) {
          const blockingTaskIds = workdirConflicts.map((l) => l.ownerTaskId).filter(Boolean) as string[]
          const blockingSummaries: ScheduledTaskSummary[] = []
          for (const id of blockingTaskIds) {
            const t = this.tasks.get(id)
            if (t) blockingSummaries.push(toSummary(t))
          }
          if (blockingSummaries.length > 0) return blockingSummaries
        }
      }
    }

    if (nonBypassCount === 0) return []

    switch (task.classification.cost) {
      case "tiny":
        return exclusiveCount > 0
          ? nonBypass.filter((t) => t.classification.cost === "exclusive").map(toSummary)
          : []
      case "small":
      case "medium":
        return nonBypassCount >= this.maxTotalRunning ? nonBypass.map(toSummary) : []
      case "large":
        return largeOrExclusiveCount > 0
          ? nonBypass.filter((t) => t.classification.cost === "large" || t.classification.cost === "exclusive").map(toSummary)
          : []
      case "exclusive":
        return nonBypass.map(toSummary)
    }
    return []
  }

  private getRunningTasks(hostId?: string): ScheduledTask[] {
    if (hostId) {
      const ids = this.runningByHost.get(hostId)
      if (!ids) return []
      const tasks: ScheduledTask[] = []
      for (const id of ids) {
        const t = this.tasks.get(id)
        if (t && t.status === "running") tasks.push(t)
      }
      return tasks
    }
    const tasks: ScheduledTask[] = []
    for (const [, ids] of this.runningByHost) {
      for (const id of ids) {
        const t = this.tasks.get(id)
        if (t && t.status === "running") tasks.push(t)
      }
    }
    return tasks
  }

  private getQueuedTasks(hostId?: string): ScheduledTask[] {
    if (hostId) {
      const ids = this.queuedByHost.get(hostId)
      if (!ids) return []
      const tasks: ScheduledTask[] = []
      for (const id of ids) {
        const t = this.tasks.get(id)
        if (t && t.status === "queued") tasks.push(t)
      }
      return tasks.sort((a, b) => (a.queuedAt ?? 0) - (b.queuedAt ?? 0))
    }
    const tasks: ScheduledTask[] = []
    for (const [, ids] of this.queuedByHost) {
      for (const id of ids) {
        const t = this.tasks.get(id)
        if (t && t.status === "queued") tasks.push(t)
      }
    }
    return tasks.sort((a, b) => (a.queuedAt ?? 0) - (b.queuedAt ?? 0))
  }

  private getFinishedTasks(hostId?: string, limit = 20): ScheduledTaskSummary[] {
    // Walk `finishedByTime` from newest to oldest and stop as soon as we
    // collected `limit` matches. The array is already kept in ascending
    // `finishedAt` order by `addToFinishedIndex`, so a reverse scan gives
    // newest-first without a sort, and we never need to walk the full
    // `tasks` Map.
    const FINISHED_STATUSES = new Set<string>(["completed", "failed", "cancelled", "timeout", "stale"])
    const out: ScheduledTaskSummary[] = []
    for (let i = this.finishedByTime.length - 1; i >= 0 && out.length < limit; i--) {
      const t = this.finishedByTime[i]
      if (hostId && t.hostId !== hostId) continue
      if (!FINISHED_STATUSES.has(t.status)) continue
      out.push(toSummary(t))
    }
    return out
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
    if (task.status === "running") {
      let set = this.runningByHost.get(task.hostId)
      if (!set) { set = new Set(); this.runningByHost.set(task.hostId, set) }
      set.add(task.id)
    } else if (task.status === "queued") {
      let set = this.queuedByHost.get(task.hostId)
      if (!set) { set = new Set(); this.queuedByHost.set(task.hostId, set) }
      set.add(task.id)
    }
  }

  private removeFromIndex(task: ScheduledTask): void {
    if (task.status === "running") {
      const set = this.runningByHost.get(task.hostId)
      if (set) {
        set.delete(task.id)
        if (set.size === 0) this.runningByHost.delete(task.hostId)
      }
    } else if (task.status === "queued") {
      const set = this.queuedByHost.get(task.hostId)
      if (set) {
        set.delete(task.id)
        if (set.size === 0) this.queuedByHost.delete(task.hostId)
      }
    }
  }

  /**
   * Insert `task` into `finishedByTime` keeping the array sorted by
   * `finishedAt` ascending. We use a binary search to find the insertion
   * point in O(log n), then `splice` to insert in O(n) — total O(n) per
   * finish, but eviction becomes O(k) where k is the number of expired
   * tasks, not O(total tasks).
   */
  private addToFinishedIndex(task: ScheduledTask): void {
    const ts = task.finishedAt ?? task.updatedAt ?? Date.now()
    let lo = 0
    let hi = this.finishedByTime.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      const midTs = this.finishedByTime[mid].finishedAt ?? this.finishedByTime[mid].updatedAt ?? 0
      if (midTs <= ts) lo = mid + 1
      else hi = mid
    }
    this.finishedByTime.splice(lo, 0, task)
  }

  private removeFromFinishedIndex(task: ScheduledTask): void {
    // Binary search by finishedAt (the same key used for the sort order
    // in addToFinishedIndex). We do NOT rely on the timestamp being unique —
    // duplicates are resolved with a linear scan over the equal-key range.
    const targetTs = task.finishedAt ?? task.updatedAt ?? 0
    let lo = 0
    let hi = this.finishedByTime.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      const midTs = this.finishedByTime[mid].finishedAt ?? this.finishedByTime[mid].updatedAt ?? 0
      if (midTs < targetTs) lo = mid + 1
      else hi = mid
    }
    // Linear scan over the equal-key range to find the exact task object.
    // The range is bounded by FINISHED_TASK_TTL_MS clustering, so this is
    // typically O(1) — only O(n) in adversarial cases.
    for (let i = lo; i < this.finishedByTime.length; i++) {
      const candidate = this.finishedByTime[i]
      const candidateTs = candidate.finishedAt ?? candidate.updatedAt ?? 0
      if (candidateTs > targetTs) break
      if (candidate === task) {
        this.finishedByTime.splice(i, 1)
        return
      }
    }
  }

  private evictOldTasks(): void {
    const now = Date.now()
    if (now - this.lastEvictAt < 60_000) return
    this.lastEvictAt = now

    // Walk the head of the sorted index — no need to scan the full Map.
    // Skip tasks that are still running/queued (defensive: the index should
    // only contain finished tasks, but be safe).
    let evicted = 0
    while (evicted < EVICT_BATCH_SIZE && this.finishedByTime.length > 0) {
      const head = this.finishedByTime[0]
      const finishedAt = head.finishedAt ?? head.updatedAt ?? 0
      if (now - finishedAt <= FINISHED_TASK_TTL_MS) break
      this.finishedByTime.shift()
      // Only drop from the main map if no one is still referencing it via
      // a long-lived waiter or queue-status snapshot. In practice the
      // `waitTask` API returns a snapshot of the task; subsequent reads
      // (queueStatus, getTask) will return undefined and callers handle it.
      this.tasks.delete(head.id)
      this.streamedOutputTasks.delete(head.id)
      // Delete the on-disk task file and output files so they don't
      // accumulate forever. Previously evictOldTasks only cleared the
      // in-memory Map, leaving tasks/<id>.json and stdout/stderr files
      // on disk indefinitely.
      try { this.persistence.deleteTask(head.id) } catch { /* best-effort */ }
      try { this.outputStore.remove(head.id) } catch { /* best-effort */ }
      evicted++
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
