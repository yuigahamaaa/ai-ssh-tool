import { z } from "zod"
import { jsonText, mcpEnvelope, mcpErrorEnvelope } from "../mcp-response.js"
import type { CommandExecutionMode } from "../command-registry.js"
import type { TaskCost, TaskIntent, TaskUrgency } from "../scheduler/types.js"
import type { McpToolContext } from "./tools-context.js"


export function registerCommandTools(ctx: McpToolContext): void {
  const commandExecutionSchema = z.object({
    mode: z.enum(["exec", "schedule", "background"]).optional().describe("How to run this command by default: background (default), schedule, or exec"),
    intent: z.enum(["inspect", "search", "test", "build", "install", "server", "deploy", "migration", "cleanup", "custom"]).optional().describe("Scheduler intent"),
    cost: z.enum(["tiny", "small", "medium", "large", "exclusive"]).optional().describe("Estimated scheduler cost"),
  })
  // --- Project command registry ---
  ctx.server.tool(
    "ssh_command_list",
    "List saved recipes before reusing a project command.",
    {
      project: z.string().optional().describe("Project name to filter by"),
    },
    ctx.wrapTool("ssh_command_list", async ({ project }) => {
      return ctx.commandRegistryResponse({
        project: project ?? null,
        commands: ctx.commandRegistry.list(project),
      }, [
        "If the command you need is missing, register it with ssh_command_register after you determine the right command/cwd/execution mode.",
      ])
    }),
  )

  ctx.server.tool(
    "ssh_command_get",
    "Get one saved command by project and name.",
    {
      project: z.string().describe("Project name"),
      name: z.string().describe("Command recipe name"),
    },
    ctx.wrapTool("ssh_command_get", async ({ project, name }) => {
      const command = ctx.commandRegistry.get(project, name)
      if (!command) {
        return ctx.commandRegistryResponse({ project, name, command: null }, [
          "No saved command found. If you discover the correct command, save it with ssh_command_register.",
        ])
      }
      return ctx.commandRegistryResponse({ command }, [
        "You can run this yourself with the appropriate SSH tool, or call ssh_command_run with run_mode=managed to let ssh-tool submit it and manage logs.",
      ])
    }),
  )

  ctx.server.tool(
    "ssh_command_register",
    "Save or replace a project command recipe.",
    {
      project: z.string().describe("Project name, e.g. repository or service name"),
      name: z.string().describe("Stable command recipe name within the project"),
      description: z.string().optional().describe("Short human-readable description"),
      command: z.string().describe("Shell command to run"),
      cwd: z.string().optional().describe("Working directory for this command"),
      execution: commandExecutionSchema.optional().describe("Default execution metadata"),
    },
    ctx.wrapTool("ssh_command_register", async ({ project, name, description, command, cwd, execution }) => {
      const saved = ctx.commandRegistry.register({ project, name, description, command, cwd, execution })
      return ctx.commandRegistryResponse({ command: saved }, [
        "Saved. Next time, call ssh_command_list or ssh_command_get before reconstructing this command from memory.",
      ])
    }),
  )

  ctx.server.tool(
    "ssh_command_update",
    "Update an existing command recipe.",
    {
      project: z.string().describe("Project name"),
      name: z.string().describe("Command recipe name"),
      description: z.string().optional().describe("Replacement description"),
      command: z.string().optional().describe("Replacement shell command"),
      cwd: z.string().optional().describe("Replacement working directory"),
      execution: commandExecutionSchema.optional().describe("Execution metadata patch"),
    },
    ctx.wrapTool("ssh_command_update", async ({ project, name, description, command, cwd, execution }) => {
      const updated = ctx.commandRegistry.update(project, name, { description, command, cwd, execution })
      if (!updated) {
        return ctx.commandRegistryResponse({ project, name, command: null, updated: false }, [
          "No saved command found to update. Use ssh_command_register to create it.",
        ])
      }
      return ctx.commandRegistryResponse({ command: updated, updated: true }, [
        "Updated. Future agents should use ssh_command_get/list rather than stale conversation memory.",
      ])
    }),
  )

  ctx.server.tool(
    "ssh_command_delete",
    "Delete an obsolete saved project command recipe.",
    {
      project: z.string().describe("Project name"),
      name: z.string().describe("Command recipe name"),
    },
    ctx.wrapTool("ssh_command_delete", async ({ project, name }) => {
      const deleted = ctx.commandRegistry.delete(project, name)
      return ctx.commandRegistryResponse({ project, name, deleted }, [
        deleted
          ? "Deleted. If a replacement command exists, register it with ssh_command_register."
          : "No saved command existed for this project + name.",
      ])
    }),
  )

  ctx.server.tool(
    "ssh_command_run",
    "Run a saved command through the scheduler, or use lookup to inspect it.",
    {
      project: z.string().describe("Project name"),
      name: z.string().describe("Command recipe name"),
      run_mode: z.enum(["managed", "lookup"]).optional().describe("managed submits (default), lookup only reads."),
      execution_mode: z.enum(["exec", "schedule", "background"]).optional().describe("Override the saved execution mode for this run"),
      reason: z.string().optional().describe("Why you are running this saved command"),
      urgency: z.enum(["low", "normal", "high", "urgent"]).optional().describe("Urgency"),
      if_busy: z.enum(["run_anyway", "wait", "queue", "fail"]).optional().describe("When host is busy. run_anyway still queues at capacity or on lock conflict."),
      force: z.boolean().optional().describe("Force risky commands"),
      timeout: z.number().optional().describe("Timeout in ms"),
      profile_name: z.string().optional().describe("Profile name"),
      profile_json: z.string().optional().describe("Profile JSON"),
      profile_file: z.string().optional().describe("Profile file path"),
    },
    ctx.wrapTool("ssh_command_run", async (params) => {
      const command = ctx.commandRegistry.get(params.project, params.name)
      if (!command) {
        return ctx.commandRegistryResponse({ project: params.project, name: params.name, command: null, run: null }, [
          "No saved command found. Use ssh_command_list to inspect available commands or ssh_command_register after discovering the right command.",
        ])
      }
      if (params.run_mode === "lookup") {
        return ctx.commandRegistryResponse({ command, run: null }, [
          "Lookup only. You may execute this manually with ssh_exec, ssh_schedule, or ssh_exec_background, or call ssh_command_run with run_mode=managed.",
        ])
      }

      const executionMode = (params.execution_mode ?? command.execution.mode) as CommandExecutionMode
      const decision = await ctx.scheduleCommand({
        command: command.command,
        cwd: command.cwd,
        scheduler: "auto",
        reason: params.reason ?? `Saved command ${command.project}/${command.name}: ${command.description ?? command.command}`,
        intent: command.execution.intent,
        cost: command.execution.cost,
        urgency: params.urgency as TaskUrgency | undefined,
        if_busy: params.if_busy,
        force: params.force,
        timeout: params.timeout,
        background: executionMode === "background",
        submitOnly: executionMode === "schedule",
        profile_name: params.profile_name,
        profile_json: params.profile_json,
        profile_file: params.profile_file,
      })
      const enrichedDecision = ctx.withDecisionCwdState(decision)
      return ctx.commandRegistryResponse({
        command,
        run: {
          mode: executionMode,
          managed: true,
          decision: enrichedDecision,
          taskId: enrichedDecision.taskId ?? null,
        },
      }, [
        "Managed run submitted. Do not rerun this command if it is queued or still running; use ssh_exec_status, ssh_wait_task, or ssh_queue_status with the taskId.",
        "Logs are managed by ssh-tool scheduler output paths; use ssh_exec_status to inspect tails or full output.",
      ])
    }),
  )

}
