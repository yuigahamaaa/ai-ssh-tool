import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it, type TestContext } from "node:test"
import { SSHDaemon } from "../daemon.js"
import { DaemonClient } from "../daemon-client.js"
import { SessionLifecycle } from "../session-lifecycle.js"
import type { SSHSession, SessionStatus } from "../types.js"

class FakeChannel extends EventEmitter {
  readonly stderr = new EventEmitter()
  closed = false
  close(): void {
    this.closed = true
  }
}

class FakeClient extends EventEmitter {
  readonly commands: { command: string; open: (error: Error | null, stream?: FakeChannel) => void }[] = []
  confirmForwardStop?: (callback: (err?: Error) => void) => void
  exec(command: string, open: (error: Error | null, stream?: FakeChannel) => void): void {
    this.commands.push({ command, open })
  }
  forwardIn(_host: string, _port: number, callback: (err?: Error) => void): void {
    callback()
  }
  unforwardIn(_host: string, _port: number, callback: (err?: Error) => void): void {
    if (this.confirmForwardStop) this.confirmForwardStop(callback)
    else callback()
  }
}

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "activity-"))
  const path = join(dir, "s")
  const daemon = new SSHDaemon({ pipePath: path, idleTimeoutMs: 100 })
  const clients: DaemonClient[] = []
  t.after(async () => {
    for (const client of clients) client.disconnect()
    await daemon.stop()
    rmSync(dir, { recursive: true, force: true })
  })
  await daemon.start()
  const internals = daemon as any
  const manager = internals.gateway.sessions
  function add(id: string, config = id, host = "shared-target", status: SessionStatus = "connected") {
    const client = new FakeClient()
    const session: SSHSession = {
      id, name: id, chainSummary: host, hops: 0, status, createdAt: Date.now(), lastActivity: Date.now(),
    }
    const lifecycle = new SessionLifecycle(session)
    const connection = {
      isConnected: () => session.status === "connected",
      getFinalClient: () => client,
      getHostId: () => host,
      disconnect: async () => { client.emit("close") },
    }
    manager.sessions.set(id, { connection, session, lifecycle, listeners: [] })
    internals.sessionMap.set(config, { sessionId: id, configHash: config, targetHash: host })
    return { client, lifecycle, session }
  }
  async function connect() {
    const client = new DaemonClient(path)
    clients.push(client)
    await client.connect()
    return client
  }
  return { add, connect, daemon: internals, manager }
}

it("idle sweep keeps connecting and leased generations and does not let stale releases touch a replacement", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 })
  const { add, daemon, manager } = await setup(t)
  add("connecting", "pending", "pending-target", "connecting")
  add("idle")
  const active = add("old", "rotating")
  const release = manager.acquireActivity("old")
  assert.equal(typeof release, "function")
  t.mock.timers.setTime(1200)
  daemon.sweepIdle()
  assert.equal(manager.getSession("idle")?.status, "closed")
  assert.equal(manager.getSession("connecting")?.status, "connecting")
  assert.equal(active.session.status, "connected")
  assert.equal(manager.acquireActivity("idle"), undefined)
  const replacement = add("new", "rotating")
  await daemon.gateway.disconnect("old")
  t.mock.timers.setTime(1250)
  release()
  release()
  await daemon.cleanupSession("old")
  assert.equal(replacement.session.lastActivity, 1200)
  assert.equal(daemon.sessionMap.get("rotating")?.sessionId, "new")
  t.mock.timers.setTime(1301)
  daemon.sweepIdle()
  assert.equal(replacement.session.status, "closed")
})

it("forward lifetime protects an otherwise idle connection until the forward is stopped", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 })
  const { add, daemon } = await setup(t)
  const { client, session } = add("forward")
  const start = await daemon.handlePortForward({
    id: "start", params: { sessionId: session.id, subcommand: "start", type: "remote", bindAddr: "127.0.0.1", bindPort: 9000, dstAddr: "127.0.0.1", dstPort: 9001 },
  })
  assert.equal(start.ok, true)
  t.mock.timers.setTime(1400)
  daemon.sweepIdle()
  assert.equal(session.status, "connected")
  let confirmStop: (() => void) | undefined
  client.confirmForwardStop = callback => { confirmStop = callback }
  const stopping = daemon.handlePortForward({
    id: "stop", params: { sessionId: session.id, subcommand: "stop", forwardId: start.data.id },
  })
  assert.equal(typeof confirmStop, "function")
  t.mock.timers.setTime(1600)
  daemon.sweepIdle()
  assert.equal(session.status, "connected")
  confirmStop!()
  const stop = await stopping
  assert.equal(stop.data.stopped, true)
  assert.equal(session.lastActivity, 1600)
  t.mock.timers.setTime(1701)
  daemon.sweepIdle()
  assert.equal(session.status, "closed")
})

