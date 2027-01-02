import { randomUUID } from "node:crypto"
import { renameSync, rmSync } from "node:fs"
import { rm } from "node:fs/promises"
import { dirname, join, posix as pathPosix } from "node:path"
import type { OverwriteStrategy } from "./file-transfer.js"
import { log } from "./logger.js"
import { performance } from "node:perf_hooks"

export class TransferDeadline {
  private readonly end: number

  constructor(timeout: number) {
    this.end = performance.now() + Math.max(0, timeout)
  }

  /**
   * Exact monotonic remaining milliseconds. No rounding: callers that use the
   * total deadline to bound another phase must be able to attribute a phase
   * timeout to the total budget even when only a sub-millisecond fragment is
   * left.
   */
  remaining(stage: string): number {
    const remaining = this.end - performance.now()
    if (remaining <= 0) throw new Error(`${stage} timed out (transfer deadline exhausted)`)
    return remaining
  }

  remainingExact(stage: string): number {
    return this.remaining(stage)
  }

  isExpired(): boolean {
    return this.end - performance.now() <= 0
  }

  remainingMilliseconds(): number {
    return this.end - performance.now()
  }

  async run<T>(stage: string, start: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const budget = this.remaining(stage)
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const error = new Error(`${stage} timed out (transfer deadline exhausted)`)
            reject(error)
            controller.abort(error)
          }, budget)
        }),
        start(controller.signal),
      ])
    } finally {
      clearTimeout(timer)
    }
  }
}

export class TransferOutcomeUnknownError extends Error {
  constructor(detail: string, cause: unknown) {
    super(`Transfer outcome unknown: ${detail}. Check the listed paths before retrying. ${(cause as Error).message}`, { cause })
  }
}

export type PathState = { type: "file" | "directory" | "symlink" | "other"; version: string }

export type Target = {
  path: string
  strategy: OverwriteStrategy
  prior?: PathState
  skip?: boolean
  renamed?: boolean
  backupPath?: string
}

async function availablePath(path: string, inspect: (path: string) => Promise<PathState | undefined>, first?: string): Promise<string> {
  if (first && !await inspect(first)) return first
  for (let counter = 1; ; counter++) {
    const candidate = `${path}.${counter}`
    if (!await inspect(candidate)) return candidate
  }
}

/** Plan a destination without mutating it. Publication rechecks the plan after verification. */
export async function checkOverwrite(
  path: string, strategy: OverwriteStrategy, type: "file" | "directory",
  inspect: (path: string) => Promise<PathState | undefined>,
): Promise<Target> {
  const prior = await inspect(path)
  if (!prior) return { path, strategy }
  if (strategy === false || strategy === "skip") return { path, strategy, prior, skip: true }
  if (strategy === "rename") return { path: await availablePath(path, inspect), strategy, renamed: true }
  if (prior.type !== type) throw new Error(`Cannot replace ${prior.type} ${path} with a ${type}`)
  if (strategy === "backup") {
    const backup = `${path}.bak`
    return { path, strategy, prior, backupPath: await availablePath(backup, inspect, backup) }
  }
  return { path, strategy, prior }
}

function assertUnchanged(target: Target, actual?: PathState): void {
  if (target.prior?.version !== actual?.version || target.prior?.type !== actual?.type) {
    throw new Error(`Destination changed during transfer: ${target.path}`)
  }
}

export function stagingPath(target: string, local = false): string {
  // A fixed-length sibling name avoids extending a potentially NAME_MAX-length basename.
  return local ? join(dirname(target), `.ssh-tool-tmp-${randomUUID()}`)
    : pathPosix.join(pathPosix.dirname(target), `.ssh-tool-tmp-${randomUUID()}`)
}

export function confirmedSftpFailure(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code
  // SSH_FX_NO_SUCH_FILE, PERMISSION_DENIED, FAILURE and OP_UNSUPPORTED are server replies.
  // NO_CONNECTION / CONNECTION_LOST and missing replies do not confirm the action failed.
  return code === 2 || code === 3 || code === 4 || code === 8
}

export async function publishRemote(
  stage: string, target: Target, deadline: TransferDeadline,
  inspect: (path: string) => Promise<PathState | undefined>,
  rename: (from: string, to: string, phase: string) => Promise<void>,
  removeRollback: (path: string) => Promise<void>,
): Promise<void> {
  assertUnchanged(target, await inspect(target.path))
  const backup = target.prior ? target.backupPath ?? stagingPath(target.path) : undefined

  const move = async (from: string, to: string, phase: string): Promise<void> => {
    deadline.remaining(phase)
    try {
      // SFTP v3 standard RENAME rejects an existing target. Do not use an overwrite extension here.
      await rename(from, to, phase)
      deadline.remaining(phase)
    } catch (error) {
      if (confirmedSftpFailure(error)) throw error
      throw new TransferOutcomeUnknownError(`${phase} ${from} -> ${to}; destination ${target.path}; stage ${stage}${backup ? `; backup ${backup}` : ""}`, error)
    }
  }

  if (backup) {
    if (await inspect(backup)) throw new Error(`Backup path is already occupied: ${backup}`)
    assertUnchanged(target, await inspect(target.path))
    await move(target.path, backup, "SFTP backup")
  }
  try {
    await move(stage, target.path, "SFTP publish")
  } catch (error) {
    if (error instanceof TransferOutcomeUnknownError || !backup) throw error
    try {
      await move(backup, target.path, "SFTP restore")
    } catch (restoreError) {
      throw new TransferOutcomeUnknownError(`Publication failed; restoration incomplete for ${target.path}; stage ${stage}; original saved at ${backup}`, restoreError)
    }
    throw error
  }
  if (backup && !target.backupPath) await bestEffort(() => removeRollback(backup))
}

export async function publishLocal(stage: string, target: Target, type: "file" | "directory", deadline: TransferDeadline, localState: (path: string) => PathState | undefined): Promise<void> {
  deadline.remaining("Local publish")
  assertUnchanged(target, localState(target.path))
  const backup = target.backupPath ?? (target.prior && type === "directory" ? stagingPath(target.path, true) : undefined)
  if (backup) {
    if (localState(backup)) throw new Error(`Backup path is already occupied: ${backup}`)
    renameSync(target.path, backup)
  }
  try {
    deadline.remaining("Local publish")
    if ((!target.prior || backup) && localState(target.path)) {
      throw new Error(`Destination became occupied: ${target.path}`)
    }
    renameSync(stage, target.path)
  } catch (error) {
    if (backup) {
      try {
        if (localState(target.path)) throw new Error("Destination became occupied")
        renameSync(backup, target.path)
      } catch (restoreError) {
        throw new TransferOutcomeUnknownError(`Publication failed; restoration incomplete for ${target.path}; stage ${stage}; original saved at ${backup}`, restoreError)
      }
    }
    throw error
  }
  if (backup && !target.backupPath) await removeLocalTree(backup, deadline)
}

export async function bestEffort(cleanup: () => Promise<unknown>): Promise<void> {
  try { await cleanup() } catch (error) { log("transfer", `Temporary transfer cleanup failed: ${(error as Error).message}`) }
}

export async function removeLocalTree(path: string, deadline: TransferDeadline): Promise<void> {
  await bestEffort(() => deadline.run(`Local directory cleanup ${path}`, () =>
    rm(path, { force: true, recursive: true })))
}

export function removeLocal(path: string): void {
  try { rmSync(path, { force: true, recursive: true }) } catch (error) {
    log("transfer", `Temporary transfer cleanup failed for ${path}: ${(error as Error).message}`)
  }
}
