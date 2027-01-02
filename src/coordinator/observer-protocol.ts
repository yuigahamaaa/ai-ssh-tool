import {
  MAX_FRAME_BYTES,
  MAX_OBSERVED_COMMAND_BYTES,
  MAX_OBSERVED_CWD_BYTES,
  MAX_OBSERVED_PROCESSES,
  type CoordinatorRequest,
  type ObservedProcess,
  type ObservedSession,
} from "./protocol.js"

export { MAX_FRAME_BYTES, MAX_OBSERVED_COMMAND_BYTES, MAX_OBSERVED_PROCESSES }

export interface ProcessSample {
  pid: number
  parentPid: number
  uid: number
  username: string
  tty?: string
  sourceAddress?: string
  cwd?: string
  command: string
  startTime?: number
}

export interface SessionSample {
  sessionId: string
  uid: number
  username: string
  tty?: string
  sourceAddress?: string
  loginAt?: number
}

export type ObservationFrame = Extract<CoordinatorRequest, { action: "submitObservation" }>

export function truncateUtf8(value: string, maxBytes: number): { value: string; truncated: boolean } {
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) return { value: "", truncated: value.length > 0 }
  const bytes = Buffer.from(value, "utf8")
  if (bytes.length <= maxBytes) return { value, truncated: false }
  let end = maxBytes
  // Do not keep a partial multi-byte code point at the end of the slice.
  while (end > 0 && end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--
  return { value: bytes.subarray(0, end).toString("utf8"), truncated: true }
}

export function classifyProcess(command: string): ObservedProcess["riskKind"] {
  const value = command.toLowerCase()
  if (/\b(systemctl|service)\b/.test(value)) return "service"
  if (/\b(docker|podman|kubectl)\b/.test(value)) return "service"
  if (/\b(git|vim|vi|nvim|emacs|sed -i|perl -i)\b/.test(value)) return "write"
  if (/\b(npm|pnpm|yarn|bun|make|cmake|cargo|mvn|gradle|go build|tsc|webpack|vite)\b/.test(value)) return "build"
  if (/\b(pytest|jest|mocha|vitest|go test|cargo test)\b/.test(value)) return "build"
  if (/\b(tar|rsync|scp|sftp)\b/.test(value)) return "transfer"
  return "read"
}

export function toObservedProcess(sample: ProcessSample, now = Date.now()): ObservedProcess {
  const command = truncateUtf8(sample.command, MAX_OBSERVED_COMMAND_BYTES)
  const startIdentity = sample.startTime === undefined ? "unknown" : String(sample.startTime)
  return {
    observationId: `${sample.pid}:${startIdentity}`,
    pid: sample.pid,
    parentPid: sample.parentPid,
    uid: sample.uid,
    username: truncateUtf8(sample.username, 128).value,
    ...(sample.tty === undefined ? {} : { tty: truncateUtf8(sample.tty, 128).value }),
    ...(sample.sourceAddress === undefined ? {} : { sourceAddress: truncateUtf8(sample.sourceAddress, 256).value }),
    ...(sample.cwd === undefined ? {} : { cwd: truncateUtf8(sample.cwd, MAX_OBSERVED_CWD_BYTES).value }),
    command: command.value,
    commandTruncated: command.truncated,
    riskKind: classifyProcess(command.value),
    firstSeenAt: now,
    lastSeenAt: now,
    source: "process-observer",
    confidence: "low",
  }
}

export function toObservedSession(sample: SessionSample, now = Date.now()): ObservedSession {
  return {
    sessionId: truncateUtf8(sample.sessionId, 256).value,
    uid: sample.uid,
    username: truncateUtf8(sample.username, 128).value,
    ...(sample.tty === undefined ? {} : { tty: truncateUtf8(sample.tty, 128).value }),
    ...(sample.sourceAddress === undefined ? {} : { sourceAddress: truncateUtf8(sample.sourceAddress, 256).value }),
    ...(sample.loginAt === undefined ? {} : { loginAt: sample.loginAt }),
    firstSeenAt: now,
    lastSeenAt: now,
  }
}

function makeFrame(
  scanId: string,
  sequence: number,
  final: boolean,
  sessions: ObservedSession[],
  processes: ObservedProcess[],
): ObservationFrame {
  return { action: "submitObservation", protocolVersion: 1, scanId, sequence, final, sessions, processes }
}

function serializedFrameBytes(
  scanId: string,
  sequence: number,
  final: boolean,
  sessions: ObservedSession[],
  processes: ObservedProcess[],
): number {
  // Include the trailing newline so the whole wire frame stays within 64 KiB.
  return Buffer.byteLength(JSON.stringify(makeFrame(scanId, sequence, final, sessions, processes)), "utf8") + 1
}

/**
 * Split one observation scan into bounded line-delimited JSON frames.
 * A single frame uses the legacy-compatible complete snapshot shape; multi-part
 * scans carry scanId, zero-based sequence, and final on the last frame.
 */
export function createObservationFrames(
  scanId: string,
  sessions: ObservedSession[],
  processes: ObservedProcess[],
  maxFrameBytes = MAX_FRAME_BYTES,
): ObservationFrame[] {
  if (!Number.isInteger(maxFrameBytes) || maxFrameBytes <= 0) throw new Error("INVALID_OBSERVATION: invalid frame size limit")
  type PendingFrame = { sessions: ObservedSession[]; processes: ObservedProcess[] }
  const frames: PendingFrame[] = []
  let current: PendingFrame = { sessions: [], processes: [] }
  const hasItems = (frame: PendingFrame): boolean => frame.sessions.length > 0 || frame.processes.length > 0
  const fits = (frame: PendingFrame): boolean =>
    serializedFrameBytes(scanId, 999999, false, frame.sessions, frame.processes) <= maxFrameBytes

  const append = (frame: PendingFrame, kind: "session" | "process", item: ObservedSession | ObservedProcess): PendingFrame =>
    kind === "session"
      ? { sessions: [...frame.sessions, item as ObservedSession], processes: frame.processes }
      : { sessions: frame.sessions, processes: [...frame.processes, item as ObservedProcess] }

  const items: Array<{ kind: "session" | "process"; item: ObservedSession | ObservedProcess }> = [
    ...sessions.map((item) => ({ kind: "session" as const, item })),
    ...processes.map((item) => ({ kind: "process" as const, item })),
  ]
  for (const { kind, item } of items) {
    let candidate = append(current, kind, item)
    if (!fits(candidate)) {
      if (hasItems(current)) {
        frames.push(current)
        current = { sessions: [], processes: [] }
        candidate = append(current, kind, item)
      }
      if (!fits(candidate)) {
        throw new Error("INVALID_OBSERVATION: single observation record exceeds frame size limit")
      }
    }
    current = candidate
  }
  if (hasItems(current) || frames.length === 0) frames.push(current)

  const result = frames.map((frame, index) => makeFrame(scanId, index, index === frames.length - 1, frame.sessions, frame.processes))
  for (const frame of result) {
    if (Buffer.byteLength(JSON.stringify(frame), "utf8") + 1 > maxFrameBytes) {
      throw new Error("INVALID_OBSERVATION: serialized observation frame exceeds size limit")
    }
  }
  return result
}
