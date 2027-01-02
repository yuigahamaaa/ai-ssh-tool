import type { CwdSource, CwdState, QueueStatus, ScheduleDecision, ScheduledTask, ScheduledTaskSummary, TaskOutputResult } from "./scheduler/types.js"

export type McpResponseKind =
  | "schedule_decision"
  | "task_status"
  | "wait_result"
  | "cancel_result"
  | "queue_status"
  | "cleanup_result"
  | "host_load"
  | "cwd_result"
  | "command_result"
  | "dequeue_result"
  | "transfer_result"
  | "file_result"
  | "profile_result"
  | "session_result"
  | "forward_result"
  | "error"

export interface McpEnvelope<T> {
  ok: boolean
  kind: McpResponseKind
  data?: T
  error?: string
  agentGuidance: string[]
}

export type ScheduleDecisionEnvelope = McpEnvelope<ScheduleDecision> & ScheduleDecision

export interface TaskStatusPayload {
  task: ScheduledTask
  output?: TaskOutputResult
}

export interface WaitTaskPayload {
  task: ScheduledTask
  output?: TaskOutputResult
  waitTimedOut: boolean
}

export interface CancelTaskPayload {
  taskId: string
  cancelled: boolean
}

export interface TransferGuidancePayload {
  success: boolean
  outcome?: "unknown"
  path: string
  finalPath?: string
  requestedPath?: string
  sourcePath?: string
  action?: string
  targetType?: string
  size: number
  sourceBytes?: number
  bytesTransferred?: number
  checksum?: {
    algorithm?: string
    source?: string
    destination?: string
  }
  verification?: {
    sizeMatched?: boolean
    checksumMatched?: boolean
  }
  error?: string
}

export interface CwdStateInput {
  effectiveCwd?: string
  virtualCwd?: string
  source?: CwdSource
}

export function makeCwdState(input: CwdStateInput): CwdState {
  return {
    effectiveCwd: input.effectiveCwd ?? null,
    virtualCwd: input.virtualCwd ?? null,
    source: input.source ?? "none",
  }
}

function looksLongRunning(taskLike: { command?: string; classification?: { intent?: string } }): boolean {
  const command = taskLike.command ?? ""
  if (taskLike.classification?.intent === "server") return true
  return /\b(npm|pnpm|yarn|bun)\s+run\s+(dev|start|serve|watch)\b/.test(command)
    || /\b(vite|next\s+dev|webpack-dev-server|nodemon|pm2|forever)\b/.test(command)
    || /\b(tail\s+-f|journalctl\s+-f|docker\s+logs\s+-f)\b/.test(command)
}

export function guidanceForScheduleDecision(decision: ScheduleDecision): string[] {
  const guidance: string[] = []
  const coordination = decision.coordination ?? decision.result?.coordination
  const coordinationConflict = coordination?.state === "needs_confirmation"

  if (coordinationConflict) {
    guidance.push(coordination.summary ?? decision.reason ?? "Coordination conflict requires confirmation.")
    guidance.push("Nothing was executed. Do not rerun it as an ordinary failed command; ask the user, then retry as a new request with force=true only after confirmation.")
  } else if (decision.status === "unknown" || decision.status === "stale") {
    guidance.push("Outcome unknown. Do not rerun. Check this taskId with ssh_exec_status and verify remote state.")
  } else if (decision.action === "queued") {
    guidance.push("Queued. Do not immediately resubmit. Use ssh_wait_task with this taskId.")
  } else if (decision.waitTimedOut) {
    guidance.push("Wait timed out. Do not rerun. Use ssh_exec_status with this taskId.")
    if (looksLongRunning(decision)) {
      guidance.push("This looks like a long-running server/watch/log command. For future runs, start it with ssh_exec_background first, then monitor it with ssh_exec_status.")
    }
  } else if (decision.action === "wait_recommended") {
    guidance.push("A conflicting task is running. Prefer waiting for a blocker or doing unrelated work before retrying.")
  } else if (decision.action === "needs_confirmation") {
    guidance.push("This command is risky. Explain the risk and retry with force=true only if the user intends it.")
  } else if (decision.action === "rejected") {
    guidance.push("The scheduler rejected this command. Read reason/blockers before retrying or changing if_busy/force.")
  }

  const result = decision.result
  if (result?.outputIncomplete) {
    guidance.push("Some output could not be saved. The output files may be incomplete.")
  } else if (result?.truncated) {
    guidance.push("Tail only. Use ssh_exec_status mode=full or read stdoutPath/stderrPath.")
  }

  if (decision.cwdState?.source === "virtual") {
    guidance.push("Command used this AI session's default cwd. If unsure, call ssh_get_cwd or pass cwd explicitly.")
  }
  if (coordination?.coordinationUnavailable && coordination.warning) {
    guidance.push(coordination.warning)
  }

  return guidance
}

