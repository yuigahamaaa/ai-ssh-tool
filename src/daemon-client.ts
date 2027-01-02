/**
 * Daemon Client - IPC client for communicating with the SSH daemon
 */

import { connect, type Socket } from "net"
import { spawn } from "child_process"
import { randomUUID } from "crypto"
import { existsSync } from "fs"
import { resolve, dirname } from "path"
import { fileURLToPath } from "url"
import {
  getPipePath,
  getPipePathCandidates,
  createRequest,
  IPCSocket,
  type IPCRequest,
  type IPCResponse,
} from "./ipc-protocol.js"
import { log, logError } from "./logger.js"

export class DaemonClient {
  private pipePath: string
  private pipePathCandidates: string[]
  private socket: Socket | null = null
  private ipc: IPCSocket | null = null
  private connecting: Promise<void> | null = null
  private connectCancelled = false
  /**
   * If a connect() is in flight, disconnect() can settle that promise
   * explicitly with a "disconnected" error so the awaiter never hangs.
   * Reset to null whenever the in-flight connect settles.
   */
  private connectingReject: ((err: Error) => void) | null = null
  private ensuring: Promise<void> | null = null
  /** Last daemon identity/path observed by a successful ping; used to bind shutdown. */
  private lastInstanceId: string | undefined
  private lastInstancePath: string | undefined

  constructor(pipePath?: string | string[]) {
    this.pipePathCandidates = Array.isArray(pipePath)
      ? pipePath
      : pipePath
        ? [pipePath]
        : getPipePathCandidates()
    this.pipePath = this.pipePathCandidates[0] ?? getPipePath()
  }

  async connect(): Promise<void> {
    if (this.ipc && this.socket && !this.socket.destroyed) return
    if (this.connecting) return this.connecting

    this.connectCancelled = false
    this.connecting = this._connect()
    try {
      await this.connecting
    } finally {
      this.connecting = null
      this.connectingReject = null
    }
  }

  private async _connect(): Promise<void> {
    this.closeTransport()

    let lastError: Error | undefined
    for (const candidate of this.pipePathCandidates) {
      this.pipePath = candidate
      try {
        await this.connectToCurrentPath()
        return
      } catch (err) {
        lastError = err as Error
        this.closeTransport()
        if (this.connectCancelled) throw lastError
      }
    }
    throw lastError ?? new Error("No daemon pipe paths configured")
  }

  private async connectToCurrentPath(): Promise<void> {
    log("client", `Connecting to daemon at ${this.pipePath}`)
    this.socket = connect(this.pipePath)
    await new Promise<void>((resolve, reject) => {
      // Expose the reject handle so a concurrent disconnect() can settle
      // the in-flight connect promise instead of leaving the awaiter hanging.
      this.connectingReject = reject
      const onError = (err: Error) => {
        logError("client", "Connection failed", err)
        this.socket = null
        reject(err)
      }
      this.socket!.once("error", onError)
      this.socket!.once("connect", () => {
        this.socket!.removeListener("error", onError)
        this.ipc = new IPCSocket(this.socket!)
        this.socket!.on("error", (err) => {
          logError("client", "Socket error", err)
          this.disconnect()
        })
        this.socket!.on("close", () => {
          this.disconnect()
        })
        log("client", "Connected to daemon")
        resolve()
      })
    })
  }

  disconnect(): void {
    this.connectCancelled = true
    this.closeTransport()
  }

  private closeTransport(): void {
    // If a connect() is in flight, settle it before tearing the socket
    // down — otherwise the awaiter would hang forever (we're about to
    // remove all listeners and destroy the only transport the connect
    // promise is waiting on).
    if (this.connectingReject) {
      const reject = this.connectingReject
      this.connectingReject = null
      reject(new Error("disconnected"))
    }
    if (this.ipc) {
      this.ipc.dispose()
      this.ipc = null
    }
    if (this.socket) {
      this.socket.removeAllListeners()
      this.socket.destroy()
      this.socket = null
    }
  }

  private isConnected(): boolean {
    return this.ipc !== null && this.socket !== null && !this.socket.destroyed
  }

