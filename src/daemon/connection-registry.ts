import { createHash } from "crypto"
import { readFileSync } from "fs"
import type { SSHGateway } from "../gateway.js"
import { normalizeConfig } from "../ipc-protocol.js"
import { targetIdentityHash } from "../scheduler/connection-contract.js"
import { log } from "../logger.js"

export interface DaemonSession {
  sessionId: string
  configHash: string
  /** Remote target host recorded by the daemon from the bound config. */
  hostname?: string
  targetHash?: string
}

interface CachedConfig {
  hash: string
  mtime: number
  content: string
  parsed?: Record<string, unknown>
}

export interface ConnectionRegistryOptions {
  gateway: SSHGateway
  sessionMap: Map<string, DaemonSession>
  cleanupSession: (sessionId: string) => Promise<void>
  onConnectionReady: (configHash: string) => void
  isStopping: () => boolean
}

export interface ConnectResult {
  sessionId: string
  configHash: string
  reused: boolean
}

function mapLegacyHost(host: any): {
  host: string
  port: number
  username: string
  password?: string
  privateKey?: string
  strictHostKeyChecking?: any
  knownHostsPath?: string
} {
  return {
    host: host.host,
    port: host.port ?? 22,
    username: host.username,
    password: host.password,
    privateKey: host.privateKey,
    strictHostKeyChecking: host.strictHostKeyChecking,
    knownHostsPath: host.knownHostsPath,
  }
}

export function buildLegacyConnectConfig(config: any, name: string) {
  return {
    ...mapLegacyHost(config.target),
    jumpHosts: (config.gateways ?? []).map((g: any) => mapLegacyHost(g)),
    name,
  }
}

export class DaemonConnectionRegistry {
  private configCache = new Map<string, CachedConfig>()
  private pendingConnects = new Map<string, Promise<ConnectResult>>()

  constructor(private readonly options: ConnectionRegistryOptions) {}

  async settlePendingConnects(): Promise<void> {
    const pending = Array.from(this.pendingConnects.values())
    this.pendingConnects.clear()
    if (pending.length > 0) await Promise.allSettled(pending)
  }

  private async cleanupErrorSessions(): Promise<void> {
    const { gateway, sessionMap, cleanupSession } = this.options
    for (const [, entry] of sessionMap) {
      const session = gateway.sessions.getSession(entry.sessionId)
      if (session && session.status === "error") {
        gateway.disconnect(entry.sessionId).catch((err) => log("daemon", `disconnect error session ${entry.sessionId.slice(0, 8)} failed: ${err.message}`))
        void cleanupSession(entry.sessionId)
      }
    }
    for (const session of gateway.sessions.getSessionsByStatus("error")) {
      gateway.disconnect(session.id).catch((err) => log("daemon", `disconnect error session ${session.id.slice(0, 8)} failed: ${err.message}`))
      void cleanupSession(session.id)
    }
  }

  private reuseExisting(configHash: string): boolean {
    const existing = this.options.sessionMap.get(configHash)
    if (!existing) return false
    const session = this.options.gateway.sessions.getSession(existing.sessionId)
    const connection = this.options.gateway.sessions.getConnection(existing.sessionId)
    if (session?.status === "connected" && connection?.isConnected()) {
      this.options.gateway.sessions.acquireActivity(existing.sessionId)?.()
      this.options.onConnectionReady(configHash)
      return true
    }
    this.options.sessionMap.delete(configHash)
    if (session) {
      this.options.gateway.disconnect(existing.sessionId).catch((err) => log("daemon", `disconnect stale session ${existing.sessionId.slice(0, 8)} failed: ${err.message}`))
      void this.options.cleanupSession(existing.sessionId)
    }
    return false
  }

  private withPendingConnect(
    configHash: string,
    connect: () => Promise<ConnectResult>,
  ): Promise<ConnectResult> {
    if (this.options.isStopping()) {
      return Promise.reject(new Error("Daemon is shutting down"))
    }
    const inflight = this.pendingConnects.get(configHash)
    if (inflight) return inflight
    const task = connect().finally(() => {
      if (this.pendingConnects.get(configHash) === task) {
        this.pendingConnects.delete(configHash)
      }
    })
    this.pendingConnects.set(configHash, task)
    return task
  }

