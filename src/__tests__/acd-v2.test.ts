import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { createHash, randomUUID } from "node:crypto"
import { connect as netConnect, createServer, type Server, type Socket } from "node:net"
import { spawn, type ChildProcess } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import ssh2 from "ssh2"
import type { Client } from "ssh2"
import { DaemonClient } from "../daemon-client.js"
import { SSHDaemon } from "../daemon.js"
import { normalizeConfig, encodeMessage, IPCMessageParser } from "../ipc-protocol.js"
import { PersistenceStore } from "../scheduler/persistence-store.js"
import { targetIdentityHash } from "../scheduler/connection-contract.js"
import type { ScheduledTask } from "../scheduler/types.js"
import { guidanceForScheduleDecision, guidanceForTaskStatus, guidanceForWaitResult } from "../mcp-response.js"
import { RemoteCoordinatorClient, UnixSocketCoordinatorTransport } from "../coordinator/client.js"
import { CoordinatorServer } from "../coordinator/server.js"
import { CoordinatorStore } from "../coordinator/store.js"
import { createObservationFrames, toObservedProcess } from "../coordinator/observer-protocol.js"
import { CoordinationGate, CoordinatorClientRegistrar } from "../coordinator/coordination-gate.js"
import { resolveTransferWorkspace, runCoordinatedTransfer } from "../coordinator/transfer-coordinator.js"
import type { CoordinationConflict } from "../coordinator/protocol.js"
import type { ClientIdentity } from "../coordinator/protocol.js"
import { createStableEd25519KeyPair } from "./ssh-test-key.js"

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

function identity(tag = "fixture"): ClientIdentity {
  return {
    clientId: tag === "fixture" ? "22222222-2222-4222-8222-222222222222" : randomUUID(),
    installationId: tag === "fixture" ? "33333333-3333-4333-8333-333333333333" : randomUUID(),
    operatorLabel: tag,
    sshUser: "alice",
    toolVersion: "test",
  }
}

const CONFLICT: CoordinationConflict = {
  taskId: "11111111-1111-4111-8111-111111111111",
  workspace: "/srv/app",
  kind: "build",
  operatorLabel: "alice",
  startedAt: Date.now(),
  expiresAt: Date.now() + 60_000,
  identityTrust: "peer-uid",
  source: "ssh-tool",
  confidence: "high",
}

// --- Minimal newline-delimited JSON Unix socket fake daemon -----------------

interface FakeDaemon {
  path: string
  instanceId: string
  connections: number
  pings: number
  shutdowns: Array<{ expectedInstanceId?: string }>
  close(): Promise<void>
}

async function startFakeDaemon(path: string, instanceId: string, options: {
  closeAfterPing?: boolean
  acceptShutdown?: boolean
  onPing?: () => void | Promise<void>
  onShutdown?: (req: any) => void | Promise<void>
} = {}): Promise<FakeDaemon> {
  const sockets = new Set<Socket>()
  const state: FakeDaemon = {
    path,
    instanceId,
    connections: 0,
    pings: 0,
    shutdowns: [],
    close: async () => {},
  }
  const server: Server = createServer((socket) => {
    state.connections++
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
    socket.setEncoding("utf8")
    let buffer = ""
    socket.on("data", (chunk: string) => {
      buffer += chunk
      let idx = buffer.indexOf("\n")
      while (idx >= 0) {
        const line = buffer.slice(0, idx)
        buffer = buffer.slice(idx + 1)
        idx = buffer.indexOf("\n")
        if (!line.trim()) continue
        let req: any
        try { req = JSON.parse(line) } catch { continue }
        if (req.action === "ping") {
          state.pings++
          socket.write(encodeMessage({ id: req.id, ok: true, data: { instanceId } }))
          if (options.onPing) void Promise.resolve(options.onPing())
          if (options.closeAfterPing) {
            socket.end()
          }
        } else if (req.action === "shutdown") {
          const expected = req.params?.expectedInstanceId
          state.shutdowns.push({ expectedInstanceId: expected })
          if (typeof expected === "string" && expected !== instanceId) {
            socket.write(encodeMessage({ id: req.id, ok: false, error: `DAEMON_INSTANCE_MISMATCH: expected ${expected}, got ${instanceId}` }))
            continue
          }
          if (options.acceptShutdown === false) continue // simulate accepted but never exiting / never replying
          const respond = () => socket.write(encodeMessage({ id: req.id, ok: true, data: { accepted: true, instanceId } }))
          if (options.onShutdown) {
            void Promise.resolve(options.onShutdown(req)).then(respond)
          } else {
            respond()
          }
        }
      }
    })
    socket.on("error", () => {})
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(path, () => { server.off("error", reject); resolve() })
  })
  state.close = async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  return state
}

async function rawIpcRequest(path: string, request: Record<string, unknown>, timeoutMs = 2000): Promise<any> {
  return new Promise((resolve, reject) => {
    const socket = netConnect(path)
    const parser = new IPCMessageParser()
    let settled = false
    const finish = (err: Error | null, value?: any) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { socket.destroy() } catch {}
      if (err) reject(err)
      else resolve(value)
    }
    const timer = setTimeout(() => finish(new Error("raw IPC timeout")), timeoutMs)
    socket.once("error", err => finish(err))
    socket.once("connect", () => socket.write(encodeMessage(request as any)))
    socket.on("data", (data) => {
      parser.push(data, (msg) => finish(null, msg))
    })
  })
}

// --- Minimal fake coordinator SSH client ------------------------------------

