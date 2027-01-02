import type { IPCResponse } from "../ipc-protocol.js"
import { printErrorAndLogPath } from "../logger.js"

/**
 * Synchronous CLI mode is only successful when the scheduled task actually
 * completed with an explicit successful exit code. Rejected, confirmation,
 * queued/incomplete, cancelled and missing-code outcomes are non-success.
 */
export function scheduleDecisionExitCode(decision: any): number {
  if (!decision || decision.action !== "run_now" || !decision.result) return 1
  const result = decision.result
  if (result.status && result.status !== "completed") {
    if (typeof result.code === "number" && result.code !== 0) return result.code
    if (result.status === "cancelled") return 130
    if (result.status === "timeout") return 124
    return 1
  }
  if (typeof result.code !== "number") return 1
  if (!result.status && decision.status !== "completed" && result.code === 0) return 1
  return result.code
}

export function printScheduledResponse(response: IPCResponse, submit: boolean, taskId?: string): void {
  if (!response.ok) {
    if (taskId) console.error(JSON.stringify({ taskId, status: "rejected", error: response.error }))
    else printErrorAndLogPath(response.error)
    process.exitCode = 1
    return
  }

  const decision = response.data as any
  const result = decision.result
  const coordination = decision.coordination ?? result?.coordination
  if (!submit && decision.action === "run_now" && result) {
    if (result.stdout) process.stdout.write(result.stdout)
    if (result.stderr) process.stderr.write(result.stderr)
    if (coordination?.warning) {
      console.error(`[ssh-exec] coordination: ${coordination.warning}`)
    }
    if (result.outputIncomplete || result.outputMissing) {
      console.error(JSON.stringify({ taskId: decision.taskId, outputIncomplete: result.outputIncomplete }))
      if (result.outputMissing) {
        console.error(JSON.stringify({ taskId: decision.taskId, outputMissing: result.outputMissing }))
      }
    } else if (result.truncated) {
      console.error(`\n[ssh-exec] output truncated; full output files:`)
      console.error(`[ssh-exec] stdout: ${result.stdoutPath}`)
      console.error(`[ssh-exec] stderr: ${result.stderrPath}`)
    }
    if (decision.persistenceError || ["cancelled", "timeout", "stale"].includes(result.status)) {
      console.error(JSON.stringify({
        taskId: decision.taskId,
        status: result.status,
        persistenceError: decision.persistenceError,
      }))
    }
  } else {
    console.log(JSON.stringify(decision, null, 2))
  }
  process.exitCode = submit
    ? (decision.taskId && (decision.action === "queued" || decision.action === "run_now") ? 0 : 1)
    : scheduleDecisionExitCode(decision)
}

export function printScheduleError(err: Error & { taskId?: string }): void {
  if (err.taskId) {
    console.error(JSON.stringify({ taskId: err.taskId, status: "unknown", error: err.message }))
  } else {
    printErrorAndLogPath(err.message)
  }
}
