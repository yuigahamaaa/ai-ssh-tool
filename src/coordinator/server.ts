import { createServer, connect, type Server, type Socket } from "net"
import { randomUUID } from "crypto"
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
  type Stats,
} from "fs"
import { dirname, join } from "path"
import {
  CoordinatorStore,
  type ActiveObservedActivity,
  type BeginTaskResult,
  type ObserverStatus,
  type StoreIdentity,
} from "./store.js"
import {
  MAX_OBSERVED_SUMMARY_COMMAND_BYTES,
  MAX_FRAME_BYTES,
  MAX_RESPONSE_BYTES,
  parseCoordinatorRequest,
  type CoordinationConflict,
  type CoordinatorBeginTaskData,
  type CoordinatorListActiveData,
  type CoordinatorRequest,
  type CoordinatorResponse,
  type ObservedActivitySummary,
} from "./protocol.js"

interface OwnedSocket {
  dev: number
  ino: number
}

interface StaleSocketCandidate extends OwnedSocket {
  socketPath: string
}

interface SocketLockRecord {
  pid: number
  instanceId: string
  socketPath: string
  startedAt: number
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms))
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error: any) {
    return error?.code === "EPERM"
  }
}

function readLockRecord(lockPath: string): SocketLockRecord | null {
  try {
    const parsed = JSON.parse(readFileSync(lockPath, "utf8"))
    if (!parsed || typeof parsed !== "object") return null
    if (typeof parsed.pid !== "number" || typeof parsed.instanceId !== "string") return null
    return parsed as SocketLockRecord
  } catch {
    return null
  }
}

function createLockAtomically(lockPath: string, record: SocketLockRecord): boolean {
  const payload = JSON.stringify(record)
  const tmpPath = `${lockPath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`
  try {
    writeFileSync(tmpPath, payload, { mode: 0o600 })
    try {
      // link(2) atomically publishes a complete lock record.
      linkSync(tmpPath, lockPath)
      return true
    } catch (error: any) {
      if (error?.code === "EEXIST") return false
      if (error?.code === "EPERM" || error?.code === "ENOTSUP" || error?.code === "EXDEV") {
        let fd: number | null = null
        try {
          fd = openSync(lockPath, "wx", 0o600)
          writeSync(fd, payload)
          fsyncSync(fd)
          return true
        } catch (fallbackError: any) {
          if (fallbackError?.code === "EEXIST") return false
          throw fallbackError
        } finally {
          if (fd !== null) {
            try { closeSync(fd) } catch {}
          }
        }
      }
      throw error
    }
  } finally {
    try { unlinkSync(tmpPath) } catch {}
  }
}

