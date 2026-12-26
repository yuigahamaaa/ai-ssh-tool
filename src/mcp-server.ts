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
import { remoteExec } from "./remote-shell.js"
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
  handleMcpFind,
  handleMcpGrep,
  handleMcpListDir,
  handleMcpReadFile,
  handleMcpStat,
} from "./mcp-file-tools.js"
import { CommandRegistryStore, type CommandExecutionMode } from "./command-registry.js"
import { assertRemotePathAllowedWithSymlinkCheck, checkBlockedPath, checkReadOnly, validateCommand } from "./remote-tools.js"
import { buildInfo } from "./build-info.js"

interface HostConfig extends SSHHostKeyOptions {
  host: string
  port?: number
  username: string
  password?: string
  privateKey?: string
}

interface SshConfig {
  gateways?: HostConfig[]
  target: HostConfig
  timeout?: number
}

function loadConfig(): SshConfig | null {
  const args = process.argv.slice(2)
  let configPath: string | undefined
  let configJson: string | undefined

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--config" && i + 1 < args.length) {
      configPath = args[++i]
    } else if (args[i] === "--config-json" && i + 1 < args.length) {
      configJson = args[++i]
    } else if (args[i] === "--debug") {
      enableDebug({ label: "mcp-server" })
    }
  }

  if (configJson) {
    const config = JSON.parse(configJson) as SshConfig
    if (!config.target?.host || !config.target?.username) {
      throw new Error("Config must have target.host and target.username")
    }
    return config
  }

  if (configPath) {
    const raw = readFileSync(resolve(configPath), "utf-8")
    const config = JSON.parse(raw) as SshConfig
    if (!config.target?.host || !config.target?.username) {
      throw new Error("Config file must have target.host and target.username")
    }
    return config
  }

  return null // No default config, require profile parameter
}

/**
 * Load an optional SecurityPolicy for the MCP server from `--policy '<json>'`
 * or `--policy-file <path>`. When absent, no policy is applied (backward
 * compatible with the previous behaviour). The CLI `ssh-exec mcp` subcommand
 * forwards its arguments verbatim, so `ssh-exec mcp --policy-file policy.json`
 * works out of the box.
 */
function loadPolicy(): SecurityPolicy | null {
  const args = process.argv.slice(2)
  let policyJson: string | undefined
  let policyFile: string | undefined
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--policy" && i + 1 < args.length) policyJson = args[++i]
    else if (args[i] === "--policy-file" && i + 1 < args.length) policyFile = args[++i]
  }
  const raw = policyFile ? readFileSync(resolve(policyFile), "utf-8") : policyJson
  if (!raw) return null
  const parsed = JSON.parse(raw) as SecurityPolicy
  if (
    parsed.readOnly !== undefined && typeof parsed.readOnly !== "boolean"
    || parsed.commandWhitelist !== undefined && !Array.isArray(parsed.commandWhitelist)
    || parsed.commandBlacklist !== undefined && !Array.isArray(parsed.commandBlacklist)
    || parsed.maxCommandLength !== undefined && typeof parsed.maxCommandLength !== "number"
    || parsed.blockedPaths !== undefined && !Array.isArray(parsed.blockedPaths)
  ) {
    throw new Error("Invalid security policy: expected { readOnly?: boolean; commandWhitelist?: string[]; commandBlacklist?: string[]; maxCommandLength?: number; blockedPaths?: string[] }")
  }
  if (
    parsed.readOnly === undefined
    && parsed.commandWhitelist === undefined
    && parsed.commandBlacklist === undefined
    && parsed.maxCommandLength === undefined
    && parsed.blockedPaths === undefined
  ) {
    throw new Error("Invalid security policy: no recognized fields (readOnly / commandWhitelist / commandBlacklist / maxCommandLength / blockedPaths)")
  }
  return parsed
}

// Type for client cache entry
interface ClientCacheEntry {
  cacheKey: string
  client: any
  forwardManager: PortForwardManager
  sessionId: string
  hostId: string
}

const MCP_AGENT_ID = `mcp-${randomUUID().slice(0, 8)}`

/**
 * Guidance messages appended to ssh_get_cwd responses when no default cwd
 * exists for the current AI session on the target host. Extracted so the
 * empty-cwd guidance path is unit-testable without spinning up a full MCP
 * server + daemon.
 */
