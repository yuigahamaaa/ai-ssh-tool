import { z } from "zod"
import {
  guidanceForTaskStatus,
  guidanceForWaitResult,
  jsonText,
  mcpEnvelope,
  mcpErrorEnvelope,
  statusSummary,
} from "../mcp-response.js"
import { buildHostLoadCommands } from "./helpers.js"
import { remoteExec } from "../remote-shell.js"
import { targetIdentityHash } from "../scheduler/connection-contract.js"
import type { McpToolContext } from "./tools-context.js"
import type { ScheduledTask, TaskCost, TaskIntent, TaskUrgency } from "../scheduler/types.js"


export function registerBackgroundTools(ctx: McpToolContext): void {
  // --- Background execution ---
  ctx.server.tool(
    "ssh_exec_background",
    "Start long jobs or services. Track taskId via ssh_exec_status. Never resubmit queued jobs.",
    {
      command: z.string().describe("Command to execute in background"),
      cwd: z.string().optional().describe("Working directory"),
      profile_name: z.string().optional().describe("Profile name or alias"),
      profile_json: z.string().optional().describe("Inline profile JSON"),
      profile_file: z.string().optional().describe("Local profile JSON path"),
    },
    ctx.wrapTool("ssh_exec_background", async ({ command, cwd, profile_name, profile_json, profile_file }) => {
      const decision = await ctx.scheduleCommand({
        command,
        cwd,
        scheduler: "auto",
        background: true,
        profile_name,
        profile_json,
        profile_file,
      })
      return { content: [{ type: "text" as const, text: ctx.formatScheduleDecisionForAgent(decision) }] }
    },
  ))

  ctx.server.tool(
    "ssh_exec_status",
    "Check a task. Use status for progress only, tail for diagnostics and full for complete available logs.",
    {
      task_id: z.string().describe("Scheduler task ID"),
      mode: z.enum(["tail", "full", "status"]).optional().describe("tail (default), full or status without output"),
    },
    ctx.wrapTool("ssh_exec_status", async ({ task_id, mode }) => {
      await ctx.daemonClient.ensureDaemon()
      const statusResp = await ctx.daemonClient.getTaskStatus(task_id)
      if (!statusResp.ok) {
        return { content: [{ type: "text" as const, text: jsonText(mcpErrorEnvelope("task_status", (statusResp as any).error)) }] }
      }

      if (mode === "status") {
        const task = statusResp.data as ScheduledTask
        const guidance = task.status === "completed" && !task.outputIncomplete ? [] : guidanceForTaskStatus(task)
        return { content: [{ type: "text" as const, text: jsonText(mcpEnvelope("task_status",
          { task: statusSummary(task), mode }, guidance), false) }] }
      }
      const outputResp = await ctx.daemonClient.getTaskOutput(task_id, mode)
      if (!outputResp.ok) {
        return { content: [{ type: "text" as const, text: jsonText(mcpErrorEnvelope("task_status", (outputResp as any).error)) }] }
      }

      const result = {
        task: statusResp.data as any,
        output: outputResp.data as any,
        cwdState: ctx.buildCwdState({
          effectiveCwd: (statusResp.data as any).effectiveCwd,
          virtualCwd: (statusResp.data as any).cwdSource === "virtual" ? (statusResp.data as any).effectiveCwd : undefined,
          source: (statusResp.data as any).cwdSource ?? "none",
        }),
      }
      return {
        content: [{
          type: "text" as const,
          text: jsonText(mcpEnvelope("task_status", result, guidanceForTaskStatus(result.task, result.output)), undefined, mode === "full"),
        }],
      }
    },
  ))

  ctx.server.tool(
    "ssh_exec_cancel",
    "Cancel a running background task.",
    {
      task_id: z.string().describe("Task ID to cancel"),
    },
    ctx.wrapTool("ssh_exec_cancel", async ({ task_id }) => {
      await ctx.daemonClient.ensureDaemon()
      const resp = await ctx.daemonClient.cancelTask(task_id, { id: ctx.MCP_AGENT_ID, clientType: "mcp" })
      if (!resp.ok) {
        return { content: [{ type: "text" as const, text: jsonText(mcpErrorEnvelope("cancel_result", (resp as any).error)) }] }
      }
      const { cancelled, persistenceError } = resp.data as { cancelled: boolean; persistenceError?: string }
      return {
        content: [{
          type: "text" as const,
          text: jsonText(mcpEnvelope(
            "cancel_result",
            { taskId: task_id, cancelled, persistenceError },
            persistenceError
              ? ["Cancellation could not be confirmed on disk. Check the original taskId before submitting replacement work."]
              : cancelled
              ? ["Task was cancelled. Check ssh_queue_status before starting replacement heavy work."]
              : ["Task was not cancelled. It may be missing, already finished, or the running process could not be cancelled; call ssh_exec_status for the same taskId when unsure."],
          )),
        }],
      }
    },
  ))

  ctx.server.tool(
    "ssh_cleanup_outputs",
    "Clean old scheduler output files. Running and queued task outputs are protected.",
    {},
    ctx.wrapTool("ssh_cleanup_outputs", async () => {
      await ctx.daemonClient.ensureDaemon()
      const resp = await ctx.daemonClient.cleanupOutputs()
      if (!resp.ok) {
        return { content: [{ type: "text" as const, text: jsonText(mcpErrorEnvelope("cleanup_result", (resp as any).error)) }] }
      }
      return { content: [{ type: "text" as const, text: jsonText(mcpEnvelope("cleanup_result", resp.data)) }] }
    },
  ))

  ctx.server.tool(
    "ssh_list_tasks",
    "List all SSH tasks (both regular exec and background tasks).",
    {
      hostname: z.string().optional().describe("Filter tasks by remote hostname"),
    },
    ctx.wrapTool("ssh_list_tasks", async ({ hostname }) => {
      await ctx.daemonClient.ensureDaemon()
      const resp = await ctx.daemonClient.queueStatus({ hostname })
      if (!resp.ok) {
        return { content: [{ type: "text" as const, text: jsonText(mcpErrorEnvelope("queue_status", (resp as any).error)) }] }
      }
      return { content: [{ type: "text" as const, text: jsonText(mcpEnvelope("queue_status", resp.data)) }] }
    },
  ))

  // --- Host load monitoring ---
  ctx.server.tool(
    "ssh_get_host_load",
    "Get remote CPU, memory, process count and scheduler state.",
    {
      profile_name: z.string().optional().describe("Profile name or alias"),
      profile_json: z.string().optional().describe("Inline profile JSON"),
      profile_file: z.string().optional().describe("Local profile JSON path"),
    },
    ctx.wrapTool("ssh_get_host_load", async ({ profile_name, profile_json, profile_file }) => {
      const profile = await ctx.getProfileForScheduler(profile_name, profile_json, profile_file)
      const target = profile.chain[profile.chain.length - 1]
      const targetKey = targetIdentityHash({ host: target.host, port: target.port, username: target.auth.username })
      const loadInfo = await ctx.withReconnect(profile_name, profile_json, profile_file, async (client, sessionKey) => {
        // hostname comes from the profile (not ssh2 private-field reflection),
        // and scheduler state is keyed by the target identity hash — querying
        // with the raw hostname would always return an empty scheduler view.
        const hostname = target.host
        const cmds = buildHostLoadCommands(sessionKey)

        const uptimeResult = await remoteExec(client, cmds.uptime, { timeout: 10000, sessionKey })
        const memResult = await remoteExec(client, cmds.memory, { timeout: 10000, sessionKey })
        const procResult = await remoteExec(client, cmds.proc, { timeout: 10000, sessionKey })
        const queueResp = await ctx.daemonClient.queueStatus({ hostId: targetKey })
        return {
          hostname,
          targetHostId: targetKey,
          uptime: uptimeResult.stdout.trim(),
          memory: memResult.stdout.trim(),
          processCount: procResult.stdout.trim(),
          scheduler: queueResp.ok ? queueResp.data : { error: (queueResp as any).error },
        }
      })
      return { content: [{ type: "text", text: jsonText(mcpEnvelope("host_load", loadInfo)) }] }
    },
  ))

}

