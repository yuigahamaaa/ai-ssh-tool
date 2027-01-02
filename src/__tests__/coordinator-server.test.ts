import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { connect, createServer as createNetServer, type Server as NetServer } from "net"
import * as net from "node:net"
import { spawn } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "fs"
import { join } from "path"
import { tmpdir } from "os"
import { fileURLToPath } from "node:url"
import { CoordinatorServer } from "../coordinator/server.js"
import { CoordinatorStore } from "../coordinator/store.js"
import { createClientIdentity, MAX_OBSERVED_SUMMARY_COMMAND_BYTES, MAX_RESPONSE_BYTES } from "../coordinator/protocol.js"
import { createObservationFrames, toObservedProcess } from "../coordinator/observer-protocol.js"

function shortTempDir(): string {
  return mkdtempSync(join(tmpdir(), "cs-"))
}

function requestRaw(path: string, payload: string, timeoutMs = 3000): Promise<any> {
  return new Promise((resolve, reject) => {
    const socket = connect(path)
    let data = ""
    let settled = false
    const timer = setTimeout(() => finish(new Error("request timed out")), timeoutMs)
    const finish = (error?: Error, response?: any): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (error) reject(error)
      else resolve(response)
    }
    socket.setEncoding("utf8")
    socket.on("connect", () => socket.write(payload))
    socket.on("data", (chunk: string) => {
      data += chunk
      const newline = data.indexOf("\n")
      if (newline < 0) return
      try { finish(undefined, JSON.parse(data.slice(0, newline))) }
      catch (error) { finish(error as Error) }
    })
    socket.on("error", (error) => finish(error))
    socket.on("close", () => { if (!settled) finish(new Error("socket closed before response")) })
  })
}

function request(path: string, value: unknown): Promise<any> {
  const line = typeof value === "string" ? value : JSON.stringify(value)
  return requestRaw(path, `${line}\n`)
}

function requestLines(path: string, lines: string[], timeoutMs = 3000): Promise<any[]> {
  return new Promise((resolve, reject) => {
    const socket = connect(path)
    const responses: any[] = []
    let data = ""
    let settled = false
    const timer = setTimeout(() => finish(new Error("line requests timed out")), timeoutMs)
    const finish = (error?: Error, result?: any[]): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (error) reject(error)
      else resolve(result ?? responses)
    }
    socket.setEncoding("utf8")
    socket.on("connect", () => socket.write(lines.map((line) => `${line}\n`).join("")))
    socket.on("data", (chunk: string) => {
      data += chunk
      let newline = data.indexOf("\n")
      while (newline >= 0) {
        const line = data.slice(0, newline)
        data = data.slice(newline + 1)
        try { responses.push(JSON.parse(line)) }
        catch (error) { finish(error as Error); return }
        if (responses.length === lines.length) { finish(undefined, responses); return }
        newline = data.indexOf("\n")
      }
    })
    socket.on("error", (error) => finish(error))
    socket.on("close", () => { if (!settled) finish(new Error(`socket closed after ${responses.length}/${lines.length} responses`)) })
  })
}

async function createStaleSocket(path: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const script = `const net=require("net");const s=net.createServer();s.on("error",e=>{console.error(e.message);process.exit(2)});s.listen(process.argv[1],()=>{process.kill(process.pid,"SIGKILL")});`
    const child = spawn(process.execPath, ["-e", script, path], { stdio: ["ignore", "ignore", "pipe"] })
    let stderr = ""
    child.stderr.on("data", (chunk) => { stderr += chunk.toString() })
    child.once("error", reject)
    child.once("exit", (code, signal) => {
      if (existsSync(path)) resolve()
      else reject(new Error(`stale socket was not created (code=${code}, signal=${signal}, stderr=${stderr})`))
    })
  })
}

async function listenReplacement(path: string): Promise<NetServer> {
  const server = createNetServer()
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(path, () => resolve())
  })
  return server
}

async function closeServer(server: NetServer): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()))
}