  async send(req: IPCRequest, timeoutMs?: number, allowReconnect = true): Promise<IPCResponse> {
    if (!this.isConnected()) {
      if (!allowReconnect) throw new Error("Daemon connection is not available and reconnect is disabled")
      await this.connect()
    }
    log("client", `Sending IPC: ${req.action}`, { id: req.id.slice(0, 8) })
    try {
      const resp = await this.ipc!.send(req, timeoutMs)
      log("client", `IPC response: ${req.action} ok=${resp.ok}`, { id: req.id.slice(0, 8) })
      return resp
    } catch (err: any) {
      if (err.message?.includes("socket closed") || err.message?.includes("EPIPE") || err.message?.includes("ECONNRESET")) {
        this.disconnect()
      }
      throw err
    }
  }

  async isRunning(): Promise<boolean> {
    try {
      await this.connect()
      const resp = await this.ping()
      return resp.ok
    } catch {
      return false
    }
  }

  async ensureDaemon(opts?: { debug?: boolean; label?: string }): Promise<void> {
    if (this.ensuring) return this.ensuring
    this.ensuring = this._ensureDaemon(opts)
    try {
      await this.ensuring
    } finally {
      this.ensuring = null
    }
  }

  private async _ensureDaemon(opts?: { debug?: boolean; label?: string }): Promise<void> {
    try {
      await this.connect()
      const resp = await this.ping()
      if (resp.ok) return
    } catch {
      // not running
    }

    await this.startDaemon({ debug: opts?.debug, label: opts?.label })

    for (let attempt = 0; attempt < 5; attempt++) {
      await sleep(500 * (attempt + 1))
      try {
        this.disconnect()
        await this.connect()
        const resp = await this.ping()
        if (resp.ok) return
      } catch {
        // retry
      }
    }
    throw new Error("Failed to start daemon after multiple attempts")
  }

  async ping(): Promise<IPCResponse> {
    const resp = await this.send(createRequest("ping"))
    if (resp.ok) {
      const id = (resp.data as any)?.instanceId
      if (typeof id === "string" && id.length > 0) {
        this.lastInstanceId = id
        this.lastInstancePath = this.pipePath
      }
    }
    return resp
  }

  async connectHost(configPath: string): Promise<IPCResponse> {
    const absPath = resolve(configPath)
    return this.send(createRequest("connect", { configPath: absPath }))
  }

  async connectHostJson(configJson: string): Promise<IPCResponse> {
    return this.send(createRequest("connectJson", { configJson }))
  }

  async exec(sessionId: string, command: string, timeout?: number): Promise<IPCResponse> {
    return this.send(createRequest("exec", { sessionId, command, timeout }), timeout ?? 60000)
  }

  async list(): Promise<IPCResponse> {
    return this.send(createRequest("list"))
  }

  async disconnectSession(sessionId: string): Promise<IPCResponse> {
    return this.send(createRequest("disconnect", { sessionId }))
  }

