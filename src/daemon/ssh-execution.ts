import type { Client, ClientChannel } from "ssh2"
import { StringDecoder } from "string_decoder"
import { getDialect } from "../remote-dialect/index.js"
import { log, logError } from "../logger.js"
import type { ScheduledTask, TaskRunner, TaskRunResult } from "../scheduler/types.js"

const BACKGROUND_HANDLE_TIMEOUT_MS = 5 * 60 * 1000
const PID_MARKER_PREFIX = "SSH_TOOL_PID:"

/**
 * Incrementally decodes one output stream (UTF-8 code points may be split
 * across chunks) and optionally strips/captures the dialect PID marker even
 * when the marker itself is split across arbitrary chunk boundaries.
 */
export class IncrementalOutputFilter {
  private decoder = new StringDecoder("utf8")
  private pending = ""
  private ended = false
  private markerResolved = false

  constructor(
    private readonly onText: (text: string) => void,
    private readonly tryCapturePid?: (pid: number) => boolean,
  ) {}

  write(chunk: Buffer): void {
    if (this.ended) return
    const text = this.decoder.write(chunk)
    if (!text) return
    if (!this.tryCapturePid || this.markerResolved) {
      this.onText(text)
      return
    }
    this.pending += text
    this.drain(false)
  }

  end(): void {
    if (this.ended) return
    this.ended = true
    const tail = this.decoder.end()
    if (tail) {
      if (this.tryCapturePid && !this.markerResolved) this.pending += tail
      else this.onText(tail)
    }
    if (this.tryCapturePid && !this.markerResolved) {
      this.drain(true)
      if (this.pending) {
        const rest = this.pending
        this.pending = ""
        this.onText(rest)
      }
    } else if (this.pending) {
      const rest = this.pending
      this.pending = ""
      this.onText(rest)
    }
  }

  private drain(final: boolean): void {
    if (!this.tryCapturePid || this.markerResolved) {
      if (this.pending) {
        const text = this.pending
        this.pending = ""
        this.onText(text)
      }
      return
    }
    while (this.pending.length > 0) {
      const idx = this.pending.indexOf(PID_MARKER_PREFIX)
      if (idx < 0) {
        if (final) {
          const text = this.pending
          this.pending = ""
          this.onText(text)
          return
        }
        let keep = 0
        const max = Math.min(this.pending.length, PID_MARKER_PREFIX.length - 1)
        for (let len = max; len > 0; len--) {
          if (PID_MARKER_PREFIX.startsWith(this.pending.slice(-len))) {
            keep = len
            break
          }
        }
        const emitLen = this.pending.length - keep
        if (emitLen > 0) {
          const text = this.pending.slice(0, emitLen)
          this.pending = this.pending.slice(emitLen)
          this.onText(text)
        }
        return
      }
      if (idx > 0) {
        const text = this.pending.slice(0, idx)
        this.pending = this.pending.slice(idx)
        this.onText(text)
        continue
      }
      if (this.pending.length <= PID_MARKER_PREFIX.length) {
        if (final) {
          const text = this.pending
          this.pending = ""
          this.markerResolved = true
          this.onText(text)
        }
        return
      }
      const rest = this.pending.slice(PID_MARKER_PREFIX.length)
      const digitMatch = /^(\d+)/.exec(rest)
      if (!digitMatch) {
        const text = this.pending
        this.pending = ""
        this.markerResolved = true
        this.onText(text)
        return
      }
      const digits = digitMatch[1]
      const afterDigits = rest.slice(digits.length)
      if ((afterDigits.length === 0 || afterDigits === "\r") && !final) return
      const pid = parseInt(digits, 10)
      let consume = PID_MARKER_PREFIX.length + digits.length
      if (this.pending[consume] === "\r" && this.pending[consume + 1] === "\n") consume += 2
      else if (this.pending[consume] === "\n") consume += 1
      else if (this.pending[consume] === "\r" && final) consume += 1
      const captured = this.tryCapturePid(pid)
      if (captured) {
        this.pending = this.pending.slice(consume)
        this.markerResolved = true
      } else {
        const text = this.pending
        this.pending = ""
        this.markerResolved = true
        this.onText(text)
        return
      }
    }
  }
}

export interface ScheduledStreamHandle {
  promise: Promise<TaskRunResult>
  stop: () => void
}