function launchStarter(script: string, args: string[]): { child: ReturnType<typeof spawn>; ready: Promise<{ outcome: "started" | "failed"; stderr: string }> } {
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, ...args], { stdio: ["pipe", "pipe", "pipe"] })
  let stdout = ""
  let stderr = ""
  let settled = false
  const ready = new Promise<{ outcome: "started" | "failed"; stderr: string }>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new Error(`starter timed out stdout=${stdout} stderr=${stderr}`))
    }, 5000)
    const settle = (outcome: "started" | "failed"): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ outcome, stderr })
    }
    const check = (): void => {
      if (settled) return
      if (stdout.includes("STARTED")) settle("started")
      else if (child.exitCode !== null) settle("failed")
    }
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); check() })
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); check() })
    child.once("exit", () => check())
    child.once("error", (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })
  })
  return { child, ready }
}

function runHelper(helperPath: string, socketPath: string, requestValue:unknown): Promise<{ raw: string; response: any }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [helperPath], {
      env: { ...process.env, SSH_TOOL_COORDINATOR_SOCKET: socketPath },
      stdio: ["pipe", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    const timer = setTimeout(() => { try { child.kill("SIGKILL") } catch {}; reject(new Error(`helper timed out stderr=${stderr}`)) }, 5000)
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk) => { stdout += chunk.toString() })
    child.stderr.on("data", (chunk) => { stderr += chunk.toString() })
    child.once("error", (error) => { clearTimeout(timer); reject(error) })
    child.once("exit", (code) => {
      clearTimeout(timer)
      if (code !== 0) { reject(new Error(`helper exited ${code}: ${stderr}`)); return }
      const newline = stdout.indexOf("\n")
      if (newline < 0) { reject(new Error(`helper output missing newline: ${stdout}`)); return }
      try {
        const raw = stdout.slice(0, newline + 1)
        resolve({ raw, response: JSON.parse(stdout.slice(0, newline)) })
      } catch (error) {
        reject(error)
      }
    })
    child.stdin.end(`${JSON.stringify(requestValue)}\n`)
  })
}

