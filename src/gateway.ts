/**
 * SSH Gateway - the main facade that ties everything together
 *
 * This is the primary API for using SSH gateway functionality.
 * It composes:
 * - SSHSessionManager (concurrent connections)
 * - ProfileManager (saved configs)
 * - Remote tools (file ops, shell exec via SSH)
 */

import { SSHSessionManager } from "./session-manager.js"
import { ProfileManager } from "./profile-manager.js"
import { createRemoteTools, type RemoteTools } from "./remote-tools.js"
import {
  detectAndCache,
  createSessionDialectToken,
  disposeSessionDialectToken,
  getSessionDialect,
  isSessionDialectTokenActive,
  releaseSessionDialect,
  tryBindSessionDialect,
  type SessionDialectToken,
} from "./remote-dialect/index.js"
import { hostIdOf } from "./remote-dialect/cache.js"
import { log } from "./logger.js"
import type {
  ConnectionOptions,
  SSHConnectionChain,
  SSHGatewayPluginConfig,
  SSHProfile,
  SSHSession,
  SSHHostConfig,
  SSHHostKeyOptions,
} from "./types.js"

export class SSHGateway {
  readonly sessions: SSHSessionManager
  readonly profiles: ProfileManager
  private activeTools = new Map<string, RemoteTools>()
  private dialectProbes = new Map<string, Promise<void>>()
  private config: SSHGatewayPluginConfig

  constructor(config?: SSHGatewayPluginConfig) {
    this.config = config ?? {}
    this.profiles = new ProfileManager(
      config?.profilesPath,
      config?.encryptPasswords ? "opencode-ssh" : undefined,
    )
    this.profiles.load()
    this.sessions = new SSHSessionManager({
      maxSessions: config?.maxSessions,
      defaultTerminalSize: config?.defaultTerminalSize,
    })

    // Clean up tools and session-bound dialect holds when sessions disconnect
    this.sessions.on("session-event", (event) => {
      if (event.type === "disconnected" || event.type === "error") {
        releaseSessionDialect(event.sessionId)
        const tools = this.activeTools.get(event.sessionId)
        if (tools) {
          tools.dispose()
          this.activeTools.delete(event.sessionId)
        }
      }
    })
  }

  /** Connect using a saved profile */
  async connectByProfile(profileIdOrName: string, name?: string): Promise<SSHSession> {
    const profile = this.profiles.get(profileIdOrName) ?? this.profiles.getByName(profileIdOrName)
    if (!profile) throw new Error(`Profile "${profileIdOrName}" not found`)

    const chain = ProfileManager.chainFromProfile(profile)
    const session = await this.connectByChain(chain, name ?? profile.name, { openShell: false })
    this.profiles.markUsed(profile.id)
    return session
  }

  /** Connect using an inline host chain */
  async connectByChain(chain: SSHConnectionChain, name?: string, options?: { openShell?: boolean }): Promise<SSHSession> {
    const opts: ConnectionOptions = {
      chain,
      name,
      timeout: this.config.connectionTimeout,
      openShell: options?.openShell ?? false,
    }
    const session = await this.sessions.connect(opts)
    // Resolve the dialect before returning the session so the first command
    // cannot race the asynchronous probe and fall back to POSIX on Windows.
    await this.probeRemoteDialect(session)
    return session
  }

  /** 连接成功后绑定远端 shell 方言到该 SSH 会话生命周期。 */
  private probeRemoteDialect(session: SSHSession): Promise<void> {
    if (!this.isSessionHealthy(session.id)) {
      releaseSessionDialect(session.id)
      return Promise.resolve()
    }
    // Reusing an already-bound healthy session must not start another probe
    // or add a second hold.
    if (getSessionDialect(session.id)) return Promise.resolve()
    const inflight = this.dialectProbes.get(session.id)
    if (inflight) return inflight
    const probe = this.runDialectProbe(session).finally(() => {
      if (this.dialectProbes.get(session.id) === probe) {
        this.dialectProbes.delete(session.id)
      }
    })
    this.dialectProbes.set(session.id, probe)
    return probe
  }

