/**
 * IPC Protocol - shared types and framing for daemon <-> CLI communication
 * Transport: named pipe (Windows) or Unix socket (Unix)
 * Framing: newline-delimited JSON
 */

import type { Socket } from "net"
import { randomUUID } from "crypto"
import {
  getDaemonSocketPath,
  getDaemonPidPath,
  getDaemonSocketPathCandidates,
  getDaemonPidPathCandidates,
} from "./paths.js"

/**
 * Debug logger for malformed-frame diagnostics. We intentionally avoid
 * importing the project's debug-aware logger to keep the parser free of
 * side-effects that complicate unit tests. The output is gated by the
 * SSH_TOOL_DEBUG env var (matching the rest of the project).
 */
function debugLog(channel: string, message: string): void {
  if (process.env.SSH_TOOL_DEBUG === "1" || process.env.SSH_TOOL_DEBUG === "true") {
    // eslint-disable-next-line no-console
    console.error(`[${channel}] ${message}`)
  }
}

// --- Transport paths ---

export function getPipePath(): string {
  return getDaemonSocketPath()
}

export function getPidPath(): string {
  return getDaemonPidPath()
}

export function getPipePathCandidates(): string[] {
  return getDaemonSocketPathCandidates()
}

export function getPidPathCandidates(): string[] {
  return getDaemonPidPathCandidates()
}

import type { ScheduleRequest } from "./scheduler/types.js"
import type { FolderTransferOptions } from "./file-transfer.js"

// --- Request types ---

export type IPCRequest =
  | { id: string; action: "connect"; params: { configPath: string } }
  | { id: string; action: "connectJson"; params: { configJson: string } }
  | { id: string; action: "exec"; params: { sessionId: string; command: string; timeout?: number } }
  | { id: string; action: "disconnect"; params: { sessionId: string } }
  | { id: string; action: "transfer"; params: { sessionId: string; action: string; localPath: string; remotePath: string; options?: FolderTransferOptions } }
  | { id: string; action: "bgExec"; params: { sessionId: string; subcommand: string; command?: string; taskId?: string } }
  | { id: string; action: "portForward"; params: { sessionId: string; subcommand: string; type?: string; bindAddr?: string; bindPort?: number; dstAddr?: string; dstPort?: number; forwardId?: string } }
  | { id: string; action: "schedule" | "submitSchedule"; params: ScheduleRequest }
  | { id: string; action: "queueStatus"; params: { agent?: { id: string; name?: string; clientType: string }; hostId?: string; hostname?: string; limit?: number } }
  | { id: string; action: "waitTask"; params: { taskId: string; timeoutMs?: number; scheduleResult?: boolean } }
  | { id: string; action: "dequeueTask"; params: { taskId: string; agent?: { id: string; name?: string; clientType: string } } }
  | { id: string; action: "cancelTask"; params: { taskId: string; agent?: { id: string; name?: string; clientType: string } } }
  | { id: string; action: "getTaskOutput"; params: { taskId: string; mode?: string } }
  | { id: string; action: "getTaskStatus"; params: { taskId: string } }
  | { id: string; action: "cleanupOutputs"; params: Record<string, never> }
  | { id: string; action: "setCwd"; params: { agent: { id: string; name?: string; clientType: string }; host: { id: string; profileKey: string; targetHost: string; targetUser: string; displayName: string }; cwd: string; sessionId: string } }
  | { id: string; action: "getCwd"; params: { agent: { id: string; name?: string; clientType: string }; host: { id: string; profileKey: string; targetHost: string; targetUser: string; displayName: string } } }
  | { id: string; action: "list" }
  | { id: string; action: "ping" }
  | { id: string; action: "shutdown"; params?: { expectedInstanceId?: string } }

// --- Response types ---

export type IPCResponse =
  | { id: string; ok: true; data: unknown }
  | { id: string; ok: false; error: string }

// --- Message framing ---

export function encodeMessage(msg: IPCRequest | IPCResponse): string {
  return JSON.stringify(msg) + "\n"
}

/**
 * Parse newline-delimited JSON from a buffer.
 * Returns remaining unconsumed bytes.
 */
export function parseMessages(
  buffer: Buffer,
  onMessage: (msg: IPCRequest | IPCResponse) => void,
): Buffer<ArrayBuffer> {
  const str = buffer.toString("utf-8")
  const lines = str.split("\n")

  // Last element is either empty (complete) or partial data
  const remainder = lines.pop() ?? ""

  for (const line of lines) {
    if (line.trim()) {
      try {
        onMessage(JSON.parse(line))
      } catch (e) {
        // P2-7: log malformed IPC lines so debugging a corrupt client
        // or a partial frame is possible. The line is dropped (we can't
        // recover), but we record what it was.
        debugLog("ipc", `Skipped malformed IPC line (${(e as Error).message}): ${line.slice(0, 256)}`)
      }
    }
  }

  return Buffer.from(remainder, "utf-8")
}

/**
 * Incremental newline-delimited JSON parser for socket streams.
 * Keeps the partial trailing line as a string to avoid Buffer.concat on every chunk.
 */