function truncateUtf8(value: string, maxBytes: number): { value: string; truncated: boolean } {
  const bytes = Buffer.from(value, "utf8")
  if (bytes.length <= maxBytes) return { value, truncated: false }
  let end = maxBytes
  while (end > 0 && end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--
  return { value: bytes.subarray(0, end).toString("utf8"), truncated: true }
}

function toObservedSummary(entry: ActiveObservedActivity): ObservedActivitySummary {
  let command = entry.command
  let commandTruncated = entry.commandTruncated
  if (command !== undefined) {
    const truncated = truncateUtf8(command, MAX_OBSERVED_SUMMARY_COMMAND_BYTES)
    if (truncated.truncated) {
      command = truncated.value
      commandTruncated = true
    }
  }
  return {
    source: entry.source,
    confidence: entry.confidence,
    uid: entry.uid,
    username: entry.username,
    ...(entry.workspace === undefined ? {} : { workspace: entry.workspace }),
    ...(command === undefined ? {} : { command }),
    ...(entry.riskKind === undefined ? {} : { riskKind: entry.riskKind }),
    ...(entry.pid === undefined ? {} : { pid: entry.pid }),
    ...(entry.tty === undefined ? {} : { tty: entry.tty }),
    ...(entry.sourceAddress === undefined ? {} : { sourceAddress: entry.sourceAddress }),
    firstSeenAt: entry.firstSeenAt,
    lastSeenAt: entry.lastSeenAt,
    ...(commandTruncated === undefined ? {} : { commandTruncated }),
  }
}

function budgetCoordinatorData<T>(
  conflicts: CoordinationConflict[],
  observed: ObservedActivitySummary[],
  build: (
    includedConflicts: CoordinationConflict[],
    includedObserved: ObservedActivitySummary[],
    omittedConflicts: number,
    omittedObserved: number,
  ) => T,
): T {
  const totalConflicts = conflicts.length
  const totalObserved = observed.length
  const fits = (conflictCount: number, observedCount: number): boolean => {
    const data = build(
      conflicts.slice(0, conflictCount),
      observed.slice(0, observedCount),
      totalConflicts - conflictCount,
      totalObserved - observedCount,
    )
    return Buffer.byteLength(JSON.stringify({ ok: true, data }), "utf8") + 1 <= MAX_RESPONSE_BYTES
  }

  let conflictCount = 0
  if (totalConflicts > 0) {
    if (!fits(1, 0)) throw new Error("COORDINATOR_RESPONSE_BUDGET: unable to fit one conflict in response budget")
    if (fits(totalConflicts, 0)) {
      conflictCount = totalConflicts
    } else {
      let low = 1
      let high = totalConflicts - 1
      while (low < high) {
        const mid = Math.ceil((low + high) / 2)
        if (fits(mid, 0)) low = mid
        else high = mid - 1
      }
      conflictCount = low
    }
  }

  let observedCount = 0
  if (totalObserved > 0) {
    if (fits(conflictCount, totalObserved)) {
      observedCount = totalObserved
    } else {
      let low = 0
      let high = totalObserved - 1
      while (low < high) {
        const mid = Math.ceil((low + high) / 2)
        if (fits(conflictCount, mid)) low = mid
        else high = mid - 1
      }
      observedCount = low
    }
  }

  while (observedCount > 0 && !fits(conflictCount, observedCount)) observedCount--
  while (conflictCount > 1 && !fits(conflictCount, 0)) conflictCount--
  if (!fits(conflictCount, observedCount)) {
    throw new Error("COORDINATOR_RESPONSE_BUDGET: response cannot fit within response budget")
  }
  return build(
    conflicts.slice(0, conflictCount),
    observed.slice(0, observedCount),
    totalConflicts - conflictCount,
    totalObserved - observedCount,
  )
}

export interface CoordinatorServerOptions {
  socketPath: string
  observerSocketPath?: string
  store: CoordinatorStore
  version?: string
}

export class CoordinatorServer {
  private readonly server: Server
  private readonly observerServer: Server | null
  private readonly clients = new Set<Socket>()
  private readonly observerClients = new Set<Socket>()
  private readonly instanceId = randomUUID()
  private readonly ownedSockets = new Map<string, OwnedSocket>()
  private acquiredLocks: string[] = []
  private cleanupTimer: NodeJS.Timeout | null = null
  private startPromise: Promise<void> | null = null
  private started = false
  private stopping = false

  constructor(private readonly options: CoordinatorServerOptions) {
    this.server = createServer((socket) => this.handleSocket(socket, false))
    this.observerServer = options.observerSocketPath
      ? createServer((socket) => this.handleSocket(socket, true))
      : null
  }

  get socketPath(): string { return this.options.socketPath }

  start(): Promise<void> {
    if (this.started) return Promise.resolve()
    if (this.stopping) return Promise.reject(new Error("COORDINATOR_STOPPING: coordinator server is stopping"))
    if (this.startPromise) return this.startPromise
    let promise: Promise<void>
    promise = this.startInternal().finally(() => {
      if (this.startPromise === promise) this.startPromise = null
    })
    this.startPromise = promise
    return promise
  }

  private async startInternal(): Promise<void> {
    const socketPaths = [this.options.socketPath, ...(this.options.observerSocketPath ? [this.options.observerSocketPath] : [])]
    if (new Set(socketPaths).size !== socketPaths.length) {
      throw new Error("COORDINATOR_CONFIG: coordinator and observer sockets must use different paths")
    }
    const maxSocketPathBytes = process.platform === "linux" ? 107 : 103
    for (const socketPath of socketPaths) {
      if (Buffer.byteLength(socketPath, "utf8") > maxSocketPathBytes) {
        throw new Error(`COORDINATOR_SOCKET_PATH_TOO_LONG: socket path exceeds ${maxSocketPathBytes} bytes: ${socketPath}`)
      }
    }
    await this.acquireOwnership(socketPaths)
    try {
      await this.listen(this.server, this.options.socketPath)
      this.recordOwnedSocket(this.options.socketPath)
      if (this.observerServer && this.options.observerSocketPath) {
        await this.listen(this.observerServer, this.options.observerSocketPath)
        this.recordOwnedSocket(this.options.observerSocketPath)
      }
      this.cleanupTimer = setInterval(() => {
        try { this.options.store.cleanupObservationBatches(Date.now()) } catch {}
      }, 30_000)
      this.cleanupTimer.unref()
      this.started = true
    } catch (error) {
      if (this.cleanupTimer) {
        clearInterval(this.cleanupTimer)
        this.cleanupTimer = null
      }
      await this.rollbackPartialStart()
      throw error
    }
  }

  async stop(): Promise<void> {
    if (!this.started || this.stopping) return
    this.stopping = true
    try {
      if (this.cleanupTimer) {
        clearInterval(this.cleanupTimer)
        this.cleanupTimer = null
      }
      for (const socket of [...this.clients, ...this.observerClients]) socket.destroy()
      this.clients.clear()
      this.observerClients.clear()
      await Promise.all([
        this.closeServer(this.server),
        this.observerServer ? this.closeServer(this.observerServer) : Promise.resolve(),
      ])
      for (const [path, owned] of this.ownedSockets) {
        this.removeSocketIfOwned(path, owned)
      }
      this.ownedSockets.clear()
      this.releaseLocks()
      this.options.store.close()
    } finally {
      this.started = false
      this.stopping = false
    }
  }

  private async rollbackPartialStart(): Promise<void> {
    for (const socket of [...this.clients, ...this.observerClients]) socket.destroy()
    this.clients.clear()
    this.observerClients.clear()
    await Promise.all([this.closeServer(this.server), this.observerServer ? this.closeServer(this.observerServer) : Promise.resolve()])
    for (const [path, owned] of this.ownedSockets) {
      this.removeSocketIfOwned(path, owned)
    }
    this.ownedSockets.clear()
    this.releaseLocks()
  }

  private recordOwnedSocket(path: string): void {
    const stat = lstatSync(path)
    this.ownedSockets.set(path, { dev: stat.dev, ino: stat.ino })
  }

  private async acquireOwnership(socketPaths: string[]): Promise<void> {
    const unique = Array.from(new Set(socketPaths))
    const ordered = unique
      .map((socketPath) => ({ socketPath, lockPath: `${socketPath}.lock` }))
      .sort((left, right) => left.lockPath < right.lockPath ? -1 : left.lockPath > right.lockPath ? 1 : 0)
    try {
      for (const entry of ordered) {
        await this.acquireSocketLock(entry.socketPath, entry.lockPath)
      }
      const staleCandidates: StaleSocketCandidate[] = []
      for (const socketPath of unique) {
        const stat = this.statPath(socketPath)
        if (!stat) continue
        if (!stat.isSocket()) {
          throw new Error(`COORDINATOR_SOCKET_EXISTS: refusing non-socket path ${socketPath}`)
        }
        const probe = await this.probeSocket(socketPath)
        if (probe !== "stale") {
          throw new Error(`COORDINATOR_ALREADY_RUNNING: socket is active: ${socketPath}`)
        }
        staleCandidates.push({ socketPath, dev: stat.dev, ino: stat.ino })
      }
      // All locks are held and every remaining socket path was proven stale.
      for (const candidate of staleCandidates) {
        const stat = this.statPath(candidate.socketPath)
        if (!stat) continue
        if (!stat.isSocket()) {
          throw new Error(`COORDINATOR_SOCKET_EXISTS: refusing non-socket path ${candidate.socketPath}`)
        }
        if (stat.dev !== candidate.dev || stat.ino !== candidate.ino) {
          throw new Error(`COORDINATOR_SOCKET_CHANGED: socket path changed during startup: ${candidate.socketPath}`)
        }
        const reprobe = await this.probeSocket(candidate.socketPath)
        if (reprobe !== "stale") {
          throw new Error(`COORDINATOR_ALREADY_RUNNING: socket is active: ${candidate.socketPath}`)
        }
        const latest = this.statPath(candidate.socketPath)
        if (!latest) continue
        if (!latest.isSocket() || latest.dev !== candidate.dev || latest.ino !== candidate.ino) {
          throw new Error(`COORDINATOR_SOCKET_CHANGED: socket path changed during startup: ${candidate.socketPath}`)
        }
        this.removeSocketPath(candidate.socketPath)
      }
    } catch (error) {
      this.releaseLocks()
      throw error
    }
  }

  private statPath(path: string): Stats | null {
    try {
      return lstatSync(path)
    } catch (error: any) {
      if (error?.code === "ENOENT") return null
      throw error
    }
  }

  private async acquireSocketLock(socketPath: string, lockPath: string): Promise<void> {
    const deadline = Date.now() + 1500
    while (Date.now() < deadline) {
      const record: SocketLockRecord = {
        pid: process.pid,
        instanceId: this.instanceId,
        socketPath,
        startedAt: Date.now(),
      }
      if (createLockAtomically(lockPath, record)) {
        this.acquiredLocks.push(lockPath)
        return
      }
      const existing = readLockRecord(lockPath)
      const pid = existing?.pid
      if (!Number.isInteger(pid) || (pid as number) <= 0) {
        await delay(10)
        continue
      }
      if (isPidAlive(pid as number)) {
        throw new Error(`COORDINATOR_ALREADY_RUNNING: coordinator instance PID ${pid} owns ${socketPath}`)
      }
      await this.reclaimStaleLock(lockPath, existing)
      await delay(5)
    }
    throw new Error(`COORDINATOR_LOCK_TIMEOUT: timed out acquiring ownership for ${socketPath}`)
  }

  private async reclaimStaleLock(lockPath: string, expected: SocketLockRecord | null): Promise<void> {
    const reclaimPath = `${lockPath}.reclaim`
    const gotReclaim = createLockAtomically(reclaimPath, {
      pid: process.pid,
      instanceId: this.instanceId,
      socketPath: lockPath,
      startedAt: Date.now(),
    })
    if (!gotReclaim) {
      const record = readLockRecord(reclaimPath)
      if (record && !isPidAlive(record.pid)) {
        try { unlinkSync(reclaimPath) } catch {}
      }
      await delay(15)
      return
    }
    try {
      const again = readLockRecord(lockPath)
      if ((again?.instanceId ?? null) === (expected?.instanceId ?? null) && (again?.pid ?? null) === (expected?.pid ?? null)) {
        try { unlinkSync(lockPath) } catch {}
      }
    } finally {
      const record = readLockRecord(reclaimPath)
      if (record?.instanceId === this.instanceId) {
        try { unlinkSync(reclaimPath) } catch {}
      }
    }
  }

  private releaseLocks(): void {
    for (const lockPath of this.acquiredLocks) {
      const record = readLockRecord(lockPath)
      if (record?.instanceId === this.instanceId) {
        try { unlinkSync(lockPath) } catch {}
      }
    }
    this.acquiredLocks = []
  }

  private probeSocket(path: string): Promise<"occupied" | "stale" | "unknown"> {
    return new Promise((resolveProbe) => {
      const socket = connect(path)
      let settled = false
      const finish = (result: "occupied" | "stale" | "unknown"): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket.destroy()
        resolveProbe(result)
      }
      const timer = setTimeout(() => finish("unknown"), 500)
      socket.once("connect", () => finish("occupied"))
      socket.once("error", (error: NodeJS.ErrnoException) => {
        finish(error.code === "ECONNREFUSED" || error.code === "ENOENT" ? "stale" : "unknown")
      })
      socket.once("close", () => finish("unknown"))
    })
  }

  private removeSocketPath(path: string): void {
    try { unlinkSync(path) } catch (error: any) { if (error?.code !== "ENOENT") throw error }
  }

  private removeSocketIfOwned(path: string, owned: OwnedSocket): void {
    try {
      if (!existsSync(path)) return
      const stat = lstatSync(path)
      if (!stat.isSocket() || stat.dev !== owned.dev || stat.ino !== owned.ino) return
      unlinkSync(path)
    } catch (error: any) {
      if (error?.code !== "ENOENT") throw error
    }
  }

  private async listen(server: Server, path: string): Promise<void> {
    // Bind a private temporary pathname and atomically rename it into place.
    // libuv unlinks the pathname it was given when the listener closes; using a
    // private bind name guarantees that closing this instance can never remove
    // a socket path later owned by another instance.
    const tempPath = join(dirname(path), `.c-${randomUUID().slice(0, 8)}`)
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => { server.off("listening", onListening); reject(error) }
      const onListening = (): void => { server.off("error", onError); resolve() }
      server.once("error", onError)
      server.once("listening", onListening)
      server.listen(tempPath)
    })
    try {
      if (existsSync(path)) {
        throw new Error(`COORDINATOR_ALREADY_RUNNING: socket path appeared during startup: ${path}`)
      }
      renameSync(tempPath, path)
    } catch (error) {
      try { unlinkSync(tempPath) } catch {}
      throw error
    }
  }

  private closeServer(server: Server): Promise<void> {
    return new Promise((resolve) => {
      if (!server.listening) { resolve(); return }
      server.close(() => resolve())
    })
  }

  private handleSocket(socket: Socket, observer: boolean): void {
    const bucket = observer ? this.observerClients : this.clients
    bucket.add(socket)
    let buffer = ""
    const identity: StoreIdentity = { identityTrust: "self-asserted" }
    socket.setEncoding("utf8")
    socket.on("data", (chunk: string) => {
      buffer += chunk
      let newline = buffer.indexOf("\n")
      while (newline >= 0) {
        const rawLine = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        if (Buffer.byteLength(rawLine, "utf8") > MAX_FRAME_BYTES) {
          this.rejectOversizedFrame(socket)
          return
        }
        const line = rawLine.trim()
        if (line) this.dispatch(socket, line, observer, identity)
        if (socket.destroyed) return
        newline = buffer.indexOf("\n")
      }
      if (Buffer.byteLength(buffer, "utf8") > MAX_FRAME_BYTES) {
        this.rejectOversizedFrame(socket)
      }
    })
    socket.once("close", () => bucket.delete(socket))
    socket.once("error", () => bucket.delete(socket))
  }

  private async dispatch(socket: Socket, line: string, observer: boolean, identity: StoreIdentity): Promise<void> {
    let request: CoordinatorRequest
    try {
      request = parseCoordinatorRequest(line)
      if (observer && request.action !== "submitObservation") throw new Error("INVALID_REQUEST: observer socket only accepts observations")
      if (!observer && request.action === "submitObservation") throw new Error("INVALID_REQUEST: observation requires private socket")
    } catch (error: any) {
      this.write(socket, { ok: false, errorCode: String(error?.message ?? "INVALID_REQUEST").split(":", 1)[0], message: String(error?.message ?? "invalid request") })
      return
    }
    try {
      const response = this.handleRequest(request, identity)
      this.write(socket, response)
    } catch (error: any) {
      const message = String(error?.message ?? "COORDINATOR_ERROR")
      this.write(socket, { ok: false, errorCode: message.split(":", 1)[0], message })
    }
  }

  private handleRequest(request: CoordinatorRequest, identity: StoreIdentity): CoordinatorResponse {
    switch (request.action) {
      case "health": return { ok: true, data: { version: this.options.version ?? "dev", protocolVersion: request.protocolVersion } }
      case "registerClient": this.options.store.registerClient(request.client); return { ok: true, data: { registered: true } }
      case "beginTask":
      case "announceTask": {
        const task = request.task
        const result = this.options.store.beginTask({ ...task, source: request.action === "announceTask" ? request.source : task.source }, identity)
        return { ok: true, data: this.buildBeginTaskData(result) }
      }
      case "heartbeat": this.options.store.heartbeat(request.taskId, request.leaseToken); return { ok: true, data: { renewed: true } }
      case "finishTask": this.options.store.finishTask(request.taskId, request.leaseToken, request.outcome); return { ok: true, data: { finished: true } }
      case "listActive": {
        const conflicts = this.options.store.listActive(request.workspace)
        const observed = this.options.store.listObserved(request.workspace)
        const observer = this.options.store.getObserverStatus()
        return { ok: true, data: this.buildListActiveData(conflicts, observed, observer) }
      }
      case "submitObservation": {
        const result = this.options.store.submitObservationBatch(request)
        return { ok: true, data: result }
      }
    }
  }

  private buildBeginTaskData(result: BeginTaskResult): CoordinatorBeginTaskData {
    const observed = result.observed.map(toObservedSummary)
    const totalObserved = observed.length
    const totalConflicts = result.conflicts.length
    return budgetCoordinatorData(result.conflicts, observed, (conflicts, includedObserved, omittedConflicts, omittedObserved) => ({
      taskId: result.taskId,
      leaseToken: result.leaseToken,
      startedAt: result.startedAt,
      expiresAt: result.expiresAt,
      conflicts,
      totalConflicts,
      conflictsOmitted: omittedConflicts,
      totalObserved,
      observedOmitted: omittedObserved,
      observer: result.observer,
      observed: includedObserved,
    }))
  }

  private buildListActiveData(conflicts: CoordinationConflict[], observedEntries: ActiveObservedActivity[], observer: ObserverStatus): CoordinatorListActiveData {
    const observed = observedEntries.map(toObservedSummary)
    const totalObserved = observed.length
    const totalConflicts = conflicts.length
    return budgetCoordinatorData(conflicts, observed, (includedConflicts, includedObserved, omittedConflicts, omittedObserved) => ({
      conflicts: includedConflicts,
      totalConflicts,
      conflictsOmitted: omittedConflicts,
      totalObserved,
      observedOmitted: omittedObserved,
      observer,
      observed: includedObserved,
    }))
  }

  private write(socket: Socket, response: CoordinatorResponse): void {
    if (!socket.destroyed) socket.write(`${JSON.stringify(response)}\n`)
  }

  private rejectOversizedFrame(socket: Socket): void {
    if (socket.destroyed) return
    socket.removeAllListeners("data")
    socket.end(`${JSON.stringify({ ok: false, errorCode: "REQUEST_TOO_LARGE", message: "request exceeds limit" })}\n`)
  }
}