  private isSessionHealthy(sessionId: string, connection?: ReturnType<SSHSessionManager["getConnection"]>): boolean {
    const session = this.sessions.getSession(sessionId)
    if (!session || session.status !== "connected") return false
    const current = this.sessions.getConnection(sessionId)
    if (!current || !current.isConnected()) return false
    // A probe belongs to the captured connection instance; a replacement
    // connection registered under the same session id must invalidate it.
    return !connection || current === connection
  }

  private async runDialectProbe(session: SSHSession): Promise<void> {
    let release: (() => void) | undefined
    let token: SessionDialectToken | undefined
    try {
      release = this.sessions.acquireActivity(session.id)
      if (!release) {
        releaseSessionDialect(session.id)
        return
      }
      const connection = this.sessions.getConnection(session.id)
      if (!connection || !this.isSessionHealthy(session.id, connection)) {
        releaseSessionDialect(session.id)
        return
      }
      if (getSessionDialect(session.id)) return
      token = createSessionDialectToken(session.id)
      const host = connection.getFinalHost()
      const hostId = typeof connection.getHostId === "function"
        ? connection.getHostId()
        : hostIdOf(host.host, host.port, host.auth.username)
      const isActive = () =>
        isSessionDialectTokenActive(token!) && this.isSessionHealthy(session.id, connection)
      const detected = await detectAndCache(
        connection.getFinalClient(),
        host.host,
        host.port,
        host.auth.username,
        { isActive },
      )
      // A disconnect, explicit release, cache clear, or connection replacement
      // while probing must not leave or restore a ghost hold.
      if (!isActive()) {
        if (isSessionDialectTokenActive(token)) releaseSessionDialect(session.id)
        return
      }
      tryBindSessionDialect(session.id, hostId, detected, token)
    } catch (err) {
      if (!token || isSessionDialectTokenActive(token)) {
        releaseSessionDialect(session.id)
      }
      log("gateway", `dialect probe failed for session ${session.id.slice(0, 8)}: ${(err as Error).message}`)
    } finally {
      if (token) disposeSessionDialectToken(token)
      release?.()
    }
  }

  /** Explicitly release a session's bound dialect without disconnecting. */
  releaseSessionDialect(sessionId: string): boolean {
    return releaseSessionDialect(sessionId)
  }

  /** Connect using a simple inline config (convenience for direct / single-hop) */
  async connectSimple(params: {
    host: string
    port?: number
    username: string
    password?: string
    privateKey?: string
    strictHostKeyChecking?: SSHHostKeyOptions["strictHostKeyChecking"]
    knownHostsPath?: string
    /**
     * Jump hosts to connect through. If not provided, uses defaultGateways from config.
     * Pass `jumpHosts: []` explicitly to skip default gateways and connect directly.
     */
    jumpHosts?: (SSHHostKeyOptions & { host: string; port?: number; username: string; password?: string; privateKey?: string })[]
    openShell?: boolean
    name?: string
  }): Promise<SSHSession> {
    const chain = buildSimpleChain(params, this.config.defaultGateways)
    return this.connectByChain(chain, params.name, { openShell: params.openShell ?? false })
  }

  /** Connect by resolving a hostname through ~/.ssh/config */
  async connectBySSHConfig(
    hostname: string,
    overrides?: { username?: string; password?: string; privateKey?: string },
  ): Promise<SSHSession> {
    const { parseSSHConfig } = await import("./ssh-config.js")
    const sshConfig = parseSSHConfig(this.config.sshConfigPath)
    const chain = sshConfig.resolve(hostname)

    if (chain.length === 0) {
      throw new Error(`No SSH config entry found for "${hostname}"`)
    }

    // Apply overrides to the final (target) host
    if (overrides) {
      const target = chain[chain.length - 1]
      if (overrides.username) target.auth.username = overrides.username
      if (overrides.password) target.auth.password = overrides.password
      if (overrides.privateKey) target.auth.privateKey = overrides.privateKey
    }

    return this.connectByChain(chain, `ssh-config:${hostname}`, { openShell: false })
  }

  /** Get the current default gateways */
  getDefaultGateways(): NonNullable<SSHGatewayPluginConfig["defaultGateways"]> {
    return this.config.defaultGateways ?? []
  }

