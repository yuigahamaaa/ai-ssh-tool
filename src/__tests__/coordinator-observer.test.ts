import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtempSync, rmSync } from "fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { SshToolObserver, type ObserverReaders, type ObserverSubmitter } from "../coordinator/observer.js"
import { CoordinatorServer } from "../coordinator/server.js"
import { UnixSocketCoordinatorTransport } from "../coordinator/client.js"
import {
  classifyProcess,
  createObservationFrames,
  toObservedProcess,
  toObservedSession,
  MAX_OBSERVED_COMMAND_BYTES,
  MAX_OBSERVED_PROCESSES,
} from "../coordinator/observer-protocol.js"
import { CoordinatorStore } from "../coordinator/store.js"
import type { ObservedProcess, ObservedSession } from "../coordinator/protocol.js"

function observedProcess(index: number, command: string): ObservedProcess {
  return toObservedProcess({
    pid: index + 1,
    parentPid: 1,
    uid: 1000,
    username: "alice",
    cwd: "/srv/app",
    command,
    startTime: 1000 + index,
  }, 1000)
}

describe("coordinator observer", () => {
  it("classifies common process activity and bounds multi-byte commands", () => {
    assert.equal(classifyProcess("npm run build"), "build")
    assert.equal(classifyProcess("systemctl restart app"), "service")
    const observed = toObservedProcess({ pid: 10, parentPid: 1, uid: 1000, username: "alice", command: "x".repeat(20_000), startTime: 50 }, 1000)
    assert.equal(observed.source, "process-observer")
    assert.equal(observed.confidence, "low")
    assert.equal(observed.commandTruncated, true)
    assert.equal(observed.observationId, "10:50")
    assert.ok(Buffer.byteLength(observed.command, "utf8") <= MAX_OBSERVED_COMMAND_BYTES)

    const multibyte = toObservedProcess({ pid: 11, parentPid: 1, uid: 1000, username: "alice", command: "中".repeat(7000), startTime: 51 }, 1000)
    assert.equal(multibyte.commandTruncated, true)
    assert.ok(Buffer.byteLength(multibyte.command, "utf8") <= MAX_OBSERVED_COMMAND_BYTES)
    assert.equal(multibyte.command.includes("\uFFFD"), false)

    const firstIdentity = toObservedProcess({ pid: 77, parentPid: 1, uid: 1000, username: "alice", command: "npm run build", startTime: 100 }, 1000)
    const secondIdentity = toObservedProcess({ pid: 77, parentPid: 1, uid: 1000, username: "alice", command: "npm run build", startTime: 200 }, 1000)
    assert.notEqual(firstIdentity.observationId, secondIdentity.observationId)
  })

  it("scans injected readers and submits bounded observations", async () => {
    const submitted: any[] = []
    const readers: ObserverReaders = {
      async readSessions() { return [{ sessionId: "alice:pts/1", uid: 1000, username: "alice", tty: "pts/1" }] },
      async readProcesses() { return [{ pid: 10, parentPid: 1, uid: 1000, username: "alice", cwd: "/srv/app", command: "git status", startTime: 1 }] },
    }
    const observer = new SshToolObserver(readers, { async submit(sessions, processes) { submitted.push({ sessions, processes }) } }, 30_000, { maxAttempts: 1, retryDelayMs: 0, logger: () => {} })
    await observer.scan(1000)
    assert.equal(submitted.length, 1)
    assert.equal(submitted[0].processes[0].command, "git status")
    assert.ok(submitted[0].sessions[0].sessionId)
    observer.stop()
  })

  it("splits 300+ multi-byte observation records into <=64KiB frames", () => {
    const processes: ObservedProcess[] = []
    for (let index = 0; index < 420; index++) {
      const prefix = index % 9 === 0 ? "npm run build && " + "中".repeat(3000) : "git status "
      processes.push(observedProcess(index, `${prefix}#${index} ${"x".repeat(index % 40)}`))
    }
    const sessions = [toObservedSession({ sessionId: "alice:pts/1", uid: 1000, username: "alice", tty: "pts/1" }, 1000)]
    const frames = createObservationFrames("scan-big", sessions, processes)
    assert.ok(frames.length > 3)
    assert.equal(frames[0].sequence, 0)
    assert.equal(frames[frames.length - 1].final, true)
    frames.forEach((frame, index) => {
      assert.equal(frame.scanId, "scan-big")
      assert.equal(frame.sequence, index)
      assert.equal(frame.final, index === frames.length - 1)
      assert.ok(Buffer.byteLength(JSON.stringify(frame), "utf8") + 1 <= 64 * 1024)
    })
    const allProcesses = frames.flatMap((frame) => frame.processes)
    assert.equal(allProcesses.length, processes.length)
    assert.deepEqual(allProcesses.map((process) => process.observationId), processes.map((process) => process.observationId))
    assert.equal(frames.flatMap((frame) => frame.sessions).length, 1)

    const empty = createObservationFrames("scan-empty", [], [])
    assert.equal(empty.length, 1)
    assert.equal(empty[0].sequence, 0)
    assert.equal(empty[0].final, true)
    assert.deepEqual(empty[0].sessions, [])
    assert.deepEqual(empty[0].processes, [])

    assert.throws(() => createObservationFrames("scan-tiny", [], [processes[0]], 80), /frame size limit/)
  })

  it("keeps one active record across three synthetic scans and is serial without re-entry", async () => {
    const store = new CoordinatorStore()
    let now = 1000
    let concurrent = 0
    let maxConcurrent = 0
    const readers: ObserverReaders = {
      async readSessions() {
        await new Promise((resolve) => setTimeout(resolve, 8))
        return [{ sessionId: "alice:pts/1", uid: 1000, username: "alice", tty: "pts/1" }]
      },
      async readProcesses() {
        await new Promise((resolve) => setTimeout(resolve, 8))
        return [{ pid: 88, parentPid: 1, uid: 1000, username: "alice", cwd: "/srv/app", command: "npm run build", startTime: 777 }]
      },
    }
    const submitter: ObserverSubmitter = {
      async submit(sessions, processes, meta) {
        concurrent++
        maxConcurrent = Math.max(maxConcurrent, concurrent)
        try {
          await new Promise((resolve) => setTimeout(resolve, 8))
          const result = store.submitObservationBatch({ scanId: meta?.scanId, sequence: 0, final: true, sessions, processes }, now)
          assert.equal(result.committed, true)
        } finally {
          concurrent--
        }
      },
    }
    const observer = new SshToolObserver(readers, submitter, 5, { maxAttempts: 1, retryDelayMs: 0, logger: () => {} })
    await observer.scan(1000)
    now = 2000
    await observer.scan(2000)
    now = 3000
    await observer.scan(3000)
    const active = store.listObserved(undefined, 3000)
    assert.equal(active.length, 1)
    assert.equal(active[0].firstSeenAt, 1000)
    assert.equal(active[0].lastSeenAt, 3000)

    observer.start()
    await new Promise((resolve) => setTimeout(resolve, 70))
    observer.stop()
    assert.equal(maxConcurrent, 1)
    store.close()
  })

  it("retries bounded failures with the same scanId and makes errors visible", async () => {
    const readers: ObserverReaders = {
      async readSessions() { return [] },
      async readProcesses() { return [] },
    }
    const attempts: Array<string | undefined> = []
    const logs: string[] = []
    let failuresLeft = 2
    const submitter: ObserverSubmitter = {
      async submit(_sessions, _processes, meta) {
        attempts.push(meta?.scanId)
        if (failuresLeft-- > 0) throw new Error("socket busy")
      },
    }
    const observer = new SshToolObserver(readers, submitter, 30_000, {
      maxAttempts: 3,
      retryDelayMs: 1,
      logger: (message) => { logs.push(message) },
    })
    await observer.scan(1000)
    assert.equal(attempts.length, 3)
    assert.equal(new Set(attempts).size, 1)
    assert.equal(logs.length, 2)
    assert.equal(observer.lastError, null)

    let alwaysFail = 0
    const failing = new SshToolObserver(readers, {
      async submit() { alwaysFail++; throw new Error("still offline") },
    }, 30_000, { maxAttempts: 2, retryDelayMs: 1, logger: (message) => { logs.push(message) } })
    await assert.rejects(() => failing.scan(1000), /still offline/)
    assert.equal(alwaysFail, 2)
    assert.match(failing.lastError ?? "", /submit observation scan/)
    observer.stop()
    failing.stop()
  })

  it("keeps the real observer-main child resident with legacy and unified environment names", async () => {
    const observerMain = fileURLToPath(new URL("../coordinator/observer-main.js", import.meta.url))
    const env: NodeJS.ProcessEnv = { ...process.env, SSH_TOOL_COORDINATOR_OBSERVER_SOCKET: join(tmpdir(), "missing-observer.sock") }
    delete env.SSH_TOOL_OBSERVER_SOCKET
    const child = spawn(process.execPath, [observerMain], { env, stdio: ["ignore", "pipe", "pipe"] })
    let stderr = ""
    let stdout = ""
    child.stderr.on("data", (chunk) => { stderr += chunk.toString() })
    child.stdout.on("data", (chunk) => { stdout += chunk.toString() })
    const deadline = Date.now() + 2500
    while (Date.now() < deadline && stderr.length === 0 && child.exitCode === null) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.equal(child.exitCode, null, `observer-main exited early (stderr=${stderr})`)
    assert.ok(stderr.length > 0, "observer errors should be visible on stderr")
    assert.equal(stdout.length, 0)
    await new Promise<void>((resolve) => {
      child.once("exit", () => resolve())
      child.kill("SIGTERM")
      setTimeout(() => { try { child.kill("SIGKILL") } catch {} resolve() }, 1000).unref()
    })
  })

  it("runs a real child process with synthetic readers across three scans", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cs-"))
    const socketPath = join(dir, "coordinator.sock")
    const observerSocketPath = join(dir, "observer.sock")
    const store = new CoordinatorStore()
    const server = new CoordinatorServer({ socketPath, observerSocketPath, store })
    await server.start()
    const observerUrl = new URL("../coordinator/observer.js", import.meta.url).href
    const clientUrl = new URL("../coordinator/client.js", import.meta.url).href
    const observerProtocolUrl = new URL("../coordinator/observer-protocol.js", import.meta.url).href
    const script = `
      import { SshToolObserver } from ${JSON.stringify(observerUrl)}
      import { UnixSocketCoordinatorTransport } from ${JSON.stringify(clientUrl)}
      import { createObservationFrames } from ${JSON.stringify(observerProtocolUrl)}
      const transport = new UnixSocketCoordinatorTransport(process.argv[1])
      const submitter = {
        async submit(sessions, processes, meta) {
          for (const frame of createObservationFrames(meta?.scanId ?? "missing", sessions, processes)) {
            const response = await transport.request(frame)
            if (!response.ok) throw new Error(response.message)
          }
        },
      }
      const readers = {
        async readSessions() { return [] },
        async readProcesses() {
          return [{ pid: 99, parentPid: 1, uid: 1000, username: "alice", cwd: "/srv/app", command: "npm run build", startTime: 4242 }]
        },
      }
      const observer = new SshToolObserver(readers, submitter, 30000, { maxAttempts: 1, retryDelayMs: 0, logger: () => {} })
      await observer.scan(1000)
      await observer.scan(2000)
      await observer.scan(3000)
      observer.stop()
    `
    await new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script, observerSocketPath], { stdio: ["ignore", "ignore", "pipe"] })
      let stderr = ""
      child.stderr.on("data", (chunk) => { stderr += chunk.toString() })
      child.once("error", reject)
      child.once("exit", (code) => {
        if (code === 0) resolve()
        else reject(new Error(`synthetic observer child exited ${code}: ${stderr}`))
      })
    })
    const active = await new UnixSocketCoordinatorTransport(socketPath).request({ action: "listActive", protocolVersion: 1 })
    assert.equal(active.ok, true)
    if (active.ok) {
      const data = active.data as any
      assert.equal(data.observed.length, 1)
      assert.equal(data.observed[0].workspace, "/srv/app")
      assert.equal(data.observed[0].command, "npm run build")
      assert.equal(data.observed[0].firstSeenAt, 1000)
      assert.equal(data.observer.stale, false)
    }
    await server.stop()
    rmSync(dir, { recursive: true, force: true })
  })

  it("caps the observed process count per scan", async () => {
    const readers: ObserverReaders = {
      async readSessions() { return [] },
      async readProcesses() {
        return Array.from({ length: MAX_OBSERVED_PROCESSES + 5 }, (_, index) => ({
          pid: index + 1,
          parentPid: 1,
          uid: 1000,
          username: "alice",
          cwd: "/srv/app",
          command: "true",
          startTime: index,
        }))
      },
    }
    let count = 0
    const observer = new SshToolObserver(readers, { async submit(_sessions, processes) { count = processes.length } }, 30_000, { maxAttempts: 1, retryDelayMs: 0, logger: () => {} })
    await observer.scan(1000)
    assert.equal(count, MAX_OBSERVED_PROCESSES)
    observer.stop()
  })
})