  /**
   * Stop the daemon and verify that the *same* daemon instance exited.
   * Returns ok=false when the outcome cannot be confirmed within the timeout;
   * never stops a replacement instance that took over the socket.
   */
  async shutdown(opts?: { timeoutMs?: number }): Promise<IPCResponse> {
    const timeoutMs = opts?.timeoutMs ?? 5000
    const deadline = Date.now() + timeoutMs
    const priorInstanceId = this.lastInstanceId
    const priorPath = this.lastInstancePath
    let instanceId: string | undefined
    let boundPath: string | undefined
    let bindError: string | undefined
    let skipSend = false

    if (!this.isConnected() && priorInstanceId && priorPath) {
      // The original transport is gone. Do not auto-reconnect/send on a
      // candidate or replacement connection; only verify the original path.
      instanceId = priorInstanceId
      boundPath = priorPath
      skipSend = true
      bindError = "original transport is no longer connected; refusing to reconnect for shutdown"
    } else {
      try {
        await this.connect()
        const pingBudget = Math.max(1, Math.min(1000, deadline - Date.now()))
        const ping = await this.send(createRequest("ping"), pingBudget, false)
        const observedId = ping.ok && typeof (ping.data as any)?.instanceId === "string"
          ? (ping.data as any).instanceId as string
          : undefined
        if (observedId) {
          if (priorInstanceId && (observedId !== priorInstanceId || (priorPath && this.pipePath !== priorPath))) {
            // Connected to a replacement/candidate instead of the observed
            // instance: never send shutdown on this transport.
            instanceId = priorInstanceId
            boundPath = priorPath ?? this.pipePath
            skipSend = true
            bindError = `connection now belongs to ${observedId}${priorPath ? ` at ${this.pipePath}` : ""}, expected ${priorInstanceId}`
          } else {
            instanceId = observedId
            boundPath = this.pipePath
          }
        } else if (ping.ok) {
          bindError = "daemon ping did not return an instanceId"
        } else {
          bindError = ping.error
        }
      } catch (err) {
        bindError = err instanceof Error ? err.message : String(err)
        if (priorInstanceId && priorPath) {
          instanceId = priorInstanceId
          boundPath = priorPath
          skipSend = true
        }
      }
    }
    if (!instanceId || !boundPath) {
      this.disconnect()
      return {
        id: "",
        ok: false,
        error: `SHUTDOWN_UNKNOWN: could not bind shutdown to a live daemon instance (${bindError ?? "no daemon instance confirmed"})`,
      }
    }
    let accepted = false
    let requestError: string | undefined
    if (skipSend) {
      this.disconnect()
      requestError = bindError ?? "refusing to send shutdown on a replacement connection"
    } else {
      const requestBudget = deadline - Date.now()
      if (requestBudget <= 0) {
        requestError = "shutdown deadline exhausted before sending request"
      } else {
        try {
          // Reuse only the transport that answered the binding ping. send(...,
          // false) refuses to auto-reconnect to another path/instance.
          const resp = await this.send(
            createRequest("shutdown", { expectedInstanceId: instanceId }),
            Math.max(1, Math.min(3000, requestBudget)),
            false,
          )
          if (resp.ok) {
            accepted = true
            const data = resp.data as { instanceId?: unknown; accepted?: unknown }
            if (typeof data?.instanceId === "string" && data.instanceId !== instanceId) {
              accepted = false
              requestError = `DAEMON_INSTANCE_MISMATCH: shutdown answered by ${data.instanceId}, expected ${instanceId}`
            }
          } else {
            requestError = resp.error
          }
        } catch (err) {
          requestError = err instanceof Error ? err.message : String(err)
        }
      }
      this.disconnect()
    }
    let lastPingInstanceId: string | undefined
    let lastError: string | undefined
    while (Date.now() < deadline) {
      const probeBudget = deadline - Date.now()
      if (probeBudget <= 0) break
      // Probe only the original bound path; never walk fallback candidates.
      const probe = await this.probeInstanceAt(boundPath, Math.min(500, probeBudget))
      if (probe.kind === "absent") {
        return {
          id: "",
          ok: true,
          data: {
            status: "stopped",
            accepted,
            stopped: true,
            instanceId,
            ...(requestError ? { requestError } : {}),
            message: "Daemon stopped.",
          },
        }
      }
      if (probe.kind === "alive") {
        lastPingInstanceId = probe.instanceId
        if (instanceId && probe.instanceId && probe.instanceId !== instanceId) {
          // The original instance exited and a replacement owns the socket.
          // Never send shutdown to the replacement.
          return {
            id: "",
            ok: true,
            data: {
              status: "stopped",
              accepted,
              stopped: true,
              instanceId,
              replacementInstanceId: probe.instanceId,
              ...(requestError ? { requestError } : {}),
              message: "Original daemon stopped; a different daemon instance is now running.",
            },
          }
        }
        if (!instanceId && probe.instanceId) {
          lastError = `could not bind shutdown to a known daemon instance (observed ${probe.instanceId})`
        }
      } else {
        lastError = probe.error
      }
      const pause = deadline - Date.now()
      if (pause > 0) await sleep(Math.min(100, pause))
    }
    this.disconnect()
    const suffix = lastPingInstanceId ? `; instance ${lastPingInstanceId} still responds` : lastError ? `; ${lastError}` : ""
    const acceptance = accepted ? "shutdown request accepted" : "shutdown request was not accepted"
    return {
      id: "",
      ok: false,
      error: `SHUTDOWN_UNKNOWN: daemon shutdown could not be confirmed within ${timeoutMs}ms (${acceptance}${requestError ? `; ${requestError}` : ""})${suffix}`,
    }
  }