export function registerSchedulerTools(ctx: McpToolContext): void {
  // --- Scheduler tools ---
  ctx.server.tool(
    "ssh_schedule",
    "Submit work and return a taskId once accepted. Use ssh_wait_task to get the result. Do not resubmit accepted work.",
    {
      command: z.string().describe("Command to execute"),
      cwd: z.string().optional().describe("Working directory"),
      reason: z.string().optional().describe("Why you are running this command"),
	      intent: z.enum(["inspect", "search", "test", "build", "install", "server", "deploy", "migration", "cleanup", "custom"]).optional().describe("Command intent"),
	      cost: z.enum(["tiny", "small", "medium", "large", "exclusive"]).optional().describe("Estimated cost"),
      urgency: z.enum(["low", "normal", "high", "urgent"]).optional().describe("Urgency"),
      if_busy: z.enum(["run_anyway", "wait", "queue", "fail"]).optional().describe("run_anyway still queues at capacity or on lock conflict."),
      force: z.boolean().optional().describe("Force risky commands"),
      timeout: z.number().optional().describe("Timeout in ms"),
      profile_name: z.string().optional().describe("Profile name"),
      profile_json: z.string().optional().describe("Profile JSON"),
      profile_file: z.string().optional().describe("Profile file path"),
    },
    ctx.wrapTool("ssh_schedule", async (params) => {
      const decision = await ctx.scheduleCommand({
        command: params.command,
        cwd: params.cwd,
        scheduler: "auto",
        submitOnly: true,
        reason: params.reason,
        intent: params.intent as TaskIntent | undefined,
        cost: params.cost as TaskCost | undefined,
        urgency: params.urgency as TaskUrgency | undefined,
        if_busy: params.if_busy,
        force: params.force,
        timeout: params.timeout,
        profile_name: params.profile_name,
        profile_json: params.profile_json,
        profile_file: params.profile_file,
      })
      return {
        content: [{ type: "text" as const, text: ctx.formatScheduleDecisionForAgent(decision) }],
      }
    },
  ))

  ctx.server.tool(
    "ssh_queue_status",
    "Check running, queued and recent jobs, locks and virtual cwd before heavy work.",
    {
      host_id: z.string().optional().describe("Filter by host ID"),
      hostname: z.string().optional().describe("Filter tasks by the daemon-bound remote hostname"),
      limit: z.number().optional().describe("Max results (default 20)"),
    },
    ctx.wrapTool("ssh_queue_status", async ({ host_id, hostname, limit }) => {
      await ctx.daemonClient.ensureDaemon()
      const resp = await ctx.daemonClient.queueStatus({ agent: { id: ctx.MCP_AGENT_ID, clientType: "mcp" }, hostId: host_id, hostname, limit })
      if (!resp.ok) {
        return { content: [{ type: "text" as const, text: jsonText(mcpErrorEnvelope("queue_status", (resp as any).error)) }] }
      }
      return {
        content: [{
          type: "text" as const,
          text: jsonText(mcpEnvelope("queue_status", {
            ...(resp.data as any),
            cwdState: ctx.buildCwdState({
              effectiveCwd: (resp.data as any).virtualCwd ?? undefined,
              virtualCwd: (resp.data as any).virtualCwd ?? undefined,
              source: (resp.data as any).virtualCwd ? "virtual" : "none",
            }),
          }, [
            "Use running/queued/recent to decide whether to wait, queue, or run independent read-only work. Do not duplicate queued taskIds.",
          ])),
        }],
      }
    },
  ))

  ctx.server.tool(
    "ssh_wait_task",
    "Wait for a scheduled task to complete, or until timeout.",
    {
      task_id: z.string().describe("Task ID to wait for"),
      timeout: z.number().optional().describe("Timeout in ms (default 30000)"),
    },
    ctx.wrapTool("ssh_wait_task", async ({ task_id, timeout }) => {
      await ctx.daemonClient.ensureDaemon()
      const resp = await ctx.daemonClient.waitTask(task_id, timeout)
      if (!resp.ok) {
        return { content: [{ type: "text" as const, text: jsonText(mcpErrorEnvelope("wait_result", (resp as any).error)) }] }
      }
      const task = resp.data as any
      const waitTimedOut = task.status === "queued" || task.status === "running"
      let output: any | undefined
      if (!waitTimedOut) {
        const outputResp = await ctx.daemonClient.getTaskOutput(task_id, "tail")
        if (outputResp.ok) output = outputResp.data
      }
      const data = {
        task,
        output,
        waitTimedOut,
        cwdState: ctx.buildCwdState({
          effectiveCwd: task.effectiveCwd,
          virtualCwd: task.cwdSource === "virtual" ? task.effectiveCwd : undefined,
          source: task.cwdSource ?? "none",
        }),
      }
      return {
        content: [{
          type: "text" as const,
          text: jsonText(mcpEnvelope("wait_result", data, guidanceForWaitResult(task, waitTimedOut, output))),
        }],
      }
    },
  ))

  ctx.server.tool(
    "ssh_dequeue_task",
    "Remove a queued task from the scheduler before it starts.",
    {
      task_id: z.string().describe("Task ID to dequeue"),
    },
    ctx.wrapTool("ssh_dequeue_task", async ({ task_id }) => {
      await ctx.daemonClient.ensureDaemon()
      const resp = await ctx.daemonClient.dequeueTask(task_id, { id: ctx.MCP_AGENT_ID, clientType: "mcp" })
      if (!resp.ok) {
        return { content: [{ type: "text" as const, text: jsonText(mcpErrorEnvelope("dequeue_result", (resp as any).error)) }] }
      }
      return { content: [{ type: "text" as const, text: jsonText(mcpEnvelope("dequeue_result", resp.data)) }] }
    },
  ))

}
