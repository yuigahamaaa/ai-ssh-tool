/**
 * SSH Session Manager - manages multiple concurrent SSH sessions
 * Each session can independently connect to different targets through different hop chains
 */

import { createHash } from "crypto"
import { randomUUID } from "crypto"
import { EventEmitter } from "events"
import { SSHConnection } from "./connection.js"
import { SessionLifecycle } from "./session-lifecycle.js"
import { log } from "./logger.js"
import type {
  ConnectionEvent,
  ConnectionEventListener,
  ConnectionOptions,
  SSHSession,
  SessionStatus,
  TerminalSize,
} from "./types.js"

export class SSHSessionManager extends EventEmitter {
  private sessions = new Map<string, {
    connection: SSHConnection
    session: SSHSession
    lifecycle: SessionLifecycle
    listeners: ConnectionEventListener[]
  }>()

  private sessionsByProfile = new Map<string, string>()

  /** In-flight connect promises keyed by config hash. Concurrent connect
   *  requests for the same config share one underlying SSH connection
   *  instead of racing to create duplicate sessions. */
  private pendingConnects = new Map<string, Promise<SSHSession>>()

  private maxSessions: number
  private defaultTerminalSize: TerminalSize

  constructor(options?: { maxSessions?: number; defaultTerminalSize?: TerminalSize }) {
    super()
    this.maxSessions = options?.maxSessions ?? 50
    this.defaultTerminalSize = options?.defaultTerminalSize ?? { cols: 80, rows: 24 }
  }

  private generateConfigHash(chain: ConnectionOptions["chain"]): string {
    const normalized = chain.map((hop) => {
      return {
        host: hop.host,
        port: hop.port,
        username: hop.auth?.username,
        password: hop.auth?.password,
        privateKey: hop.auth?.privateKey,
        passphrase: hop.auth?.passphrase,
        agent: hop.auth?.agent,
        agentForward: hop.auth?.agentForward,
        strictHostKeyChecking: hop.strictHostKeyChecking,
        knownHostsPath: hop.knownHostsPath,
      }
    })
    return createHash("md5").update(JSON.stringify(normalized)).digest("hex").slice(0, 16)
  }

  private normalizeChain(chain: ConnectionOptions["chain"]): { host: string; port: number; username: string }[] {
    return chain.map((hop) => {
      return {
        host: hop.host,
        port: hop.port,
        username: hop.auth?.username ?? "",
      }
    })
  }

  /** Get existing session by config hash (for session reuse) */
  getSessionByHash(hash: string): SSHSession | undefined {
    const sessionId = this.sessionsByProfile.get(hash)
    if (!sessionId) return undefined
    return this.getSession(sessionId)
  }

  /** Get all sessions grouped by profile */
  getSessionsByProfile(): Map<string, SSHSession[]> {
    const result = new Map<string, SSHSession[]>()
    for (const [hash, sessionId] of this.sessionsByProfile) {
      const session = this.getSession(sessionId)
      if (session) {
        const list = result.get(hash) ?? []
        list.push(session)
        result.set(hash, list)
      }
    }
    return result
  }

  /** Remove a session entry from both indexes. With configHash, only that
   *  specific mapping is removed; without it, any profile mapping pointing
   *  at the session id is cleaned up. */
  private removeSessionEntry(sessionId: string, configHash?: string): void {
    this.sessions.delete(sessionId)
    if (configHash) {
      if (this.sessionsByProfile.get(configHash) === sessionId) {
        this.sessionsByProfile.delete(configHash)
      }
      return
    }
    for (const [hash, id] of this.sessionsByProfile) {
      if (id === sessionId) {
        this.sessionsByProfile.delete(hash)
        return
      }
    }
  }

  /** Create and connect a new SSH session */
  async connect(opts: ConnectionOptions): Promise<SSHSession> {
    // Quota counts ACTIVE sessions (connecting/connected) only. Failed
    // attempts are cleaned up immediately, so they never consume the limit.
    if (this.getActiveSessionCount() >= this.maxSessions) {
      log("sm", `Max sessions (${this.maxSessions}) reached, rejecting`)
      throw new Error(`Maximum concurrent sessions (${this.maxSessions}) reached`)
    }

    if (opts.chain.length === 0) {
      throw new Error("Connection chain cannot be empty")
    }

    const configHash = this.generateConfigHash(opts.chain)
    log("sm", `Config hash: ${configHash}, chain: ${opts.chain.map(h => h.host).join(" -> ")}`)

    if (opts.reuseSession !== false) {
      const existingSession = this.getSessionByHash(configHash)
      if (existingSession && existingSession.status === "connected") {
        log("sm", `Reusing existing session ${existingSession.id.slice(0, 8)} for config ${configHash}`)
        this.sessions.get(existingSession.id)?.lifecycle.touch()
        return existingSession
      }
      const pending = this.pendingConnects.get(configHash)
      if (pending) {
        log("sm", `Waiting on in-flight connect for config ${configHash}`)
        return pending
      }
    }

    const creation = this.createSession(opts, configHash)
    if (opts.reuseSession === false) {
      return creation
    }

    this.pendingConnects.set(configHash, creation)
    try {
      return await creation
    } finally {
      if (this.pendingConnects.get(configHash) === creation) {
        this.pendingConnects.delete(configHash)
      }
    }
  }