function makeCoordinatorFakeClient(options: {
  beginTask?: (request: any, index: number) => any | Promise<any>
  registerClient?: (request: any) => any | Promise<any>
  finishTask?: (request: any) => any | Promise<any>
  pwd?: string | (() => string | undefined)
  pwdDelayMs?: number
} = {}) {
  const execCalls: string[] = []
  const helperRequests: any[] = []
  const finishRequests: any[] = []
  let beginIndex = 0
  const client = {
    execCalls,
    helperRequests,
    finishRequests,
    exec(command: string, callback: (err: Error | null, stream: any) => void) {
      execCalls.push(command)
      const makeStream = () => {
        const stream = new EventEmitter() as any
        stream.stderr = new EventEmitter()
        stream.close = () => {}
        return stream
      }
      if (command === "ssh-tool-coordinator-helper") {
        const stream = makeStream()
        stream.write = (chunk: string) => {
          let request: any
          try { request = JSON.parse(chunk.toString().split("\n")[0]) } catch { return true }
          helperRequests.push(request)
          const respond = async (): Promise<any> => {
            if (request.action === "registerClient") {
              return options.registerClient ? options.registerClient(request) : { ok: true, data: { registered: true } }
            }
            if (request.action === "beginTask") {
              const index = beginIndex++
              return options.beginTask
                ? options.beginTask(request, index)
                : { ok: true, data: { taskId: "00000000-0000-4000-8000-000000000001", leaseToken: "tok", conflicts: [], observed: [], totalConflicts: 0, conflictsOmitted: 0, totalObserved: 0, observedOmitted: 0 } }
            }
            if (request.action === "finishTask") {
              finishRequests.push(request)
              return options.finishTask ? options.finishTask(request) : { ok: true, data: { finished: true } }
            }
            return { ok: true, data: {} }
          }
          void respond().then(response => {
            if (response === undefined) return
            process.nextTick(() => {
              stream.emit("data", Buffer.from(JSON.stringify(response) + "\n"))
              stream.emit("close", 0)
            })
          })
          return true
        }
        stream.end = () => {}
        callback(null, stream)
        return
      }
      if (command.includes("pwd -P")) {
        const stream = makeStream()
        const sendPwd = () => {
          const value = typeof options.pwd === "function" ? options.pwd() : options.pwd
          if (value !== undefined) stream.emit("data", Buffer.from(`${value}\n`))
          stream.emit("close", value !== undefined ? 0 : 1)
        }
        if (options.pwdDelayMs && options.pwdDelayMs > 0) {
          setTimeout(sendPwd, options.pwdDelayMs)
        } else {
          process.nextTick(sendPwd)
        }
        callback(null, stream)
        return
      }
      const stream = makeStream()
      process.nextTick(() => {
        stream.emit("data", Buffer.from("actual\n"))
        stream.emit("close", 0)
      })
      callback(null, stream)
    },
  }
  return client
}

// --- Minimal synthetic SSH server -------------------------------------------

