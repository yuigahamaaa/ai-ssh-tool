import { randomUUID } from "crypto"
import { readFileSync, readlinkSync, readdirSync } from "fs"
import { execFile } from "child_process"
import { promisify } from "util"
import { toObservedProcess, toObservedSession, type ProcessSample, type SessionSample, MAX_OBSERVED_PROCESSES } from "./observer-protocol.js"
import type { ObservedProcess, ObservedSession } from "./protocol.js"

const execFileAsync = promisify(execFile)

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms))
}

export interface ObserverSubmitter {
  submit(sessions: ObservedSession[], processes: ObservedProcess[], meta?: { scanId: string }): Promise<void>
}

export interface ObserverReaders {
  readSessions(): Promise<SessionSample[]>
  readProcesses(): Promise<ProcessSample[]>
}

export interface ObserverOptions {
  maxAttempts?: number
  retryDelayMs?: number
  logger?: (message: string, error?: unknown) => void
}

export class SshToolObserver {
  private timer: NodeJS.Timeout | null = null
  private inFlight: Promise<void> | null = null
  private stopped = false
  private started = false
  private readonly maxAttempts: number
  private readonly retryDelayMs: number
  private readonly logger: (message: string, error?: unknown) => void
  lastError: string | null = null

  constructor(
    private readonly readers: ObserverReaders,
    private readonly submitter: ObserverSubmitter,
    private readonly intervalMs = 30_000,
    options: ObserverOptions = {},
  ) {
    this.maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? 3))
    this.retryDelayMs = Math.max(0, Math.floor(options.retryDelayMs ?? 250))
    this.logger = options.logger ?? ((message: string) => { try { process.stderr.write(`${message}\n`) } catch {} })
  }

  scan(now = Date.now()): Promise<void> {
    if (this.inFlight) return this.inFlight
    let promise: Promise<void>
    promise = this.scanInternal(now).finally(() => {
      if (this.inFlight === promise) this.inFlight = null
    })
    this.inFlight = promise
    return promise
  }

  private async scanInternal(now: number): Promise<void> {
    const samples = await this.withRetries("read observation samples", async () => {
      const [sessions, processes] = await Promise.all([this.readers.readSessions(), this.readers.readProcesses()])
      return { sessions, processes }
    })
    const observedSessions = samples.sessions.map((session) => toObservedSession(session, now))
    const observedProcesses = samples.processes
      .slice(0, MAX_OBSERVED_PROCESSES)
      .map((process) => toObservedProcess(process, now))
    const scanId = randomUUID()
    await this.withRetries("submit observation scan", async () => {
      await this.submitter.submit(observedSessions, observedProcesses, { scanId })
    })
    this.lastError = null
  }

  private async withRetries<T>(label: string, operation: () => Promise<T>): Promise<T> {
    let lastError: unknown
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      try {
        return await operation()
      } catch (error) {
        lastError = error
        const message = error instanceof Error ? error.message : String(error)
        this.lastError = `${label}: ${message}`
        this.logger(`[observer] ${label} failed (attempt ${attempt}/${this.maxAttempts}): ${message}`, error)
        if (attempt < this.maxAttempts) await delay(this.retryDelayMs * attempt)
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError))
  }

  start(): void {
    if (this.started || this.timer) return
    this.stopped = false
    this.started = true
    this.schedule(0)
  }

  stop(): void {
    if (this.stopped && !this.timer && !this.started) return
    this.stopped = true
    this.started = false
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  private schedule(delayMs: number): void {
    if (this.stopped) return
    // Keep the timer referenced: observer-main is a long-running daemon and
    // must not exit successfully after its first scan.
    this.timer = setTimeout(() => {
      this.timer = null
      void this.runScheduled()
    }, delayMs)
  }

  private async runScheduled(): Promise<void> {
    if (this.stopped) return
    try {
      await this.scan()
    } catch {
      // scan() already logged the bounded retry failures; keep the loop alive.
    }
    if (!this.stopped) this.schedule(this.intervalMs)
  }
}

function readProcessStartTime(pid: string): number | undefined {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
  const close = stat.lastIndexOf(")")
  if (close < 0) return undefined
  const fields = stat.slice(close + 2).trim().split(/\s+/)
  // /proc/<pid>/stat field 22 is starttime; after field 3 (state) it is index 19.
  const startTime = Number(fields[19])
  return Number.isFinite(startTime) ? startTime : undefined
}

export function createSystemObserverReaders(): ObserverReaders {
  return {
    async readSessions(): Promise<SessionSample[]> {
      const { stdout } = await execFileAsync("who", [], { maxBuffer: 1024 * 1024 })
      return stdout.split("\n").filter(Boolean).map((line) => {
        const match = /^(\S+)\s+(\S+)\s+(.+?)(?:\s+\(([^)]+)\))?$/.exec(line.trim())
        if (!match) return null
        return { sessionId: `${match[1]}:${match[2]}`, username: match[1], tty: match[2], sourceAddress: match[4], uid: 0 } as SessionSample
      }).filter((value): value is SessionSample => value !== null)
    },
    async readProcesses(): Promise<ProcessSample[]> {
      const result: ProcessSample[] = []
      for (const name of readdirSync("/proc")) {
        if (!/^\d+$/.test(name)) continue
        try {
          const status = readFileSync(`/proc/${name}/status`, "utf8")
          const uidLine = /^Uid:\s+(\d+)/m.exec(status)
          const ppidLine = /^PPid:\s+(\d+)/m.exec(status)
          if (!uidLine || !ppidLine) continue
          const command = readFileSync(`/proc/${name}/cmdline`).toString("utf8").replace(/\0/g, " ").trim()
          if (!command) continue
          const startTime = readProcessStartTime(name)
          if (startTime === undefined) continue
          const uid = Number(uidLine[1])
          let cwd: string | undefined
          try { cwd = readlinkSync(`/proc/${name}/cwd`) } catch {}
          result.push({ pid: Number(name), parentPid: Number(ppidLine[1]), uid, username: String(uid), cwd, command, startTime })
        } catch {
          continue
        }
      }
      return result
    },
  }
}