const DEFAULT_MAX_REMAINDER_BYTES = 16 * 1024 * 1024 // 16MB

export class IPCMessageParser {
  private chunks: Buffer[] = []
  // Offset into chunks[0] of the first byte not yet consumed. After a
  // newline splits off a frame we advance this; once it reaches
  // chunks[0].length we discard that buffer. The offset only ever moves
  // forward and never wraps, so a long stream of small frames doesn't
  // keep a 10MB+ buffer alive.
  private firstChunkOffset = 0
  // Total number of unconsumed bytes currently buffered.
  private totalBytes = 0
  // Logical offset (relative to the buffered stream start) of the first
  // byte that has NOT yet been scanned for a newline. Invariant: no
  // newline exists in [0, scannedBytes). When a frame is emitted, the
  // bytes after the newline were never examined, so this resets to 0.
  private scannedBytes = 0
  private maxRemainderBytes: number

  constructor(maxRemainderBytes?: number) {
    this.maxRemainderBytes = maxRemainderBytes ?? DEFAULT_MAX_REMAINDER_BYTES
  }

  get remainderLength(): number {
    return this.totalBytes
  }

  push(
    chunk: Buffer | string,
    onMessage: (msg: IPCRequest | IPCResponse) => void,
  ): void {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk
    this.totalBytes += buf.length
    if (this.totalBytes > this.maxRemainderBytes) {
      const actualBytes = this.totalBytes
      this.chunks = []
      this.firstChunkOffset = 0
      this.totalBytes = 0
      this.scannedBytes = 0
      throw new Error(
        `IPC frame exceeded max size: ${actualBytes} bytes > ${this.maxRemainderBytes} bytes limit. ` +
        `The remote peer is sending malformed data or an oversized message without a newline terminator. ` +
        `Suggestion: reconnect to the daemon and resend the request. ` +
        `If this recurs, check for corrupt JSON or extremely large command output that should be transferred via SFTP instead.`,
      )
    }

    this.chunks.push(buf)

    // Scan for newline boundaries and emit one frame per newline.
    //
    // The critical property is that **every buffered byte is examined at
    // most once**. Two previous implementations violated this:
    //  - The original called `Buffer.concat(this.chunks)` on every push
    //    that contained a newline, turning large-frame streams (e.g. 10MB
    //    `getTaskOutput full` responses) into O(n²) copies.
    //  - A follow-up kept the chunks array but re-scanned *all* chunks
    //    from the start on every push (and re-walked them to recompute
    //    `totalBytes`), so a frame arriving as many small chunks cost
    //    O(n²) byte scans.
    //
    // Here the `scannedBytes` cursor remembers how far the previous push
    // got; appending a chunk can only introduce newlines inside the newly
    // added bytes, so we scan only from `scannedBytes`. Frames are sliced
    // out as subarray views (no copy of the remainder), and `totalBytes`
    // is maintained incrementally. Total work is O(total bytes pushed).
    let scanFrom = this.scannedBytes
    while (scanFrom < this.totalBytes) {
      const newlinePos = this.findNewline(scanFrom)
      if (newlinePos < 0) {
        // No newline in the rest of the stream; everything is scanned now.
        this.scannedBytes = this.totalBytes
        break
      }

      // Slice out the frame [0, newlinePos) and drop frame + newline from
      // the front. Bytes after the newline were never examined, so the
      // new remainder starts unscanned.
      const lineBuf = this.sliceRange(newlinePos)
      const consumed = newlinePos + 1 // frame bytes + trailing newline
      this.consumeFront(consumed)
      this.totalBytes -= consumed
      this.scannedBytes = 0
      this.emitLine(lineBuf, onMessage)
      scanFrom = 0
    }
  }

  /**
   * Return the logical offset of the first newline byte at or after
   * `absoluteStart`, or -1 if the remaining stream has no newline.
   */
  private findNewline(absoluteStart: number): number {
    if (absoluteStart >= this.totalBytes) return -1
    // Skip to the chunk containing absoluteStart.
    let remain = absoluteStart
    let ci = 0
    for (; ci < this.chunks.length; ci++) {
      const start = ci === 0 ? this.firstChunkOffset : 0
      const avail = this.chunks[ci].length - start
      if (remain < avail) break
      remain -= avail
    }
    let logicalPos = absoluteStart
    for (; ci < this.chunks.length; ci++) {
      const start = ci === 0 ? this.firstChunkOffset : 0
      const idx = this.chunks[ci].indexOf(10, start + remain)
      if (idx >= 0) return logicalPos + (idx - (start + remain))
      logicalPos += this.chunks[ci].length - start - remain
      remain = 0
    }
    return -1
  }