  private async probeInstanceAt(
    path: string,
    timeoutMs: number,
  ): Promise<{ kind: "absent" } | { kind: "alive"; instanceId?: string } | { kind: "unknown"; error: string }> {
    return new Promise((resolveProbe) => {
      const startedAt = Date.now()
      let settled = false
      const socket = connect(path)
      const finish = (result: { kind: "absent" } | { kind: "alive"; instanceId?: string } | { kind: "unknown"; error: string }) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        try { socket.removeAllListeners() } catch {}
        try { socket.destroy() } catch {}
        resolveProbe(result)
      }
      const timer = setTimeout(() => {
        finish({ kind: "unknown", error: "probe timed out" })
      }, Math.max(1, timeoutMs))
      timer.unref?.()
      socket.once("error", (err: NodeJS.ErrnoException) => {
        const message = err?.message ?? String(err)
        if (err?.code === "ENOENT" || err?.code === "ECONNREFUSED" || /ENOENT|ECONNREFUSED/.test(message)) {
          finish({ kind: "absent" })
        } else {
          finish({ kind: "unknown", error: message })
        }
      })
      socket.once("connect", () => {
        const ipc = new IPCSocket(socket)
        const remaining = Math.max(1, Math.min(timeoutMs - (Date.now() - startedAt), timeoutMs))
        ipc.send(createRequest("ping"), remaining).then((ping) => {
          ipc.dispose()
          if (settled) return
          if (ping.ok) {
            const id = (ping.data as any)?.instanceId
            finish({ kind: "alive", ...(typeof id === "string" ? { instanceId: id } : {}) })
          } else {
            finish({ kind: "unknown", error: ping.error })
          }
        }).catch((err: any) => {
          ipc.dispose()
          const message = err instanceof Error ? err.message : String(err)
          const code = err?.code
          if (code === "ENOENT" || code === "ECONNREFUSED" || /ENOENT|ECONNREFUSED/.test(message)) {
            finish({ kind: "absent" })
          } else {
            finish({ kind: "unknown", error: message })
          }
        })
      })
    })
  }

  async schedule(req: Record<string, unknown>): Promise<IPCResponse> {
    const timeoutMs = typeof req.timeoutMs === "number" && Number.isFinite(req.timeoutMs) && req.timeoutMs > 0
      ? req.timeoutMs
      : 120_000
    const submitted = await this.submitSchedule(req)
    if (!submitted.ok && submitted.error === "Unknown action: submitSchedule") {
      // An explicit unknown-action response confirms the old daemon did
      // not dispatch. A disconnect or timeout is ambiguous and never retried.
      return this.sendScheduleRequest("schedule", req, timeoutMs + 5000, req.id as string)
    }
    if (!submitted.ok) return submitted
    const decision = submitted.data as Record<string, unknown>
    if (decision.action !== "run_now" || req.background) return submitted
    const taskId = req.id as string
    const waited = await this.sendScheduleRequest(
      "waitTask", { taskId, timeoutMs, scheduleResult: true }, timeoutMs + 5000, taskId,
    )
    if (!waited.ok) {
      return { ...submitted, data: { ...decision, status: "unknown", waitError: waited.error, reason: waited.error } }
    }
    const outcome = waited.data as Record<string, unknown>
    return { ...submitted, data: { ...decision, ...outcome, reason: outcome.reason ?? decision.reason } }
  }

  async submitSchedule(req: Record<string, unknown>): Promise<IPCResponse> {
    if (typeof req.id !== "string" || req.id.length === 0) {
      req.id = `t_${randomUUID().slice(0, 10)}`
    }
    const taskId = req.id as string
    const response = await this.sendScheduleRequest("submitSchedule", req, 5000, taskId)
    if (response.ok) {
      const decision = response.data as Record<string, unknown> | undefined
      if (!decision || ((decision.action === "queued" || decision.action === "run_now") && decision.taskId !== taskId)) {
        throw Object.assign(new Error(`Inconsistent schedule acknowledgment for taskId ${taskId}; query the original task ID.`), { taskId })
      }
    }
    return response
  }

  private async sendScheduleRequest(
    action: "submitSchedule" | "schedule" | "waitTask",
    params: Record<string, unknown>,
    timeoutMs: number,
    taskId: string,
  ): Promise<IPCResponse> {
    try {
      return await this.send(createRequest(action, params), timeoutMs)
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      throw Object.assign(new Error(
        `${action} IPC failed for taskId ${taskId}: ${message}. ` +
        `Verify with ssh_exec_status or ssh_wait_task before retrying. Do not replay the command.`,
        { cause },
      ), { taskId, code: /timed out/i.test(message) ? "IPC_TIMEOUT" : "IPC_UNKNOWN" })
    }
  }

  async queueStatus(params: { agent?: { id: string; name?: string; clientType: string }; hostId?: string; hostname?: string; limit?: number }): Promise<IPCResponse> {
    return this.send(createRequest("queueStatus", params))
  }

  async waitTask(taskId: string, timeoutMs?: number): Promise<IPCResponse> {
    const ipcTimeoutMs = timeoutMs === undefined ? 120000 : timeoutMs + 5000
    return this.send(createRequest("waitTask", { taskId, timeoutMs }), ipcTimeoutMs)
  }

  async dequeueTask(taskId: string, agent?: { id: string; name?: string; clientType: string }): Promise<IPCResponse> {
    return this.send(createRequest("dequeueTask", { taskId, agent }))
  }

  async cancelTask(taskId: string, agent?: { id: string; name?: string; clientType: string }): Promise<IPCResponse> {
    return this.send(createRequest("cancelTask", { taskId, agent }))
  }

  async getTaskOutput(taskId: string, mode?: "tail" | "full"): Promise<IPCResponse> {
    return this.send(createRequest("getTaskOutput", { taskId, mode }))
  }

  async getTaskStatus(taskId: string): Promise<IPCResponse> {
    return this.send(createRequest("getTaskStatus", { taskId }))
  }

  async cleanupOutputs(): Promise<IPCResponse> {
    return this.send(createRequest("cleanupOutputs", {}))
  }

  async setCwd(agent: { id: string; name?: string; clientType: string }, host: { id: string; profileKey: string; targetHost: string; targetUser: string; displayName: string }, cwd: string, sessionId: string): Promise<IPCResponse> {
    // Remote validation can legitimately take up to 30s (resolveRemoteCwd
    // timeout). Give the IPC request more headroom than the server-side
    // timeout so the daemon's response always arrives before the client
    // gives up — otherwise a late success would be reported as a timeout
    // while the virtual cwd has actually been updated.
    return this.send(createRequest("setCwd", { agent, host, cwd, sessionId }), 60000)
  }

  async getCwd(agent: { id: string; name?: string; clientType: string }, host: { id: string; profileKey: string; targetHost: string; targetUser: string; displayName: string }): Promise<IPCResponse> {
    return this.send(createRequest("getCwd", { agent, host }))
  }

  private async startDaemon(opts?: { debug?: boolean; label?: string }): Promise<void> {
    const daemonScript = this.findDaemonScript()
    const args = [daemonScript]
    if (opts?.debug) args.push("--debug")
    if (opts?.label) args.push("--label", opts.label)

    log("client", `Spawning daemon: node ${args.join(" ")}`)
    const child = spawn("node", args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    })
    child.unref()
  }

  private findDaemonScript(): string {
    const __dirname = dirname(fileURLToPath(import.meta.url))
    const candidates = [
      resolve(__dirname, "daemon.js"),
      resolve(__dirname, "..", "dist", "daemon.js"),
    ]

    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate
    }

    throw new Error(
      "Cannot find daemon.js. Run 'npm run build' first.\nSearched: " + candidates.join(", "),
    )
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