function execScheduledStreamSingle(
  client: Client,
  command: string,
  timeoutMs: number,
  onOutput?: (stdout: string, stderr: string) => void,
  onPid?: (pid: number) => void,
  sessionKey?: string,
  cwd?: string,
): ScheduledStreamHandle {
  let stopHandle: () => void = () => {}
  const promise = new Promise<TaskRunResult>((resolve, reject) => {
    const wrappedCommand = getDialect(sessionKey).buildExec(command, cwd ? { cwd } : undefined)
    let pid: number | null = null
    let pidCaptured = false
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    let streamRef: ClientChannel | null = null
    const capturePid = (value: number): boolean => {
      if (pidCaptured) return false
      pid = value
      pidCaptured = true
      onPid?.(value)
      return true
    }
    const stdoutFilter = new IncrementalOutputFilter((text) => {
      if (!settled) onOutput?.(text, "")
    })
    const stderrFilter = new IncrementalOutputFilter((text) => {
      if (!settled) onOutput?.("", text)
    }, capturePid)
    let filtersEnded = false
    const finishFilters = (): void => {
      if (filtersEnded) return
      filtersEnded = true
      stdoutFilter.end()
      stderrFilter.end()
    }

    const settle = (fn: () => void): void => {
      if (settled) return
      settled = true
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      fn()
    }
    stopHandle = () => {
      if (settled) return
      settle(() => resolve({ code: 130, stdout: "", stderr: "", signal: "SIGTERM" }))
      if (pid) {
        const killCmd = getDialect(sessionKey).buildKill(pid)
        try { client.exec(killCmd, () => {}) } catch {}
      }
      if (streamRef) {
        try { streamRef.close() } catch {}
      }
    }

    timer = setTimeout(() => {
      if (settled) return
      finishFilters()
      settle(() => resolve({ code: 124, stdout: "", stderr: "", signal: "TERM", timedOut: true }))
      if (pid) {
        const killCmd = getDialect(sessionKey).buildKill(pid)
        try { client.exec(killCmd, () => {}) } catch {}
      }
      if (streamRef) {
        try { streamRef.close() } catch {}
      }
    }, timeoutMs)

    try {
      client.exec(wrappedCommand, (err: Error | undefined, stream: ClientChannel) => {
        if (err) {
          settle(() => reject(new Error(`Failed to exec: ${err.message}`)))
          return
        }
        streamRef = stream
        if (settled) {
          try { stream.close() } catch {}
          return
        }

        stream.on("data", (data: Buffer) => {
          if (!settled) stdoutFilter.write(data)
        })

        stream.stderr.on("data", (data: Buffer) => {
          if (settled) return
          stderrFilter.write(data)
        })

        stream.on("close", (code?: number, signal?: string) => {
          if (settled) return
          finishFilters()
          if (code === undefined) {
            settle(() => reject(new Error("Stream closed without an exit code (connection may have dropped)")))
            return
          }
          settle(() => resolve({ code, stdout: "", stderr: "", signal }))
        })

        stream.on("error", (streamErr: Error) => {
          if (settled) return
          settle(() => reject(new Error(`Stream error: ${streamErr.message}`)))
        })
      })
    } catch (err) {
      settle(() => reject(err instanceof Error ? err : new Error(String(err))))
    }
  })
  return { promise, stop: () => stopHandle() }
}

export function execScheduledStreamHandle(
  client: Client,
  command: string,
  timeoutMs: number,
  onOutput?: (stdout: string, stderr: string) => void,
  onPid?: (pid: number) => void,
  cwd?: string,
  sessionKey?: string,
): ScheduledStreamHandle {
  // Keep the entire user command in one remote shell. Splitting on `;` here
  // changes shell state and makes the timeout apply once per segment. The
  // dialect wrapper owns cwd construction so Windows never receives a POSIX
  // `cd ... &&` prefix.
  return execScheduledStreamSingle(client, command, timeoutMs, onOutput, onPid, sessionKey, cwd)
}

export async function execScheduledStream(
  client: Client,
  command: string,
  timeoutMs: number,
  onOutput?: (stdout: string, stderr: string) => void,
  onPid?: (pid: number) => void,
  cwd?: string,
  sessionKey?: string,
): Promise<{ code: number; stdout: string; stderr: string; signal?: string }> {
  return execScheduledStreamHandle(client, command, timeoutMs, onOutput, onPid, cwd, sessionKey).promise
}

export interface DaemonConnectionView {
  getFinalClient(): Client
  getHostId?(): string
  isConnected(): boolean
}

export interface DaemonTaskRunnerHost {
  resolveConnection(task: Pick<ScheduledTask, "sessionId" | "hostId" | "connectionKey">): DaemonConnectionView | undefined
  acquireSessionActivity(sessionId: string): () => void
  getConnection(sessionId: string): DaemonConnectionView | undefined
}