export function buildCwdGuidance(virtualCwd: string | null | undefined): string[] {
  return virtualCwd
    ? []
    : ["当前 host 上未查询到默认 cwd：可能尚未调用过 ssh_cd，或 MCP server 重启导致会话身份变化（虚拟 cwd 按 AI 会话隔离）。需要时重新调用 ssh_cd 设置。"]
}

/**
 * Reject local transfer roots that are symbolic links. Without this, an
 * upload would follow the link and ship the linked file's contents to the
 * remote host, and a download would follow the link and overwrite the
 * linked target — both letting a pre-planted symlink redirect the transfer.
 * Missing paths are allowed (a download destination that does not exist
 * yet, or an upload source that will error naturally). Only the MCP layer
 * enforces this; CLI transfers keep their existing behaviour.
 */
export function assertLocalPathSafeForTransfer(localPath: string, operation: string): void {
  try {
    if (lstatSync(localPath).isSymbolicLink()) {
      throw new Error(`${operation} local path is a symbolic link: ${localPath}. Use the real path, or set skip_symlinks to skip symlinks instead.`)
    }
  } catch (err: any) {
    if (err?.code === "ENOENT") return
    throw err
  }
}

/** SFTP 递归 mkdir（逐级；已存在则忽略；盘符段跳过）。 */
async function sftpMkdirP(client: any, dir: string): Promise<void> {
  if (!dir || dir === "/") return
  const sftp = await new Promise<any>((resolve, reject) => {
    client.sftp((err: any, s: any) => (err ? reject(err) : resolve(s)))
  })
  try {
    const parts = dir.split("/").filter(Boolean)
    let cur = dir.startsWith("/") ? "/" : ""
    for (const part of parts) {
      if (/^[A-Za-z]:$/.test(part)) {
        cur = part
        continue
      }
      cur = cur === "/" ? `/${part}` : cur ? `${cur}/${part}` : part
      await new Promise<void>((resolve, reject) => {
        sftp.mkdir(cur, (err: any) => {
          if (!err) return resolve()
          sftp.stat(cur, (statErr: any, st: any) => {
            if (!statErr && typeof st?.isDirectory === "function" && st.isDirectory()) return resolve()
            reject(err)
          })
        })
      })
    }
  } finally {
    try { sftp.end() } catch { /* best-effort */ }
  }
}

/**
 * Write a remote file via SFTP (create parent dirs + writeFile). Replaces
 * the `echo <b64> | base64 -d > path` pipeline: no ARG_MAX limit, no
 * dependence on remote base64, and works on Windows OpenSSH.
 */
export async function writeRemoteFileViaSftp(
  client: any,
  path: string,
  content: string | Buffer,
  mode?: string,
): Promise<void> {
  await sftpMkdirP(client, remoteParentDir(path))
  const fs = await createRemoteFs(client)
  try {
    await fs.writeFile(path, content, mode ? { mode: parseInt(assertOctalMode(mode), 8) } : undefined)
  } finally {
    try { fs.close() } catch { /* preserve the result of the write */ }
  }
}

/**
 * Build a remote "path exists" probe for the session's dialect.
 * posix: `test -e` (byte-identical without a sessionKey).
 * powershell: `Test-Path -LiteralPath` (no glob expansion, `''` doubling).
 * cmd: `if exist` fallback.
 */
export function buildExistsCommand(path: string, sessionKey?: string): string {
  switch (getDialect(sessionKey).kind) {
    case "powershell":
      return `if (Test-Path -LiteralPath ${psQuote(path)}) { 'exists' } else { 'not_found' }`
    case "cmd":
      // cmd 只认双引号（单引号会被当成路径字面量的一部分，永远 not_found）；
      // Windows 路径禁止 " 字符，无需内层转义。
      return `if exist "${path}" (echo exists) else (echo not_found)`
    default:
      return `test -e ${shellQuote(path)} && echo "exists" || echo "not_found"`
  }
}

/**
 * Build portable host-load commands for the session's dialect.
 * posix: Linux /proc fallback to BSD sysctl/vm_stat; process count via `ps -e`.
 * powershell: CIM Win32_OperatingSystem (boot time / memory) + process count.
 * cmd: 无原生负载命令，显式调 powershell -EncodedCommand（避免 cmd /c 内层
 *       双引号转义问题）；PS 不可用时命令 code=1，调用方按已有逻辑降级。
 */