  private async connectNew(
    config: any,
    configHash: string,
  ): Promise<ConnectResult> {
    try {
      return await this.withPendingConnect(configHash, async () => {
        const session = await this.options.gateway.connectSimple(
          buildLegacyConnectConfig(config, `daemon-${config.target.host}`),
        )
        this.options.sessionMap.set(configHash, {
          sessionId: session.id,
          configHash,
          targetHash: targetIdentityHash({ host: config.target.host, port: config.target.port ?? 22, username: config.target.username }),
          hostname: config.target.host,
        })
        this.options.onConnectionReady(configHash)
        return { sessionId: session.id, configHash, reused: false }
      })
    } catch (err) {
      await this.cleanupErrorSessions()
      throw err
    }
  }

  async connectFromConfigFile(configPath: string): Promise<ConnectResult> {
    if (this.options.isStopping()) throw new Error("Daemon is shutting down")
    const stat = (await import("fs/promises")).stat
    const statResult = await stat(configPath)
    const cached = this.configCache.get(configPath)
    let configHash: string
    let config: any
    if (cached && cached.mtime === statResult.mtimeMs) {
      configHash = cached.hash
      config = cached.parsed
    } else {
      const configContent = readFileSync(configPath, "utf-8")
      const parsed = JSON.parse(configContent)
      const normalized = normalizeConfig(parsed)
      configHash = createHash("md5").update(normalized).digest("hex")
      config = parsed
      this.configCache.set(configPath, { hash: configHash, mtime: statResult.mtimeMs, content: configContent, parsed })
    }
    if (this.reuseExisting(configHash)) {
      return { sessionId: this.options.sessionMap.get(configHash)!.sessionId, configHash, reused: true }
    }
    if (!config.target?.host || !config.target?.username) {
      throw new Error("Config must have target.host and target.username")
    }
    return this.connectNew(config, configHash)
  }

  async connectFromConfigJson(configJson: string): Promise<ConnectResult> {
    if (this.options.isStopping()) throw new Error("Daemon is shutting down")
    const normalized = normalizeConfig(configJson)
    const configHash = createHash("md5").update(normalized).digest("hex")
    if (this.reuseExisting(configHash)) {
      return { sessionId: this.options.sessionMap.get(configHash)!.sessionId, configHash, reused: true }
    }
    const config = JSON.parse(configJson)
    if (!config.target?.host || !config.target?.username) {
      throw new Error("Config must have target.host and target.username")
    }
    return this.connectNew(config, configHash)
  }

  resolveTaskConnection(task: { sessionId: string; hostId: string; connectionKey?: string }) {
    const direct = this.options.gateway.sessions.getConnection(task.sessionId)
    const pinned = task.connectionKey ? this.options.sessionMap.get(task.connectionKey) : undefined
    if (direct?.isConnected() && (!task.connectionKey || pinned?.sessionId === task.sessionId)) return direct
    // Older records lack a configuration binding. Only an unambiguous
    // target match can be used for those records.
    const legacyEntries = task.connectionKey ? [] : Array.from(this.options.sessionMap.values())
      .filter(entry => entry.targetHash === task.hostId || entry.configHash === task.hostId)
    const entry = task.connectionKey ? pinned : legacyEntries.length === 1 ? legacyEntries[0] : undefined
    if (entry) {
      const rebound = this.options.gateway.sessions.getConnection(entry.sessionId)
      if (rebound && rebound.isConnected()) {
        task.sessionId = entry.sessionId
        return rebound
      }
    }
    return undefined
  }

  isTaskConnectionReady(task: { hostId: string; connectionKey?: string }): boolean {
    const connectionKey = task.connectionKey
    if (!connectionKey) return false
    const entry = this.options.sessionMap.get(connectionKey)
    if (!entry) return false
    if (task.hostId && entry.targetHash && entry.targetHash !== task.hostId) return false
    const connection = this.options.gateway.sessions.getConnection(entry.sessionId)
    if (!connection || typeof connection.isConnected !== "function" || !connection.isConnected()) return false
    const session = this.options.gateway.sessions.getSession?.(entry.sessionId)
    if (session && session.status !== "connected") return false
    return true
  }
}
