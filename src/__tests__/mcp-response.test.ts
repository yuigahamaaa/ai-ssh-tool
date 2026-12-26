import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
  guidanceForScheduleDecision,
  guidanceForTaskStatus,
  guidanceForTransferResult,
  guidanceForWaitResult,
  makeCwdState,
  mcpEnvelope,
  scheduleDecisionEnvelope,
  jsonText,
  statusSummary,
  mcpErrorEnvelope,
} from "../mcp-response.js"
import type { ScheduleDecision, ScheduledTask, TaskOutputResult } from "../scheduler/types.js"

function task(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: "t_1",
    agentId: "agent-1",
    hostId: "host-1",
    profileKey: "profile-1",
    sessionId: "session-1",
    command: "npm test",
    classification: {
      intent: "test",
      cost: "large",
      blocking: true,
      mutates: false,
      risky: false,
      source: "auto",
      reason: "test command",
    },
    scheduler: "auto",
    status: "running",
    updatedAt: Date.now(),
    stdoutTail: "",
    stderrTail: "",
    stdoutBytes: 0,
    stderrBytes: 0,
    ...overrides,
  }
}

function output(overrides: Partial<TaskOutputResult> = {}): TaskOutputResult {
  return {
    stdout: "tail",
    stderr: "",
    stdoutBytes: 4,
    stderrBytes: 0,
    stdoutPath: "/tmp/t_1.stdout",
    stderrPath: "/tmp/t_1.stderr",
    outputFiles: {
      stdout: "/tmp/t_1.stdout",
      stderr: "/tmp/t_1.stderr",
    },
    truncated: false,
    stdoutTruncated: false,
    stderrTruncated: false,
    stdoutFileTruncated: false,
    stderrFileTruncated: false,
    ...overrides,
  }
}