export function buildHostLoadCommands(sessionKey?: string): { uptime: string; memory: string; proc: string } {
  const kind = getDialect(sessionKey).kind
  if (kind === "powershell") {
    return {
      uptime: "(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToString()",
      memory: "Get-CimInstance Win32_OperatingSystem | Select-Object TotalVisibleMemorySize,FreePhysicalMemory | Format-List",
      proc: "(Get-Process | Measure-Object).Count",
    }
  }
  if (kind === "cmd") {
    const ps = (script: string) => `powershell -NoProfile -EncodedCommand ${encodePS(script)}`
    return {
      uptime: ps("(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToString()"),
      memory: ps("Get-CimInstance Win32_OperatingSystem | Select-Object TotalVisibleMemorySize,FreePhysicalMemory | Format-List"),
      proc: ps("(Get-Process | Measure-Object).Count"),
    }
  }
  return {
    uptime: "cat /proc/loadavg 2>/dev/null || sysctl -n vm.loadavg",
    memory: "cat /proc/meminfo 2>/dev/null | head -n 8 || vm_stat | head -n 8",
    proc: "ps -e -o comm 2>/dev/null | wc -l || ps aux --no-headers | wc -l",
  }
}

async function main() {
  checkDeps()

  const initialConfig = loadConfig()

  const gw = new SSHGateway({
    connectionTimeout: initialConfig?.timeout ?? 15000,
    maxSessions: 10, // Allow more concurrent sessions
  })

  const policy = loadPolicy()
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
      profile = {
        id: "default",
        name: "default",
        chain: [
          ...(initialConfig.gateways || []).map((g: HostConfig) => ({
            name: g.host,
            host: g.host,
            port: g.port ?? 22,
            strictHostKeyChecking: g.strictHostKeyChecking,
            knownHostsPath: g.knownHostsPath,
            auth: {
              username: g.username,
              password: g.password,
              privateKey: g.privateKey,
            },
          })),
          {
            name: initialConfig.target.host,
            host: initialConfig.target.host,
            port: initialConfig.target.port ?? 22,
            strictHostKeyChecking: initialConfig.target.strictHostKeyChecking,
            knownHostsPath: initialConfig.target.knownHostsPath,
            auth: {
              username: initialConfig.target.username,
              password: initialConfig.target.password,
              privateKey: initialConfig.target.privateKey,
            },
          },
        ],
      } as SSHProfile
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

  async function transferTimeout(client: Client, path: string, timeout?: number): Promise<number | undefined> {
    if (timeout === undefined) {
      await assertRemotePathAllowedWithSymlinkCheck(client, path, policy ?? undefined)
      return undefined
    }
    const deadline = new TransferDeadline(timeout)
    await deadline.run("SFTP path policy check", signal => assertRemotePathAllowedWithSymlinkCheck(client, path, policy ?? undefined, signal))
    return deadline.remaining("File transfer")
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
      profile = {
        id: "default",
        name: "default",
        chain: [
          ...(initialConfig.gateways || []).map((g: HostConfig) => ({
            name: g.host,
            host: g.host,
            port: g.port ?? 22,
            strictHostKeyChecking: g.strictHostKeyChecking,
            knownHostsPath: g.knownHostsPath,
            auth: { username: g.username, password: g.password, privateKey: g.privateKey },
          })),
          {
            name: initialConfig.target.host,
            host: initialConfig.target.host,
            port: initialConfig.target.port ?? 22,
            strictHostKeyChecking: initialConfig.target.strictHostKeyChecking,
            knownHostsPath: initialConfig.target.knownHostsPath,
            auth: { username: initialConfig.target.username, password: initialConfig.target.password, privateKey: initialConfig.target.privateKey },
          },
        ],
      } as SSHProfile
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

  const commandExecutionSchema = z.object({
    mode: z.enum(["exec", "schedule", "background"]).optional().describe("How to run this command by default: background (default), schedule, or exec"),
    intent: z.enum(["inspect", "search", "test", "build", "install", "server", "deploy", "migration", "cleanup", "custom"]).optional().describe("Scheduler intent"),
    cost: z.enum(["tiny", "small", "medium", "large", "exclusive"]).optional().describe("Estimated scheduler cost"),
  })

  // --- Project command registry ---
  server.tool(
    "ssh_command_list",
    "List saved recipes before reusing a project command.",
    {
      project: z.string().optional().describe("Project name to filter by"),
    },
    wrapTool("ssh_command_list", async ({ project }) => {
      return commandRegistryResponse({
        project: project ?? null,
        commands: commandRegistry.list(project),
      }, [
        "If the command you need is missing, register it with ssh_command_register after you determine the right command/cwd/execution mode.",
      ])
    }),
  )

  server.tool(
    "ssh_command_get",
    "Get one saved command by project and name.",
    {
      project: z.string().describe("Project name"),
      name: z.string().describe("Command recipe name"),
    },
    wrapTool("ssh_command_get", async ({ project, name }) => {
      const command = commandRegistry.get(project, name)
      if (!command) {
        return commandRegistryResponse({ project, name, command: null }, [
          "No saved command found. If you discover the correct command, save it with ssh_command_register.",
        ])
      }
      return commandRegistryResponse({ command }, [
        "You can run this yourself with the appropriate SSH tool, or call ssh_command_run with run_mode=managed to let ssh-tool submit it and manage logs.",
      ])
    }),
  )

  server.tool(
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
    wrapTool("ssh_command_register", async ({ project, name, description, command, cwd, execution }) => {
      const saved = commandRegistry.register({ project, name, description, command, cwd, execution })
      return commandRegistryResponse({ command: saved }, [
        "Saved. Next time, call ssh_command_list or ssh_command_get before reconstructing this command from memory.",
      ])
    }),
  )

  server.tool(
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
    wrapTool("ssh_command_update", async ({ project, name, description, command, cwd, execution }) => {
      const updated = commandRegistry.update(project, name, { description, command, cwd, execution })
      if (!updated) {
        return commandRegistryResponse({ project, name, command: null, updated: false }, [
          "No saved command found to update. Use ssh_command_register to create it.",
        ])
      }
      return commandRegistryResponse({ command: updated, updated: true }, [
        "Updated. Future agents should use ssh_command_get/list rather than stale conversation memory.",
      ])
    }),
  )

  server.tool(
    "ssh_command_delete",
    "Delete an obsolete saved project command recipe.",
    {
      project: z.string().describe("Project name"),
      name: z.string().describe("Command recipe name"),
    },
    wrapTool("ssh_command_delete", async ({ project, name }) => {
      const deleted = commandRegistry.delete(project, name)
      return commandRegistryResponse({ project, name, deleted }, [
        deleted
          ? "Deleted. If a replacement command exists, register it with ssh_command_register."
          : "No saved command existed for this project + name.",
      ])
    }),
  )

  server.tool(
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
    wrapTool("ssh_command_run", async (params) => {
      const command = commandRegistry.get(params.project, params.name)
      if (!command) {
        return commandRegistryResponse({ project: params.project, name: params.name, command: null, run: null }, [
          "No saved command found. Use ssh_command_list to inspect available commands or ssh_command_register after discovering the right command.",
        ])
      }
      if (params.run_mode === "lookup") {
        return commandRegistryResponse({ command, run: null }, [
          "Lookup only. You may execute this manually with ssh_exec, ssh_schedule, or ssh_exec_background, or call ssh_command_run with run_mode=managed.",
        ])
      }

      const executionMode = (params.execution_mode ?? command.execution.mode) as CommandExecutionMode
      const decision = await scheduleCommand({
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
      const enrichedDecision = withDecisionCwdState(decision)
      return commandRegistryResponse({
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
  server.tool(
    "ssh_read_file",
    "Read numbered remote text lines. Page with offset/limit. For binary or exact copies use ssh_download.",
    {
      path: z.string().describe("File path on remote server"),
      offset: z.number().optional().describe("Start line (0-based)"),
      limit: z.number().optional().describe("Max lines to read"),
      profile_name: z.string().optional().describe("Profile name or alias"),
      profile_json: z.string().optional().describe("Inline profile JSON"),
      profile_file: z.string().optional().describe("Local profile JSON path"),
    },
    wrapTool("ssh_read_file", async ({ path, offset, limit, profile_name, profile_json, profile_file }) => {
      assertPathAllowed(path)
      const result = await withReconnect(profile_name, profile_json, profile_file, async (client) => {
        await assertRemotePathAllowedWithSymlinkCheck(client, path, policy ?? undefined)
        const pageSize = limit ?? (process.env.SSH_TOOL_MCP_RESPONSE === "compact" ? 200 : undefined)
        return handleMcpReadFile({ client, remoteExec, path, offset, limit: pageSize })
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
      const result = await withReconnect(profile_name, profile_json, profile_file, async (client) => {
        await assertRemotePathAllowedWithSymlinkCheck(client, path, policy ?? undefined)
        return handleMcpListDir({ client, remoteExec, path, showHidden: Boolean(show_hidden) })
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
        return remoteExec(client, buildExistsCommand(path, sessionKey), { timeout: 5000, sessionKey })
      })
      const exists = result.stdout.trim() === "exists"
      return { content: [{ type: "text" as const, text: jsonText(mcpEnvelope("file_result", { path, exists, raw: result.stdout.trim() })) }] }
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
      const result = await withReconnect(profile_name, profile_json, profile_file, async (client) => {
        await assertRemotePathAllowedWithSymlinkCheck(client, path, policy ?? undefined)
        return handleMcpStat({ client, remoteExec, path })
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
      const result = await withReconnect(profile_name, profile_json, profile_file, async (client) => {
        await assertRemotePathAllowedWithSymlinkCheck(client, path, policy ?? undefined)
        return handleMcpGrep({ client, remoteExec, pattern, path, glob, caseInsensitive: Boolean(case_insensitive) })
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
      const result = await withReconnect(profile_name, profile_json, profile_file, async (client) => {
        await assertRemotePathAllowedWithSymlinkCheck(client, path, policy ?? undefined)
        return handleMcpFind({ client, remoteExec, path, name, type, maxDepth: max_depth })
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
      profile_name: z.string().optional().describe("Profile name or alias"),
      profile_json: z.string().optional().describe("Inline profile JSON"),
      profile_file: z.string().optional().describe("Local profile JSON path"),
    },
    wrapTool("ssh_upload", async ({ local_path, remote_path, compression_level, overwrite, skip_symlinks, line_ending, encoding, source_encoding, timeout, profile_name, profile_json, profile_file }) => {
      assertWriteAllowed("upload")
      assertPathAllowed(remote_path)
      if (!skip_symlinks) assertLocalPathSafeForTransfer(local_path, "upload")
      const result = await withReconnect(profile_name, profile_json, profile_file, async (client, sessionKey) => {
        const remaining = await transferTimeout(client, remote_path, timeout)
        return upload(client, local_path, remote_path, {
          compressionLevel: compression_level,
          overwrite: overwrite as any,
          skipSymlinks: skip_symlinks,
          lineEnding: line_ending as any,
          encoding: encoding as any,
          sourceEncoding: source_encoding as any,
          sessionKey,
          timeout: remaining,
        })
      }, "never")
      return {
        content: [{
          type: "text" as const,
          text: jsonText(mcpEnvelope("transfer_result", result, guidanceForTransferResult("upload", result))),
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
      profile_name: z.string().optional().describe("Profile name or alias"),
      profile_json: z.string().optional().describe("Inline profile JSON"),
      profile_file: z.string().optional().describe("Local profile JSON path"),
    },
    wrapTool("ssh_download", async ({ remote_path, local_path, compression_level, overwrite, skip_symlinks, line_ending, encoding, source_encoding, timeout, profile_name, profile_json, profile_file }) => {
      assertPathAllowed(remote_path)
      assertLocalPathSafeForTransfer(local_path, "download")
      const result = await withReconnect(profile_name, profile_json, profile_file, async (client, sessionKey) => {
        const remaining = await transferTimeout(client, remote_path, timeout)
        return download(client, remote_path, local_path, {
          compressionLevel: compression_level,
          overwrite: overwrite as any,
          skipSymlinks: skip_symlinks,
          lineEnding: line_ending as any,
          encoding: encoding as any,
          sourceEncoding: source_encoding as any,
          sessionKey,
          timeout: remaining,
        })
      }, "never")
      return {
        content: [{
          type: "text" as const,
          text: jsonText(mcpEnvelope("transfer_result", result, guidanceForTransferResult("download", result))),
        }],
      }
    },
  ))

  // --- Background execution ---
  server.tool(
    "ssh_exec_background",
    "Start long jobs or services. Track taskId via ssh_exec_status. Never resubmit queued jobs.",
    {
      command: z.string().describe("Command to execute in background"),
      cwd: z.string().optional().describe("Working directory"),
      profile_name: z.string().optional().describe("Profile name or alias"),
      profile_json: z.string().optional().describe("Inline profile JSON"),
      profile_file: z.string().optional().describe("Local profile JSON path"),
    },
    wrapTool("ssh_exec_background", async ({ command, cwd, profile_name, profile_json, profile_file }) => {
      const decision = await scheduleCommand({
        command,
        cwd,
        scheduler: "auto",
        background: true,
        profile_name,
        profile_json,
        profile_file,
      })
      return { content: [{ type: "text" as const, text: formatScheduleDecisionForAgent(decision) }] }
    },
  ))

  server.tool(
    "ssh_exec_status",
    "Check a task. Use status for progress only, tail for diagnostics and full for complete available logs.",
    {
      task_id: z.string().describe("Scheduler task ID"),
      mode: z.enum(["tail", "full", "status"]).optional().describe("tail (default), full or status without output"),
    },
    wrapTool("ssh_exec_status", async ({ task_id, mode }) => {
      await daemonClient.ensureDaemon()
      const statusResp = await daemonClient.getTaskStatus(task_id)
      if (!statusResp.ok) {
        return { content: [{ type: "text" as const, text: jsonText(mcpErrorEnvelope("task_status", (statusResp as any).error)) }] }
      }

      if (mode === "status") {
        const task = statusResp.data as ScheduledTask
        const guidance = task.status === "completed" && !task.outputIncomplete ? [] : guidanceForTaskStatus(task)
        return { content: [{ type: "text" as const, text: jsonText(mcpEnvelope("task_status",
          { task: statusSummary(task), mode }, guidance), false) }] }
      }
      const outputResp = await daemonClient.getTaskOutput(task_id, mode)
      if (!outputResp.ok) {
        return { content: [{ type: "text" as const, text: jsonText(mcpErrorEnvelope("task_status", (outputResp as any).error)) }] }
      }

      const result = {
        task: statusResp.data as any,
        output: outputResp.data as any,
        cwdState: buildCwdState({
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

  server.tool(
    "ssh_exec_cancel",
    "Cancel a running background task.",
    {
      task_id: z.string().describe("Task ID to cancel"),
    },
    wrapTool("ssh_exec_cancel", async ({ task_id }) => {
      await daemonClient.ensureDaemon()
      const resp = await daemonClient.cancelTask(task_id, { id: MCP_AGENT_ID, clientType: "mcp" })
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

  server.tool(
    "ssh_cleanup_outputs",
    "Clean old scheduler output files. Running and queued task outputs are protected.",
    {},
    wrapTool("ssh_cleanup_outputs", async () => {
      await daemonClient.ensureDaemon()
      const resp = await daemonClient.cleanupOutputs()
      if (!resp.ok) {
        return { content: [{ type: "text" as const, text: jsonText(mcpErrorEnvelope("cleanup_result", (resp as any).error)) }] }
      }
      return { content: [{ type: "text" as const, text: jsonText(mcpEnvelope("cleanup_result", resp.data)) }] }
    },
  ))

  server.tool(
    "ssh_list_tasks",
    "List all SSH tasks (both regular exec and background tasks).",
    {
      hostname: z.string().optional().describe("Filter tasks by remote hostname"),
    },
    wrapTool("ssh_list_tasks", async ({ hostname }) => {
      await daemonClient.ensureDaemon()
      const resp = await daemonClient.queueStatus({ hostId: hostname })
      if (!resp.ok) {
        return { content: [{ type: "text" as const, text: jsonText(mcpErrorEnvelope("queue_status", (resp as any).error)) }] }
      }
      return { content: [{ type: "text" as const, text: jsonText(mcpEnvelope("queue_status", resp.data)) }] }
    },
  ))

  // --- Host load monitoring ---
  server.tool(
    "ssh_get_host_load",
    "Get remote CPU, memory, process count and scheduler state.",
    {
      profile_name: z.string().optional().describe("Profile name or alias"),
      profile_json: z.string().optional().describe("Inline profile JSON"),
      profile_file: z.string().optional().describe("Local profile JSON path"),
    },
    wrapTool("ssh_get_host_load", async ({ profile_name, profile_json, profile_file }) => {
      const profile = await getProfileForScheduler(profile_name, profile_json, profile_file)
      const target = profile.chain[profile.chain.length - 1]
      const targetKey = targetIdentityHash({ host: target.host, port: target.port, username: target.auth.username })
      const loadInfo = await withReconnect(profile_name, profile_json, profile_file, async (client, sessionKey) => {
        // hostname comes from the profile (not ssh2 private-field reflection),
        // and scheduler state is keyed by the target identity hash — querying
        // with the raw hostname would always return an empty scheduler view.
        const hostname = target.host
        const cmds = buildHostLoadCommands(sessionKey)

        const uptimeResult = await remoteExec(client, cmds.uptime, { timeout: 10000, sessionKey })
        const memResult = await remoteExec(client, cmds.memory, { timeout: 10000, sessionKey })
        const procResult = await remoteExec(client, cmds.proc, { timeout: 10000, sessionKey })
        const queueResp = await daemonClient.queueStatus({ hostId: targetKey })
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

  // --- Scheduler tools ---
  server.tool(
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
    wrapTool("ssh_schedule", async (params) => {
      const decision = await scheduleCommand({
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
        content: [{ type: "text" as const, text: formatScheduleDecisionForAgent(decision) }],
      }
    },
  ))

  server.tool(
    "ssh_queue_status",
    "Check running, queued and recent jobs, locks and virtual cwd before heavy work.",
    {
      host_id: z.string().optional().describe("Filter by host ID"),
      limit: z.number().optional().describe("Max results (default 20)"),
    },
    wrapTool("ssh_queue_status", async ({ host_id, limit }) => {
      await daemonClient.ensureDaemon()
      const resp = await daemonClient.queueStatus({ agent: { id: MCP_AGENT_ID, clientType: "mcp" }, hostId: host_id, limit })
      if (!resp.ok) {
        return { content: [{ type: "text" as const, text: jsonText(mcpErrorEnvelope("queue_status", (resp as any).error)) }] }
      }
      return {
        content: [{
          type: "text" as const,
          text: jsonText(mcpEnvelope("queue_status", {
            ...(resp.data as any),
            cwdState: buildCwdState({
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

  server.tool(
    "ssh_wait_task",
    "Wait for a scheduled task to complete, or until timeout.",
    {
      task_id: z.string().describe("Task ID to wait for"),
      timeout: z.number().optional().describe("Timeout in ms (default 30000)"),
    },
    wrapTool("ssh_wait_task", async ({ task_id, timeout }) => {
      await daemonClient.ensureDaemon()
      const resp = await daemonClient.waitTask(task_id, timeout)
      if (!resp.ok) {
        return { content: [{ type: "text" as const, text: jsonText(mcpErrorEnvelope("wait_result", (resp as any).error)) }] }
      }
      const task = resp.data as any
      const waitTimedOut = task.status === "queued" || task.status === "running"
      let output: any | undefined
      if (!waitTimedOut) {
        const outputResp = await daemonClient.getTaskOutput(task_id, "tail")
        if (outputResp.ok) output = outputResp.data
      }
      const data = {
        task,
        output,
        waitTimedOut,
        cwdState: buildCwdState({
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

  server.tool(
    "ssh_dequeue_task",
    "Remove a queued task from the scheduler before it starts.",
    {
      task_id: z.string().describe("Task ID to dequeue"),
    },
    wrapTool("ssh_dequeue_task", async ({ task_id }) => {
      await daemonClient.ensureDaemon()
      const resp = await daemonClient.dequeueTask(task_id, { id: MCP_AGENT_ID, clientType: "mcp" })
      if (!resp.ok) {
        return { content: [{ type: "text" as const, text: jsonText(mcpErrorEnvelope("dequeue_result", (resp as any).error)) }] }
      }
      return { content: [{ type: "text" as const, text: jsonText(mcpEnvelope("dequeue_result", resp.data)) }] }
    },
  ))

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