export function guidanceForTaskStatus(task: ScheduledTask, output?: TaskOutputResult): string[] {
  const guidance: string[] = []
  const coordinationConflict = task.coordination?.state === "needs_confirmation"

  if (task.status === "queued") {
    guidance.push("Task is still queued. Do not resubmit the command; continue unrelated work or wait for this taskId.")
  } else if (task.status === "running") {
    guidance.push("Task is still running. Do not resubmit the command; call ssh_exec_status or ssh_wait_task later.")
  } else if (task.status === "completed") {
    guidance.push("Task completed.")
  } else if (coordinationConflict) {
    guidance.push(task.coordination?.summary ?? "Coordination conflict requires confirmation before execution.")
    guidance.push("The command was not executed. Do not rerun it as an ordinary failed command; confirm with the user and submit a new request with force=true if intended.")
  } else if (task.status === "failed" || task.status === "timeout") {
    guidance.push("Task finished unsuccessfully. Inspect output.stderr/output.stdout and full output files before deciding whether to rerun.")
  } else if (task.status === "cancelled" || task.status === "stale") {
    guidance.push("Task is no longer active. Check reason/status before submitting replacement work.")
  }

  if (task.outputIncomplete || output?.outputIncomplete) {
    guidance.push("Some output could not be saved. The output files may be incomplete.")
  }
  if (output?.outputMissing) {
    guidance.push("An output file is missing or shorter than the recorded stored bytes. Treat the output as lost rather than empty.")
  }
  if (output?.stdoutFileTruncated || output?.stderrFileTruncated) {
    guidance.push("Output file storage reached the configured size limit; the logical byte count is preserved but full bytes are not available on disk.")
  } else if (output?.truncated && !task.outputIncomplete) {
    guidance.push("Output is truncated inline. Read stdoutPath/stderrPath.")
  }

  if (task.cwdSource === "virtual") {
    guidance.push("This task is using this AI session's default cwd. If unsure, call ssh_get_cwd or pass cwd explicitly.")
  }
  if (!coordinationConflict && task.coordination?.coordinationUnavailable && task.coordination.warning) {
    guidance.push(task.coordination.warning)
  } else if (!coordinationConflict && task.coordination?.warning) {
    guidance.push(task.coordination.warning)
  }

  return guidance
}

export function guidanceForWaitResult(task: ScheduledTask, waitTimedOut: boolean, output?: TaskOutputResult): string[] {
  if (waitTimedOut) {
    const guidance = [
      "Wait timed out, but the task is still registered. Do not rerun the command; call ssh_exec_status or ssh_wait_task again with the same taskId.",
    ]
    if (looksLongRunning(task)) {
      guidance.push("This looks like a long-running server/watch/log command. For future runs, start it with ssh_exec_background first, then monitor it with ssh_exec_status.")
    }
    return guidance
  }
  return guidanceForTaskStatus(task, output)
}

