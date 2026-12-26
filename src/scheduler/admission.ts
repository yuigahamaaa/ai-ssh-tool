import type { ScheduledTask } from "./types.js"
import type { LockManager } from "./lock-manager.js"

function isLarge(task: ScheduledTask): boolean {
  return task.classification.cost === "large" || task.classification.cost === "exclusive"
}

/** Shared admission policy for immediate, queued, and already-owned runners. */
export function checkAdmission(
  task: ScheduledTask,
  running: readonly ScheduledTask[],
  limits: { total: number; large: number },
  locks: LockManager,
) {
  if (running.length >= limits.total) {
    return { reason: "Host execution capacity is full.", taskIds: running.map(t => t.id) }
  }
  const exclusive = task.classification.cost === "exclusive"
  const incompatible = exclusive ? running : running.filter(t => t.classification.cost === "exclusive")
  if (incompatible.length) {
    return { reason: "Host has an exclusive task conflict.", taskIds: incompatible.map(t => t.id) }
  }
  if (isLarge(task)) {
    const large = running.filter(isLarge)
    if (large.length >= limits.large) {
      return { reason: "Host large-task capacity is full.", taskIds: large.map(t => t.id) }
    }
  }
  const workdir = task.classification.mutates || isLarge(task) ? task.effectiveCwd : undefined
  const conflicts = exclusive
    ? locks.getConflictingLocks("host", task.hostId, task.hostId)
    : locks.getConflictingLocks("workdir", workdir ?? "", task.hostId)
      .filter(lock => lock.scope === "host" || Boolean(workdir))
  if (conflicts.length) {
    return { reason: "Host or workdir lock is unavailable.", taskIds: [...new Set(conflicts.flatMap(lock => lock.ownerTaskId ? [lock.ownerTaskId] : []))] }
  }
  return undefined
}