describe("MCP response envelopes", () => {
  it("warns against replay when a scheduled task has an unknown outcome", () => {
    const d = scheduleDecisionEnvelope({ action: "run_now", taskId: "pending", status: "unknown", reason: "wait failed" })
    assert.match(jsonText(d, true), /Do not rerun/)
    assert.equal(JSON.parse(jsonText(d, true)).data.taskId, "pending")
  })

  it("bounds only compact previews on UTF-8 boundaries and preserves explicit full logs", () => {
    const stdout = "测🙂".repeat(2000) + "END"
    const o = output({ stdout, stdoutBytes: Buffer.byteLength(stdout), stderr: "failure" })
    const e = mcpEnvelope("task_status", { task: task({ status: "failed" }), output: o })
    const compact = JSON.parse(jsonText(e, true))
    assert.ok(Buffer.byteLength(compact.data.output.stdout) <= 6144)
    assert.ok(compact.data.output.stdout.endsWith("END"))
    assert.doesNotMatch(compact.data.output.stdout, /�/)
    assert.equal(compact.data.output.stderr, "failure")
    assert.equal(compact.data.output.stdoutTruncated, true)
    assert.equal(compact.data.output.stdoutFileTruncated, false)
    assert.equal(compact.data.output.stdoutBytes, Buffer.byteLength(stdout))
    assert.equal(compact.data.output.stdoutPath, o.stdoutPath)
    assert.match(compact.agentGuidance.join(" "), /mode=full/)
    assert.deepEqual(JSON.parse(jsonText(e, true, true)).data.output, o)
    assert.deepEqual(JSON.parse(jsonText(e, false)), e)
    assert.deepEqual(e.agentGuidance, [])
  })
  it("minifies without changing legacy fields, and sends only one compact result", () => {
    const result = { ...output({ stdout: "日志\n".repeat(800), stderr: "error detail", truncated: true }), code: 7 }
    const e = scheduleDecisionEnvelope({ action: "run_now", taskId: "t", reason: "started", result })
    const normal = jsonText(e, false)
    const compact = jsonText(e, true)
    assert.deepEqual(JSON.parse(normal), e)
    assert.ok(!normal.includes("\n"))
    assert.ok(compact.length < normal.length * 0.6)
    assert.deepEqual(JSON.parse(compact), { ok: true, kind: e.kind, data: e.data, agentGuidance: e.agentGuidance })
    assert.match(compact, /mode=full/)
  })

  it("preserves waiting and failure details without repeating output or the command", () => {
    const t = task({ status: "failed", exitCode: 9, decisionReason: "exit 9", stdoutTail: "duplicate", stderrTail: "fallback" })
    const o = output({ stderr: "diagnostic" })
    const result = JSON.parse(jsonText(mcpEnvelope("task_status", { task: t, output: o }), true))
    assert.deepEqual(result.data.output, o)
    assert.equal(result.data.task.exitCode, 9)
    assert.equal(result.data.task.decisionReason, "exit 9")
    assert.ok(!("stdoutTail" in result.data.task))
    assert.ok(!("command" in result.data.task))
    const fallback = JSON.parse(jsonText(mcpEnvelope("wait_result", { task: t, waitTimedOut: false }), true))
    assert.equal(fallback.data.task.stderrTail, "fallback")
    assert.deepEqual(JSON.parse(jsonText(mcpErrorEnvelope("task_status", "unavailable"), true)), mcpErrorEnvelope("task_status", "unavailable"))
    assert.equal(statusSummary(t).id, t.id)
  })

  it("keeps task handles, locks and retry guidance while removing queue log previews", () => {
    const t = task({ stdoutTail: "large-output", command: "large-command" })
    const queue = { running: [t], queued: [], recent: [], locks: [{ id: "lock" }], events: [{ data: { command: t.command } }] }
    const summary = JSON.parse(jsonText(mcpEnvelope("queue_status", queue), true)).data
    assert.equal(summary.running[0].id, t.id)
    assert.deepEqual(summary.locks, queue.locks)
    assert.equal(summary.eventsOmitted, 1)
    assert.doesNotMatch(JSON.stringify(summary), /large-/)
    const d = scheduleDecisionEnvelope({ action: "queued", reason: "busy", taskId: "pending", blockers: [t] })
    assert.match(jsonText(d, true), /Do not immediately resubmit/)
    assert.doesNotMatch(jsonText(d, true), /large-/)
    assert.equal(d.blockers?.[0].stdoutTail, "large-output")
  })

  it("keeps unparsed records and file guidance, with only one copy of numbered text", () => {
    const body = { content: "1\t中文", raw: "1\t中文", agentGuidance: ["partial"], truncated: true }
    const text = jsonText(mcpEnvelope("file_result", body, body.agentGuidance), true)
    assert.equal(text.split("中文").length, 2)
    assert.deepEqual(JSON.parse(text).agentGuidance, ["partial"])
    const mismatch = { matches: [{ line: 1 }], raw: "parsed\nunparsed\n", truncated: false }
    assert.deepEqual(JSON.parse(jsonText(mcpEnvelope("file_result", mismatch), true)).data, mismatch)
  })

  it("keeps schedule decision fields at the top level while adding a uniform envelope", () => {
    const decision: ScheduleDecision = {
      action: "queued",
      taskId: "t_1",
      queuePosition: 1,
      reason: "Host busy",
    }

    const wrapped = scheduleDecisionEnvelope(decision)

    assert.equal(wrapped.ok, true)
    assert.equal(wrapped.kind, "schedule_decision")
    assert.equal(wrapped.action, "queued")
    assert.equal(wrapped.taskId, "t_1")
    assert.deepEqual(wrapped.data, decision)
    assert.ok(wrapped.agentGuidance.some(g => g.includes("Do not immediately resubmit")))
  })

  it("adds truncation guidance for completed task status", () => {
    const t = task({ status: "completed", cwdSource: "virtual" })
    const o = output({ truncated: true, stdoutTruncated: true })

    const guidance = guidanceForTaskStatus(t, o)

    assert.ok(guidance.some(g => g.includes("Task completed")))
    assert.ok(guidance.some(g => g.includes("Output is truncated inline")))
    assert.ok(guidance.some(g => g.includes("ssh_get_cwd")))
  })

  it("marks wait timeout as a non-rerun situation", () => {
    const guidance = guidanceForWaitResult(task({ status: "running", command: "npm run dev" }), true)

    assert.ok(guidance.some(g => g.includes("Do not rerun")))
    assert.ok(guidance.some(g => g.includes("ssh_exec_background")))
    assert.ok(guidance.some(g => g.includes("ssh_exec_status")))
  })

  it("suggests background execution when foreground wait times out on long-running commands", () => {
    const guidance = guidanceForScheduleDecision({
      action: "run_now",
      taskId: "t_1",
      waitTimedOut: true,
      reason: "foreground wait timed out",
      classification: {
        intent: "server",
        cost: "large",
        blocking: true,
        mutates: false,
        risky: false,
        source: "agent",
        reason: "dev server",
      },
    })

    assert.ok(guidance.some(g => g.includes("ssh_exec_status")))
    assert.ok(guidance.some(g => g.includes("ssh_exec_background")))
  })

  it("wraps auxiliary tool data with ok/kind/data/agentGuidance", () => {
    const wrapped = mcpEnvelope("cancel_result", { taskId: "t_1", cancelled: false }, ["check status"])

    assert.deepEqual(wrapped, {
      ok: true,
      kind: "cancel_result",
      data: { taskId: "t_1", cancelled: false },
      agentGuidance: ["check status"],
    })
  })

  it("gives transfer results binary-safe guidance with bytes and checksum", () => {
    const guidance = guidanceForTransferResult("download", {
      success: true,
      path: "/tmp/requested.txt.1",
      finalPath: "/tmp/requested.txt.1",
      requestedPath: "/tmp/requested.txt",
      action: "downloaded",
      targetType: "file",
      size: 5,
      sourceBytes: 5,
      bytesTransferred: 5,
      checksum: { algorithm: "sha256", destination: "abc123" },
      verification: { sizeMatched: true },
    })

    assert.ok(guidance.some(g => g.includes("Final local path: /tmp/requested.txt.1")))
    assert.ok(guidance.some(g => g.includes("Requested destination was /tmp/requested.txt")))
    assert.ok(guidance.some(g => g.includes("Transferred 5 bytes from 5 source bytes")))
    assert.ok(guidance.some(g => g.includes("sha256 checksum: abc123")))
    assert.ok(guidance.some(g => g.includes("binary-safe")))
    assert.ok(guidance.some(g => g.includes("do not use shell/base64")))
  })

  it("directs verification before retrying a transfer of unknown outcome", () => {
    const guidance = guidanceForTransferResult("upload", {
      success: false,
      outcome: "unknown",
      path: "/tmp/final",
      error: "connection lost during publication",
      size: 0,
    })
    assert.deepEqual(guidance, [
      "Publication outcome is unknown. Inspect the destination, staging path, and backup if present before retrying.",
    ])
  })

  it("builds cwdState for explicit cwd", () => {
    assert.deepEqual(
      makeCwdState({ effectiveCwd: "/tmp", virtualCwd: "/repo", source: "explicit" }),
      {
        effectiveCwd: "/tmp",
        virtualCwd: "/repo",
        source: "explicit",
      },
    )
  })

  it("builds cwdState for unset cwd", () => {
    assert.deepEqual(
      makeCwdState({ effectiveCwd: undefined, virtualCwd: undefined, source: "none" }),
      {
        effectiveCwd: null,
        virtualCwd: null,
        source: "none",
      },
    )
  })

  it("adds cwd guidance when a virtual cwd was used", () => {
    const guidance = guidanceForScheduleDecision({
      action: "run_now",
      taskId: "t_1",
      effectiveCwd: "/repo",
      cwdState: {
        effectiveCwd: "/repo",
        virtualCwd: "/repo",
        source: "virtual",
      },
      reason: "started",
    } as ScheduleDecision)

    assert.ok(guidance.some(g => g.includes("default cwd")))
    assert.ok(guidance.some(g => g.includes("ssh_get_cwd")))
  })
})