export function guidanceForTransferResult(direction: "upload" | "download", result: TransferGuidancePayload): string[] {
  if (result.outcome === "unknown") {
    return ["Publication outcome is unknown. Inspect the destination, staging path, and backup if present before retrying."]
  }
  if (!result.success) {
    return [
      `${direction === "upload" ? "Upload" : "Download"} failed: ${result.error ?? "unknown error"}. Inspect the error and adjust paths/options first.`,
      "Do not retry with manual shell/base64 unless the user explicitly asks; ssh_upload/ssh_download are the binary-safe transfer path.",
    ]
  }

  const finalPath = result.finalPath ?? result.path
  const action = result.action ?? (direction === "upload" ? "uploaded" : "downloaded")
  const guidance = [
    `${direction === "upload" ? "Upload" : "Download"} ${action}. Final ${direction === "upload" ? "remote" : "local"} path: ${finalPath}.`,
  ]

  if (result.requestedPath && result.requestedPath !== finalPath) {
    guidance.push(`Requested destination was ${result.requestedPath}; use finalPath for follow-up operations.`)
  }

  if (result.bytesTransferred !== undefined || result.sourceBytes !== undefined) {
    guidance.push(`Transferred ${result.bytesTransferred ?? result.size} bytes from ${result.sourceBytes ?? result.size} source bytes.`)
  }

  if (result.verification?.sizeMatched === true) {
    guidance.push("Size verification passed.")
  } else if (result.verification?.sizeMatched === false) {
    guidance.push("Size verification did not match; inspect the transfer result before using the file.")
  }

  const checksum = result.checksum?.destination ?? result.checksum?.source
  if (checksum && result.checksum?.algorithm) {
    guidance.push(`${result.checksum.algorithm} checksum: ${checksum}.`)
  }

  guidance.push("This transfer path is binary-safe and lossless; do not use shell/base64 as a workaround.")
  return guidance
}

export function mcpEnvelope<T>(
  kind: McpResponseKind,
  data: T,
  agentGuidance: string[] = [],
): McpEnvelope<T> {
  return { ok: true, kind, data, agentGuidance }
}

export function mcpErrorEnvelope(kind: McpResponseKind, error: string, agentGuidance: string[] = []): McpEnvelope<never> {
  return { ok: false, kind, error, agentGuidance }
}

export function scheduleDecisionEnvelope(decision: ScheduleDecision): ScheduleDecisionEnvelope {
  const envelope = mcpEnvelope("schedule_decision", decision, guidanceForScheduleDecision(decision))
  return {
    ...decision,
    ...envelope,
  }
}

/** Use this projection only at the MCP wire boundary. The scheduler retains
 * complete task state and output. Never filter arbitrary user JSON by key. */
export function statusSummary(task: ScheduledTask) {
  const { id, status, exitCode, signal, startedAt, finishedAt, queuePosition,
    decisionReason, persistenceError, outputIncomplete, outputMissing, stdoutBytes, stderrBytes,
    stdoutStoredBytes, stderrStoredBytes, stdoutFileTruncated, stderrFileTruncated,
    effectiveCwd, cwdSource, pid, hostId, hostname, coordination } = task
  return { id, status, exitCode, signal, startedAt, finishedAt, queuePosition,
    decisionReason, persistenceError, outputIncomplete, outputMissing, stdoutBytes, stderrBytes,
    stdoutStoredBytes, stderrStoredBytes, stdoutFileTruncated, stderrFileTruncated,
    effectiveCwd, cwdSource, pid, hostId, hostname, coordination }
}

function briefTask(task: ScheduledTaskSummary) {
  const { id, hostId, hostname, agentId, status, startedAt, classification } = task
  return { id, hostId, ...(hostname ? { hostname } : {}), agentId, status, startedAt, intent: classification?.intent, cost: classification?.cost }
}

