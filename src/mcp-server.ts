#!/usr/bin/env node

/**
 * SSH MCP Server - exposes SSH remote tools via Model Context Protocol
 *
 * Usage:
 *   node mcp-server.js --config <json-file>
 *   node mcp-server.js --config-json '<json>'
 *
 * Runs as a stdio-based MCP server for AI agents (Claude, etc.)
 *
 * Features:
 * - Dynamic profile switching: each tool call can specify a profile
 * - Session reuse: maintains connections for performance
 * - All tools support profile parameter
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import type { Client } from "ssh2"
import { z } from "zod"
import { lstatSync, readFileSync } from "fs"
import { resolve } from "path"
import { SSHGateway } from "./gateway.js"
import { createRemoteFs } from "./remote-fs.js"
import { upload, download } from "./file-transfer.js"
import { PortForwardManager } from "./port-forwarding.js"
import { ProfileManager, sanitizeProfile } from "./profile-manager.js"
import { enableDebug, log } from "./logger.js"
import { checkDeps } from "./check-deps.js"
import type { SSHProfile, SSHHostConfig, SSHHostKeyOptions, SecurityPolicy } from "./types.js"
import { DaemonClient } from "./daemon-client.js"
import type { AgentIdentity, CwdSource, HostIdentity, TaskIntent, TaskCost, TaskUrgency, ScheduleDecision, ScheduledTask } from "./scheduler/types.js"
import { createMcpScheduleRequest } from "./mcp-scheduler-contract.js"
import { createHostIdentity, profileToLegacyConfigJson, targetIdentityHash } from "./scheduler/connection-contract.js"
import { TransferDeadline, TransferOutcomeUnknownError } from "./transfer-publication.js"
import {
  guidanceForTaskStatus,
  guidanceForTransferResult,
  guidanceForWaitResult,
  jsonText,
  makeCwdState,
  mcpEnvelope,
  mcpErrorEnvelope,
  scheduleDecisionEnvelope,
  statusSummary,
} from "./mcp-response.js"
import { randomUUID } from "crypto"
import { assertOctalMode, shellQuote } from "./shell-quote.js"
import { getDialect } from "./remote-dialect/index.js"
import { psQuote, encodePS } from "./remote-dialect/powershell.js"
import { remoteParentDir } from "./remote-path.js"
import {
  handleMcpExists,
  handleMcpFind,
  handleMcpGrep,
  handleMcpListDir,
  handleMcpReadFile,
  handleMcpStat,
} from "./mcp-file-tools.js"
import { CommandRegistryStore, type CommandExecutionMode } from "./command-registry.js"
import { assertRemotePathAllowedWithSymlinkCheck, checkBlockedPath, checkReadOnly, validateCommand } from "./remote-tools.js"
import { buildInfo } from "./build-info.js"
import { loadSecurityPolicy, loadSshConfig } from "./mcp/config.js"
import {
  assertLocalPathSafeForTransfer,
  buildCwdGuidance,
  buildHostLoadCommands,
  profileFromInitialConfig,
  writeRemoteFileViaSftp,
} from "./mcp/helpers.js"
export {
  assertLocalPathSafeForTransfer,
  buildCwdGuidance,
  buildExistsCommand,
  buildHostLoadCommands,
  writeRemoteFileViaSftp,
} from "./mcp/helpers.js"
import { CoordinatorClientRegistrar, isCoordinatorEnabled } from "./coordinator/coordination-gate.js"
import type { ClientIdentity } from "./coordinator/protocol.js"
import { runCoordinatedTransfer } from "./coordinator/transfer-coordinator.js"
import { executeTrustedReadOnlyCommand } from "./mcp/readonly-exec.js"
import { registerCommandTools } from "./mcp/command-tools.js"
import { registerBackgroundTools, registerSchedulerTools } from "./mcp/scheduler-tools.js"
import type { McpToolContext } from "./mcp/tools-context.js"

// Type for client cache entry
interface ClientCacheEntry {
  cacheKey: string
  client: any
  forwardManager: PortForwardManager
  sessionId: string
  hostId: string
}

const MCP_AGENT_ID = `mcp-${randomUUID().slice(0, 8)}`

async function main() {
  checkDeps()

  const initialConfig = loadSshConfig()

  const gw = new SSHGateway({
    connectionTimeout: initialConfig?.timeout ?? 15000,
    maxSessions: 10, // Allow more concurrent sessions
  })

  const policy = loadSecurityPolicy()
  if (policy) {
    log("mcp", `Security policy enabled: ${JSON.stringify(policy)}`)
  }
  // Apply the same SecurityPolicy checks the CLI agent tools use
  // (validateCommand / checkReadOnly / checkBlockedPath). Previously these
  // only ran in createRemoteTools, so an AI connected through the MCP server
  // could bypass every policy with ssh_exec / ssh_write_file / etc.
  function assertCommandAllowed(command: string): void {
    if (policy) validateCommand(command, policy)
  }
  function assertPathAllowed(path: string): void {
    if (policy) checkBlockedPath(path, policy)
  }
  function assertWriteAllowed(operation: string): void {
    if (policy) checkReadOnly(operation, policy)
  }

  const profileManager = new ProfileManager()
  profileManager.load()
  const commandRegistry = new CommandRegistryStore()

  // Client cache: profile name -> { client, forwardManager }
  const clientCache = new Map<string, ClientCacheEntry>()
  // In-flight connection promises keyed by the same cache key. Concurrent
  // first-time calls for the same profile share ONE underlying SSH connect
  // instead of each racing to build its own full chain (which would create
  // C×hopCount clients and leak all but the last into the session map).
  const pendingConnections = new Map<string, Promise<ClientCacheEntry>>()

  const closing = new Map<string, Promise<void>>()

  // Helper: Get or create SSH connection for a profile
  async function getClientForProfile(
    profileName: string | undefined,
    profileJson: string | undefined,
    profileFile: string | undefined,
  ): Promise<ClientCacheEntry> {
    let profile: SSHProfile | undefined

    if (profileName) {
      profile = profileManager.getByName(profileName)
      if (!profile) {
        // 尝试按 alias 查找
        profile = profileManager.getByAlias(profileName)
      }
      if (!profile) {
        // 尝试从 profiles/ 目录加载配置文件
        const fileName = profileName.endsWith(".json") ? profileName : `${profileName}.json`
        profile = profileManager.loadFromFile(fileName)
      }
      if (!profile) {
        throw new Error(`Profile not found: ${profileName}`)
      }
      profileManager.markUsed(profile.id!)
    } else if (profileFile) {
      profile = profileManager.loadFromFile(profileFile)
      if (!profile) {
        throw new Error(`Profile file not found: ${profileFile}. Searched in: current dir profiles/, project root profiles/, platform data dir profiles/`)
      }
    } else if (profileJson) {
      profile = JSON.parse(profileJson) as SSHProfile
    } else if (initialConfig) {
      profile = profileFromInitialConfig(initialConfig)
    } else {
      throw new Error("Must provide either profile_name, profile_file, profile_json, or initial config")
    }

    const cacheKey = profileName || JSON.stringify(profile)

    const cleanup = closing.get(cacheKey)
    if (cleanup) await cleanup

    // Check cached entry health before reusing. When the underlying SSH
    // session drops (network blip, server restart, idle timeout from the
    // remote side), SSHConnection marks itself disconnected. Without this
    // check we'd hand back a dead client and every subsequent file op
    // (upload/download/read_file/...) would fail until the MCP server is
    // restarted — unlike ssh_exec which goes through the daemon and
    // reconnects on every call via connectHostJson.
    if (clientCache.has(cacheKey)) {
      const cached = clientCache.get(cacheKey)!
      const cachedSession = gw.sessions.getSession(cached.sessionId)
      const cachedConnection = gw.sessions.getConnection(cached.sessionId)
      if (cachedSession?.status === "connected" && cachedConnection?.isConnected()) {
        return cached
      }
      // Stale cache entry — evict and reconnect.
      log("mcp", `Cached session ${cached.sessionId.slice(0, 8)} is not connected (status: ${cachedSession?.status ?? "unknown"}), reconnecting...`)
      await evictClientCache(cached)
      return getClientForProfile(profileName, profileJson, profileFile)
    }

    // A concurrent request may already be establishing this profile's
    // connection. Share that in-flight promise instead of opening another
    // full SSH chain.
    const inflight = pendingConnections.get(cacheKey)
    if (inflight) return inflight

    const connectPromise = (async () => {
      const currentProfile = profile
      const chain = ProfileManager.chainFromProfile(currentProfile)
      const targetHost = chain[chain.length - 1]
      const session = await gw.connectByChain(chain, `mcp-${currentProfile.name}`)

      const connection = gw.sessions.getConnection(session.id)
      if (!connection) throw new Error("Failed to establish SSH connection")
      const client = connection.getFinalClient()

      const forwardManager = new PortForwardManager(client, () => gw.sessions.acquireActivity(session.id))
      log("mcp", `Connected to ${targetHost.host} (profile: ${currentProfile.name})`)

      const entry = { cacheKey, client, forwardManager, sessionId: session.id, hostId: connection.getHostId() }
      clientCache.set(cacheKey, entry)
      return entry
    })().finally(() => {
      // Drop the in-flight entry only if it's still the one we registered
      // (a later re-registration after eviction must not be clobbered).
      if (pendingConnections.get(cacheKey) === connectPromise) {
        pendingConnections.delete(cacheKey)
      }
    })
    pendingConnections.set(cacheKey, connectPromise)
    return connectPromise
  }

  async function useClient<T>(entry: ClientCacheEntry, fn: (entry: ClientCacheEntry) => Promise<T>): Promise<T> {
    const release = gw.sessions.acquireActivity(entry.sessionId)
    if (!release) throw new Error(`Session ${entry.sessionId} is not connected`)
    try {
      return await fn(entry)
    } finally {
      release()
    }
  }

  async function transferDeadline(client: Client, path: string, timeout?: number): Promise<TransferDeadline | undefined> {
    if (timeout === undefined) {
      await assertRemotePathAllowedWithSymlinkCheck(client, path, policy ?? undefined)
      return undefined
    }
    const deadline = new TransferDeadline(timeout)
    await deadline.run("SFTP path policy check", signal => assertRemotePathAllowedWithSymlinkCheck(client, path, policy ?? undefined, signal))
    return deadline
  }

  // A delayed failure from an old operation must not evict its replacement.
  // Serialize teardown with reconnect so SessionManager cannot reuse a closing client.
  async function evictClientCache(entry: ClientCacheEntry): Promise<void> {
    const { cacheKey, sessionId } = entry
    if (clientCache.get(cacheKey) !== entry) return closing.get(cacheKey)
    clientCache.delete(cacheKey)
    const cleanup = (async () => {
      try { await entry.forwardManager.stopAll() } catch { /* best effort */ }
      try { await gw.disconnect(sessionId) } catch { /* already disconnected */ }
    })()
    closing.set(cacheKey, cleanup)
    try { await cleanup } finally { closing.delete(cacheKey) }
  }

  /**
   * Heuristic check for errors that indicate the SSH connection is dead
   * (as opposed to e.g. "remote file not found" which is a normal failure
   * that should NOT trigger a reconnect+retry).
   */
  function isConnectionError(err: unknown): boolean {
    const msg = (err as Error)?.message ?? String(err)
    return /socket closed|EPIPE|ECONNRESET|ECONNREFUSED|ETIMEDOUT|connection lost|not connected|Failed to open SFTP|Stream error|connect ENOTSOCK|write EPIPE|read ECONNRESET/i.test(msg)
  }

  // Only read-only operations may be replayed after losing the connection.
  async function withReconnect<T>(
    profileName: string | undefined,
    profileJson: string | undefined,
    profileFile: string | undefined,
    fn: (client: any, sessionKey?: string) => Promise<T>,
    replay: "read" | "never" = "read",
  ): Promise<T> {
    let lastError: unknown
    for (let attempt = 0; attempt < 2; attempt++) {
      const entry = await getClientForProfile(profileName, profileJson, profileFile)
      try {
        return await useClient(entry, ({ client, hostId }) => fn(client, hostId))
      } catch (err: unknown) {
        lastError = err
        if (err instanceof TransferOutcomeUnknownError) throw err
        if (isConnectionError(err)) {
          await evictClientCache(entry)
          if (replay === "never") {
            throw new Error("Connection lost. Verify the destination before retrying. " + (err as Error).message)
          }
          if (attempt === 0) continue
        }
        throw err
      }
    }
    throw lastError
  }

  const daemonClient = new DaemonClient()
  const coordinationEnabled = isCoordinatorEnabled()
  const coordinatorIdentity: ClientIdentity = {
    clientId: randomUUID(),
    installationId: randomUUID(),
    operatorLabel: "mcp-server",
    sshUser: "unknown",
    toolVersion: buildInfo.version || "ssh-tool",
  }
  const coordinatorRegistrar = new CoordinatorClientRegistrar(coordinatorIdentity, 1000)
  let handlingFatal = false
  // P2-8: wrapTool converts uncaught handler errors into a structured MCP
  // error envelope so the agent sees a real error response (not a hung
  // request) and the daemon logs the stack for post-mortem debugging.
  // Tools that already return a friendly error text don't need changes
  // — wrapTool only fires when the handler *throws*.
  const wrapTool = <Args, Ret extends { content: Array<{ type: "text"; text: string }> }>(
    name: string,
    fn: (args: Args) => Promise<Ret>,
  ) => {
    return async (args: Args) => {
      try {
        return await fn(args)
      } catch (e) {
        const err = e instanceof Error ? e : new Error(String(e))
        const detail = (err.stack ?? err.message).split("\n").slice(0, 4).join("\n")
        log("mcp", `Tool ${name} threw: ${err.message}\n${detail}`)
        const taskId = "taskId" in err && typeof err.taskId === "string" ? err.taskId : undefined
        const error = err instanceof TransferOutcomeUnknownError
          ? { ...mcpErrorEnvelope("transfer_result", err.message, [
              "Publication outcome is unknown. Inspect the destination, staging path, and backup if present before retrying.",
            ]), data: { outcome: "unknown" } }
          : taskId
          ? { ...mcpErrorEnvelope("error", err.message, ["Do not rerun. Check this taskId with ssh_exec_status."]),
              data: { taskId, status: "unknown" } }
          : mcpErrorEnvelope("error", err.message, [`${name} failed. Check the outcome before retrying.`])
        return {
          isError: true,
          content: [{
            type: "text" as const,
            text: jsonText(error),
          }],
        }
      }
    }
  }
  const handleFatal = (err: Error) => {
    if (handlingFatal) {
      console.error(`[ssh-mcp] Fatal during fatal handling: ${err.message}`)
      process.exit(1)
    }
    handlingFatal = true
    void (async () => {
      console.error(`[ssh-mcp] Fatal error: ${err.message}`)
      log("mcp", "Fatal error: " + err.message)
      // The daemon outlives this stdio client. A broken pipe must never
      // cancel submitted work, including other clients' independent jobs.
      daemonClient.disconnect()
      try {
        await gw.disconnectAll()
      } catch (disconnectErr: any) {
        log("mcp", "Failed to disconnect MCP SSH sessions after fatal error: " + disconnectErr.message)
      }
      process.exit(1)
    })()
  }
  process.on("uncaughtException", handleFatal)
  process.on("unhandledRejection", (err) => {
    handleFatal(err instanceof Error ? err : new Error(String(err)))
  })

  async function scheduleCommand(params: {
    command: string
    cwd?: string
    scheduler?: "auto" | "bypass"
    reason?: string
    intent?: TaskIntent
    cost?: TaskCost
    urgency?: TaskUrgency
    if_busy?: "run_anyway" | "wait" | "queue" | "fail"
    force?: boolean
    timeout?: number
    background?: boolean
    submitOnly?: boolean
    profile_name?: string
    profile_json?: string
    profile_file?: string
  }): Promise<ScheduleDecision> {
    // Security policy gate: every command executed through the MCP server
    // (ssh_exec / ssh_exec_background / ssh_schedule / ssh_command_run) funnels
    // through this one function.
    assertCommandAllowed(params.command)
    const profile = await getProfileForScheduler(params.profile_name, params.profile_json, params.profile_file)
    await daemonClient.ensureDaemon()

    const configJson = profileToLegacyConfigJson(profile)
    const connectResp = await daemonClient.connectHostJson(configJson)
    if (!connectResp.ok) {
      throw new Error(`Connection failed: ${(connectResp as any).error}`)
    }
    const { sessionId } = connectResp.data as any
    // Key scheduler state (virtual cwd, task locks) by the remote target
    // identity, not by the full config hash which includes credentials — so
    // password/private-key rotation for the same target keeps its cwd.
    const target = profile.chain[profile.chain.length - 1]
    const hostKey = targetIdentityHash({ host: target.host, port: target.port, username: target.auth.username })

    const scheduleReq = createMcpScheduleRequest({
      profile,
      sessionId,
      configHash: hostKey,
      agentId: MCP_AGENT_ID,
      command: params.command,
      cwd: params.cwd,
      reason: params.reason,
      intent: params.intent,
      cost: params.cost,
      urgency: params.urgency,
      if_busy: params.if_busy,
      scheduler: params.scheduler ?? "auto",
      timeout: params.timeout,
      force: params.force,
      background: params.background,
    })

    const request = scheduleReq as unknown as Record<string, unknown>
    const resp = params.submitOnly
      ? await daemonClient.submitSchedule(request)
      : await daemonClient.schedule(request)
    if (!resp.ok) {
      throw new Error(`Schedule failed: ${(resp as any).error}`)
    }
    return resp.data as ScheduleDecision
  }

  function formatScheduleDecisionForAgent(decision: ScheduleDecision): string {
    return jsonText(scheduleDecisionEnvelope(withDecisionCwdState(decision)))
  }

  function buildCwdState(params: { effectiveCwd?: string; virtualCwd?: string; source?: CwdSource }) {
    return makeCwdState(params)
  }

  function withDecisionCwdState(decision: ScheduleDecision): ScheduleDecision {
    const source = decision.cwdState?.source ?? (decision.effectiveCwd ? "virtual" : "none")
    const virtualCwd = decision.cwdState?.virtualCwd ?? (source === "virtual" ? decision.effectiveCwd ?? null : null)
    return {
      ...decision,
      cwdState: buildCwdState({
        effectiveCwd: decision.effectiveCwd,
        virtualCwd: virtualCwd ?? undefined,
        source,
      }),
    }
  }

  async function getProfileForScheduler(
    profileName?: string,
    profileJson?: string,
    profileFile?: string,
  ): Promise<SSHProfile> {
    let profile: SSHProfile | undefined
    if (profileName) {
      profile = profileManager.getByName(profileName) ?? profileManager.getByAlias(profileName)
      if (!profile) {
        const fileName = profileName.endsWith(".json") ? profileName : `${profileName}.json`
        profile = profileManager.loadFromFile(fileName)
      }
      if (!profile) throw new Error(`Profile not found: ${profileName}`)
      profileManager.markUsed(profile.id)
    } else if (profileFile) {
      profile = profileManager.loadFromFile(profileFile)
      if (!profile) throw new Error(`Profile file not found: ${profileFile}`)
    } else if (profileJson) {
      profile = JSON.parse(profileJson) as SSHProfile
    } else if (initialConfig) {
      profile = profileFromInitialConfig(initialConfig)
    } else {
      throw new Error("Must provide profile_name, profile_file, profile_json, or initial config")
    }
    return profile
  }

  const server = new McpServer({
    name: "ssh-tool",
    version: buildInfo.version,
  })

  function commandRegistryResponse(data: unknown, extraGuidance: string[] = []) {
    return {
      content: [{
        type: "text" as const,
        text: jsonText(mcpEnvelope("command_result", data, extraGuidance)),
      }],
    }
  }

  const ctx: McpToolContext = {
    server,
    wrapTool,
    daemonClient,
    commandRegistry,
    scheduleCommand,
    formatScheduleDecisionForAgent,
    withDecisionCwdState,
    buildCwdState,
    withReconnect,
    getProfileForScheduler,
    commandRegistryResponse,
    MCP_AGENT_ID,
  }

  registerCommandTools(ctx)

  // --- Remote execution ---
  server.tool(
    "ssh_exec",
    "Run a finite remote command. Use ssh_exec_background for services. If queued or waitTimedOut, do not rerun. Use ssh_wait_task with taskId.",
    {
      command: z.string().describe("Shell command to execute"),
      cwd: z.string().optional().describe("Working directory"),
      timeout: z.number().optional().describe("Execution timeout (ms)"),
      scheduler: z.enum(["auto", "bypass"]).optional().describe("auto by default. Both modes respect host capacity and locks."),
      reason: z.string().optional().describe("Why you are running this command (for other AI agents to see)"),
	      intent: z.enum(["inspect", "search", "test", "build", "install", "server", "deploy", "migration", "cleanup", "custom"]).optional().describe("Command intent"),
	      cost: z.enum(["tiny", "small", "medium", "large", "exclusive"]).optional().describe("Estimated cost"),
      urgency: z.enum(["low", "normal", "high", "urgent"]).optional().describe("Urgency level"),
      if_busy: z.enum(["run_anyway", "wait", "queue", "fail"]).optional().describe("run_anyway still queues at capacity or on lock conflict."),
      force: z.boolean().optional().describe("Force execution of risky commands"),
      profile_name: z.string().optional().describe("Profile name or alias"),
      profile_json: z.string().optional().describe("Inline profile JSON"),
      profile_file: z.string().optional().describe("Local profile JSON path"),
    },
    wrapTool("ssh_exec", async (params) => {
      const decision = await scheduleCommand({
        command: params.command,
        cwd: params.cwd,
        scheduler: params.scheduler,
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
        content: [{
          type: "text" as const,
          text: formatScheduleDecisionForAgent(decision),
        }],
      }
    },
  ))

  // --- File operations ---
  // MCP read-only file tools execute internally constructed, safely quoted
  // templates through the same session dialect they were built for, via the
  // trusted internal read-only path (no scheduler classifier force).
  const readOnlyExecFor = (sessionKey?: string) => (client: Client, command: string, options?: { timeout?: number }) =>
    executeTrustedReadOnlyCommand(client, command, { timeout: options?.timeout, sessionKey })

  server.tool(
    "ssh_read_file",
    "Read numbered remote text lines. Page with offset/limit. For binary or exact copies use ssh_download.",
    {
      path: z.string().describe("File path on remote server"),
      offset: z.number().optional().describe("Start line (0-based)"),
      limit: z.number().optional().describe("Max lines to read"),
      strict: z.boolean().optional().describe("Use strict POSIX fallback for limited headerless environments"),
      profile_name: z.string().optional().describe("Profile name or alias"),
      profile_json: z.string().optional().describe("Inline profile JSON"),
      profile_file: z.string().optional().describe("Local profile JSON path"),
    },
    wrapTool("ssh_read_file", async ({ path, offset, limit, strict, profile_name, profile_json, profile_file }) => {
      assertPathAllowed(path)
      const result = await withReconnect(profile_name, profile_json, profile_file, async (client, sessionKey) => {
        await assertRemotePathAllowedWithSymlinkCheck(client, path, policy ?? undefined)
        const pageSize = limit ?? (process.env.SSH_TOOL_MCP_RESPONSE === "compact" ? 200 : undefined)
        return handleMcpReadFile({
          client,
          remoteExec: readOnlyExecFor(sessionKey),
          path,
          offset,
          limit: pageSize,
          strict,
          kind: getDialect(sessionKey).kind,
        })
      })
      return { content: [{ type: "text" as const, text: jsonText(result) }] }
    },
  ))

  server.tool(
    "ssh_write_file",
    "Write remote text, creating parent directories. Use ssh_upload for binary, large or exact copies.",
    {
      path: z.string().describe("File path on remote server"),
      content: z.string().describe("Content to write"),
      mode: z.string().optional().describe("File permissions (octal string, e.g. '644')"),
      profile_name: z.string().optional().describe("Profile name or alias"),
      profile_json: z.string().optional().describe("Inline profile JSON"),
      profile_file: z.string().optional().describe("Local profile JSON path"),
    },
    wrapTool("ssh_write_file", async ({ path, content, mode, profile_name, profile_json, profile_file }) => {
      assertWriteAllowed("write file")
      assertPathAllowed(path)
      const outcome = await withReconnect(profile_name, profile_json, profile_file, async (client) => {
        await assertRemotePathAllowedWithSymlinkCheck(client, path, policy ?? undefined)
        try {
          await writeRemoteFileViaSftp(client, path, content, mode)
          return { ok: true as const }
        } catch (e) {
          if (isConnectionError(e)) throw e
          return { ok: false as const, stderr: (e as Error).message }
        }
      }, "never")
      if (!outcome.ok) {
        return { content: [{ type: "text" as const, text: jsonText(mcpErrorEnvelope("file_result", `Error writing file: ${outcome.stderr}`)) }] }
      }
      return { content: [{ type: "text" as const, text: jsonText(mcpEnvelope("file_result", { path, bytes: Buffer.byteLength(content), mode, message: `Written ${content.length} bytes to ${path}` })) }] }
    },
  ))

  server.tool(
    "ssh_list_dir",
    "List files and directories on the remote server.",
    {
      path: z.string().describe("Directory path"),
      show_hidden: z.boolean().optional().describe("Show hidden files"),
      profile_name: z.string().optional().describe("Profile name or alias"),
      profile_json: z.string().optional().describe("Inline profile JSON"),
      profile_file: z.string().optional().describe("Local profile JSON path"),
    },
    wrapTool("ssh_list_dir", async ({ path, show_hidden, profile_name, profile_json, profile_file }) => {
      assertPathAllowed(path)
      const result = await withReconnect(profile_name, profile_json, profile_file, async (client, sessionKey) => {
        await assertRemotePathAllowedWithSymlinkCheck(client, path, policy ?? undefined)
        return handleMcpListDir({
          client,
          remoteExec: readOnlyExecFor(sessionKey),
          path,
          showHidden: Boolean(show_hidden),
          kind: getDialect(sessionKey).kind,
        })
      })
      return { content: [{ type: "text" as const, text: jsonText(result) }] }
    },
  ))

  server.tool(
    "ssh_exists",
    "Check if a file or directory exists on the remote server.",
    {
      path: z.string().describe("Path to check"),
      profile_name: z.string().optional().describe("Profile name or alias"),
      profile_json: z.string().optional().describe("Inline profile JSON"),
      profile_file: z.string().optional().describe("Local profile JSON path"),
    },
    wrapTool("ssh_exists", async ({ path, profile_name, profile_json, profile_file }) => {
      assertPathAllowed(path)
      const result = await withReconnect(profile_name, profile_json, profile_file, async (client, sessionKey) => {
        await assertRemotePathAllowedWithSymlinkCheck(client, path, policy ?? undefined)
        return handleMcpExists({
          client,
          remoteExec: readOnlyExecFor(sessionKey),
          path,
          sessionKey,
        })
      })
      return { content: [{ type: "text" as const, text: jsonText(result) }] }
    },
  ))

  server.tool(
    "ssh_stat",
    "Get file/directory stats (size, permissions, timestamps) on the remote server.",
    {
      path: z.string().describe("Path to stat"),
      profile_name: z.string().optional().describe("Profile name or alias"),
      profile_json: z.string().optional().describe("Inline profile JSON"),
      profile_file: z.string().optional().describe("Local profile JSON path"),
    },
    wrapTool("ssh_stat", async ({ path, profile_name, profile_json, profile_file }) => {
      assertPathAllowed(path)
      const result = await withReconnect(profile_name, profile_json, profile_file, async (client, sessionKey) => {
        await assertRemotePathAllowedWithSymlinkCheck(client, path, policy ?? undefined)
        return handleMcpStat({
          client,
          remoteExec: readOnlyExecFor(sessionKey),
          path,
          kind: getDialect(sessionKey).kind,
        })
      })
      return { content: [{ type: "text" as const, text: jsonText(result) }] }
    },
  ))

  server.tool(
    "ssh_grep",
    "Search for patterns in files on the remote server using grep.",
    {
      pattern: z.string().describe("Search pattern (regex)"),
      path: z.string().describe("Directory or file to search"),
      glob: z.string().optional().describe("File glob pattern to filter"),
      case_insensitive: z.boolean().optional().describe("Case insensitive search"),
      profile_name: z.string().optional().describe("Profile name or alias"),
      profile_json: z.string().optional().describe("Inline profile JSON"),
      profile_file: z.string().optional().describe("Local profile JSON path"),
    },
    wrapTool("ssh_grep", async ({ pattern, path, glob, case_insensitive, profile_name, profile_json, profile_file }) => {
      assertPathAllowed(path)
      const result = await withReconnect(profile_name, profile_json, profile_file, async (client, sessionKey) => {
        await assertRemotePathAllowedWithSymlinkCheck(client, path, policy ?? undefined)
        return handleMcpGrep({
          client,
          remoteExec: readOnlyExecFor(sessionKey),
          pattern,
          path,
          glob,
          caseInsensitive: Boolean(case_insensitive),
          kind: getDialect(sessionKey).kind,
        })
      })
      return { content: [{ type: "text" as const, text: jsonText(result) }] }
    },
  ))

  server.tool(
    "ssh_find",
    "Find files and directories on the remote server.",
    {
      path: z.string().describe("Start directory"),
      name: z.string().optional().describe("Filename pattern (glob)"),
      type: z.enum(["f", "d", "l"]).optional().describe("File type: f=file, d=directory, l=symlink"),
      max_depth: z.number().optional().describe("Maximum search depth"),
      profile_name: z.string().optional().describe("Profile name or alias"),
      profile_json: z.string().optional().describe("Inline profile JSON"),
      profile_file: z.string().optional().describe("Local profile JSON path"),
    },
    wrapTool("ssh_find", async ({ path, name, type, max_depth, profile_name, profile_json, profile_file }) => {
      assertPathAllowed(path)
      const result = await withReconnect(profile_name, profile_json, profile_file, async (client, sessionKey) => {
        await assertRemotePathAllowedWithSymlinkCheck(client, path, policy ?? undefined)
        return handleMcpFind({
          client,
          remoteExec: readOnlyExecFor(sessionKey),
          path,
          name,
          type,
          maxDepth: max_depth,
          kind: getDialect(sessionKey).kind,
        })
      })
      return { content: [{ type: "text" as const, text: jsonText(result) }] }
    },
  ))

  // --- File transfer ---
  server.tool(
    "ssh_upload",
    "Binary-safe file/folder upload. A directory target keeps the basename. Prefer this over shell/base64.",
    {
      local_path: z.string().describe("Local file/folder path to upload"),
      remote_path: z.string().describe("Remote file path or directory ending in /."),
      compression_level: z.number().optional().describe("Compression level 1-9 (default: 6)"),
      overwrite: z.enum(["skip", "overwrite", "rename", "backup"]).optional().describe("Default overwrite. Use backup or rename to preserve existing files."),
      skip_symlinks: z.boolean().optional().describe("Skip symbolic links (default: false)"),
      line_ending: z.enum(["auto", "lf", "crlf", "binary"]).optional().describe("Text conversion only. Omit for binary."),
      encoding: z.enum(["auto", "utf8", "gbk", "latin1"]).optional().describe("Target encoding for text conversion only."),
      source_encoding: z.enum(["auto", "utf8", "gbk", "latin1"]).optional().describe("Text source encoding (auto assumes UTF-8)."),
      timeout: z.number().positive().optional().describe("Overall transfer deadline in milliseconds"),
      force: z.boolean().optional().describe("Override an active coordination conflict after user confirmation"),
      profile_name: z.string().optional().describe("Profile name or alias"),
      profile_json: z.string().optional().describe("Inline profile JSON"),
      profile_file: z.string().optional().describe("Local profile JSON path"),
    },
    wrapTool("ssh_upload", async ({ local_path, remote_path, compression_level, overwrite, skip_symlinks, line_ending, encoding, source_encoding, timeout, force, profile_name, profile_json, profile_file }) => {
      assertWriteAllowed("upload")
      assertPathAllowed(remote_path)
      if (!skip_symlinks) assertLocalPathSafeForTransfer(local_path, "upload")
      const outcome = await withReconnect(profile_name, profile_json, profile_file, async (client, sessionKey) => {
        const deadline = await transferDeadline(client, remote_path, timeout)
        return runCoordinatedTransfer({
          enabled: coordinationEnabled,
          client,
          sessionKey,
          identity: coordinatorIdentity,
          registrar: coordinatorRegistrar,
          registrationKey: sessionKey ?? "unknown",
          direction: "upload",
          remotePath: remote_path,
          force,
          timeoutMs: timeout,
          budget: deadline,
          execute: (remainingMs) => upload(client, local_path, remote_path, {
            compressionLevel: compression_level,
            overwrite: overwrite as any,
            skipSymlinks: skip_symlinks,
            lineEnding: line_ending as any,
            encoding: encoding as any,
            sourceEncoding: source_encoding as any,
            sessionKey,
            timeout: remainingMs ?? timeout,
          }),
        })
      }, "never")
      if (outcome.status === "needs_confirmation") {
        return {
          content: [{
            type: "text" as const,
            text: jsonText({
              ok: false,
              kind: "transfer_result",
              error: outcome.reason,
              data: {
                action: "needs_confirmation",
                success: false,
                direction: "upload",
                requestedPath: remote_path,
                reason: outcome.reason,
                summary: outcome.summary,
                coordination: outcome.coordination,
                conflicts: outcome.conflicts ?? outcome.coordination.conflicts ?? [],
              },
              agentGuidance: [
                "Coordination conflict detected. Nothing was transferred. Ask the user, then retry with force=true if confirmed.",
              ],
            }),
          }],
        }
      }
      const result = outcome.result
      const guidance = guidanceForTransferResult("upload", result)
      if (result.coordination?.warning) guidance.push(result.coordination.warning)
      return {
        content: [{
          type: "text" as const,
          text: jsonText(mcpEnvelope("transfer_result", result, guidance)),
        }],
      }
    },
  ))

  server.tool(
    "ssh_download",
    "Binary-safe download. A directory target keeps the basename. Folders extract under local_path. Prefer this over shell/base64.",
    {
      remote_path: z.string().describe("Remote file/folder path to download"),
      local_path: z.string().describe("Local destination path. For file downloads, pass an exact local file path or an existing directory to keep the remote filename; for folder downloads this is the extract directory."),
      compression_level: z.number().optional().describe("Compression level 1-9 (default: 6)"),
      overwrite: z.enum(["skip", "overwrite", "rename", "backup"]).optional().describe("Default overwrite. Use backup or rename to preserve existing files."),
      skip_symlinks: z.boolean().optional().describe("Skip symbolic links (default: false)"),
      line_ending: z.enum(["auto", "lf", "crlf", "binary"]).optional().describe("Text conversion only. Omit for binary."),
      encoding: z.enum(["auto", "utf8", "gbk", "latin1"]).optional().describe("Target encoding for text conversion only."),
      source_encoding: z.enum(["auto", "utf8", "gbk", "latin1"]).optional().describe("Text source encoding (auto assumes UTF-8)."),
      timeout: z.number().positive().optional().describe("Overall transfer deadline in milliseconds"),
      force: z.boolean().optional().describe("Override an active coordination conflict after user confirmation"),
      profile_name: z.string().optional().describe("Profile name or alias"),
      profile_json: z.string().optional().describe("Inline profile JSON"),
      profile_file: z.string().optional().describe("Local profile JSON path"),
    },
    wrapTool("ssh_download", async ({ remote_path, local_path, compression_level, overwrite, skip_symlinks, line_ending, encoding, source_encoding, timeout, force, profile_name, profile_json, profile_file }) => {
      assertPathAllowed(remote_path)
      assertLocalPathSafeForTransfer(local_path, "download")
      const outcome = await withReconnect(profile_name, profile_json, profile_file, async (client, sessionKey) => {
        const deadline = await transferDeadline(client, remote_path, timeout)
        return runCoordinatedTransfer({
          enabled: coordinationEnabled,
          client,
          sessionKey,
          identity: coordinatorIdentity,
          registrar: coordinatorRegistrar,
          registrationKey: sessionKey ?? "unknown",
          direction: "download",
          remotePath: remote_path,
          force,
          timeoutMs: timeout,
          budget: deadline,
          execute: (remainingMs) => download(client, remote_path, local_path, {
            compressionLevel: compression_level,
            overwrite: overwrite as any,
            skipSymlinks: skip_symlinks,
            lineEnding: line_ending as any,
            encoding: encoding as any,
            sourceEncoding: source_encoding as any,
            sessionKey,
            timeout: remainingMs ?? timeout,
          }),
        })
      }, "never")
      if (outcome.status === "needs_confirmation") {
        return {
          content: [{
            type: "text" as const,
            text: jsonText({
              ok: false,
              kind: "transfer_result",
              error: outcome.reason,
              data: {
                action: "needs_confirmation",
                success: false,
                direction: "download",
                requestedPath: remote_path,
                reason: outcome.reason,
                summary: outcome.summary,
                coordination: outcome.coordination,
                conflicts: outcome.conflicts ?? outcome.coordination.conflicts ?? [],
              },
              agentGuidance: [
                "Coordination conflict detected. Nothing was transferred. Ask the user, then retry with force=true if confirmed.",
              ],
            }),
          }],
        }
      }
      const result = outcome.result
      const guidance = guidanceForTransferResult("download", result)
      if (result.coordination?.warning) guidance.push(result.coordination.warning)
      return {
        content: [{
          type: "text" as const,
          text: jsonText(mcpEnvelope("transfer_result", result, guidance)),
        }],
      }
    },
  ))

  // --- Port forwarding ---
  server.tool(
    "ssh_local_forward",
    "Forward a local port to a remote service (ssh -L).",
    {
      local_port: z.number().describe("Local port to listen on"),
      remote_host: z.string().describe("Remote host to connect to (e.g., 'db-server' or '127.0.0.1')"),
      remote_port: z.number().describe("Remote port to connect to"),
      local_addr: z.string().optional().describe("Local address to bind (default: 127.0.0.1)"),
      profile_name: z.string().optional().describe("Profile name or alias"),
      profile_json: z.string().optional().describe("Inline profile JSON"),
      profile_file: z.string().optional().describe("Local profile JSON path"),
    },
    wrapTool("ssh_local_forward", async ({ local_port, remote_host, remote_port, local_addr, profile_name, profile_json, profile_file }) => {
      const entry = await getClientForProfile(profile_name, profile_json, profile_file)
      const forward = await useClient(entry, ({ forwardManager }) => forwardManager.localForward(local_addr ?? "127.0.0.1", local_port, remote_host, remote_port))
	      return { content: [{ type: "text" as const, text: jsonText(mcpEnvelope("forward_result", forward)) }] }
    },
  ))

  server.tool(
    "ssh_remote_forward",
    "Expose a local service on a remote port (ssh -R).",
    {
      remote_port: z.number().describe("Port to listen on remote server"),
      local_host: z.string().describe("Local host to forward to (e.g., '127.0.0.1')"),
      local_port: z.number().describe("Local port to forward to"),
      remote_addr: z.string().optional().describe("Remote address to bind (default: 127.0.0.1)"),
      profile_name: z.string().optional().describe("Profile name or alias"),
      profile_json: z.string().optional().describe("Inline profile JSON"),
      profile_file: z.string().optional().describe("Local profile JSON path"),
    },
    wrapTool("ssh_remote_forward", async ({ remote_port, local_host, local_port, remote_addr, profile_name, profile_json, profile_file }) => {
      const entry = await getClientForProfile(profile_name, profile_json, profile_file)
      const forward = await useClient(entry, ({ forwardManager }) => forwardManager.remoteForward(remote_addr ?? "127.0.0.1", remote_port, local_host, local_port))
	      return { content: [{ type: "text" as const, text: jsonText(mcpEnvelope("forward_result", forward)) }] }
    },
  ))

  server.tool(
    "ssh_stop_forward",
    "Stop a port forward by its ID.",
    {
      forward_id: z.string().describe("Forward ID to stop"),
      profile_name: z.string().optional().describe("Profile name or alias"),
      profile_json: z.string().optional().describe("Inline profile JSON"),
      profile_file: z.string().optional().describe("Local profile JSON path"),
    },
    wrapTool("ssh_stop_forward", async ({ forward_id, profile_name, profile_json, profile_file }) => {
      const entry = await getClientForProfile(profile_name, profile_json, profile_file)
      const stopped = await useClient(entry, ({ forwardManager }) => forwardManager.stop(forward_id))
	      return { content: [{ type: "text" as const, text: jsonText(mcpEnvelope("forward_result", { forwardId: forward_id, stopped })) }] }
    },
  ))

  server.tool(
    "ssh_list_forwards",
    "List all active port forwards.",
    {
      profile_name: z.string().optional().describe("Profile name or alias"),
      profile_json: z.string().optional().describe("Inline profile JSON"),
      profile_file: z.string().optional().describe("Local profile JSON path"),
    },
    wrapTool("ssh_list_forwards", async ({ profile_name, profile_json, profile_file }) => {
      const entry = await getClientForProfile(profile_name, profile_json, profile_file)
      const forwards = await useClient(entry, async ({ forwardManager }) => forwardManager.list())
	      return { content: [{ type: "text" as const, text: jsonText(mcpEnvelope("forward_result", { forwards })) }] }
    },
  ))

  // --- Profile management ---
  server.tool(
    "ssh_list_profiles",
    "List all available SSH profiles.",
    {},
    wrapTool("ssh_list_profiles", async () => {
      const profiles = profileManager.list()
	      return { content: [{ type: "text" as const, text: jsonText(mcpEnvelope("profile_result", { profiles: profiles.map(sanitizeProfile) })) }] }
    },
  ))

  server.tool(
    "ssh_add_profile",
    "Save an SSH profile to disk.",
    {
      name: z.string().describe("Profile name (display name)"),
      alias: z.string().optional().describe("Short alias for quick reference"),
      chain: z.string().describe("JSON string of SSH connection chain. Example: [{\"host\":\"gateway.example.com\",\"port\":22,\"username\":\"user\",\"privateKey\":\"...\"},{\"host\":\"target.example.com\",\"port\":22,\"username\":\"deploy\",\"privateKey\":\"...\"}]"),
      tags: z.array(z.string()).optional().describe("Array of tags for organization"),
    },
    wrapTool("ssh_add_profile", async ({ name, alias, chain, tags }) => {
      try {
        const chainArray = JSON.parse(chain) as Omit<SSHHostConfig, "id">[]
        const profile = profileManager.add({
          name,
          alias,
          chain: chainArray,
          tags,
        })
	        return { content: [{ type: "text" as const, text: jsonText(mcpEnvelope("profile_result", { success: true, profileId: profile.id, profile: sanitizeProfile(profile), message: `Profile '${name}' added successfully` })) }] }
	      } catch (err) {
	        return { content: [{ type: "text" as const, text: jsonText(mcpErrorEnvelope("profile_result", (err as Error).message)) }] }
	      }
    },
  ))

  server.tool(
    "ssh_remove_profile",
    "Remove an existing SSH profile by ID or name.",
    {
      profile_id: z.string().optional().describe("Profile ID to remove"),
      profile_name: z.string().optional().describe("Profile name to remove (alternative to profile_id)"),
    },
    wrapTool("ssh_remove_profile", async ({ profile_id, profile_name }) => {
      if (!profile_id && !profile_name) {
	        return { content: [{ type: "text" as const, text: jsonText(mcpErrorEnvelope("profile_result", "Must provide profile_id or profile_name")) }] }
      }

      let removed = false
      if (profile_id) {
        removed = profileManager.delete(profile_id)
      } else if (profile_name) {
        const profile = profileManager.getByName(profile_name)
        if (profile) {
          removed = profileManager.delete(profile.id)
        }
      }

      if (removed) {
	        return { content: [{ type: "text" as const, text: jsonText(mcpEnvelope("profile_result", { removed: true, message: "Profile removed successfully" })) }] }
	      } else {
	        return { content: [{ type: "text" as const, text: jsonText(mcpErrorEnvelope("profile_result", "Profile not found")) }] }
	      }
    },
  ))

  server.tool(
    "ssh_get_profile",
    "Get a specific SSH profile by ID, name, or alias.",
    {
      profile_id: z.string().optional().describe("Profile ID"),
      profile_name: z.string().optional().describe("Profile name"),
      profile_alias: z.string().optional().describe("Profile alias"),
    },
    wrapTool("ssh_get_profile", async ({ profile_id, profile_name, profile_alias }) => {
      let profile: SSHProfile | undefined

      if (profile_id) {
        profile = profileManager.get(profile_id)
      } else if (profile_name) {
        profile = profileManager.getByName(profile_name)
      } else if (profile_alias) {
        profile = profileManager.getByAlias(profile_alias)
      }

      if (profile) {
	        return { content: [{ type: "text" as const, text: jsonText(mcpEnvelope("profile_result", { profile: sanitizeProfile(profile) })) }] }
	      } else {
	        return { content: [{ type: "text" as const, text: jsonText(mcpErrorEnvelope("profile_result", "Profile not found")) }] }
	      }
    },
  ))

  // --- Session management ---
  server.tool(
    "ssh_list_sessions",
    "List this MCP server's active SSH sessions.",
    {},
    wrapTool("ssh_list_sessions", async () => {
      const sessions = gw.sessions.listSessions()
      const sessionList = sessions.map((s: any) => ({
        id: s.id,
        name: s.name,
        status: s.status,
        hops: s.hops,
        chainSummary: s.chainSummary,
        createdAt: s.createdAt,
        lastActivity: s.lastActivity,
        idleSeconds: Math.floor((Date.now() - s.lastActivity) / 1000)
      }))
	      return { content: [{ type: "text" as const, text: jsonText(mcpEnvelope("session_result", { sessions: sessionList })) }] }
    },
  ))

  server.tool(
    "ssh_disconnect",
    "Disconnect a session from ssh_list_sessions.",
    {
      session_id: z.string().describe("Session ID to disconnect"),
    },
    wrapTool("ssh_disconnect", async ({ session_id }) => {
      const session = gw.sessions.getSession(session_id)
      if (!session) {
	        return { content: [{ type: "text" as const, text: jsonText(mcpErrorEnvelope("session_result", `Session ${session_id} not found`)) }] }
	      }
	      await gw.sessions.disconnect(session_id)
	      return { content: [{ type: "text" as const, text: jsonText(mcpEnvelope("session_result", { sessionId: session_id, disconnected: true })) }] }
    },
  ))

  server.tool(
    "ssh_cd",
    "Set this agent's default cwd on one host for subsequent commands.",
    {
      path: z.string().describe("Directory path to store as this AI session's default cwd"),
      profile_name: z.string().optional().describe("Profile name or alias"),
      profile_json: z.string().optional().describe("Inline profile JSON"),
      profile_file: z.string().optional().describe("Local profile JSON path"),
    },
    wrapTool("ssh_cd", async ({ path, profile_name, profile_json, profile_file }) => {
      assertPathAllowed(path)
      const profile = await getProfileForScheduler(profile_name, profile_json, profile_file)
      await daemonClient.ensureDaemon()
      const configJson = profileToLegacyConfigJson(profile)
      const connectResp = await daemonClient.connectHostJson(configJson)
      if (!connectResp.ok) {
        return { content: [{ type: "text" as const, text: jsonText(mcpErrorEnvelope("cwd_result", `Connection failed: ${(connectResp as any).error}`)) }] }
      }
      const { sessionId } = connectResp.data as any
      const agentIdentity: AgentIdentity = { id: MCP_AGENT_ID, name: "mcp-server", clientType: "mcp" }
      const target = profile.chain[profile.chain.length - 1]
      const hostIdentity = createHostIdentity({ host: target.host, port: target.port, username: target.auth.username }, profile.name)
      const resp = await daemonClient.setCwd(agentIdentity, hostIdentity, path, sessionId)
      if (!resp.ok) {
        return { content: [{ type: "text" as const, text: jsonText(mcpErrorEnvelope("cwd_result", (resp as any).error)) }] }
      }
      const data = resp.data as any
      return {
        content: [{
          type: "text" as const,
          text: jsonText(mcpEnvelope("cwd_result", {
            success: true,
            cwd: data.cwd,
            cwdState: buildCwdState({ effectiveCwd: data.cwd, virtualCwd: data.cwd, source: "virtual" }),
            message: "已设置当前 AI 会话在该 host 上的默认 cwd；后续未显式传 cwd 的命令会使用它。",
          })),
        }],
      }
    },
  ))

  server.tool(
    "ssh_get_cwd",
    "Show the default cwd for this AI session on the target host.",
    {
      profile_name: z.string().optional().describe("Profile name or alias"),
      profile_json: z.string().optional().describe("Inline profile JSON"),
      profile_file: z.string().optional().describe("Local profile JSON path"),
    },
    wrapTool("ssh_get_cwd", async ({ profile_name, profile_json, profile_file }) => {
      const profile = await getProfileForScheduler(profile_name, profile_json, profile_file)
      await daemonClient.ensureDaemon()
      // getCwd is a purely local read of the persisted virtual cwd — it does
      // NOT need an SSH session. Connecting first would make the lookup fail
      // when the target is offline even though the cwd is still readable.
      const agentIdentity: AgentIdentity = { id: MCP_AGENT_ID, name: "mcp-server", clientType: "mcp" }
      const target = profile.chain[profile.chain.length - 1]
      const targetKey = targetIdentityHash({ host: target.host, port: target.port, username: target.auth.username })
      const hostIdentity: HostIdentity = {
        id: targetKey,
        profileKey: targetKey,
        targetHost: target.host,
        targetUser: target.auth.username,
        displayName: profile.name,
      }
      const resp = await daemonClient.getCwd(agentIdentity, hostIdentity)
      if (!resp.ok) {
        return { content: [{ type: "text" as const, text: jsonText(mcpErrorEnvelope("cwd_result", (resp as any).error)) }] }
      }
      const data = resp.data as any
      const guidance = buildCwdGuidance(data.virtualCwd)
      return {
        content: [{
          type: "text" as const,
          text: jsonText(mcpEnvelope("cwd_result", {
            ...data,
            cwdState: buildCwdState({
              effectiveCwd: data.virtualCwd ?? undefined,
              virtualCwd: data.virtualCwd ?? undefined,
              source: data.virtualCwd ? "virtual" : "none",
            }),
          }, guidance)),
        }],
      }
    },
  ))

  registerBackgroundTools(ctx)
  registerSchedulerTools(ctx)

  // Start MCP server via stdio
  const transport = new StdioServerTransport()
  await server.connect(transport)
  log("mcp", "MCP server started on stdio")

  // Direct MCP connections use the same activity rules as daemon connections.
  const sweepTimer = setInterval(async () => {
    try {
      const now = Date.now()
      const sessions = gw.listSessions()
      for (const s of sessions) {
        if (s.status === "disconnected" || s.status === "error" || gw.sessions.claimIdle(s.id, now, 10 * 60_000)) {
          const entries = [...clientCache.values()].filter(entry => entry.sessionId === s.id)
          if (entries.length) await Promise.all(entries.map(evictClientCache))
          else { try { await gw.disconnect(s.id) } catch { /* best effort */ } }
          log("mcp", `Sweeper cleaned up session ${s.id.slice(0, 8)} (previous status: ${s.status})`)
        }
      }
    } catch (err: any) {
      log("mcp", `Idle sweeper error: ${err.message}`)
    }
  }, 60_000)
  sweepTimer.unref?.()

  // Graceful shutdown
  process.on("SIGTERM", async () => {
    log("mcp", "Shutting down...")
    clearInterval(sweepTimer)
    await gw.disconnectAll()
    process.exit(0)
  })
  process.on("SIGINT", async () => {
    log("mcp", "Shutting down...")
    clearInterval(sweepTimer)
    await gw.disconnectAll()
    process.exit(0)
  })
}

main().catch((err) => {
  console.error(`[ssh-mcp] Fatal error: ${err.message}`)
  process.exit(1)
})