  /**
   * Return the buffered bytes [0, endExclusive) as a buffer. When the
   * frame fits in a single chunk this is a subarray view (no copy);
   * multi-chunk frames allocate only the frame bytes themselves.
   */
  private sliceRange(endExclusive: number): Buffer {
    const parts: Buffer[] = []
    let total = 0
    let remaining = endExclusive
    for (let ci = 0; ci < this.chunks.length && remaining > 0; ci++) {
      const c = this.chunks[ci]
      const start = ci === 0 ? this.firstChunkOffset : 0
      const take = Math.min(remaining, c.length - start)
      parts.push(c.subarray(start, start + take))
      total += take
      remaining -= take
    }
    return parts.length === 1 ? parts[0] : Buffer.concat(parts, total)
  }

  /**
   * Drop the first `count` buffered bytes (a frame plus its newline).
   */
  private consumeFront(count: number): void {
    while (count > 0 && this.chunks.length > 0) {
      const avail = this.chunks[0].length - this.firstChunkOffset
      if (count < avail) {
        this.firstChunkOffset += count
        return
      }
      count -= avail
      this.chunks.shift()
      this.firstChunkOffset = 0
    }
  }

  private emitLine(
    lineBuf: Buffer,
    onMessage: (msg: IPCRequest | IPCResponse) => void,
  ): void {
    const line = lineBuf.toString("utf8").trim()
    if (!line) return
    try {
      onMessage(JSON.parse(line))
    } catch (e) {
      // P2-7: same as the legacy split() path — log the malformed
      // frame so the daemon can tell the operator why a request was
      // dropped without a response.
      debugLog("ipc", `Skipped malformed IPC frame (${(e as Error).message}): ${line.slice(0, 256)}`)
    }
  }

  reset(): void {
    this.chunks = []
    this.firstChunkOffset = 0
    this.totalBytes = 0
    this.scannedBytes = 0
  }
}

// --- Request helpers ---

export function createRequest(
  action: IPCRequest["action"],
  params?: Record<string, unknown>,
): IPCRequest {
  const id = randomUUID()
  if (action === "connect" || action === "connectJson" || action === "exec" || action === "disconnect" || action === "transfer" || action === "bgExec" || action === "portForward" || action === "schedule" || action === "submitSchedule" || action === "queueStatus" || action === "waitTask" || action === "dequeueTask" || action === "cancelTask" || action === "getTaskOutput" || action === "getTaskStatus" || action === "cleanupOutputs" || action === "setCwd" || action === "getCwd" || action === "shutdown") {
    return { id, action, params: params as any }
  }
  return { id, action } as IPCRequest
}

/**
 * Deep-sort JSON keys to produce a canonical hash regardless of key order.
 * Accepts either a JSON string (one parse) or an already-parsed object (no
 * parse) so callers with a cached parsed tree can skip the second JSON.parse
 * the daemon previously had to do per `connect` call.
 */
export function normalizeConfig(input: string | unknown): string {
  const parsed = typeof input === "string" ? JSON.parse(input) : input
  return JSON.stringify(parsed, (_key, value) => {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return Object.keys(value as Record<string, unknown>).sort().reduce((sorted: Record<string, unknown>, key) => {
        sorted[key] = (value as Record<string, unknown>)[key]
        return sorted
      }, {})
    }
    return value
  })
}

// --- Per-socket client state ---

interface PendingRequest {
  resolve: (resp: IPCResponse) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

/**
 * Per-socket IPC client. Each instance owns its own buffer and pending map.
 * No shared global state — safe for concurrent use across multiple sockets.
 */
export class IPCSocket {
  private parser = new IPCMessageParser()
  private pending = new Map<string, PendingRequest>()
  private dataHandler: ((data: Buffer) => void) | null = null
  private closeHandler: (() => void) | null = null

  constructor(private socket: Socket) {
    // When socket closes, reject all pending requests immediately
    this.closeHandler = () => {
      this.rejectAll(new Error("IPC socket closed"))
    }
    socket.on("close", this.closeHandler)

    this.dataHandler = (data: Buffer) => {
      this.parser.push(data, (msg) => {
        const resp = msg as IPCResponse
        if (resp.id && this.pending.has(resp.id)) {
          const p = this.pending.get(resp.id)!
          clearTimeout(p.timer)
          this.pending.delete(resp.id)
          p.resolve(resp)
        }
      })
    }
    socket.on("data", this.dataHandler)
  }

  /** Send a request and wait for the matching response */
  send(req: IPCRequest, timeoutMs = 30000): Promise<IPCResponse> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(req.id)
        reject(new Error(`IPC request timed out after ${timeoutMs}ms: ${req.action}`))
      }, timeoutMs)

      this.pending.set(req.id, { resolve, reject, timer })
      this.socket.write(encodeMessage(req))
    })
  }

  /** Reject all pending requests and clean up */
  rejectAll(err: Error): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer)
      p.reject(err)
    }
    this.pending.clear()
  }

  /** Detach listeners and clean up */
  dispose(): void {
    this.rejectAll(new Error("IPC client disposed"))
    if (this.dataHandler) {
      this.socket.off("data", this.dataHandler)
      this.dataHandler = null
    }
    if (this.closeHandler) {
      this.socket.off("close", this.closeHandler)
      this.closeHandler = null
    }
    this.parser.reset()
  }
}
