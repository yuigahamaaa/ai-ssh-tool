import type { ScheduledTask } from "./types.js"

const FINISHED_STATUSES = new Set<string>(["completed", "failed", "cancelled", "timeout", "stale"])

export interface FinishedTaskQuery {
  hostId?: string
  hostname?: string
  limit?: number
}

export interface FinishedIndexEntry {
  id: string
  finishedAt: number
}

export interface TaskIndexOptions {
  /** Resolve task state from the scheduler's single tasks map. The index
   *  stores only ids/order metadata and never owns mutable task state. */
  lookup: (taskId: string) => ScheduledTask | undefined
}

/**
 * In-memory scheduler indexes: per-host active membership (running/queued)
 * and the finished-by-time ordering. The scheduler's `tasks` Map remains the
 * single source of truth for task objects and status.
 */
export class TaskIndex {
  private readonly runningByHost = new Map<string, Set<string>>()
  private readonly queuedByHost = new Map<string, Set<string>>()
  private readonly finishedByTime: FinishedIndexEntry[] = []
  private readonly finishedTimestamps = new Map<string, number>()

  constructor(private readonly options: TaskIndexOptions) {}

  // --- Active (running/queued) index ---------------------------------------

  addActiveTask(task: ScheduledTask): void {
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

  removeActiveTask(task: ScheduledTask): void {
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

  getRunningTasks(hostId?: string): ScheduledTask[] {
    if (hostId) {
      const ids = this.runningByHost.get(hostId)
      if (!ids) return []
      const tasks: ScheduledTask[] = []
      for (const id of ids) {
        const task = this.options.lookup(id)
        if (task && task.status === "running") tasks.push(task)
      }
      return tasks
    }
    const tasks: ScheduledTask[] = []
    for (const ids of this.runningByHost.values()) {
      for (const id of ids) {
        const task = this.options.lookup(id)
        if (task && task.status === "running") tasks.push(task)
      }
    }
    return tasks
  }

  getQueuedTasks(hostId?: string): ScheduledTask[] {
    const collect = (ids: Set<string>): ScheduledTask[] => {
      const tasks: ScheduledTask[] = []
      for (const id of ids) {
        const task = this.options.lookup(id)
        if (task && task.status === "queued") tasks.push(task)
      }
      // Stable sort preserves Set insertion order for equal queuedAt ties.
      return tasks.sort((a, b) => (a.queuedAt ?? 0) - (b.queuedAt ?? 0))
    }
    if (hostId) {
      const ids = this.queuedByHost.get(hostId)
      return ids ? collect(ids) : []
    }
    const tasks: ScheduledTask[] = []
    for (const ids of this.queuedByHost.values()) tasks.push(...collect(ids))
    return tasks.sort((a, b) => (a.queuedAt ?? 0) - (b.queuedAt ?? 0))
  }

  // --- Finished-by-time index ----------------------------------------------

  addFinishedTask(task: ScheduledTask): void {
    // Defensive deduplication: a task id can never occupy the index twice.
    const existingTs = this.finishedTimestamps.get(task.id)
    if (existingTs !== undefined) this.removeFinishedById(task.id, existingTs)
    const ts = task.finishedAt ?? task.updatedAt ?? Date.now()
    let lo = 0
    let hi = this.finishedByTime.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (this.finishedByTime[mid].finishedAt <= ts) lo = mid + 1
      else hi = mid
    }
    this.finishedByTime.splice(lo, 0, { id: task.id, finishedAt: ts })
    this.finishedTimestamps.set(task.id, ts)
  }

  removeFinishedTask(task: ScheduledTask): boolean {
    const ts = this.finishedTimestamps.get(task.id) ?? task.finishedAt ?? task.updatedAt ?? 0
    return this.removeFinishedById(task.id, ts)
  }

  private removeFinishedById(taskId: string, ts: number): boolean {
    let lo = 0
    let hi = this.finishedByTime.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (this.finishedByTime[mid].finishedAt < ts) lo = mid + 1
      else hi = mid
    }
    for (let i = lo; i < this.finishedByTime.length; i++) {
      const entry = this.finishedByTime[i]
      if (entry.finishedAt > ts) break
      if (entry.id === taskId) {
        this.finishedByTime.splice(i, 1)
        this.finishedTimestamps.delete(taskId)
        return true
      }
    }
    // Fallback for a stale supplied timestamp: remove by id anywhere in the
    // index while keeping ordering intact.
    for (let i = 0; i < this.finishedByTime.length; i++) {
      if (this.finishedByTime[i].id === taskId) {
        this.finishedByTime.splice(i, 1)
        this.finishedTimestamps.delete(taskId)
        return true
      }
    }
    return false
  }

  getFinishedTasks(query: FinishedTaskQuery = {}): ScheduledTask[] {
    const limit = query.limit ?? 20
    const out: ScheduledTask[] = []
    for (let i = this.finishedByTime.length - 1; i >= 0 && out.length < limit; i--) {
      const entry = this.finishedByTime[i]
      const task = this.options.lookup(entry.id)
      if (!task) continue
      if (query.hostId && task.hostId !== query.hostId) continue
      if (query.hostname && task.hostname !== query.hostname) continue
      if (!FINISHED_STATUSES.has(task.status)) continue
      out.push(task)
    }
    return out
  }

  /**
   * Remove up to `batchSize` finished entries from the oldest end whose
   * finishedAt is strictly older than now - ttlMs. Returns resolved tasks
   * that were removed from the index.
   */
  evictExpiredFinished(now: number, ttlMs: number, batchSize: number): ScheduledTask[] {
    const cutoff = now - ttlMs
    const evicted: ScheduledTask[] = []
    while (evicted.length < batchSize && this.finishedByTime.length > 0) {
      const head = this.finishedByTime[0]
      // Match the original strict expiry check: now - finishedAt > ttlMs.
      if (head.finishedAt >= cutoff) break
      this.finishedByTime.shift()
      this.finishedTimestamps.delete(head.id)
      const task = this.options.lookup(head.id)
      if (task) evicted.push(task)
    }
    return evicted
  }

  // --- Introspection for tests/diagnostics --------------------------------

  getRunningIds(hostId?: string): string[] {
    if (hostId) return Array.from(this.runningByHost.get(hostId) ?? [])
    return Array.from(this.runningByHost.values()).flatMap(set => Array.from(set))
  }

  getQueuedIds(hostId?: string): string[] {
    if (hostId) return Array.from(this.queuedByHost.get(hostId) ?? [])
    return Array.from(this.queuedByHost.values()).flatMap(set => Array.from(set))
  }

  getFinishedEntries(): FinishedIndexEntry[] {
    return this.finishedByTime.map(entry => ({ ...entry }))
  }

  hasActiveTask(taskId: string): boolean {
    for (const set of this.runningByHost.values()) if (set.has(taskId)) return true
    for (const set of this.queuedByHost.values()) if (set.has(taskId)) return true
    return false
  }
}