  /** Set or replace default gateways at runtime */
  setDefaultGateways(gateways: {
    host: string
    port?: number
    username: string
    password?: string
    privateKey?: string
    strictHostKeyChecking?: SSHHostKeyOptions["strictHostKeyChecking"]
    knownHostsPath?: string
  }[]): void {
    this.config.defaultGateways = gateways
  }

  /** Clear default gateways (connections will be direct unless jumpHosts is specified) */
  clearDefaultGateways(): void {
    this.config.defaultGateways = []
  }

  /** Get remote tools for a connected session (SFTP + exec) */
  async getRemoteTools(sessionId: string): Promise<RemoteTools> {
    // Return cached tools if available
    const existing = this.activeTools.get(sessionId)
    if (existing) return existing

    const connection = this.sessions.getConnection(sessionId)
    if (!connection) throw new Error(`Session ${sessionId} not found`)

    const release = this.sessions.acquireActivity(sessionId)
    if (!release) throw new Error(`Session ${sessionId} is not connected`)
    try {
      const client = connection.getFinalClient()
      const tools = await createRemoteTools(
        { sessionId, client, cwd: `~`, sessionKey: sessionId },
        this.config.securityPolicy,
      )
      if (this.sessions.getSession(sessionId)?.status !== "connected") {
        tools.dispose()
        throw new Error(`Session ${sessionId} is not connected`)
      }
      this.activeTools.set(sessionId, tools)
      return tools
    } finally {
      release()
    }
  }

  /** Disconnect a session and clean up its tools */
  async disconnect(sessionId: string): Promise<void> {
    releaseSessionDialect(sessionId)
    const tools = this.activeTools.get(sessionId)
    if (tools) {
      tools.dispose()
      this.activeTools.delete(sessionId)
    }
    await this.sessions.disconnect(sessionId)
  }

  /** Disconnect all sessions */
  async disconnectAll(): Promise<void> {
    for (const session of this.sessions.listSessions()) {
      releaseSessionDialect(session.id)
    }
    for (const [, tools] of this.activeTools) {
      tools.dispose()
    }
    this.activeTools.clear()
    await this.sessions.disconnectAll()
  }

  /** List all active sessions */
  listSessions(): SSHSession[] {
    return this.sessions.listSessions()
  }

  /** Save a connection as a profile */
  saveProfile(name: string, chain: Omit<SSHHostConfig, "id">[], tags?: string[]): SSHProfile {
    return this.profiles.add({ name, chain, tags })
  }
}

/** Build the hop chain for connectSimple. Exported as a pure function so the
 *  gateway-selection rules (jumpHosts over defaultGateways, empty array skips
 *  defaults) can be tested without a live SSH connection. */
export function buildSimpleChain(
  params: {
    host: string
    port?: number
    username: string
    password?: string
    privateKey?: string
    strictHostKeyChecking?: SSHHostKeyOptions["strictHostKeyChecking"]
    knownHostsPath?: string
    jumpHosts?: (SSHHostKeyOptions & { host: string; port?: number; username: string; password?: string; privateKey?: string })[]
    name?: string
  },
  defaultGateways?: (SSHHostKeyOptions & { host: string; port?: number; username: string; password?: string; privateKey?: string })[],
): SSHConnectionChain {
  const chain: SSHConnectionChain = []

  // Determine which gateways to use:
  // - If jumpHosts is explicitly provided (even empty array), use it
  // - If jumpHosts is undefined, use defaultGateways from config
  const gateways = params.jumpHosts !== undefined
    ? params.jumpHosts
    : (defaultGateways ?? [])

  // Add gateways first
  for (let i = 0; i < gateways.length; i++) {
    const gw = gateways[i]
    chain.push({
      id: `gw-${i}`,
      name: gw.host,
      host: gw.host,
      port: gw.port ?? 22,
      strictHostKeyChecking: gw.strictHostKeyChecking,
      knownHostsPath: gw.knownHostsPath,
      auth: {
        username: gw.username,
        password: gw.password,
        privateKey: gw.privateKey,
      },
    })
  }

  // Add target host last
  chain.push({
    id: "target",
    name: params.host,
    host: params.host,
    port: params.port ?? 22,
    strictHostKeyChecking: params.strictHostKeyChecking,
    knownHostsPath: params.knownHostsPath,
    auth: {
      username: params.username,
      password: params.password,
      privateKey: params.privateKey,
    },
  })

  return chain
}