describe("coordinator server", () => {
  it("serves health, lease and legacy observation requests over unix sockets", async () => {
    const dir = shortTempDir()
    const socketPath = join(dir, "coordinator.sock")
    const observerSocketPath = join(dir, "observer.sock")
    const store = new CoordinatorStore()
    const server = new CoordinatorServer({ socketPath, observerSocketPath, store })
    await server.start()
    const health = await request(socketPath, { action: "health", protocolVersion: 1 })
    assert.equal(health.ok, true)
    const client = createClientIdentity("alice", "alice", "2.0.0")
    const registration = await request(socketPath, { action: "registerClient", protocolVersion: 1, client })
    assert.equal(registration.ok, true)
    const observationRejected = await request(socketPath, { action: "submitObservation", protocolVersion: 1, sessions: [], processes: [] })
    assert.equal(observationRejected.ok, false)
    const observation = await request(observerSocketPath, { action: "submitObservation", protocolVersion: 1, sessions: [], processes: [] })
    assert.equal(observation.ok, true)
    assert.equal(observation.data.committed, true)
    const active = await request(socketPath, { action: "listActive", protocolVersion: 1 })
    assert.equal(active.ok, true)
    assert.equal(active.data.observer.stale, false)
    await server.stop()
    rmSync(dir, { recursive: true, force: true })
  })

  it("rejects malformed requests without stopping", async () => {
    const dir = shortTempDir()
    const socketPath = join(dir, "coordinator.sock")
    const store = new CoordinatorStore()
    const server = new CoordinatorServer({ socketPath, store })
    await server.start()
    const response = await request(socketPath, "{")
    assert.equal(response.ok, false)
    assert.equal(response.errorCode, "INVALID_REQUEST")
    const health = await request(socketPath, { action: "health", protocolVersion: 1 })
    assert.equal(health.ok, true)
    await server.stop()
    rmSync(dir, { recursive: true, force: true })
  })

  it("rejects an active second instance without disturbing the original sockets or service", async () => {
    const dir = shortTempDir()
    const socketPath = join(dir, "coordinator.sock")
    const observerSocketPath = join(dir, "observer.sock")
    const otherObserverSocket = join(dir, "other-observer.sock")
    const firstStore = new CoordinatorStore()
    const first = new CoordinatorServer({ socketPath, observerSocketPath, store: firstStore })
    await first.start()
    const socketInode = statSync(socketPath).ino
    const observerInode = statSync(observerSocketPath).ino

    const secondStore = new CoordinatorStore()
    const second = new CoordinatorServer({ socketPath, observerSocketPath: otherObserverSocket, store: secondStore })
    await assert.rejects(() => second.start(), /COORDINATOR_ALREADY_RUNNING/)
    assert.equal(existsSync(otherObserverSocket), false)
    assert.equal(statSync(socketPath).ino, socketInode)
    assert.equal(statSync(observerSocketPath).ino, observerInode)
    assert.equal((await request(socketPath, { action: "health", protocolVersion: 1 })).ok, true)
    assert.equal((await request(observerSocketPath, { action: "submitObservation", protocolVersion: 1, sessions: [], processes: [] })).ok, true)
    secondStore.close()

    await first.stop()
    assert.equal(existsSync(socketPath), false)
    assert.equal(existsSync(observerSocketPath), false)
    assert.equal(existsSync(`${socketPath}.lock`), false)
    assert.equal(existsSync(`${observerSocketPath}.lock`), false)
    rmSync(dir, { recursive: true, force: true })
  })

  it("recovers stale sockets and stale lock records while rolling back failed socket preflight", async () => {
    const dir = shortTempDir()
    const socketPath = join(dir, "coordinator.sock")
    const observerSocketPath = join(dir, "observer.sock")
    await createStaleSocket(socketPath)
    await createStaleSocket(observerSocketPath)
    writeFileSync(`${socketPath}.lock`, JSON.stringify({
      pid: 2_147_483_646,
      instanceId: "dead-instance",
      socketPath,
      startedAt: 1,
    }))
    const store = new CoordinatorStore()
    const server = new CoordinatorServer({ socketPath, observerSocketPath, store })
    await server.start()
    assert.equal((await request(socketPath, { action: "health", protocolVersion: 1 })).ok, true)
    await server.stop()
    assert.equal(existsSync(socketPath), false)
    assert.equal(existsSync(observerSocketPath), false)
    rmSync(dir, { recursive: true, force: true })

    const failDir = shortTempDir()
    const failSocket = join(failDir, "coordinator.sock")
    const failObserver = join(failDir, "observer.sock")
    await createStaleSocket(failSocket)
    writeFileSync(failObserver, "not a socket")
    const failStore = new CoordinatorStore()
    const failing = new CoordinatorServer({ socketPath: failSocket, observerSocketPath: failObserver, store: failStore })
    await assert.rejects(() => failing.start(), /COORDINATOR_SOCKET_EXISTS/)
    assert.equal(statSync(failSocket).isSocket(), true)
    assert.equal(readFileSync(failObserver, "utf8"), "not a socket")
    assert.equal(existsSync(`${failSocket}.lock`), false)
    assert.equal(existsSync(`${failObserver}.lock`), false)
    failStore.close()
    rmSync(failDir, { recursive: true, force: true })
  })

  it("only removes its own socket pathname when stopping", async () => {
    const dir = shortTempDir()
    const socketPath = join(dir, "coordinator.sock")
    const observerSocketPath = join(dir, "observer.sock")
    const store = new CoordinatorStore()
    const server = new CoordinatorServer({ socketPath, observerSocketPath, store })
    await server.start()
    unlinkSync(socketPath)
    const replacement = await listenReplacement(socketPath)
    const replacementInode = statSync(socketPath).ino
    await server.stop()
    assert.equal(existsSync(socketPath), true)
    assert.equal(statSync(socketPath).ino, replacementInode)
    assert.equal(existsSync(observerSocketPath), false)
    await closeServer(replacement)
    rmSync(dir, { recursive: true, force: true })
  })

  it("rolls back the first listener when the second socket fails to listen", async () => {
    const dir = shortTempDir()
    const socketPath = join(dir, "coordinator.sock")
    const observerSocketPath = join(dir, "observer.sock")
    const store = new CoordinatorStore()
    const server = new CoordinatorServer({ socketPath, observerSocketPath, store })
    const originalListen = net.Server.prototype.listen
    let listenCalls = 0
    ;(net.Server.prototype as any).listen = function patchedListen(this: NetServer, ...args: any[]) {
      listenCalls++
      if (listenCalls === 2) throw new Error("simulated second listen failure")
      return (originalListen as any).apply(this, args)
    }
    try {
      await assert.rejects(() => server.start(), /simulated second listen failure/)
    } finally {
      ;(net.Server.prototype as any).listen = originalListen
    }
    assert.equal(existsSync(socketPath), false)
    assert.equal(existsSync(observerSocketPath), false)
    assert.equal(existsSync(`${socketPath}.lock`), false)
    assert.equal(existsSync(`${observerSocketPath}.lock`), false)
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it("coalesces same-instance concurrent start calls without losing ownership", async () => {
    const dir = shortTempDir()
    const socketPath = join(dir, "coordinator.sock")
    const observerSocketPath = join(dir, "observer.sock")
    const store = new CoordinatorStore()
    const server = new CoordinatorServer({ socketPath, observerSocketPath, store })
    await Promise.all([server.start(), server.start(), server.start()])
    assert.equal((await request(socketPath, { action: "health", protocolVersion: 1 })).ok, true)
    assert.equal(existsSync(`${socketPath}.lock`), true)
    assert.equal(existsSync(`${observerSocketPath}.lock`), true)
    await server.stop()
    assert.equal(existsSync(socketPath), false)
    assert.equal(existsSync(observerSocketPath), false)
    assert.equal(existsSync(`${socketPath}.lock`), false)
    assert.equal(existsSync(`${observerSocketPath}.lock`), false)
    rmSync(dir, { recursive: true, force: true })
  })

  it("refuses to unlink or replace an active socket that has no coordinator lock", async () => {
    const dir = shortTempDir()
    const socketPath = join(dir, "coordinator.sock")
    const observerSocketPath = join(dir, "observer.sock")
    const active = await listenReplacement(socketPath)
    const activeInode = statSync(socketPath).ino
    const store = new CoordinatorStore()
    const server = new CoordinatorServer({ socketPath, observerSocketPath, store })
    await assert.rejects(() => server.start(), /COORDINATOR_ALREADY_RUNNING/)
    assert.equal(existsSync(observerSocketPath), false)
    assert.equal(statSync(socketPath).ino, activeInode)
    assert.equal(existsSync(`${socketPath}.lock`), false)
    assert.equal(existsSync(`${observerSocketPath}.lock`), false)
    await new Promise<void>((resolve, reject) => {
      const socket = connect(socketPath)
      socket.once("connect", () => { socket.destroy(); resolve() })
      socket.once("error", reject)
    })
    store.close()
    await closeServer(active)
    rmSync(dir, { recursive: true, force: true })
  })

  it("serializes concurrent stale startup across processes and leaves one healthy owner", async () => {
    const dir = shortTempDir()
    const socketPath = join(dir, "coordinator.sock")
    const observerSocketPath = join(dir, "observer.sock")
    const dbPath = join(dir, "state.db")
    new CoordinatorStore(dbPath).close()
    await createStaleSocket(socketPath)
    await createStaleSocket(observerSocketPath)
    for (const socketPathValue of [socketPath, observerSocketPath]) {
      writeFileSync(`${socketPathValue}.lock`, JSON.stringify({
        pid: 2_147_483_646,
        instanceId: "dead-instance",
        socketPath: socketPathValue,
        startedAt: 1,
      }))
    }
    const serverUrl = new URL("../coordinator/server.js", import.meta.url).href
    const storeUrl = new URL("../coordinator/store.js", import.meta.url).href
    const script = `
      import { CoordinatorServer } from ${JSON.stringify(serverUrl)}
      import { CoordinatorStore } from ${JSON.stringify(storeUrl)}
      const [socketPath, observerSocketPath, dbPath] = process.argv.slice(1)
      const server = new CoordinatorServer({ socketPath, observerSocketPath, store: new CoordinatorStore(dbPath) })
      try {
        await server.start()
        process.stdout.write("STARTED")
        const shutdown = async () => { try { await server.stop() } finally { process.exit(0) } }
        process.on("SIGTERM", () => { void shutdown() })
        process.stdin.resume()
        process.stdin.on("end", () => { void shutdown() })
      } catch (error) {
        process.stderr.write(String(error?.message ?? error))
        process.exit(2)
      }
    `
    const first = launchStarter(script, [socketPath, observerSocketPath, dbPath])
    const second = launchStarter(script, [socketPath, observerSocketPath, dbPath])
    const outcomes = await Promise.all([first.ready, second.ready])
    const entries = [{ launcher: first, result: outcomes[0] }, { launcher: second, result: outcomes[1] }]
    const winner = entries.find((entry) => entry.result.outcome === "started")
    const loser = entries.find((entry) => entry.result.outcome === "failed")
    assert.ok(winner, `expected one started process: ${JSON.stringify(outcomes)}`)
    assert.ok(loser, `expected one failed process: ${JSON.stringify(outcomes)}`)
    assert.match(loser.result.stderr, /ALREADY_RUNNING|LOCK_TIMEOUT/)
    assert.equal((await request(socketPath, { action: "health", protocolVersion: 1 })).ok, true)
    await new Promise<void>((resolve, reject) => {
      winner.launcher.child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`winner exited ${code}`)))
      winner.launcher.child.kill("SIGTERM")
    })
    assert.equal(existsSync(socketPath), false)
    assert.equal(existsSync(observerSocketPath), false)
    assert.equal(existsSync(`${socketPath}.lock`), false)
    assert.equal(existsSync(`${observerSocketPath}.lock`), false)
    const leftover = readdirSync(dir).filter((name) => name.startsWith(".c-") || name.endsWith(".lock") || name.endsWith(".reclaim") || name.includes(".tmp-"))
    assert.deepEqual(leftover, [])
    rmSync(dir, { recursive: true, force: true })
  })

  it("deduplicates a completed observation scan replayed after a server restart", async () => {
    const dir = shortTempDir()
    const socketPath = join(dir, "coordinator.sock")
    const observerSocketPath = join(dir, "observer.sock")
    const dbPath = join(dir, "state.db")
    const processSample = toObservedProcess({
      pid: 501,
      parentPid: 1,
      uid: 1000,
      username: "alice",
      cwd: "/srv/app",
      command: "npm run build",
      startTime: 900,
    }, 1000)
    const frame = JSON.stringify({
      action: "submitObservation",
      protocolVersion: 1,
      scanId: "restart-scan",
      sequence: 0,
      final: true,
      sessions: [],
      processes: [processSample],
    })
    const firstServer = new CoordinatorServer({ socketPath, observerSocketPath, store: new CoordinatorStore(dbPath) })
    await firstServer.start()
    const first = await request(observerSocketPath, frame)
    assert.equal(first.ok, true)
    assert.equal(first.data.committed, true)
    await firstServer.stop()

    const secondServer = new CoordinatorServer({ socketPath, observerSocketPath, store: new CoordinatorStore(dbPath) })
    await secondServer.start()
    const replay = await request(observerSocketPath, frame)
    assert.equal(replay.ok, true)
    assert.deepEqual(replay.data, { accepted: true, committed: false, duplicate: true })
    const emptyFrame = (scanId: string): string => JSON.stringify({
      action: "submitObservation",
      protocolVersion: 1,
      scanId,
      sequence: 0,
      final: true,
      sessions: [],
      processes: [],
    })
    assert.equal((await request(observerSocketPath, emptyFrame("after-replay-1"))).data.committed, true)
    assert.equal((await request(socketPath, { action: "listActive", protocolVersion: 1 })).data.observed.length, 1)
    assert.equal((await request(observerSocketPath, emptyFrame("after-replay-2"))).data.committed, true)
    assert.equal((await request(socketPath, { action: "listActive", protocolVersion: 1 })).data.observed.length, 0)
    await secondServer.stop()
    rmSync(dir, { recursive: true, force: true })
  })

  it("rejects incoherent final and contradictory duplicate frames without mutating staged batches", async () => {
    const dir = shortTempDir()
    const socketPath = join(dir, "coordinator.sock")
    const observerSocketPath = join(dir, "observer.sock")
    const store = new CoordinatorStore()
    const server = new CoordinatorServer({ socketPath, observerSocketPath, store })
    await server.start()
    const processSample = toObservedProcess({
      pid: 777,
      parentPid: 1,
      uid: 1000,
      username: "alice",
      cwd: "/srv/app",
      command: "git status",
      startTime: 70,
    }, 1000)
    const frame = (sequence: number, final: boolean): string => JSON.stringify({
      action: "submitObservation",
      protocolVersion: 1,
      scanId: "incoherent",
      sequence,
      final,
      sessions: [],
      processes: [processSample],
    })
    assert.equal((await request(observerSocketPath, frame(2, false))).data.committed, false)
    const lowerFinal = await request(observerSocketPath, frame(0, true))
    assert.equal(lowerFinal.ok, false)
    assert.equal(lowerFinal.errorCode, "INVALID_REQUEST")
    const contradictory = await request(observerSocketPath, frame(2, true))
    assert.equal(contradictory.ok, false)
    assert.equal(contradictory.errorCode, "INVALID_REQUEST")
    assert.equal((await request(socketPath, { action: "listActive", protocolVersion: 1 })).data.observed.length, 0)
    assert.equal((await request(observerSocketPath, frame(3, true))).data.committed, false)
    assert.equal((await request(observerSocketPath, frame(0, false))).data.committed, false)
    assert.equal((await request(observerSocketPath, frame(1, false))).data.committed, true)
    assert.equal((await request(socketPath, { action: "listActive", protocolVersion: 1 })).data.observed.length, 1)
    await server.stop()
    rmSync(dir, { recursive: true, force: true })
  })

  it("accepts 300+ multi-byte records in out-of-order batched frames and does not count duplicate batches as absence", async () => {
    const dir = shortTempDir()
    const socketPath = join(dir, "coordinator.sock")
    const observerSocketPath = join(dir, "observer.sock")
    const store = new CoordinatorStore()
    const server = new CoordinatorServer({ socketPath, observerSocketPath, store })
    await server.start()
    const processes = Array.from({ length: 320 }, (_, index) => toObservedProcess({
      pid: index + 1,
      parentPid: 1,
      uid: 1000,
      username: "alice",
      cwd: "/srv/app",
      command: `npm run build ${"中".repeat(40)} #${index}`,
      startTime: 1000 + index,
    }, 1000))
    const frames = createObservationFrames("scan-socket", [], processes)
    assert.ok(frames.length > 1)
    const finalResponse = await request(observerSocketPath, JSON.stringify(frames[frames.length - 1]))
    assert.equal(finalResponse.ok, true)
    assert.equal(finalResponse.data.committed, false)
    const intermediate = await request(socketPath, { action: "listActive", protocolVersion: 1 })
    assert.equal(intermediate.data.observed.length, 0)

    // The final frame arrived first; now deliver every remaining frame in order.
    const pendingLines = frames.slice(0, -1).map((frame) => JSON.stringify(frame))
    const pendingResponses = await requestLines(observerSocketPath, pendingLines)
    assert.equal(pendingResponses.every((response) => response.ok), true)
    assert.equal(pendingResponses[pendingResponses.length - 1].data.committed, true)
    const committed = await request(socketPath, { action: "listActive", protocolVersion: 1 })
    assert.equal(committed.data.observed.length, 320)
    assert.equal(committed.data.observer.stale, false)

    const emptyFrame = JSON.stringify({ action: "submitObservation", protocolVersion: 1, scanId: "scan-empty", sequence: 0, final: true, sessions: [], processes: [] })
    const emptyFirst = await request(observerSocketPath, emptyFrame)
    assert.equal(emptyFirst.data.committed, true)
    const afterOne = await request(socketPath, { action: "listActive", protocolVersion: 1 })
    assert.equal(afterOne.data.observed.length, 320)
    const duplicateEmpty = await request(observerSocketPath, emptyFrame)
    assert.equal(duplicateEmpty.ok, true)
    assert.equal(duplicateEmpty.data.duplicate, true)
    const afterDuplicate = await request(socketPath, { action: "listActive", protocolVersion: 1 })
    assert.equal(afterDuplicate.data.observed.length, 320)
    const secondEmpty = await request(observerSocketPath, JSON.stringify({
      action: "submitObservation",
      protocolVersion: 1,
      scanId: "scan-empty-2",
      sequence: 0,
      final: true,
      sessions: [],
      processes: [],
    }))
    assert.equal(secondEmpty.data.committed, true)
    const afterTwo = await request(socketPath, { action: "listActive", protocolVersion: 1 })
    assert.equal(afterTwo.data.observed.length, 0)
    await server.stop()
    rmSync(dir, { recursive: true, force: true })
  })

  it("rejects over-limit frames while keeping the server available", async () => {
    const dir = shortTempDir()
    const socketPath = join(dir, "coordinator.sock")
    const store = new CoordinatorStore()
    const server = new CoordinatorServer({ socketPath, store })
    await server.start()
    const response = await requestRaw(socketPath, `${"x".repeat(64 * 1024 + 10)}\n`)
    assert.equal(response.ok, false)
    assert.equal(response.errorCode, "REQUEST_TOO_LARGE")
    const health = await request(socketPath, { action: "health", protocolVersion: 1 })
    assert.equal(health.ok, true)
    await server.stop()
    rmSync(dir, { recursive: true, force: true })
  })

  it("budgets long-CJK begin/list responses through real socket and helper with conflict/no conflict and finish once", async () => {
    const dir = shortTempDir()
    const socketPath = join(dir, "coordinator.sock")
    const observerSocketPath = join(dir, "observer.sock")
    const store = new CoordinatorStore()
    const server = new CoordinatorServer({ socketPath, observerSocketPath, store })
    await server.start()
    const helperPath = fileURLToPath(new URL("../coordinator/remote-helper.js", import.meta.url))
    const processes = Array.from({ length: 300 }, (_, index) => toObservedProcess({
      pid: index + 1,
      parentPid: 0,
      uid: 1000,
      username: "test",
      cwd: "/srv/qa",
      command: `compiler --options=${"示例".repeat(160)}`,
      startTime: 513 + index,
    }, 1000))
    const frames = createObservationFrames("budget-bigscan", [], processes)
    const frameResponses = await requestLines(observerSocketPath, frames.map((frame) => JSON.stringify(frame)))
    assert.equal(frameResponses.every((response) => response.ok), true)
    assert.equal(frameResponses[frameResponses.length - 1].data.committed, true)
    assert.equal(store.listObserved("/srv/qa").length, 300)

    const client = createClientIdentity("alice", "root", "2.0.0")
    const old = store.beginTask({
      clientId: client.clientId,
      workspace: "/srv/qa",
      kind: "build",
      summary: "old task",
      ttlMs: 120_000,
    }, { identityTrust: "self-asserted" })
    const intent = {
      clientId: createClientIdentity("alice", "root", "2.0.0").clientId,
      workspace: "/srv/qa",
      kind: "build" as const,
      summary: "new task",
      ttlMs: 120_000,
    }
    const beginHelper = await runHelper(helperPath, socketPath, { action: "beginTask", protocolVersion: 1, task: intent })
    assert.ok(Buffer.byteLength(beginHelper.raw, "utf8") <= MAX_RESPONSE_BYTES)
    assert.equal(beginHelper.response.ok, true)
    const begin = beginHelper.response.data
    assert.equal(typeof begin.taskId, "string")
    assert.equal(typeof begin.leaseToken, "string")
    assert.equal(begin.totalConflicts, 1)
    assert.equal(begin.conflicts.length, 1)
    assert.equal(begin.conflicts[0].taskId, old.taskId)
    assert.equal(begin.conflictsOmitted, 0)
    assert.equal(begin.totalObserved, 300)
    assert.equal(begin.observed.length + begin.observedOmitted, 300)
    assert.ok(begin.observed.length > 0)
    assert.ok(begin.observedOmitted > 0)
    for (const summary of begin.observed) {
      assert.ok(Buffer.byteLength(summary.command, "utf8") <= MAX_OBSERVED_SUMMARY_COMMAND_BYTES)
      assert.equal(summary.commandTruncated, true)
    }

    const listHelper = await runHelper(helperPath, socketPath, { action: "listActive", protocolVersion: 1, workspace: "/srv/qa" })
    assert.ok(Buffer.byteLength(listHelper.raw, "utf8") <= MAX_RESPONSE_BYTES)
    assert.equal(listHelper.response.ok, true)
    const list = listHelper.response.data
    assert.equal(list.totalConflicts, 2)
    assert.equal(list.conflicts.length, 2)
    assert.equal(list.conflictsOmitted, 0)
    assert.equal(list.conflicts.some((entry: any) => entry.taskId === old.taskId), true)
    assert.equal(list.conflicts.some((entry: any) => entry.taskId === begin.taskId), true)
    assert.equal(list.totalObserved, 300)
    assert.equal(list.observed.length + list.observedOmitted, 300)
    assert.ok(list.observed.length > 0)

    const finish = await runHelper(helperPath, socketPath, {
      action: "finishTask",
      protocolVersion: 1,
      taskId: begin.taskId,
      leaseToken: begin.leaseToken,
      outcome: "success",
    })
    assert.equal(finish.response.ok, true)
    const finishAgain = await runHelper(helperPath, socketPath, {
      action: "finishTask",
      protocolVersion: 1,
      taskId: begin.taskId,
      leaseToken: begin.leaseToken,
      outcome: "success",
    })
    assert.equal(finishAgain.response.ok, false)
    assert.equal(finishAgain.response.errorCode, "LEASE_EXPIRED")
    assert.equal(store.listObserved("/srv/qa").length, 300)

    store.finishTask(old.taskId, old.leaseToken, "success")
    const noConflict = await runHelper(helperPath, socketPath, { action: "beginTask", protocolVersion: 1, task: intent })
    assert.ok(Buffer.byteLength(noConflict.raw, "utf8") <= MAX_RESPONSE_BYTES)
    assert.equal(noConflict.response.ok, true)
    assert.equal(noConflict.response.data.totalConflicts, 0)
    assert.deepEqual(noConflict.response.data.conflicts, [])
    assert.equal(noConflict.response.data.conflictsOmitted, 0)
    assert.equal(noConflict.response.data.totalObserved, 300)
    assert.equal(noConflict.response.data.observed.length + noConflict.response.data.observedOmitted, 300)
    assert.equal(typeof noConflict.response.data.taskId, "string")
    assert.equal(typeof noConflict.response.data.leaseToken, "string")
    assert.equal(store.listObserved("/srv/qa").length, 300)
    await server.stop()
    rmSync(dir, { recursive: true, force: true })
  })

  it("budgets excessive conflicts first, keeping at least one conflict and explicit omitted counts", async () => {
    const dir = shortTempDir()
    const socketPath = join(dir, "coordinator.sock")
    const observerSocketPath = join(dir, "observer.sock")
    const store = new CoordinatorStore()
    const server = new CoordinatorServer({ socketPath, observerSocketPath, store })
    await server.start()
    const helperPath = fileURLToPath(new URL("../coordinator/remote-helper.js", import.meta.url))
    const client = createClientIdentity("alice", "root", "2.0.0")
    const createdTaskIds = new Set<string>()
    for (let index = 0; index < 120; index++) {
      const workspace = `/srv/qa/${String(index).padStart(3, "0")}-${"x".repeat(1800)}`
      const result = store.beginTask({
        clientId: client.clientId,
        workspace,
        kind: "build",
        summary: "conflict",
        ttlMs: 120_000,
      }, { identityTrust: "self-asserted" })
      createdTaskIds.add(result.taskId)
    }
    const listHelper = await runHelper(helperPath, socketPath, { action: "listActive", protocolVersion: 1, workspace: "/srv/qa" })
    assert.ok(Buffer.byteLength(listHelper.raw, "utf8") <= MAX_RESPONSE_BYTES)
    assert.equal(listHelper.response.ok, true)
    const list = listHelper.response.data
    assert.equal(list.totalConflicts, 120)
    assert.ok(list.conflicts.length >= 1)
    assert.ok(list.conflicts.length < 120)
    assert.equal(list.conflicts.length + list.conflictsOmitted, 120)
    assert.ok(list.conflictsOmitted > 0)
    assert.equal(list.conflicts.every((entry: any) => createdTaskIds.has(entry.taskId)), true)
    assert.equal(list.totalObserved, 0)
    assert.equal(list.observedOmitted, 0)

    const beginHelper = await runHelper(helperPath, socketPath, {
      action: "beginTask",
      protocolVersion: 1,
      task: {
        clientId: createClientIdentity("alice", "root", "2.0.0").clientId,
        workspace: "/srv/qa",
        kind: "write",
        summary: "new conflicting task",
        ttlMs: 120_000,
      },
    })
    assert.ok(Buffer.byteLength(beginHelper.raw, "utf8") <= MAX_RESPONSE_BYTES)
    assert.equal(beginHelper.response.ok, true)
    const begin = beginHelper.response.data
    assert.equal(typeof begin.taskId, "string")
    assert.equal(typeof begin.leaseToken, "string")
    assert.equal(begin.totalConflicts, 120)
    assert.ok(begin.conflicts.length >= 1)
    assert.ok(begin.conflicts.length < 120)
    assert.equal(begin.conflicts.length + begin.conflictsOmitted, 120)
    assert.ok(begin.conflictsOmitted > 0)
    const finish = await runHelper(helperPath, socketPath, {
      action: "finishTask",
      protocolVersion: 1,
      taskId: begin.taskId,
      leaseToken: begin.leaseToken,
      outcome: "success",
    })
    assert.equal(finish.response.ok, true)
    assert.equal(store.listActive("/srv/qa").length, 120)
    await server.stop()
    rmSync(dir, { recursive: true, force: true })
  })
})
