import type { Socket } from "net"
import {
  IPCMessageParser,
  encodeMessage,
  type IPCRequest,
  type IPCResponse,
} from "../ipc-protocol.js"
import { log } from "../logger.js"

export type RequestLane = "control" | "light" | "exec" | "transfer" | "wait"

export interface DaemonResourceLimits {
  maxInflightPerSocket: number
  maxInflightExec: number
  maxInflightTransfers: number
  maxInflightWaits: number
}

export const DEFAULT_DAEMON_RESOURCE_LIMITS: DaemonResourceLimits = {
  maxInflightPerSocket: 16,
  maxInflightExec: 4,
  maxInflightTransfers: 2,
  maxInflightWaits: 32,
}

export interface SocketRequestState {
  inflight: number
  controlInflight: number
  closed: boolean
}

export interface DaemonIpcHandlers {
  handleConnect(req: IPCRequest & { action: "connect" }): Promise<IPCResponse>
  handleConnectJson(req: IPCRequest & { action: "connectJson" }): Promise<IPCResponse>
  handleExec(req: IPCRequest & { action: "exec" }): Promise<IPCResponse>
  handleDisconnect(req: IPCRequest & { action: "disconnect" }): Promise<IPCResponse>
  handleTransfer(req: IPCRequest & { action: "transfer" }): Promise<IPCResponse>
  handleBgExec(req: IPCRequest & { action: "bgExec" }): Promise<IPCResponse>
  handlePortForward(req: IPCRequest & { action: "portForward" }): Promise<IPCResponse>
  handleSchedule(req: IPCRequest & { action: "schedule" | "submitSchedule" }, submitOnly?: boolean): Promise<IPCResponse>
  handleQueueStatus(req: IPCRequest & { action: "queueStatus" }): IPCResponse
  handleWaitTask(req: IPCRequest & { action: "waitTask" }): Promise<IPCResponse>
  handleDequeueTask(req: IPCRequest & { action: "dequeueTask" }): IPCResponse
  handleSetCwd(req: IPCRequest & { action: "setCwd" }): Promise<IPCResponse>
  handleGetCwd(req: IPCRequest & { action: "getCwd" }): IPCResponse
  handleCancelTask(req: IPCRequest & { action: "cancelTask" }): IPCResponse
  handleGetTaskOutput(req: IPCRequest & { action: "getTaskOutput" }): IPCResponse
  handleGetTaskStatus(req: IPCRequest & { action: "getTaskStatus" }): IPCResponse
  handleCleanupOutputs(req: IPCRequest & { action: "cleanupOutputs" }): IPCResponse
  handlePing(req: IPCRequest & { action: "ping" }): IPCResponse
  handleList(req: IPCRequest & { action: "list" }): IPCResponse
  handleShutdown(socket: Socket, req: IPCRequest & { action: "shutdown" }): Promise<void>
}

export function requestLane(req: IPCRequest): RequestLane {
  if (req.action === "exec") return "exec"
  if (req.action === "transfer") return "transfer"
  if (req.action === "waitTask" || req.action === "schedule" && !req.params.background) return "wait"
  if (req.action === "ping" || req.action === "list" || req.action === "queueStatus" ||
    req.action === "getTaskStatus" || req.action === "getCwd" ||
    req.action === "cancelTask" || req.action === "dequeueTask" ||
    req.action === "bgExec" && ["status", "cancel", "list"].includes(req.params.subcommand)) {
    return "control"
  }
  return "light"
}

function laneLimit(lane: RequestLane, limits: DaemonResourceLimits): number {
  switch (lane) {
    case "exec": return limits.maxInflightExec
    case "transfer": return limits.maxInflightTransfers
    case "wait": return limits.maxInflightWaits
    case "control":
    case "light": return Number.MAX_SAFE_INTEGER
  }
}

export class DaemonIpcRouter {
  private readonly sockets = new Set<Socket>()
  private readonly socketRequestStates = new WeakMap<Socket, SocketRequestState>()
  private readonly inflightByLane: Record<RequestLane, number> = {
    control: 0,
    light: 0,
    exec: 0,
    transfer: 0,
    wait: 0,
  }

  constructor(
    private readonly handlers: DaemonIpcHandlers,
    private readonly resourceLimits: DaemonResourceLimits,
  ) {}

  closeAllSockets(): void {
    for (const socket of this.sockets) {
      try { socket.end() } catch {}
      try { socket.destroy() } catch {}
    }
    this.sockets.clear()
  }

