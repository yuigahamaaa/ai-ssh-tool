
import { existsSync, mkdirSync, appendFileSync, readFileSync, readdirSync, unlinkSync, statSync } from "fs"
import { openSync, readSync, closeSync, fstatSync } from "fs"
import { join } from "path"
import type { SchedulerEvent, EventType } from "./types.js"
import { getSchedulerEventsDir, ensureDir } from "../paths.js"

const MAX_EVENTS_PER_FILE = 1000
const FLUSH_INTERVAL_MS = 200
const DEFAULT_EVENT_RETENTION_DAYS = 30
const TAIL_CHUNK_BYTES = 64 * 1024
const MAX_SCAN_BYTES_PER_FILE = 1024 * 1024
const MAX_FILES_SCANNED = 32
const MAX_BUFFERED_EVENTS = 10000
const MAX_FLUSH_RETRIES = 3
const EVENT_FILE_RE = /^events-(\d{4}-\d{2}-\d{2})(?:\.(\d+))?\.jsonl$/

interface CachedFileEvents {
  size: number
  mtimeMs: number
  events: SchedulerEvent[]
  reachedStart: boolean
}

export class EventLog {
  private baseDir: string
  private currentFile = ""
  private currentDate = ""
  private eventCount = 0
  // Batched-write buffer. Multiple log() calls within FLUSH_INTERVAL_MS are
  // coalesced into a single appendFileSync, eliminating the per-event disk
  // stall that previously blocked the daemon event loop on every scheduler
  // state transition (a single task lifecycle can produce 4-6 events).
  private buffer: string[] = []
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private consecutiveFlushFailures = 0
  private droppedEvents = 0
  private oldestUnwrittenAt: number | null = null
  private dirListingCache: { mtimeMs: number; files: string[] } | null = null
  private fileEventCache = new Map<string, CachedFileEvents>()

  constructor(baseDir?: string) {
    this.baseDir = baseDir ?? getSchedulerEventsDir()
    if (!existsSync(this.baseDir)) {
      mkdirSync(this.baseDir, { recursive: true, mode: 0o700 })
    }
    this.initCurrentFile()
    this.cleanupOldFiles()
  }

  /**
   * Find or create the current event file for today. If today's base file
   * (events-YYYY-MM-DD.jsonl) already has >= MAX_EVENTS_PER_FILE lines,
   * advance to the next numbered suffix (events-YYYY-MM-DD.1.jsonl, etc.).
   */
  private initCurrentFile(): void {
    const now = new Date()
    const dateStr = now.toISOString().slice(0, 10)
    this.currentDate = dateStr
    const baseName = `events-${dateStr}.jsonl`
    const basePath = join(this.baseDir, baseName)

    if (!existsSync(basePath)) {
      this.currentFile = basePath
      this.eventCount = 0
      return
    }

    const baseCount = this.countLines(basePath)
    if (baseCount < MAX_EVENTS_PER_FILE) {
      this.currentFile = basePath
      this.eventCount = baseCount
      return
    }

    // Base file is full, find the next available numbered suffix
    let seq = 1
    while (existsSync(join(this.baseDir, `events-${dateStr}.${seq}.jsonl`))) {
      const seqCount = this.countLines(join(this.baseDir, `events-${dateStr}.${seq}.jsonl`))
      if (seqCount < MAX_EVENTS_PER_FILE) {
        this.currentFile = join(this.baseDir, `events-${dateStr}.${seq}.jsonl`)
        this.eventCount = seqCount
        return
      }
      seq++
    }
    this.currentFile = join(this.baseDir, `events-${dateStr}.${seq}.jsonl`)
    this.eventCount = 0
  }

  /**
   * Rotate to a new file when the current one hits MAX_EVENTS_PER_FILE.
   * If the date has changed, start a new base file for the new day.
   * Otherwise, advance to the next numbered suffix for the current day.
   */
  private rotateFile(): void {
    const now = new Date()
    const dateStr = now.toISOString().slice(0, 10)
    if (dateStr !== this.currentDate) {
      // New day: reset to base file
      this.currentDate = dateStr
      this.currentFile = join(this.baseDir, `events-${dateStr}.jsonl`)
      this.eventCount = 0
    } else {
      // Same day: advance to next numbered suffix
      let seq = 1
      while (existsSync(join(this.baseDir, `events-${dateStr}.${seq}.jsonl`))) {
        seq++
      }
      this.currentFile = join(this.baseDir, `events-${dateStr}.${seq}.jsonl`)
      this.eventCount = 0
    }
    this.dirListingCache = null
  }