export function createDaemonTaskRunner(host: DaemonTaskRunnerHost): TaskRunner {
  return {
    start: (task, onOutput) => {
      const conn = host.resolveConnection(task)
      if (!conn) return Promise.reject(new Error(`Session ${task.sessionId} not found for scheduled task`))
      const release = host.acquireSessionActivity(task.sessionId)
      try {
        const handle = execScheduledStreamHandle(
          conn.getFinalClient(),
          task.command,
          task.timeoutMs ?? 120_000,
          onOutput,
          (pid) => { task.pid = pid },
          task.effectiveCwd,
          conn.getHostId?.() ?? task.hostId,
        )
        return Object.assign(handle.promise.finally(release), { stop: handle.stop })
      } catch (err) {
        release()
        throw err
      }
    },
    cancel: (task) => {
      if (!task.pid) return false
      const direct = host.getConnection(task.sessionId)
      if (!direct || !direct.isConnected()) return false
      const client = direct.getFinalClient()
      const killCmd = getDialect(direct.getHostId?.()).buildKill(task.pid, { group: true })
      client.exec(killCmd, () => {})
      return true
    },
    startBackground: (
      task: ScheduledTask,
      onOutput: (stdout: string, stderr: string) => void,
      onClose: (code: number, signal?: string, timedOut?: boolean) => void,
    ) => {
      const conn = host.resolveConnection(task)
      if (!conn) throw new Error(`Session ${task.sessionId} not found for background task`)
      const client = conn.getFinalClient()
      const hostId = conn.getHostId?.() ?? task.hostId

      const wrappedCommand = getDialect(hostId).buildBackground(task.command, task.effectiveCwd ? { cwd: task.effectiveCwd } : undefined)
      const release = host.acquireSessionActivity(task.sessionId)

      let currentPid: number | null = null
      let pidCaptured = false
      let closed = false
      let stream: ClientChannel | null = null
      let timeoutId: ReturnType<typeof setTimeout> | null = null
      let execStartTimeout: ReturnType<typeof setTimeout> | null = null
      const handleTimeoutMs = typeof task.timeoutMs === "number" && Number.isFinite(task.timeoutMs) && task.timeoutMs > 0
        ? task.timeoutMs
        : BACKGROUND_HANDLE_TIMEOUT_MS

      const clearTimers = (): void => {
        if (timeoutId) { clearTimeout(timeoutId); timeoutId = null }
        if (execStartTimeout) { clearTimeout(execStartTimeout); execStartTimeout = null }
      }

      const finalize = (code: number, signal?: string, timedOut?: boolean) => {
        if (closed) return
        closed = true
        clearTimers()
        if (stream) { try { stream.close() } catch { /* best-effort */ } }
        release()
        onClose(code, signal, timedOut)
      }

      const killPid = (): void => {
        if (!currentPid) return
        try {
          const killCmd = getDialect(hostId).buildKill(currentPid, { group: true })
          client.exec(killCmd, () => {})
        } catch { /* best-effort */ }
      }

      const capturePid = (value: number): boolean => {
        if (pidCaptured) return false
        pidCaptured = true
        currentPid = value
        task.pid = value
        return true
      }
      const stdoutFilter = new IncrementalOutputFilter((text) => {
        if (!closed) onOutput(text, "")
      }, capturePid)
      const stderrFilter = new IncrementalOutputFilter((text) => {
        if (!closed) onOutput("", text)
      }, capturePid)

      timeoutId = setTimeout(() => {
        if (closed) return
        log("daemon", `Background task ${task.id} timed out after ${handleTimeoutMs}ms, force-stopping`)
        killPid()
        finalize(124, "SIGKILL", true)
      }, handleTimeoutMs)

      if (handleTimeoutMs > 30_000) {
        execStartTimeout = setTimeout(() => {
          if (closed) return
          if (!stream) {
            log("daemon", `Background task ${task.id} exec did not start within 30s, force-stopping (likely dead session)`)
            onOutput("", "exec did not start within 30s (session may be disconnected)")
            finalize(124, "SIGKILL", true)
          }
        }, 30_000)
      }

      try {
        client.exec(wrappedCommand, (err, s) => {
          if (execStartTimeout) { clearTimeout(execStartTimeout); execStartTimeout = null }
          if (closed) {
            if (s) { try { s.close() } catch { /* best-effort */ } }
            return
          }
          if (err) {
            logError("daemon", `Failed to start background task ${task.id}`, err)
            onOutput("", err.message)
            finalize(1)
            return
          }
          stream = s

          stream.on("data", (data: Buffer) => {
            if (closed) return
            stdoutFilter.write(data)
          })

          stream.stderr.on("data", (data: Buffer) => {
            if (closed) return
            stderrFilter.write(data)
          })

          stream.on("close", (code?: number, signal?: string) => {
            if (closed) return
            stdoutFilter.end()
            stderrFilter.end()
            finalize(code ?? 1, signal)
          })

          stream.on("error", (streamErr) => {
            if (closed) return
            onOutput("", streamErr.message)
            finalize(1)
          })
        })
      } catch (err: unknown) {
        if (!closed) {
          logError("daemon", `Failed to start background task ${task.id}`, err instanceof Error ? err : new Error(String(err)))
          onOutput("", err instanceof Error ? err.message : String(err))
          finalize(1)
        }
      }

      return {
        get pid() { return currentPid },
        stop: () => {
          if (closed) return
          killPid()
          finalize(128 + 15, "SIGTERM")
        },
      }
    },
  }
}