  private async createSession(opts: ConnectionOptions, configHash: string): Promise<SSHSession> {
    const id = randomUUID()
    log("sm", `Creating session ${id.slice(0, 8)}, chain: ${opts.chain.map(h => h.host).join(" -> ")}`)
    const chainNames = opts.chain.map((h) => h.host)
    const chainSummary = chainNames.join(" -> ")
    const name = opts.name ?? chainSummary

    const session: SSHSession = {
      id,
      name,
      status: "connecting",
      chainSummary,
      hops: opts.chain.length - 1,
      createdAt: Date.now(),
      lastActivity: Date.now(),
    }

    const connection = new SSHConnection()
    const lifecycle = new SessionLifecycle(session)
    const entry = { connection, session, lifecycle, listeners: [] as ConnectionEventListener[] }
    this.sessions.set(id, entry)
    if (opts.reuseSession !== false) {
      this.sessionsByProfile.set(configHash, id)
    }

    // Forward connection events
    connection.on("event", (event: ConnectionEvent) => {
      lifecycle.touch()
      if (entry.session.status !== "closed") {
        if (event.type === "connected") {
          entry.session.status = "connected"
        } else if (event.type === "disconnected") {
          entry.session.status = "disconnected"
        } else if (event.type === "error") {
          entry.session.status = "error"
          entry.session.error = event.error
        }
      }
      for (const listener of entry.listeners) {
        listener(event)
      }
      this.emit("session-event", event)
    })

    const terminalSize = opts.terminalSize ?? this.defaultTerminalSize

    try {
      await connection.connect({
        chain: opts.chain,
        terminalSize,
        timeout: opts.timeout,
        openShell: opts.openShell,
        sessionId: id,
      })
    } catch (err: any) {
      // Best-effort teardown of any partially established hops, then remove
      // the session from both indexes so failed attempts never accumulate.
      try {
        await connection.disconnect()
      } catch {
        // cleanup is best effort; preserve the original connection error
      }
      this.removeSessionEntry(id, configHash)
      throw err
    }

    return session
  }

  /** Disconnect a specific session */
  async disconnect(sessionId: string): Promise<void> {
    const entry = this.sessions.get(sessionId)
    if (!entry) throw new Error(`Session ${sessionId} not found`)
    log("sm", `Disconnecting session ${sessionId.slice(0, 8)}`)
    entry.lifecycle.beginClose()
    await entry.connection.disconnect()
    entry.session.status = "closed"
    this.removeSessionEntry(sessionId)

    log("sm", `Session ${sessionId.slice(0, 8)} disconnected and removed`)
  }

  /** Disconnect all sessions */
  async disconnectAll(): Promise<void> {
    const promises: Promise<void>[] = []
    for (const [, entry] of this.sessions) {
      entry.lifecycle.beginClose()
      promises.push(
        entry.connection.disconnect().then(() => {
          entry.session.status = "closed"
        })
      )
    }
    await Promise.allSettled(promises)
    this.sessions.clear()
    this.sessionsByProfile.clear()
    this.pendingConnects.clear()
  }

  /** Send data to a session's remote shell */
  async sendData(sessionId: string, data: string | Buffer): Promise<void> {
    const entry = this.sessions.get(sessionId)
    if (!entry) throw new Error(`Session ${sessionId} not found`)
    if (entry.session.status !== "connected") {
      throw new Error(`Session ${sessionId} is not connected (status: ${entry.session.status})`)
    }
    const release = entry.lifecycle.acquire()
    if (!release) throw new Error(`Session ${sessionId} is not connected`)
    try {
      await entry.connection.sendData(data)
    } finally {
      release()
    }
  }

  /** Resize the terminal for a session */
  async resize(sessionId: string, cols: number, rows: number): Promise<void> {
    const entry = this.sessions.get(sessionId)
    if (!entry) throw new Error(`Session ${sessionId} not found`)
    await entry.connection.resize(cols, rows)
  }

  /** Subscribe to events from a specific session */
  subscribe(sessionId: string, listener: ConnectionEventListener): () => void {
    const entry = this.sessions.get(sessionId)
    if (!entry) throw new Error(`Session ${sessionId} not found`)
    entry.listeners.push(listener)
    return () => {
      const idx = entry.listeners.indexOf(listener)
      if (idx >= 0) entry.listeners.splice(idx, 1)
    }
  }

  /** Get a session by ID */
  getSession(sessionId: string): SSHSession | undefined {
    return this.sessions.get(sessionId)?.session
  }

  /** List all sessions */
  listSessions(): SSHSession[] {
    return Array.from(this.sessions.values()).map((e) => ({ ...e.session }))
  }

  /** Get sessions filtered by status */
  getSessionsByStatus(status: SessionStatus): SSHSession[] {
    return this.listSessions().filter((s) => s.status === status)
  }

  /** Number of active sessions */
  get sessionCount(): number {
    return this.sessions.size
  }

  /** Number of active (connecting/connected) sessions. Failed/error sessions
   *  are excluded so they can never block new connections. */
  private getActiveSessionCount(): number {
    let count = 0
    for (const [, entry] of this.sessions) {
      if (entry.session.status === "connecting" || entry.session.status === "connected") count++
    }
    return count
  }

  /** Check if a session exists */
  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId)
  }

  /** Get last activity timestamp for a session */
  getLastActivity(sessionId: string): number | undefined {
    return this.sessions.get(sessionId)?.session.lastActivity
  }

  acquireActivity(sessionId: string): (() => void) | undefined {
    return this.sessions.get(sessionId)?.lifecycle.acquire()
  }

  claimIdle(sessionId: string, now: number, timeoutMs: number): boolean {
    return this.sessions.get(sessionId)?.lifecycle.claimIdle(now, timeoutMs) ?? false
  }

  /** Get the underlying SSHConnection for a session (for remote tools / SFTP / exec) */
  getConnection(sessionId: string): SSHConnection | undefined {
    return this.sessions.get(sessionId)?.connection
  }
}