  private countLines(filePath: string): number {
    try {
      const content = readFileSync(filePath, "utf8")
      let count = 0
      for (let i = 0; i < content.length; i++) {
        if (content.charCodeAt(i) === 10) count++
      }
      // If the file doesn't end with a newline, count the last line too
      if (content.length > 0 && content.charCodeAt(content.length - 1) !== 10) count++
      return count
    } catch {
      return 0
    }
  }

  /**
   * Delete event files older than `retentionDays`. Called once at
   * construction to prevent unbounded accumulation of historical logs.
   */
  cleanupOldFiles(retentionDays: number = DEFAULT_EVENT_RETENTION_DAYS): number {
    const now = Date.now()
    const retentionMs = retentionDays * 24 * 60 * 60 * 1000
    let deleted = 0
    try {
      const files = readdirSync(this.baseDir)
      for (const file of files) {
        if (!file.startsWith("events-") || !file.endsWith(".jsonl")) continue
        const filePath = join(this.baseDir, file)
        try {
          const stat = statSync(filePath)
          if (now - stat.mtimeMs > retentionMs) {
            try { unlinkSync(filePath); deleted++ } catch {}
          }
        } catch {}
      }
    } catch {}
    return deleted
  }

  log(
    type: EventType,
    params: { taskId?: string; hostId?: string; agentId?: string; data?: Record<string, unknown> }
  ): void {
    const event: SchedulerEvent = {
      id: `evt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      type,
      timestamp: Date.now(),
      ...params,
    }

    this.buffer.push(JSON.stringify(event) + "\n")
    if (this.flushTimer) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      this.flush()
    }, FLUSH_INTERVAL_MS)
  }

  /**
   * Force an immediate flush of any pending events. Callers (notably
   * `SchedulerService.dispose()` and the auto-flush in `getRecent`) use this
   * to make sure no event is lost on shutdown or stays invisible to a
   * subsequent read.
   */
  flushSync(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    this.flush()
  }

  private flush(): void {
    if (this.buffer.length === 0) return
    // Snapshot then clear so a re-entrant log() during flush is re-buffered
    // for the next round instead of being lost.
    const batch = this.buffer
    this.buffer = []
    const payload = batch.join("")
    try {
      appendFileSync(this.currentFile, payload, { mode: 0o600 })
      this.eventCount += batch.length
      this.consecutiveFlushFailures = 0
      this.oldestUnwrittenAt = null
      if (this.retryTimer) {
        clearTimeout(this.retryTimer)
        this.retryTimer = null
      }
    } catch (err) {
      // Re-buffer the batch on failure so the next flush retries. Avoid
      // throwing from log() — a failed event write must never crash the
      // scheduler.
      this.buffer.unshift(...batch)
      this.dropOldestBufferedIfNeeded()
      this.oldestUnwrittenAt = this.oldestUnwrittenAt ?? Date.now()
      this.consecutiveFlushFailures++
      if (this.consecutiveFlushFailures <= MAX_FLUSH_RETRIES && !this.retryTimer) {
        const delay = FLUSH_INTERVAL_MS * this.consecutiveFlushFailures
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null
          this.flush()
        }, delay)
        if (typeof (this.retryTimer as any).unref === "function") (this.retryTimer as any).unref()
      }
      return
    }

    if (this.eventCount >= MAX_EVENTS_PER_FILE) {
      this.rotateFile()
    }
  }

  private dropOldestBufferedIfNeeded(): void {
    if (this.buffer.length <= MAX_BUFFERED_EVENTS) return
    const overflow = this.buffer.length - MAX_BUFFERED_EVENTS
    this.buffer.splice(0, overflow)
    this.droppedEvents += overflow
  }

  private listEventFiles(): string[] {
    let dirMtime = -1
    try {
      dirMtime = statSync(this.baseDir).mtimeMs
    } catch {
      return []
    }
    if (this.dirListingCache && this.dirListingCache.mtimeMs === dirMtime) {
      return this.dirListingCache.files.slice()
    }
    let names: string[] = []
    try {
      names = readdirSync(this.baseDir).filter((file) => EVENT_FILE_RE.test(file))
    } catch {
      return []
    }
    names.sort((a, b) => {
      const pa = EVENT_FILE_RE.exec(a)!
      const pb = EVENT_FILE_RE.exec(b)!
      if (pa[1] !== pb[1]) return pa[1] < pb[1] ? 1 : -1
      const sa = pa[2] ? parseInt(pa[2], 10) : 0
      const sb = pb[2] ? parseInt(pb[2], 10) : 0
      return sb - sa
    })
    this.dirListingCache = { mtimeMs: dirMtime, files: names }
    return names.slice()
  }

  /**
   * Read the newest events from a single file inside a bounded tail window.
   * There is deliberately no full-file fallback: if the tail budget is
   * exhausted, callers get only the events that fit in the scanned window.
   */
  private readFileEventsNewestFirst(filePath: string): CachedFileEvents {
    let fileSize = 0
    let mtimeMs = 0
    try {
      const st = statSync(filePath)
      fileSize = st.size
      mtimeMs = st.mtimeMs
    } catch {
      return { size: 0, mtimeMs: 0, events: [], reachedStart: true }
    }
    const cached = this.fileEventCache.get(filePath)
    if (cached && cached.size === fileSize && cached.mtimeMs === mtimeMs) {
      return cached
    }
    if (fileSize === 0) {
      const empty = { size: 0, mtimeMs, events: [], reachedStart: true }
      this.fileEventCache.set(filePath, empty)
      return empty
    }
    let fd: number | null = null
    try {
      fd = openSync(filePath, "r")
      let offset = fileSize
      let buffer = Buffer.alloc(0)
      let scanned = 0
      while (offset > 0 && scanned < MAX_SCAN_BYTES_PER_FILE) {
        const want = Math.min(TAIL_CHUNK_BYTES, offset, MAX_SCAN_BYTES_PER_FILE - scanned)
        if (want <= 0) break
        const tmp = Buffer.alloc(want)
        readSync(fd, tmp, 0, want, offset - want)
        buffer = Buffer.concat([tmp, buffer], buffer.length + want)
        offset -= want
        scanned += want
      }
      let slice = buffer
      if (offset > 0) {
        // Drop the partial oldest line at the front of the window.
        const nl = buffer.indexOf(10)
        slice = nl >= 0 ? buffer.subarray(nl + 1) : Buffer.alloc(0)
      }
      const text = slice.toString("utf8")
      const lines = text.split("\n")
      const events: SchedulerEvent[] = []
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim()
        if (!line) continue
        try {
          events.push(JSON.parse(line) as SchedulerEvent)
        } catch {
          // Skip corrupted/partial lines.
        }
      }
      const result: CachedFileEvents = {
        size: fileSize,
        mtimeMs,
        events,
        reachedStart: offset === 0,
      }
      if (this.fileEventCache.size >= 64 && !this.fileEventCache.has(filePath)) {
        const oldestKey = this.fileEventCache.keys().next().value
        if (oldestKey !== undefined) this.fileEventCache.delete(oldestKey)
      }
      this.fileEventCache.set(filePath, result)
      return result
    } catch {
      return { size: fileSize, mtimeMs, events: [], reachedStart: false }
    } finally {
      if (fd !== null) {
        try { closeSync(fd) } catch {}
      }
    }
  }

  getRecent(limit = 100, hostId?: string): SchedulerEvent[] {
    // Auto-flush before reading so callers always see the most recent events,
    // not whatever the 200ms debounce hasn't drained yet. This preserves
    // the original "log + getRecent sees the event immediately" contract.
    this.flushSync()
    if (limit <= 0) return []
    const events: SchedulerEvent[] = []
    const files = this.listEventFiles()
    let scannedFiles = 0
    for (const file of files) {
      if (events.length >= limit || scannedFiles >= MAX_FILES_SCANNED) break
      scannedFiles++
      const filePath = join(this.baseDir, file)
      const snapshot = this.readFileEventsNewestFirst(filePath)
      for (const event of snapshot.events) {
        if (hostId && event.hostId !== hostId) continue
        events.push(event)
        if (events.length >= limit) break
      }
    }
    return events
  }

  /**
   * Parse lines from `text` and return the most recent `limit` events,
   * optionally filtered by hostId. Returns events in reverse chronological
   * order (newest first).
   */
  private collectEvents(text: string, limit: number, hostId: string | undefined, fromStart: boolean): SchedulerEvent[] {
    const events: SchedulerEvent[] = []
    const lines = text.split("\n")
    // When fromStart=true, the caller has already trimmed the first line
    // because it was a partial — start from the end of `lines` and skip the
    // empty trailing line that split() always produces.
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim()
      if (!line) continue
      try {
        const event = JSON.parse(line) as SchedulerEvent
        if (!hostId || event.hostId === hostId) {
          events.push(event)
          if (events.length >= limit) break
        }
      } catch {
        continue
      }
    }
    return events
  }
}