async function startSyntheticSshServer(options: {
  execLog: Array<{ command: string; at: number }>
  pauseMs?: number
}) {
  const hostKey = createStableEd25519KeyPair()
  const clients = new Set<any>()
  const server = new ssh2.Server({ hostKeys: [hostKey.private] }, (client: any) => {
    clients.add(client)
    client.on("close", () => clients.delete(client))
    client.on("error", () => {})
    client.on("authentication", (ctx: any) => {
      if (ctx.method === "password" && (ctx.password === "testpass" || ctx.password === "otherpass")) ctx.accept()
      else ctx.reject()
    })
    client.on("ready", () => {
      client.on("session", (accept: any) => {
        const session = accept()
        session.on("pty", (acceptPty: any) => { acceptPty?.() })
        session.on("window-change", (acceptWin: any) => { if (acceptWin) acceptWin() })
        session.on("shell", (acceptShell: any) => { const s = acceptShell(); s.on("close", () => {}) })
        session.on("exec", (acceptExec: any, _rejectExec: any, info: any) => {
          const stream = acceptExec()
          stream.on("error", () => {})
          const command = String(info?.command ?? "")
          const finish = (stdout: string, pause = 0) => {
            const write = () => {
              try {
                if (stdout) stream.write(stdout)
                stream.exit(0)
                stream.close()
              } catch { /* client gone */ }
            }
            if (pause > 0) setTimeout(write, pause)
            else write()
          }
          if (command.includes("fake-ssh-reconnect-task")) {
            options.execLog.push({ command, at: Date.now() })
            finish("RAN_RECONNECT_OK\n", options.pauseMs ?? 0)
            return
          }
          if (command.includes("__A__") && command.includes("__B__")) {
            finish("probe __A__ x __B__ y __C__\n")
            return
          }
          if (command.includes("uname -s")) {
            finish("Linux\n")
            return
          }
          if (command.includes("stat --version")) {
            finish("stat (GNU coreutils) 9.0\n")
            return
          }
          if (command.includes("stat -c")) {
            finish("0\t644\n")
            return
          }
          finish("")
        })
      })
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve() })
  })
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("synthetic SSH server has no port")
  return {
    port: address.port,
    close: async () => {
      for (const client of clients) { try { client.end() } catch {} try { client.destroy?.() } catch {} }
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

async function waitForDaemonPing(pipePath: string, child: ChildProcess, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`daemon exited early with ${child.exitCode}`)
    const client = new DaemonClient(pipePath)
    try {
      await client.connect()
      const ping = await client.ping()
      if (ping.ok) {
        client.disconnect()
        return
      }
    } catch {
      // retry
    }
    client.disconnect()
    await sleep(50)
  }
  throw new Error("daemon did not start listening in time")
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = once(child, "exit")
  try { child.kill("SIGTERM") } catch {}
  const timer = setTimeout(() => { try { child.kill("SIGKILL") } catch {} }, 2000)
  await exited
  clearTimeout(timer)
}

function makeRestoredTask(input: {
  id: string
  configHash: string
  hostId: string
  port: number
}): ScheduledTask {
  const now = Date.now()
  return {
    id: input.id,
    agentId: "agent-reconnect",
    agentName: "agent-reconnect",
    hostId: input.hostId,
    hostname: "127.0.0.1",
    profileKey: input.hostId,
    sessionId: "session-before-restart",
    command: "fake-ssh-reconnect-task",
    reason: "reconnect coverage",
    classification: { intent: "custom", cost: "exclusive", blocking: true, mutates: true, risky: false, source: "auto", reason: "fixture" },
    scheduler: "auto",
    status: "queued",
    durableQueue: true,
    requestIdentity: `request-${input.id}`,
    connectionKey: input.configHash,
    queuedAt: now - 1000,
    updatedAt: now - 1000,
    timeoutMs: 5000,
    stdoutTail: "",
    stderrTail: "",
    stdoutBytes: 0,
    stderrBytes: 0,
  }
}

function configFor(port: number, password: string) {
  return {
    target: {
      host: "127.0.0.1",
      port,
      username: "testuser",
      password,
      strictHostKeyChecking: "no",
    },
  }
}

function configHash(config: unknown): string {
  return createHash("md5").update(normalizeConfig(JSON.stringify(config))).digest("hex")
}

describe("ACD v2: shutdown binding and probe deadlines", () => {
  it("returns SHUTDOWN_UNKNOWN for the Astra reproducer when ping cannot bind", async () => {
    const root = mkdtempSync(join(tmpdir(), "acd2-shutdown-missing-"))
    try {
      const client = new DaemonClient(join(root, "missing.sock"))
      let sendCalls = 0
      ;(client as any).send = async () => {
        sendCalls++
        throw new Error("IPC timed out")
      }
      const started = Date.now()
      const resp = await client.shutdown({ timeoutMs: 200 })
      assert.equal(resp.ok, false)
      assert.match((resp as any).error, /SHUTDOWN_UNKNOWN/)
      assert.doesNotMatch((resp as any).error, /Daemon stopped/)
      assert.equal(sendCalls, 0, "must not send shutdown without a bound instance")
      assert.ok(Date.now() - started < 1000)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("pings original instance, never reconnects to candidate B, and probes only the original path", async () => {
    const root = mkdtempSync(join(tmpdir(), "acd2-shutdown-paths-"))
    const pathA = join(root, "a.sock")
    const pathB = join(root, "b.sock")
    const a = await startFakeDaemon(pathA, "instance-A", {
      closeAfterPing: true,
      onPing: async () => {
        await a.close()
      },
    })
    const b = await startFakeDaemon(pathB, "instance-B")
    const client = new DaemonClient([pathA, pathB])
    try {
      const started = Date.now()
      const resp = await client.shutdown({ timeoutMs: 500 })
      const elapsed = Date.now() - started
      assert.equal(resp.ok, true)
      assert.equal((resp.data as any).instanceId, "instance-A")
      assert.equal((resp.data as any).accepted, false)
      assert.equal((resp.data as any).stopped, true)
      assert.equal(b.shutdowns.length, 0, "must never send shutdown to candidate B")
      assert.equal(b.connections, 0, "must never reconnect/probe candidate B")
      assert.equal(a.pings, 1)
      assert.ok(elapsed < 900, `deadline must bound probes, took ${elapsed}ms`)
    } finally {
      client.disconnect()
      await a.close().catch(() => {})
      await b.close().catch(() => {})
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("ping A then a dropped connection must not auto-reconnect to candidate B to send shutdown", async () => {
    const root = mkdtempSync(join(tmpdir(), "acd2-shutdown-ping-reconnect-"))
    const pathA = join(root, "a.sock")
    const pathB = join(root, "b.sock")
    const a = await startFakeDaemon(pathA, "instance-A", {
      closeAfterPing: true,
      onPing: async () => { await a.close() },
    })
    const b = await startFakeDaemon(pathB, "instance-B")
    const client = new DaemonClient([pathA, pathB])
    try {
      const ping = await client.ping()
      assert.equal(ping.ok, true)
      assert.equal((ping as any).data.instanceId, "instance-A")
      await sleep(30)
      const resp = await client.shutdown({ timeoutMs: 500 })
      assert.equal(resp.ok, true)
      assert.equal((resp.data as any).instanceId, "instance-A")
      assert.equal((resp.data as any).accepted, false)
      assert.equal((resp.data as any).stopped, true)
      assert.equal(b.shutdowns.length, 0, "must not send shutdown to candidate B after reconnect")
      assert.equal(b.connections, 0, "must not reconnect to candidate B during shutdown")
    } finally {
      client.disconnect()
      await a.close().catch(() => {})
      await b.close().catch(() => {})
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("reports a same-path replacement without stopping it and bounds hung probes by the total deadline", async () => {
    const root = mkdtempSync(join(tmpdir(), "acd2-shutdown-replace-"))
    const path = join(root, "d.sock")
    let replacement: FakeDaemon | undefined
    const original = await startFakeDaemon(path, "instance-original", {
      onShutdown: async () => {
        // Swap the path to a replacement instance before the original replies.
        try { unlinkSync(path) } catch {}
        replacement = await startFakeDaemon(path, "instance-replacement")
      },
    })
    const client = new DaemonClient(path)
    try {
      const resp = await client.shutdown({ timeoutMs: 600 })
      assert.equal(resp.ok, true)
      assert.equal((resp.data as any).instanceId, "instance-original")
      assert.equal((resp.data as any).accepted, true)
      assert.equal((resp.data as any).replacementInstanceId, "instance-replacement")
      assert.equal(replacement?.shutdowns.length ?? 0, 0, "replacement must not receive shutdown")
    } finally {
      client.disconnect()
      await original.close().catch(() => {})
      await replacement?.close().catch(() => {})
    }

    // Probe that never answers must still finish inside the total deadline.
    const pathHung = join(root, "hung.sock")
    let hungConnections = 0
    const hungServer = createServer((socket) => {
      hungConnections++
      socket.setEncoding("utf8")
      let handledPing = false
      let buffer = ""
      socket.on("data", (chunk: string) => {
        buffer += chunk
        const idx = buffer.indexOf("\n")
        if (idx < 0) return
        const req = JSON.parse(buffer.slice(0, idx))
        buffer = buffer.slice(idx + 1)
        if (req.action === "ping" && !handledPing) {
          handledPing = true
          socket.write(encodeMessage({ id: req.id, ok: true, data: { instanceId: "instance-hung" } }))
        } else if (req.action === "shutdown") {
          socket.write(encodeMessage({ id: req.id, ok: true, data: { accepted: true, instanceId: "instance-hung" } }))
        } else if (req.action === "ping") {
          // Probe connection: reply nothing, forcing the probe timer to fire.
        }
      })
      socket.on("error", () => {})
    })
    await new Promise<void>((resolve, reject) => {
      hungServer.once("error", reject)
      hungServer.listen(pathHung, () => { hungServer.off("error", reject); resolve() })
    })
    const stuck = new DaemonClient(pathHung)
    try {
      const started = Date.now()
      const failed = await stuck.shutdown({ timeoutMs: 150 })
      const elapsed = Date.now() - started
      assert.equal(failed.ok, false)
      assert.match((failed as any).error, /SHUTDOWN_UNKNOWN/)
      assert.ok(elapsed < 700, `probes must respect total deadline, took ${elapsed}ms`)
      assert.ok(hungConnections >= 2, "probe attempted on original path")
    } finally {
      stuck.disconnect()
      for (const s of [hungServer]) s.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("daemon rejects mismatched expectedInstanceId without stopping and keeps bare shutdown IPC compatible", async () => {
    const root = mkdtempSync(join(tmpdir(), "acd2-shutdown-ipc-"))
    const pipePath = join(root, "daemon.sock")
    const daemon = new SSHDaemon({ pipePath })
    const client = new DaemonClient(pipePath)
    try {
      await daemon.start()
      await client.connect()
      const ping = await client.ping()
      assert.equal(ping.ok, true)
      const originalId = (ping as any).data.instanceId
      const mismatch = await rawIpcRequest(pipePath, {
        id: "wrong",
        action: "shutdown",
        params: { expectedInstanceId: "some-other-instance" },
      })
      assert.equal(mismatch.ok, false)
      assert.match(mismatch.error, /DAEMON_INSTANCE_MISMATCH/)
      const stillAlive = await client.ping()
      assert.equal(stillAlive.ok, true)
      assert.equal((stillAlive as any).data.instanceId, originalId)
      client.disconnect()

      // Bare shutdown (no params) still works for legacy callers.
      const bare = await rawIpcRequest(pipePath, { id: "bare", action: "shutdown" })
      assert.equal(bare.ok, true)
      assert.equal(bare.data.accepted, true)
      assert.equal(bare.data.instanceId, originalId)
      // Wait for the daemon to close its endpoint.
      const deadline = Date.now() + 2000
      while (Date.now() < deadline) {
        try {
          const probe = await rawIpcRequest(pipePath, { id: "p", action: "ping" }, 100)
          if (!probe?.ok) break
        } catch { break }
        await sleep(20)
      }
      const after = await rawIpcRequest(pipePath, { id: "after", action: "ping" }, 100).catch(() => null)
      assert.equal(after, null, "daemon should be stopped after bare shutdown")
    } finally {
      client.disconnect()
      await daemon.stop().catch(() => {})
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("ACD v2: guidance, transfer paths and transfer deadline", () => {
  it("never frames an async coordination conflict as an ordinary failed task to rerun", () => {
    const task = {
      id: "t_conflict",
      agentId: "a",
      hostId: "h",
      profileKey: "h",
      sessionId: "s",
      command: "custom-work --apply",
      classification: { intent: "custom", cost: "medium", blocking: true, mutates: true, risky: false, source: "auto", reason: "fixture" },
      scheduler: "auto",
      status: "failed",
      updatedAt: Date.now(),
      stdoutTail: "",
      stderrTail: "",
      stdoutBytes: 0,
      stderrBytes: 0,
      exitCode: 1,
      coordination: {
        available: true,
        state: "needs_confirmation" as const,
        summary: "Coordination conflict in /srv/app: 1 active task: build by alice",
        conflicts: [CONFLICT],
      },
    } as any
    const statusGuidance = guidanceForTaskStatus(task)
    assert.ok(statusGuidance.some(line => /not executed/i.test(line)))
    assert.ok(!statusGuidance.some(line => /finished unsuccessfully|deciding whether to rerun/i.test(line)))
    const waitGuidance = guidanceForWaitResult(task, false)
    assert.ok(waitGuidance.some(line => /not executed/i.test(line)))
    assert.ok(!waitGuidance.some(line => /finished unsuccessfully|deciding whether to rerun/i.test(line)))

    const decision = {
      action: "needs_confirmation" as const,
      taskId: "t_conflict",
      status: "failed" as const,
      reason: "conflict",
      coordination: task.coordination,
      conflicts: [CONFLICT],
    }
    const decisionGuidance = guidanceForScheduleDecision(decision)
    assert.ok(decisionGuidance.some(line => /Nothing was executed/i.test(line)))
    assert.ok(!decisionGuidance.some(line => /finished unsuccessfully|deciding whether to rerun/i.test(line)))
  })

  it("resolves relative transfer paths to the actual remote workspace", async () => {
    const client = makeCoordinatorFakeClient({ pwd: "/srv/app" })
    const relative = await resolveTransferWorkspace(client as unknown as Client, "dist/file.bin", "u@h:22")
    assert.equal(relative.workspace, "/srv/app/dist/file.bin")
    assert.equal(relative.source, "transfer-path")
    assert.equal(client.execCalls.length, 1)
    const absolute = await resolveTransferWorkspace(client as unknown as Client, "/srv/app/../data.bin", "u@h:22")
    assert.equal(absolute.workspace, "/srv/data.bin")
    assert.equal(client.execCalls.length, 1, "absolute paths do not probe")

    const unknownClient = makeCoordinatorFakeClient({ pwd: () => undefined })
    const unknown = await resolveTransferWorkspace(unknownClient as unknown as Client, "relative/path", "u@h:22")
    assert.equal(unknown.workspace, undefined)
    assert.match(unknown.warning ?? "", /Coordination degraded/)

    // End-to-end: relative path becomes beginTask.workspace.
    const coordClient = makeCoordinatorFakeClient({ pwd: "/srv/app" })
    let executed = 0
    const outcome = await runCoordinatedTransfer({
      enabled: true,
      client: coordClient as unknown as Client,
      sessionKey: "u@h:22",
      identity: identity(),
      registrar: new CoordinatorClientRegistrar(identity(), 300),
      registrationKey: "transfer-relative",
      direction: "upload",
      remotePath: "nested/file.bin",
      execute: async () => { executed++; return { success: true, path: "nested/file.bin", size: 1, duration: 1 } },
    })
    assert.equal(outcome.status, "executed")
    assert.equal(executed, 1)
    const begin = coordClient.helperRequests.find(r => r.action === "beginTask")
    assert.equal(begin?.task.workspace, "/srv/app/nested/file.bin")
    assert.equal(coordClient.finishRequests.at(-1)?.outcome, "success")
  })

  it("counts registration/begin/relative-path probing inside the total transfer deadline with zero side effects after expiry", async () => {
    // 1) beginTask hangs longer than the total deadline -> no transfer execute.
    const hangingBegin = makeCoordinatorFakeClient({
      beginTask: () => new Promise(resolve => setTimeout(() => resolve({
        ok: true,
        data: { taskId: "12121212-1212-4212-8212-121212121212", leaseToken: "late", conflicts: [], observed: [] },
      }), 300)),
    })
    let executedAfterDeadline = 0
    const started = Date.now()
    await assert.rejects(
      () => runCoordinatedTransfer({
        enabled: true,
        client: hangingBegin as unknown as Client,
        sessionKey: "u@h:22",
        identity: identity(),
        registrar: new CoordinatorClientRegistrar(identity(), 300),
        registrationKey: "deadline-begin",
        direction: "upload",
        remotePath: "/srv/app/file.bin",
        timeoutMs: 80,
        execute: async () => { executedAfterDeadline++; return { success: true, path: "/srv/app/file.bin", size: 1, duration: 1 } },
      }),
      /timed out|deadline/i,
    )
    assert.equal(executedAfterDeadline, 0)
    assert.ok(Date.now() - started < 250, "deadline must bound coordination")
    await sleep(320)
    assert.equal(hangingBegin.finishRequests.at(-1)?.outcome, "cancelled", "late lease released without execution")

    // 2) Relative-path probe hangs -> no coordinator request and no transfer side effect.
    const slowProbe = makeCoordinatorFakeClient({ pwd: "/srv/app", pwdDelayMs: 300 })
    let executedAfterProbe = 0
    const probeStarted = Date.now()
    await assert.rejects(
      () => runCoordinatedTransfer({
        enabled: true,
        client: slowProbe as unknown as Client,
        sessionKey: "u@h:22",
        identity: identity(),
        registrar: new CoordinatorClientRegistrar(identity(), 300),
        registrationKey: "deadline-probe",
        direction: "upload",
        remotePath: "relative/file.bin",
        timeoutMs: 80,
        execute: async () => { executedAfterProbe++; return { success: true, path: "relative/file.bin", size: 1, duration: 1 } },
      }),
      /timed out|deadline/i,
    )
    assert.equal(executedAfterProbe, 0)
    assert.equal(slowProbe.helperRequests.length, 0)
    assert.ok(Date.now() - probeStarted < 250, "probe counts against total deadline")

    // 3) Successful path: execute receives the remaining budget, not the original timeout.
    const delayedAllowed = makeCoordinatorFakeClient({
      beginTask: () => new Promise(resolve => setTimeout(() => resolve({
        ok: true,
        data: { taskId: "13131313-1313-4313-8313-131313131313", leaseToken: "ok", conflicts: [], observed: [] },
      }), 120)),
    })
    let observedRemaining: number | undefined
    const success = await runCoordinatedTransfer({
      enabled: true,
      client: delayedAllowed as unknown as Client,
      sessionKey: "u@h:22",
      identity: identity(),
      registrar: new CoordinatorClientRegistrar(identity(), 300),
      registrationKey: "deadline-success",
      direction: "download",
      remotePath: "/srv/app/file.bin",
      timeoutMs: 500,
      execute: async (remainingMs) => {
        observedRemaining = remainingMs
        return { success: true, path: "/srv/app/file.bin", size: 1, duration: 1 }
      },
    })
    assert.equal(success.status, "executed")
    assert.ok(typeof observedRemaining === "number" && observedRemaining > 0)
    assert.ok(observedRemaining! < 450, `remaining budget must be reduced by coordination (got ${observedRemaining})`)
  })

  it("daemon handleTransfer counts coordination in the transfer deadline and performs zero transfer side effects after expiry", async () => {
    const root = mkdtempSync(join(tmpdir(), "acd2-transfer-deadline-"))
    const fakeClient = makeCoordinatorFakeClient({
      beginTask: () => new Promise(resolve => setTimeout(() => resolve({
        ok: true,
        data: { taskId: "16161616-1616-4616-8616-161616161616", leaseToken: "late", conflicts: [], observed: [] },
      }), 300)),
    })
    const daemon = new SSHDaemon({ pipePath: join(root, "d.sock"), enableCoordinator: true })
    try {
      const localFile = join(root, "local-upload.bin")
      writeFileSync(localFile, "deadline fixture payload")
      let actualTransferChannels = 0
      ;(fakeClient as any).sftp = () => { actualTransferChannels++; throw new Error("unexpected SFTP after transfer deadline") }
      const fakeConn = {
        isConnected: () => true,
        getFinalClient: () => fakeClient,
        getHostId: () => "u@h:22",
      }
      ;(daemon as any).gateway.sessions.getConnection = () => fakeConn
      ;(daemon as any).gateway.sessions.acquireActivity = () => () => {}
      ;(daemon as any).sessionMap.set("cfg", { sessionId: "s1", configHash: "cfg", targetHash: "th", hostname: "target" })
      const started = Date.now()
      const resp = await (daemon as any).handleTransfer({
        id: "tr-deadline",
        action: "transfer",
        params: {
          sessionId: "s1",
          action: "upload",
          localPath: localFile,
          remotePath: "/srv/app/file.bin",
          options: { timeout: 80 },
        },
      })
      const elapsed = Date.now() - started
      assert.equal(resp.ok, false)
      assert.match(resp.error, /timed out|deadline/i)
      assert.ok(elapsed < 250, `transfer deadline must include coordination, took ${elapsed}ms`)
      assert.equal(fakeClient.execCalls.some(command => command !== "ssh-tool-coordinator-helper"), false, "no actual exec channel after expiry")
      assert.equal(actualTransferChannels, 0, "zero actual SFTP/transfer channels after expiry")
    } finally {
      await daemon.stop().catch(() => {})
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("ACD v2: B-v3 response budget consumer compatibility", () => {
  it("blocks when counts report conflicts with an empty array and keeps omitted counts readable on force", async () => {
    const requests: any[] = []
    const gateClient = new RemoteCoordinatorClient({
      async request(request: any) {
        requests.push(request)
        if (request.action === "registerClient") return { ok: true, data: { registered: true } }
        if (request.action === "beginTask") return {
          ok: true,
          data: {
            taskId: "14141414-1414-4414-8414-141414141414",
            leaseToken: "tok",
            conflicts: [],
            totalConflicts: 3,
            conflictsOmitted: 3,
            observed: [],
            totalObserved: 300,
            observedOmitted: 300,
          },
        }
        if (request.action === "finishTask") return { ok: true, data: { finished: true } }
        return { ok: true, data: {} }
      },
    })
    const gate = new CoordinationGate(gateClient, { identity: identity(), timeoutMs: 500 })
    const blocked = await gate.acquire({ workspace: "/srv/app", kind: "build", summary: "build", ttlMs: 120_000 })
    assert.equal(blocked.execute, false, "totalConflicts>0 must block even with summarized empty array")
    assert.equal(blocked.metadata.totalConflicts, 3)
    assert.equal(blocked.metadata.conflictsOmitted, 3)
    assert.equal(blocked.metadata.totalObserved, 300)
    assert.equal(blocked.metadata.observedOmitted, 300)
    assert.match(blocked.reason ?? "", /3 active task/i)
    assert.match(blocked.reason ?? "", /3 omitted|omitted by coordinator response budget/i)
    assert.match(blocked.metadata.warning ?? "", /3 omitted/i)

    const forced = await gate.acquire({ workspace: "/srv/app", kind: "build", summary: "build", ttlMs: 120_000, force: true })
    assert.equal(forced.execute, true)
    assert.match(forced.metadata.warning ?? "", /force override accepted/i)
    assert.match(forced.metadata.warning ?? "", /3 omitted/i)
    assert.match(forced.metadata.warning ?? "", /Observed low-confidence workspace activity \(300 total, 300 omitted/i)
    await forced.lease.finish("success")
  })

  it("consumes a real coordinator response with 300 long multibyte observations and older response shapes", async () => {
    const root = mkdtempSync(join(tmpdir(), "acd2-bigscan-"))
    const socketPath = join(root, "coordinator.sock")
    const observerSocketPath = join(root, "observer.sock")
    const store = new CoordinatorStore()
    const server = new CoordinatorServer({ socketPath, observerSocketPath, store })
    try {
      await server.start()
      const observer = new UnixSocketCoordinatorTransport(observerSocketPath)
      const processes = Array.from({ length: 300 }, (_, i) => toObservedProcess({
        pid: i + 1,
        parentPid: 0,
        uid: 1000,
        username: "test",
        cwd: "/srv/qa",
        command: "compiler --options=" + "示例".repeat(160),
        startTime: 513,
      }))
      const frames = createObservationFrames(randomUUID(), [], processes)
      for (const frame of frames) {
        const response = await observer.request(frame as any)
        assert.equal(response.ok, true)
      }
      assert.equal(store.listObserved("/srv/qa").length, 300)

      const otherClient = new RemoteCoordinatorClient(new UnixSocketCoordinatorTransport(socketPath))
      const otherId = identity("other")
      assert.equal((await otherClient.registerClient(otherId)).ok, true)
      const otherTask = await otherClient.beginTask({
        clientId: otherId.clientId,
        workspace: "/srv/qa",
        kind: "build",
        summary: "existing build",
        ttlMs: 120_000,
        source: "ssh-tool",
      })
      assert.equal(otherTask.ok, true)

      const gateClient = new RemoteCoordinatorClient(new UnixSocketCoordinatorTransport(socketPath))
      const gate = new CoordinationGate(gateClient, {
        identity: identity("gate"),
        registrar: new CoordinatorClientRegistrar(identity("gate"), 300),
        registrationKey: "bigscan-gate",
        timeoutMs: 1500,
      })
      const blocked = await gate.acquire({ workspace: "/srv/qa", kind: "build", summary: "mine", ttlMs: 120_000 })
      assert.equal(blocked.execute, false)
      assert.equal(blocked.metadata.totalConflicts, 1)
      assert.equal(blocked.metadata.conflictsOmitted, 0)
      assert.equal(blocked.metadata.totalObserved, 300)
      assert.equal((blocked.metadata.observed?.length ?? 0) + (blocked.metadata.observedOmitted ?? 0), 300)
      assert.ok((blocked.metadata.observedOmitted ?? 0) > 0, "long CJK observations must be budgeted with omitted count")
      assert.match(blocked.metadata.warning ?? "", /300 total/)
      assert.match(blocked.metadata.warning ?? "", /omitted by coordinator response budget/)
      assert.equal(store.listActive("/srv/qa").length, 1, "conflicting gate released its lease immediately")

      const forced = await gate.acquire({ workspace: "/srv/qa", kind: "build", summary: "mine forced", ttlMs: 120_000, force: true })
      assert.equal(forced.execute, true)
      assert.equal(forced.metadata.totalConflicts, 1)
      assert.equal(forced.metadata.totalObserved, 300)
      assert.ok((forced.metadata.observedOmitted ?? 0) > 0)
      assert.match(forced.metadata.warning ?? "", /force override accepted/i)
      assert.match(forced.metadata.warning ?? "", /Observed low-confidence workspace activity \(300 total, \d+ omitted/i)
      await forced.lease.finish("success")

      // Older response shape without totals/omitted fields remains compatible.
      const oldGate = new CoordinationGate(new RemoteCoordinatorClient({
        async request(request: any) {
          if (request.action === "registerClient") return { ok: true, data: { registered: true } }
          if (request.action === "beginTask") return {
            ok: true,
            data: { taskId: "15151515-1515-4515-8515-151515151515", leaseToken: "old", conflicts: [CONFLICT], observed: [] },
          }
          return { ok: true, data: {} }
        },
      }), { identity: identity(), timeoutMs: 500 })
      const oldBlocked = await oldGate.acquire({ workspace: "/srv/app", kind: "build", summary: "old", ttlMs: 120_000 })
      assert.equal(oldBlocked.execute, false)
      assert.equal(oldBlocked.metadata.totalConflicts, 1)
      assert.equal(oldBlocked.metadata.conflictsOmitted, 0)
      await oldBlocked.lease.finish("failed")
    } finally {
      await server.stop().catch(() => {})
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("ACD v2: synthetic SSH reconnect through both production connection entries", () => {
  it("connectJson wakes restored task without new commands, respects other configs, releases lock, and does not replay on reconnect", async () => {
    const root = mkdtempSync(join(tmpdir(), "acd2-reconnect-json-"))
    const dataDir = join(root, "data")
    mkdirSync(dataDir, { recursive: true })
    const execLog: Array<{ command: string; at: number }> = []
    const sshServer = await startSyntheticSshServer({ execLog, pauseMs: 200 })
    const configOriginal = configFor(sshServer.port, "testpass")
    const configOther = configFor(sshServer.port, "otherpass")
    const hostId = targetIdentityHash({ host: "127.0.0.1", port: sshServer.port, username: "testuser" })
    const taskId = "restored-json-task"
    const persisted = makeRestoredTask({
      id: taskId,
      configHash: configHash(configOriginal),
      hostId,
      port: sshServer.port,
    })
    new PersistenceStore(join(dataDir, "scheduler")).saveTaskSync(persisted)
    const pipePath = join(root, "daemon.sock")
    const child = spawn(process.execPath, [fileURLToPath(new URL("../daemon.js", import.meta.url)), "--pipe", pipePath, "--idle-timeout", "60"], {
      env: {
        ...process.env,
        HOME: join(root, "home"),
        USERPROFILE: join(root, "home"),
        SSH_TOOL_DATA_DIR: dataDir,
        SSH_TOOL_CACHE_DIR: join(root, "cache"),
        SSH_TOOL_SOCKET_DIR: join(root, "socket"),
        SSH_TOOL_LOG_DIR: join(root, "logs"),
        SSH_TOOL_ENABLE_COORDINATOR: "0",
      },
      stdio: ["ignore", "pipe", "pipe"],
    })
    let childOut = ""
    child.stdout?.on("data", d => { childOut += d.toString() })
    child.stderr?.on("data", d => { childOut += d.toString() })
    const client = new DaemonClient(pipePath)
    try {
      await waitForDaemonPing(pipePath, child)
      await client.connect()
      // Restored task waits for its original connection binding.
      const initial = await client.getTaskStatus(taskId)
      assert.equal(initial.ok, true)
      assert.equal((initial as any).data.status, "queued")
      assert.equal(execLog.length, 0, "no new command is executed before reconnect")

      // A different config for the same target connects but must not wake the restored task.
      const other = await client.connectHostJson(JSON.stringify(configOther))
      assert.equal(other.ok, true)
      const otherSession = (other.data as any).sessionId as string
      await sleep(80)
      assert.equal(execLog.length, 0)
      assert.equal((await client.getTaskStatus(taskId) as any).data.status, "queued")
      await client.disconnectSession(otherSession)

      // Production connectJson entry starts the restored task once without any new schedule.
      const original = await client.connectHostJson(JSON.stringify(configOriginal))
      assert.equal(original.ok, true)
      let completed: any
      const deadline = Date.now() + 4000
      while (Date.now() < deadline) {
        const status = await client.getTaskStatus(taskId)
        if (status.ok && ["completed", "failed", "timeout"].includes((status.data as any).status)) {
          completed = status.data
          break
        }
        await sleep(25)
      }
      assert.equal(completed?.status, "completed", `task should complete\n${childOut}`)
      assert.equal(completed?.exitCode, 0)
      assert.equal(execLog.length, 1, "restored task ran exactly once")
      const output = await client.getTaskOutput(taskId, "full")
      assert.equal(output.ok, true)
      assert.match((output.data as any).stdout, /RAN_RECONNECT_OK/)

      // Lock lifecycle: exclusive lock existed while running and is released after completion.
      const queue = await client.queueStatus({ hostId, limit: 20 })
      assert.equal(queue.ok, true)
      assert.deepEqual((queue.data as any).locks ?? [], [], "locks released after terminal state")
      const sessions = await client.list()
      assert.equal(sessions.ok, true)
      assert.ok((sessions.data as any[]).some(s => s.status === "connected"))

      // Repeated reconnect (reuse path) must not replay the task.
      const again = await client.connectHostJson(JSON.stringify(configOriginal))
      assert.equal(again.ok, true)
      assert.equal((again.data as any).reused, true)
      await sleep(100)
      assert.equal(execLog.length, 1, "reconnect must not dispatch again")
      assert.equal(completed?.id, taskId)

      // Stop child cleanly through real shutdown.
      const stopped = await client.shutdown({ timeoutMs: 3000 })
      assert.equal(stopped.ok, true)
      assert.equal((stopped.data as any).stopped, true)
    } finally {
      client.disconnect()
      await stopChild(child)
      await sshServer.close().catch(() => {})
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("connect file entry also wakes a restored task once and lock lifecycle is observable while running", async () => {
    const root = mkdtempSync(join(tmpdir(), "acd2-reconnect-file-"))
    const dataDir = join(root, "data")
    mkdirSync(dataDir, { recursive: true })
    const execLog: Array<{ command: string; at: number }> = []
    const sshServer = await startSyntheticSshServer({ execLog, pauseMs: 250 })
    const config = configFor(sshServer.port, "testpass")
    const configPath = join(root, "config.json")
    writeFileSync(configPath, JSON.stringify(config), "utf8")
    const hostId = targetIdentityHash({ host: "127.0.0.1", port: sshServer.port, username: "testuser" })
    const taskId = "restored-file-task"
    new PersistenceStore(join(dataDir, "scheduler")).saveTaskSync(makeRestoredTask({
      id: taskId,
      configHash: configHash(config),
      hostId,
      port: sshServer.port,
    }))
    const pipePath = join(root, "daemon.sock")
    const child = spawn(process.execPath, [fileURLToPath(new URL("../daemon.js", import.meta.url)), "--pipe", pipePath, "--idle-timeout", "60"], {
      env: {
        ...process.env,
        HOME: join(root, "home"),
        USERPROFILE: join(root, "home"),
        SSH_TOOL_DATA_DIR: dataDir,
        SSH_TOOL_CACHE_DIR: join(root, "cache"),
        SSH_TOOL_SOCKET_DIR: join(root, "socket"),
        SSH_TOOL_LOG_DIR: join(root, "logs"),
        SSH_TOOL_ENABLE_COORDINATOR: "0",
      },
      stdio: ["ignore", "pipe", "pipe"],
    })
    let childOut = ""
    child.stdout?.on("data", d => { childOut += d.toString() })
    child.stderr?.on("data", d => { childOut += d.toString() })
    const client = new DaemonClient(pipePath)
    try {
      await waitForDaemonPing(pipePath, child)
      await client.connect()
      const initial = await client.getTaskStatus(taskId)
      assert.equal(initial.ok, true)
      assert.equal((initial as any).data.status, "queued")

      // Production `connect` file entry.
      const started = await client.connectHost(configPath)
      assert.equal(started.ok, true)
      let sawLock = false
      let completed: any
      const deadline = Date.now() + 4000
      while (Date.now() < deadline) {
        const status = await client.getTaskStatus(taskId)
        if (status.ok) {
          const data = status.data as any
          if (data.status === "running") {
            const queue = await client.queueStatus({ hostId, limit: 20 })
            if (queue.ok && ((queue.data as any).locks ?? []).some((lock: any) => lock.ownerTaskId === taskId)) {
              sawLock = true
            }
          }
          if (["completed", "failed", "timeout"].includes(data.status)) {
            completed = data
            break
          }
        }
        await sleep(25)
      }
      assert.equal(completed?.status, "completed", `task should complete\n${childOut}`)
      assert.equal(execLog.length, 1)
      assert.equal(sawLock, true, "exclusive host lock must be held while running")
      const queueAfter = await client.queueStatus({ hostId, limit: 20 })
      assert.equal(queueAfter.ok, true)
      assert.deepEqual((queueAfter.data as any).locks ?? [], [], "lock released after completion")
      const output = await client.getTaskOutput(taskId, "full")
      assert.equal(output.ok, true)
      assert.match((output.data as any).stdout, /RAN_RECONNECT_OK/)

      // File-entry reconnect reuses the session and does not replay; disconnecting and reconnecting also does not replay.
      const reused = await client.connectHost(configPath)
      assert.equal(reused.ok, true)
      assert.equal((reused.data as any).reused, true)
      await client.disconnectSession((reused.data as any).sessionId)
      const reconnected = await client.connectHost(configPath)
      assert.equal(reconnected.ok, true)
      assert.equal((reconnected.data as any).reused, false)
      await sleep(120)
      assert.equal(execLog.length, 1, "reconnect after disconnect must not replay terminal restored task")

      const stopped = await client.shutdown({ timeoutMs: 3000 })
      assert.equal(stopped.ok, true)
    } finally {
      client.disconnect()
      await stopChild(child)
      await sshServer.close().catch(() => {})
      rmSync(root, { recursive: true, force: true })
    }
  })
})