function briefQueue(queue: QueueStatus & { events?: unknown[] }) {
  const { running, queued, recent, events, ...meta } = queue
  return { ...meta, running: running.map(briefTask), queued: queued.map(briefTask),
    recent: recent.map(briefTask), eventsOmitted: events?.length || undefined }
}

const PREVIEW_BYTES = 6144

function tail(text: string): string {
  if (Buffer.byteLength(text) <= PREVIEW_BYTES) return text
  const bytes = Buffer.from(text)
  let start = bytes.length - PREVIEW_BYTES
  while ((bytes[start] & 0xc0) === 0x80) start++
  return bytes.toString("utf8", start)
}

function preview<T extends { stdout: string; stderr: string }>(output: T, guidance: string[]): T {
  const stdout = tail(output.stdout)
  const stderr = tail(output.stderr)
  if (stdout === output.stdout && stderr === output.stderr) return output
  if (!guidance.some(g => g.includes("mode=full"))) {
    guidance.push("Tail only. Use ssh_exec_status mode=full or read stdoutPath/stderrPath.")
  }
  return { ...output, stdout, stderr, truncated: true,
    ...(stdout !== output.stdout && { stdoutTruncated: true }),
    ...(stderr !== output.stderr && { stderrTruncated: true }) }
}

function briefDecision(decision: ScheduleDecision, guidance: string[]) {
  const { blockers, result, ...rest } = decision
  return { ...rest, blockers: blockers?.map(briefTask),
    result: result && decision.taskId ? preview(result, guidance) : result }
}

function compactEnvelope(envelope: McpEnvelope<unknown>, full: boolean) {
  const { ok, kind, data } = envelope
  if (!ok || !data) return envelope
  const agentGuidance = [...envelope.agentGuidance]
  switch (kind) {
    case "schedule_decision":
      // Legacy top-level aliases duplicate the entire result, including stdout.
      return { ok, kind, data: briefDecision(data as ScheduleDecision, agentGuidance), agentGuidance }
    case "command_result": {
      const recipe = data as { run?: { decision?: ScheduleDecision } }
      if (!recipe.run?.decision) return envelope
      const decision = briefDecision(recipe.run.decision, agentGuidance)
      return { ...envelope, data: { ...recipe, run: { ...recipe.run, decision } }, agentGuidance }
    }
    case "task_status":
    case "wait_result": {
      const { task, output, ...rest } = data as TaskStatusPayload | WaitTaskPayload
      // Keep tails as a fallback if fetching a finished task's output failed.
      if (!output && task.status !== "queued" && task.status !== "running") return envelope
      return { ...envelope, data: { ...rest, task: statusSummary(task),
        output: output && !full ? preview(output, agentGuidance) : output }, agentGuidance }
    }
    case "queue_status":
      return { ...envelope, data: briefQueue(data as QueueStatus) }
    case "host_load": {
      const info = data as { scheduler?: QueueStatus | { error: string } }
      if (!info.scheduler || "error" in info.scheduler) return envelope
      return { ...envelope, data: { ...info, scheduler: briefQueue(info.scheduler) } }
    }
    case "file_result": {
      const { raw, agentGuidance: nested, ...fields } = data as Record<string, unknown>
      if (typeof fields.content === "string" && raw === fields.content) {
        return { ...envelope, data: fields, agentGuidance: agentGuidance.length ? agentGuidance : nested ?? [] }
      }
      // Keep raw if parsing failed or produced a partial result.
      const records = fields.matches ?? fields.results ?? fields.entries
      if (!fields.truncated && Array.isArray(records) && records.length && typeof raw === "string"
          && raw.split(/\r?\n/).filter(Boolean).length === records.length) {
        return { ...envelope, data: fields }
      }
      return envelope
    }
    default: return envelope
  }
}

export function jsonText(envelope: McpEnvelope<unknown>, compact = process.env.SSH_TOOL_MCP_RESPONSE === "compact", full = false): string {
  return JSON.stringify(compact ? compactEnvelope(envelope, full) : envelope)
}