it("binds two IPC clients to their actual sessions and keeps raw and scheduled execution within one host limit", async t => {
  const { add, connect, daemon } = await setup(t)
  const a = add("a", "config-a")
  const b = add("b", "config-b")
  const first = await connect()
  const second = await connect()
  async function submit(client: DaemonClient, id: string, sessionId: string) {
    const resp = await client.submitSchedule({
      id, sessionId, agent: { id, clientType: "cli" },
      host: { id, profileKey: id, targetHost: "untrusted", targetUser: "user", displayName: "target" },
      command: `echo ${id}`, cost: "tiny", scheduler: "bypass", ifBusy: "run_anyway",
    })
    assert.equal(resp.ok, true)
    return resp.data as any
  }
  const launches = await Promise.all(Array.from({ length: 5 }, (_, i) => submit(i % 2 === 0 ? first : second, `t_${i}`, i % 2 === 0 ? a.session.id : b.session.id)))
  assert.equal(launches.filter(d => d.action === "run_now").length, 4)
  const queued = launches.find(d => d.action === "queued")
  assert.ok(queued)
  assert.equal(a.client.commands.length + b.client.commands.length, 4)
  assert.ok(a.client.commands.every(call => /echo t_[024]/.test(call.command)))
  assert.ok(b.client.commands.every(call => /echo t_[13]/.test(call.command)))
  const raw = await second.exec(b.session.id, "echo raw")
  assert.equal(raw.ok, false)
  assert.match(raw.error, /host busy/i)
  const cancelled = launches.find(d => d.action === "run_now")
  assert.equal((await first.cancelTask(cancelled.taskId)).ok, true)
  assert.equal(daemon.scheduler.getTask(queued.taskId)?.status, "running")
  const publicResponse = await second.getTaskStatus(queued.taskId)
  assert.equal(publicResponse.ok, true)
  assert.equal("connectionKey" in (publicResponse.data as object), false)
  assert.equal((publicResponse.data as { hostId: string }).hostId, "shared-target")
})

it("rebinds queued execution only within its pinned config and releases on startup error, cancellation and timeout", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 })
  const { add, daemon, manager } = await setup(t)
  const old = add("old", "original")
  const other = add("other", "other-config")
  const runner = daemon.scheduler.getRunner()
  const task = { id: "t_activity", sessionId: "old", hostId: "shared-target", connectionKey: "original", command: "echo hi", timeoutMs: 20 }
  await daemon.gateway.disconnect(old.session.id)
  await daemon.cleanupSession(old.session.id)
  await assert.rejects(runner.start(task, () => {}), /not found/)
  assert.equal(other.client.commands.length, 0)
  const replacement = add("replacement", "original")
  const run = runner.start(task, () => {})
  assert.equal(task.sessionId, "replacement")
  assert.equal(replacement.client.commands.length, 1)
  t.mock.timers.setTime(1150)
  daemon.sweepIdle()
  assert.equal(replacement.session.status, "connected")
  replacement.client.commands[0].open(new Error("mock open failure"))
  await assert.rejects(run, /mock open failure/)
  assert.equal(manager.getLastActivity("replacement"), 1150)

  let cancellation: number | undefined
  const cancelled = runner.startBackground(task, () => {}, (code: number) => { cancellation = code })
  cancelled.stop()
  const cancelledLate = new FakeChannel()
  replacement.client.commands[1].open(null, cancelledLate)
  assert.equal(cancelledLate.closed, true)
  assert.equal(cancellation, 143)

  let timeout: boolean | undefined
  runner.startBackground(task, () => {}, (_code: number, _signal: string, timedOut: boolean) => { timeout = timedOut })
  t.mock.timers.tick(20)
  assert.equal(timeout, true)
  const timedOutLate = new FakeChannel()
  replacement.client.commands[2].open(null, timedOutLate)
  assert.equal(timedOutLate.closed, true)
  t.mock.timers.setTime(1271)
  daemon.sweepIdle()
  assert.equal(replacement.session.status, "closed")
})