  handleConnection(socket: Socket): void {
    this.sockets.add(socket)
    this.socketRequestStates.set(socket, { inflight: 0, controlInflight: 0, closed: false })
    const parser = new IPCMessageParser()

    socket.on("data", (data) => {
      try {
        parser.push(data, (msg) => {
          const req = msg as IPCRequest
          const acquired = this.tryAcquireRequest(socket, req)
          if ("error" in acquired) {
            this.writeResponse(socket, { id: req.id, ok: false, error: acquired.error })
            return
          }
          void this.handleRequest(socket, req)
            .catch((err) => {
              this.writeResponse(socket, { id: req.id, ok: false, error: err.message })
            })
            .finally(acquired.release)
        })
      } catch (err: any) {
        const errorResp: IPCResponse = {
          id: "max-remainder",
          ok: false,
          error: err.message,
        }
        this.writeResponse(socket, errorResp)
        socket.destroy()
      }
    })

    socket.on("error", () => {
      // client disconnected
    })

    socket.on("close", () => {
      const state = this.socketRequestStates.get(socket)
      if (state) state.closed = true
      this.sockets.delete(socket)
      parser.reset()
    })
  }

  private tryAcquireRequest(socket: Socket, req: IPCRequest): { release: () => void } | { error: string } {
    const state = this.socketRequestStates.get(socket)
    if (!state || state.closed) return { error: "RESOURCE_LIMIT_EXCEEDED: socket is closed" }
    const lane = requestLane(req)
    const counter = lane === "control" ? "controlInflight" : "inflight"
    if (state[counter] >= this.resourceLimits.maxInflightPerSocket) {
      return { error: "RESOURCE_LIMIT_EXCEEDED: too many concurrent socket requests; retry shortly" }
    }
    if (this.inflightByLane[lane] >= laneLimit(lane, this.resourceLimits)) {
      return { error: `RESOURCE_LIMIT_EXCEEDED: too many concurrent ${lane} requests; retry shortly` }
    }
    state[counter]++
    this.inflightByLane[lane]++
    let released = false
    return {
      release: () => {
        if (released) return
        released = true
        state[counter]--
        this.inflightByLane[lane]--
      },
    }
  }

  writeResponse(socket: Socket, resp: IPCResponse): void {
    const state = this.socketRequestStates.get(socket)
    if (!state || state.closed || socket.destroyed) return
    socket.write(encodeMessage(resp))
  }

  writeResponseAndFlush(socket: Socket, resp: IPCResponse): Promise<void> {
    const state = this.socketRequestStates.get(socket)
    if (!state || state.closed || socket.destroyed) return Promise.resolve()
    return new Promise<void>((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(finish, 100)
      timer.unref?.()
      try {
        socket.write(encodeMessage(resp), finish)
      } catch {
        finish()
      }
    })
  }

  private async handleRequest(socket: Socket, req: IPCRequest): Promise<void> {
    log("daemon", `IPC request: ${req.action}`, { id: req.id.slice(0, 8) })
    let resp: IPCResponse
    switch (req.action) {
      case "ping":
        resp = this.handlers.handlePing(req)
        break
      case "connect":
        resp = await this.handlers.handleConnect(req)
        break
      case "connectJson":
        resp = await this.handlers.handleConnectJson(req)
        break
      case "exec":
        resp = await this.handlers.handleExec(req)
        break
      case "disconnect":
        resp = await this.handlers.handleDisconnect(req)
        break
      case "list":
        resp = this.handlers.handleList(req)
        break
      case "shutdown":
        await this.handlers.handleShutdown(socket, req)
        return
      case "transfer":
        resp = await this.handlers.handleTransfer(req)
        break
      case "bgExec":
        resp = await this.handlers.handleBgExec(req)
        break
      case "portForward":
        resp = await this.handlers.handlePortForward(req)
        break
      case "submitSchedule":
        resp = await this.handlers.handleSchedule(req, true)
        break
      case "schedule":
        resp = await this.handlers.handleSchedule(req, false)
        break
      case "queueStatus":
        resp = this.handlers.handleQueueStatus(req)
        break
      case "waitTask":
        resp = await this.handlers.handleWaitTask(req)
        break
      case "dequeueTask":
        resp = this.handlers.handleDequeueTask(req)
        break
      case "setCwd":
        resp = await this.handlers.handleSetCwd(req)
        break
      case "getCwd":
        resp = this.handlers.handleGetCwd(req)
        break
      case "cancelTask":
        resp = this.handlers.handleCancelTask(req)
        break
      case "getTaskOutput":
        resp = this.handlers.handleGetTaskOutput(req)
        break
      case "getTaskStatus":
        resp = this.handlers.handleGetTaskStatus(req)
        break
      case "cleanupOutputs":
        resp = this.handlers.handleCleanupOutputs(req)
        break
      default:
        resp = { id: (req as unknown as { id?: string }).id ?? "", ok: false, error: `Unknown action: ${(req as { action?: string }).action}` }
    }
    this.writeResponse(socket, resp)
  }
}
