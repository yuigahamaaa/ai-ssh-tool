import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { SchedulerService } from "../scheduler/scheduler-service.js"
import { PersistenceStore } from "../scheduler/persistence-store.js"
import { OutputStore } from "../scheduler/output-store.js"
import { EventLog } from "../scheduler/event-log.js"
import type { ScheduleRequest, ScheduledTask, TaskRunner } from "../scheduler/types.js"
import { SSHDaemon } from "../daemon.js"
import { DaemonClient } from "../daemon-client.js"
import { RemoteCoordinatorClient } from "../coordinator/client.js"
import { CoordinatorTaskScope } from "../coordinator/task-scope.js"
import {
  CoordinationGate,
  CoordinatorClientRegistrar,
  formatConflictSummary,
} from "../coordinator/coordination-gate.js"
import { runCoordinatedTransfer } from "../coordinator/transfer-coordinator.js"
import { DaemonCoordination } from "../daemon/coordination.js"
import type { ClientIdentity, CoordinationConflict } from "../coordinator/protocol.js"
import type { Client } from "ssh2"
import { guidanceForScheduleDecision, jsonText, scheduleDecisionEnvelope } from "../mcp-response.js"
import { printScheduledResponse } from "../cli/scheduled-result.js"
import { scheduleDecisionExitCode } from "../cli/ssh-exec.js"
import { targetIdentityHash } from "../scheduler/connection-contract.js"

function makeHost(id = "host-1", targetHost = "target.example.com") {
  return { id, profileKey: id, targetHost, targetUser: "root", displayName: targetHost }
}

function makeReq(overrides: Partial<ScheduleRequest> = {}): ScheduleRequest {
  return {
    agent: { id: "agent-a", name: "agent-a", clientType: "mcp" },
    host: makeHost(),
    sessionId: "sess-1",
    command: "echo ok",
    scheduler: "auto",
    ...overrides,
  }
}

function makeTask(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: "t_task",
    agentId: "agent-a",
    hostId: "host-1",
    profileKey: "host-1",
    sessionId: "sess-1",
    command: "echo queued",
    classification: { intent: "custom", cost: "medium", blocking: true, mutates: false, risky: false, source: "auto", reason: "fixture" },
    scheduler: "auto",
    status: "queued",
    updatedAt: Date.now(),
    stdoutTail: "",
    stderrTail: "",
    stdoutBytes: 0,
    stderrBytes: 0,
    ...overrides,
  }
}

class HoldingRunner implements TaskRunner {
  started: string[] = []
  private pending = new Map<string, (result: { code: number; stdout: string; stderr: string }) => void>()

  start(task: ScheduledTask): Promise<{ code: number; stdout: string; stderr: string }> {
    this.started.push(task.id)
    return new Promise(resolve => { this.pending.set(task.id, resolve) })
  }

  startBackground(): void {}

  cancel(): boolean {
    return true
  }

  finish(taskId: string, result: { code: number; stdout: string; stderr: string } = { code: 0, stdout: "", stderr: "" }): void {
    const resolve = this.pending.get(taskId)
    if (!resolve) return
    this.pending.delete(taskId)
    resolve(result)
  }
}

class OutputRunner implements TaskRunner {
  constructor(private readonly stdout: string, private readonly stderr = "") {}
  async start(): Promise<{ code: number; stdout: string; stderr: string }> {
    return { code: 0, stdout: this.stdout, stderr: this.stderr }
  }
  startBackground(): void {}
}

function makeCoordinatorFakeClient(options: {
  beginTask?: (request: any, index: number) => any | Promise<any>
  heartbeat?: (request: any) => any | Promise<any>
  registerClient?: (request: any) => any | Promise<any>
  finishTask?: (request: any) => any | Promise<any>
  pwd?: string | ((command: string) => string | undefined)
} = {}) {
  const execCalls: string[] = []
  const actualCommands: string[] = []
  const helperRequests: any[] = []
  const finishRequests: any[] = []
  let beginIndex = 0
  const client = {
    execCalls,
    actualCommands,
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
                : { ok: true, data: { taskId: "00000000-0000-4000-8000-000000000001", leaseToken: "lease-token", conflicts: [], observed: [] } }
            }
            if (request.action === "heartbeat") {
              return options.heartbeat ? options.heartbeat(request) : { ok: true, data: { renewed: true } }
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
      if (typeof options.pwd === "function" && command.includes("pwd -P")) {
        const pwd = options.pwd(command)
        const stream = makeStream()
        process.nextTick(() => {
          if (pwd !== undefined) stream.emit("data", Buffer.from(`${pwd}\n`))
          stream.emit("close", pwd !== undefined ? 0 : 1)
        })
        callback(null, stream)
        return
      }
      if (typeof options.pwd === "string" && command.includes("pwd -P")) {
        const stream = makeStream()
        process.nextTick(() => {
          stream.emit("data", Buffer.from(`${options.pwd}\n`))
          stream.emit("close", 0)
        })
        callback(null, stream)
        return
      }
      actualCommands.push(command)
      const stream = makeStream()
      process.nextTick(() => {
        stream.emit("data", Buffer.from("actual-command\n"))
        stream.emit("close", 0)
      })
      callback(null, stream)
    },
  }
  return client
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

function identity(): ClientIdentity {
  return {
    clientId: "22222222-2222-4222-8222-222222222222",
    installationId: "33333333-3333-4333-8333-333333333333",
    operatorLabel: "fixture",
    sshUser: "alice",
    toolVersion: "test",
  }
}

describe("ACD v1 step 1: restart recovery, hostname, output accounting", () => {
  it("wakes restored queued tasks only for their original healthy connection and never replays stale tasks", async () => {
    const root = mkdtempSync(join(tmpdir(), "acd-recover-"))
    const store = new PersistenceStore(root)
    try {
      store.saveTaskSync(makeTask({ id: "old", status: "queued", durableQueue: true, requestIdentity: "req-old", connectionKey: "cfg-A", hostId: "same-target", hostname: "web.example.com", queuedAt: 10, updatedAt: 10 }))
      store.saveTaskSync(makeTask({ id: "other", status: "queued", durableQueue: true, requestIdentity: "req-other", connectionKey: "cfg-B", hostId: "same-target", hostname: "web.example.com", queuedAt: 20, updatedAt: 20 }))
      store.saveTaskSync(makeTask({ id: "unbound", status: "queued", durableQueue: true, requestIdentity: "req-unbound", hostId: "same-target", hostname: "web.example.com", queuedAt: 1, updatedAt: 1 }))
      store.saveTaskSync(makeTask({ id: "running-residue", status: "running", connectionKey: "cfg-A", hostId: "same-target", startedAt: 2, updatedAt: 2 }))

      const ready = new Set<string>()
      const runner = new HoldingRunner()
      const scheduler = new SchedulerService({
        persistence: new PersistenceStore(root),
        runner,
        outputStore: new OutputStore(join(root, "outputs")),
        eventLog: new EventLog(join(root, "events")),
        maxTotalRunning: 1,
        isConnectionReady: task => Boolean(task.connectionKey && ready.has(task.connectionKey)),
      })
      try {
        assert.equal(scheduler.getTask("running-residue")?.status, "stale")
        const old = scheduler.getTask("old")!
        assert.equal(old.status, "queued")
        assert.equal(old.awaitingConnection, true)
        assert.equal(old.recoveryState, "awaiting_connection")
        assert.equal(scheduler.getTask("unbound")?.recoveryState, "needs_review")
        assert.match(scheduler.getTask("unbound")?.decisionReason ?? "", /review/i)
        assert.deepEqual(runner.started, [])

        ready.add("cfg-B")
        scheduler.notifyConnectionReady("cfg-B")
        assert.deepEqual(runner.started, ["other"], "same-target different-config must not wake old task")
        assert.equal(scheduler.getTask("old")?.status, "queued")
        assert.equal(scheduler.getTask("unbound")?.status, "queued")

        // Completing another task must not dispatch the unready restored task.
        runner.finish("other")
        await scheduler.waitTask("other", 1000)
        await new Promise(resolve => setTimeout(resolve, 20))
        assert.deepEqual(runner.started, ["other"])
        assert.equal(scheduler.getTask("old")?.status, "queued")

        // Repeated reconnect while still unready is a no-op.
        scheduler.notifyConnectionReady("cfg-A")
        assert.deepEqual(runner.started, ["other"])

        ready.add("cfg-A")
        scheduler.notifyConnectionReady("cfg-A")
        assert.deepEqual(runner.started, ["other", "old"])

        // Repeated reconnect after dispatch must not replay.
        scheduler.notifyConnectionReady("cfg-A")
        assert.deepEqual(runner.started, ["other", "old"])

        runner.finish("old")
        const done = await scheduler.waitTask("old", 1000)
        assert.equal(done.status, "completed")
        scheduler.notifyConnectionReady("cfg-A")
        assert.deepEqual(runner.started, ["other", "old"])
        assert.equal(scheduler.getTask("unbound")?.status, "queued")
      } finally {
        scheduler.dispose()
      }

      // A ready restored task is admitted ahead of a newly submitted task even
      // without relying on the new task to trigger it.
      const root2 = mkdtempSync(join(tmpdir(), "acd-recover-order-"))
      try {
        const store2 = new PersistenceStore(root2)
        store2.saveTaskSync(makeTask({ id: "old2", status: "queued", durableQueue: true, requestIdentity: "req-old2", connectionKey: "cfg-A", hostId: "same-target", queuedAt: 5, updatedAt: 5 }))
        const runner2 = new HoldingRunner()
        const scheduler2 = new SchedulerService({
          persistence: new PersistenceStore(root2),
          runner: runner2,
          outputStore: new OutputStore(join(root2, "outputs")),
          eventLog: new EventLog(join(root2, "events")),
          maxTotalRunning: 1,
          isConnectionReady: task => task.connectionKey === "cfg-A",
        })
        try {
          scheduler2.notifyConnectionReady("cfg-A")
          assert.deepEqual(runner2.started, ["old2"], "restored task starts without any new command")
          const next = scheduler2.schedule(makeReq({ id: "new-task", host: makeHost("same-target"), command: "echo new" }))
          assert.equal(next.action, "queued")
          assert.deepEqual(runner2.started, ["old2"], "new task waits behind restored task")
        } finally {
          scheduler2.dispose()
        }
      } finally {
        rmSync(root2, { recursive: true, force: true })
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("filters queueStatus by bound hostname before each collection limit and keeps hostId exact", async () => {
    const root = mkdtempSync(join(tmpdir(), "acd-hostname-"))
    const runner = new HoldingRunner()
    const scheduler = new SchedulerService({
      persistence: new PersistenceStore(root),
      runner,
      outputStore: new OutputStore(join(root, "outputs")),
      eventLog: new EventLog(join(root, "events")),
      maxTotalRunning: 4,
    })
    try {
      const webA = scheduler.schedule(makeReq({ id: "web-a", host: makeHost("acct-a", "web.example.com") }))
      const db = scheduler.schedule(makeReq({ id: "db-c", host: makeHost("acct-c", "db.example.com") }))
      const webB = scheduler.schedule(makeReq({ id: "web-b", host: makeHost("acct-b", "web.example.com") }))
      assert.equal(webA.action, "run_now")
      assert.equal(db.action, "run_now")
      assert.equal(webB.action, "run_now")
      runner.finish("web-a")
      runner.finish("db-c", { code: 1, stdout: "", stderr: "" })
      await Promise.all([scheduler.waitTask("web-a", 1000), scheduler.waitTask("db-c", 1000), scheduler.waitTask("web-b", 1000).catch(() => undefined)])
      // web-b is still running; give the finished tasks distinct ordering.
      await new Promise(resolve => setTimeout(resolve, 5))
      runner.finish("web-b")
      await scheduler.waitTask("web-b", 1000)

      const byHostname = scheduler.queueStatus({ hostname: "web.example.com", limit: 1 })
      assert.equal(byHostname.recent.length, 1)
      assert.equal(byHostname.recent[0].hostname, "web.example.com")
      assert.equal(byHostname.running.length, 0)
      assert.equal(scheduler.queueStatus("acct-c", 20).recent[0].id, "db-c")
      assert.equal(scheduler.queueStatus({ hostId: "acct-a", limit: 20 }).recent[0].id, "web-a")
      assert.equal(scheduler.queueStatus({ hostname: "missing.example.com" }).recent.length, 0)
    } finally {
      scheduler.dispose()
      rmSync(root, { recursive: true, force: true })
    }

    const rootQ = mkdtempSync(join(tmpdir(), "acd-hostname-q-"))
    const runnerQ = new HoldingRunner()
    const queue = new SchedulerService({
      persistence: new PersistenceStore(rootQ),
      runner: runnerQ,
      outputStore: new OutputStore(join(rootQ, "outputs")),
      eventLog: new EventLog(join(rootQ, "events")),
      maxTotalRunning: 1,
    })
    try {
      const shared = makeHost("shared", "db.example.com")
      queue.schedule(makeReq({ id: "block", host: shared }))
      const dbQueued = queue.schedule(makeReq({ id: "queued-db", host: shared, host2: undefined } as any))
      const webQueued = queue.schedule(makeReq({ id: "queued-web", host: makeHost("shared", "web.example.com") }))
      assert.equal(dbQueued.action, "queued")
      assert.equal(webQueued.action, "queued")
      const filtered = queue.queueStatus({ hostname: "web.example.com", limit: 1 })
      assert.equal(filtered.queued.length, 1)
      assert.equal(filtered.queued[0].id, "queued-web")
      assert.equal(queue.queueStatus({ hostId: "shared", limit: 2 }).queued.length, 2)
    } finally {
      queue.dispose()
      rmSync(rootQ, { recursive: true, force: true })
    }
  })

  it("binds scheduler task hostname from the daemon-bound connection, not client-supplied labels", async () => {
    const root = mkdtempSync(join(tmpdir(), "acd-bind-"))
    const runner = new HoldingRunner()
    const scheduler = new SchedulerService({
      persistence: new PersistenceStore(root),
      runner,
      outputStore: new OutputStore(join(root, "outputs")),
      eventLog: new EventLog(join(root, "events")),
    })
    const daemon = new SSHDaemon({ pipePath: join(root, "d.sock"), scheduler })
    try {
      ;(daemon as any).gateway.connectSimple = async () => ({ id: "sess-bound", status: "connected" })
      const configJson = JSON.stringify({ target: { host: "real.example.com", port: 22, username: "deploy" } })
      const conn = await (daemon as any).handleConnectJson({ id: "c1", action: "connectJson", params: { configJson } })
      assert.equal(conn.ok, true)
      const schedule = await (daemon as any).handleSchedule({
        id: "s1",
        action: "schedule",
        params: makeReq({
          id: "bound-task",
          sessionId: "sess-bound",
          background: true,
          host: makeHost("untrusted-id", "spoofed.example.com"),
        }),
      }, true)
      assert.equal(schedule.ok, true)
      const task = scheduler.getTask("bound-task")!
      assert.equal(task.hostname, "real.example.com")
      assert.notEqual(task.hostId, "untrusted-id")
      const filtered = scheduler.queueStatus({ hostname: "real.example.com", limit: 1 })
      assert.equal(filtered.running.length, 1)
      assert.equal(filtered.running[0].id, "bound-task")
      assert.equal(scheduler.queueStatus({ hostId: task.hostId }).running.length, 1)
    } finally {
      await daemon.stop().catch(() => {})
      scheduler.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("persists logical bytes, stored bytes and file-truncation through restart and separates return limit from loss", async () => {
    const root = mkdtempSync(join(tmpdir(), "acd-output-"))
    const outDir = join(root, "out")
    mkdirSync(outDir, { recursive: true })
    const baseStore = new PersistenceStore(root)
    try {
      const scheduler = new SchedulerService({
        persistence: baseStore,
        runner: new OutputRunner("abcdefghijklmno"),
        outputStore: new OutputStore(outDir, { maxOutputFileSize: 8 }),
        eventLog: new EventLog(join(root, "events")),
      })
      try {
        const d = scheduler.schedule(makeReq({ id: "clipped" }))
        assert.equal(d.action, "run_now")
        const task = await scheduler.waitTask("clipped", 1000)
        assert.equal(task.status, "completed")
        assert.equal(task.stdoutBytes, 15)
        assert.equal(task.stdoutStoredBytes, 8)
        assert.equal(task.stdoutFileTruncated, true)
      } finally {
        scheduler.dispose()
      }
      const persisted = baseStore.loadTask("clipped")!
      assert.equal(persisted.stdoutBytes, 15)
      assert.equal(persisted.stdoutStoredBytes, 8)
      assert.equal(persisted.stdoutFileTruncated, true)

      const restarted = new SchedulerService({
        persistence: new PersistenceStore(root),
        runner: new OutputRunner(""),
        outputStore: new OutputStore(outDir, { maxOutputFileSize: 8 }),
        eventLog: new EventLog(join(root, "events2")),
      })
      try {
        const full = restarted.getTaskOutput("clipped", "full")
        assert.equal(full.stdout, "abcdefgh")
        assert.equal(full.stdoutBytes, 15)
        assert.equal(full.stdoutStoredBytes, 8)
        assert.equal(full.stdoutFileTruncated, true)
        assert.equal(full.stdoutTruncated, true)
        assert.equal(full.truncated, true)
        assert.equal(full.outputIncomplete, undefined)
        assert.equal(full.outputMissing, undefined)
        const tail = restarted.getTaskOutput("clipped", "tail")
        assert.equal(tail.stdoutBytes, 15)
        assert.equal(tail.stdoutFileTruncated, true)
        assert.equal(tail.stdoutTruncated, true)
      } finally {
        restarted.dispose()
      }

      // Exactly at the file limit must not be reported as truncated after restart.
      const rootExact = mkdtempSync(join(tmpdir(), "acd-output-exact-"))
      try {
        const outExact = join(rootExact, "out")
        mkdirSync(outExact, { recursive: true })
        const s1 = new SchedulerService({
          persistence: new PersistenceStore(rootExact),
          runner: new OutputRunner("abcdefgh"),
          outputStore: new OutputStore(outExact, { maxOutputFileSize: 8 }),
          eventLog: new EventLog(join(rootExact, "ev")),
        })
        try {
          s1.schedule(makeReq({ id: "exact" }))
          await s1.waitTask("exact", 1000)
        } finally { s1.dispose() }
        const s2 = new SchedulerService({
          persistence: new PersistenceStore(rootExact),
          runner: new OutputRunner(""),
          outputStore: new OutputStore(outExact, { maxOutputFileSize: 8 }),
          eventLog: new EventLog(join(rootExact, "ev2")),
        })
        try {
          const out = s2.getTaskOutput("exact", "full")
          assert.equal(out.stdout, "abcdefgh")
          assert.equal(out.stdoutBytes, 8)
          assert.equal(out.stdoutStoredBytes, 8)
          assert.equal(out.stdoutFileTruncated, false)
          assert.equal(out.truncated, false)
          assert.equal(out.outputIncomplete, undefined)
        } finally { s2.dispose() }
      } finally {
        rmSync(rootExact, { recursive: true, force: true })
      }

      // Return-limit truncation must not be confused with file truncation.
      const rootLimit = mkdtempSync(join(tmpdir(), "acd-output-limit-"))
      try {
        const outLimit = join(rootLimit, "out")
        mkdirSync(outLimit, { recursive: true })
        const payload = "x".repeat(20 * 1024)
        const s1 = new SchedulerService({
          persistence: new PersistenceStore(rootLimit),
          runner: new OutputRunner(payload),
          outputStore: new OutputStore(outLimit),
          eventLog: new EventLog(join(rootLimit, "ev")),
        })
        try {
          s1.schedule(makeReq({ id: "limited" }))
          await s1.waitTask("limited", 1000)
        } finally { s1.dispose() }
        const s2 = new SchedulerService({
          persistence: new PersistenceStore(rootLimit),
          runner: new OutputRunner(""),
          outputStore: new OutputStore(outLimit),
          eventLog: new EventLog(join(rootLimit, "ev2")),
        })
        try {
          const tail = s2.getTaskOutput("limited", "tail")
          assert.equal(tail.stdoutBytes, payload.length)
          assert.equal(Buffer.byteLength(tail.stdout), 16 * 1024)
          assert.equal(tail.stdoutTruncated, true)
          assert.equal(tail.stdoutFileTruncated, false)
          assert.equal(tail.outputIncomplete, undefined)
          assert.equal(tail.outputMissing, undefined)
          const full = s2.getTaskOutput("limited", "full")
          assert.equal(full.stdout.length, payload.length)
          assert.equal(full.truncated, false)
        } finally { s2.dispose() }
      } finally {
        rmSync(rootLimit, { recursive: true, force: true })
      }

      // A physically missing file after a successful run is loss, not empty output.
      const rootLost = mkdtempSync(join(tmpdir(), "acd-output-lost-"))
      try {
        const outLost = join(rootLost, "out")
        mkdirSync(outLost, { recursive: true })
        const s1 = new SchedulerService({
          persistence: new PersistenceStore(rootLost),
          runner: new OutputRunner("lost stdout"),
          outputStore: new OutputStore(outLost),
          eventLog: new EventLog(join(rootLost, "ev")),
        })
        try {
          s1.schedule(makeReq({ id: "lost" }))
          await s1.waitTask("lost", 1000)
        } finally { s1.dispose() }
        unlinkSync(join(outLost, "lost.stdout"))
        const s2 = new SchedulerService({
          persistence: new PersistenceStore(rootLost),
          runner: new OutputRunner(""),
          outputStore: new OutputStore(outLost),
          eventLog: new EventLog(join(rootLost, "ev2")),
        })
        try {
          const out = s2.getTaskOutput("lost", "full")
          assert.equal(out.stdoutBytes, Buffer.byteLength("lost stdout"))
          assert.equal(out.stdout, "")
          assert.equal(out.truncated, true)
          assert.deepEqual(out.outputIncomplete, { stdout: true })
          assert.deepEqual(out.outputMissing, { stdout: true })
        } finally { s2.dispose() }
      } finally {
        rmSync(rootLost, { recursive: true, force: true })
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("ACD v1 step 3: coordination gate", () => {
  it("blocks unconfirmed conflicts with zero execution, releases the lease, and force rechecks and executes once", async () => {
    const requests: any[] = []
    const finishes: any[] = []
    const client = new RemoteCoordinatorClient({
      async request(request: any) {
        requests.push(request)
        if (request.action === "registerClient") return { ok: true, data: { registered: true } }
        if (request.action === "beginTask") return {
          ok: true,
          data: {
            taskId: "44444444-4444-4444-8444-444444444444",
            leaseToken: "tok",
            conflicts: [CONFLICT],
            observed: [],
          },
        }
        if (request.action === "finishTask") {
          finishes.push(request)
          return { ok: true, data: { finished: true } }
        }
        return { ok: true, data: {} }
      },
    })
    const gate = new CoordinationGate(client, { identity: identity(), timeoutMs: 500 })

    const blocked = await gate.acquire({
      workspace: "/srv/app",
      kind: "build",
      summary: "build app",
      ttlMs: 120_000,
      force: false,
    })
    assert.equal(blocked.execute, false)
    assert.ok(blocked.reason?.includes("/srv/app"))
    assert.ok(blocked.reason?.includes("alice"))
    assert.equal(blocked.metadata.state, "needs_confirmation")
    assert.equal(blocked.metadata.conflicts?.length, 1)
    assert.equal(blocked.metadata.taskId, undefined, "conflict must not advertise a held lease")
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(finishes.length, 1)
    assert.equal(finishes[0].outcome, "cancelled")
    // Lease was released immediately and never waits for human confirmation.
    await blocked.lease.finish("failed")
    assert.equal(finishes.length, 1)

    const forced = await gate.acquire({
      workspace: "/srv/app",
      kind: "build",
      summary: "build app",
      ttlMs: 120_000,
      force: true,
    })
    assert.equal(forced.execute, true)
    assert.equal(forced.metadata.state, "acquired")
    assert.ok(forced.metadata.warning?.includes("force override"))
    const beginRequests = requests.filter(request => request.action === "beginTask")
    assert.equal(beginRequests.length, 2)
    assert.equal(beginRequests[0].force, false)
    assert.equal(beginRequests[1].force, true)
    await forced.lease.finish("success")
    assert.equal(finishes.length, 2)
    assert.equal(finishes[1].outcome, "success")
  })

  it("releases a late lease exactly once with the real outcome and never starts the task", async () => {
    const client = makeCoordinatorFakeClient({
      beginTask: () => ({
        ok: true,
        data: { taskId: "55555555-5555-4555-8555-555555555555", leaseToken: "late-token", conflicts: [], observed: [] },
      }),
    })
    const coordination = new DaemonCoordination({
      enabled: true,
      resolveConnection: () => ({
        getFinalClient: () => client as unknown as Client,
        getHostId: () => "target@host:22",
        isConnected: () => true,
      }),
      identity: identity(),
      timeoutMs: 500,
    })
    const scheduler = new SchedulerService({
      persistence: new PersistenceStore(join(mkdtempSync(join(tmpdir(), "acd-gate-sched-")), "state")),
      runner: new HoldingRunner(),
      outputStore: new OutputStore(join(mkdtempSync(join(tmpdir(), "acd-gate-out-")), "out")),
      eventLog: new EventLog(join(mkdtempSync(join(tmpdir(), "acd-gate-ev-")), "ev")),
      executionGate: coordination,
      maxTotalRunning: 2,
    })
    const runner = scheduler.getRunner() as HoldingRunner
    try {
      let resolveBegin!: (value: any) => void
      const delayed = makeCoordinatorFakeClient({
        beginTask: () => new Promise(resolve => { resolveBegin = resolve }),
      })
      const delayedCoord = new DaemonCoordination({
        enabled: true,
        resolveConnection: () => ({ getFinalClient: () => delayed as unknown as Client, getHostId: () => "target@host:22", isConnected: () => true }),
        identity: identity(),
        timeoutMs: 1000,
      })
      const s = new SchedulerService({
        persistence: new PersistenceStore(join(mkdtempSync(join(tmpdir(), "acd-late-p-")), "state")),
        runner,
        outputStore: new OutputStore(join(mkdtempSync(join(tmpdir(), "acd-late-o-")), "out")),
        eventLog: new EventLog(join(mkdtempSync(join(tmpdir(), "acd-late-e-")), "ev")),
        executionGate: delayedCoord,
        maxTotalRunning: 1,
      })
      try {
        const decision = s.schedule(makeReq({ id: "late-cancel", cwd: "/srv/app", command: "custom-work --apply" }))
        assert.equal(decision.action, "run_now")
        assert.equal(decision.preExecution?.state, "pending")
        // Wait until the helper beginTask request has reached the fake SSH channel.
        const deadline = Date.now() + 1000
        while (delayed.helperRequests.every(r => r.action !== "beginTask") && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 5))
        }
        assert.equal(s.cancelTask("late-cancel"), true)
        assert.equal(s.getTask("late-cancel")?.status, "cancelled")
        assert.deepEqual(runner.started, [], "no runner invocation while begin is pending")
        resolveBegin({ ok: true, data: { taskId: "55555555-5555-4555-8555-555555555555", leaseToken: "late-token", conflicts: [], observed: [] } })
        await new Promise(resolve => setTimeout(resolve, 50))
        assert.deepEqual(runner.started, [], "late lease must not start a cancelled task")
        assert.equal(delayed.finishRequests.length, 1, "late lease released exactly once")
        assert.equal(delayed.finishRequests[0].outcome, "cancelled")
        assert.equal(delayed.actualCommands.length, 0)
      } finally {
        s.dispose()
      }
      await coordination.dispose()
    } finally {
      scheduler.dispose()
      await coordination.dispose()
    }
  })

  it("times out bounded, degrades with a warning, and later releases the late lease with the actual result", async () => {
    let resolveBegin!: (value: any) => void
    const client = makeCoordinatorFakeClient({
      beginTask: () => new Promise(resolve => { resolveBegin = resolve }),
    })
    const coord = new DaemonCoordination({
      enabled: true,
      resolveConnection: () => ({ getFinalClient: () => client as unknown as Client, getHostId: () => "target@host:22", isConnected: () => true }),
      identity: identity(),
      timeoutMs: 80,
    })
    const root = mkdtempSync(join(tmpdir(), "acd-timeout-"))
    const runner = new HoldingRunner()
    const scheduler = new SchedulerService({
      persistence: new PersistenceStore(join(root, "state")),
      runner,
      outputStore: new OutputStore(join(root, "out")),
      eventLog: new EventLog(join(root, "ev")),
      executionGate: coord,
      maxTotalRunning: 1,
    })
    try {
      const started = Date.now()
      const decision = scheduler.schedule(makeReq({ id: "degrade", cwd: "/srv/app", command: "custom-work --apply" }))
      assert.equal(decision.action, "run_now")
      const deadline = Date.now() + 1000
      while (runner.started.length === 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
      assert.deepEqual(runner.started, ["degrade"])
      assert.ok(Date.now() - started < 800, "gate wait must be bounded")
      const task = scheduler.getTask("degrade")!
      assert.equal(task.coordination?.state, "unavailable")
      assert.equal(task.coordination?.coordinationUnavailable, true)
      assert.match(task.coordination?.warning ?? "", /timed out/i)
      // Finish the task, then deliver the late lease: release once with the real success outcome.
      runner.finish("degrade")
      await scheduler.waitTask("degrade", 1000)
      resolveBegin({ ok: true, data: { taskId: "66666666-6666-4666-8666-666666666666", leaseToken: "late", conflicts: [], observed: [] } })
      await new Promise(resolve => setTimeout(resolve, 50))
      assert.equal(client.finishRequests.length, 1)
      assert.equal(client.finishRequests[0].outcome, "success")
    } finally {
      scheduler.dispose()
      await coord.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("observation only warns, force rechecks, and opt-out adds no coordinator streams", async () => {
    const observedClient = makeCoordinatorFakeClient({
      beginTask: () => ({
        ok: true,
        data: {
          taskId: "77777777-7777-4777-8777-777777777777",
          leaseToken: "obs",
          conflicts: [],
          observed: [{ source: "process-observer", username: "bob", riskKind: "build", confidence: "low" }],
        },
      }),
    })
    {
      const coord = new DaemonCoordination({
        enabled: true,
        resolveConnection: () => ({ getFinalClient: () => observedClient as unknown as Client, getHostId: () => "target@host:22", isConnected: () => true }),
        identity: identity(),
        timeoutMs: 500,
      })
      const root = mkdtempSync(join(tmpdir(), "acd-obs-"))
      const runner = new HoldingRunner()
      const scheduler = new SchedulerService({
        persistence: new PersistenceStore(join(root, "state")),
        runner,
        outputStore: new OutputStore(join(root, "out")),
        eventLog: new EventLog(join(root, "ev")),
        executionGate: coord,
      })
      try {
        scheduler.schedule(makeReq({ id: "obs-task", cwd: "/srv/app", command: "custom-work --apply" }))
        const deadline = Date.now() + 1000
        while (runner.started.length === 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
        assert.deepEqual(runner.started, ["obs-task"])
        const task = scheduler.getTask("obs-task")!
        assert.equal(task.coordination?.state, "acquired")
        assert.match(task.coordination?.warning ?? "", /Observed low-confidence/)
        runner.finish("obs-task")
        await scheduler.waitTask("obs-task", 1000)
        await new Promise(resolve => setTimeout(resolve, 20))
        assert.equal(observedClient.finishRequests.length, 1)
        assert.equal(observedClient.finishRequests[0].outcome, "success")
      } finally {
        scheduler.dispose()
        await coord.dispose()
        rmSync(root, { recursive: true, force: true })
      }
    }

    // Opt-out: only the real command stream exists, with no registration/begin/pwd probes.
    const optOutClient = makeCoordinatorFakeClient()
    {
      const coord = new DaemonCoordination({
        enabled: false,
        resolveConnection: () => ({ getFinalClient: () => optOutClient as unknown as Client, getHostId: () => "target@host:22", isConnected: () => true }),
        identity: identity(),
      })
      const root = mkdtempSync(join(tmpdir(), "acd-opt-"))
      const runner = new HoldingRunner()
      const scheduler = new SchedulerService({
        persistence: new PersistenceStore(join(root, "state")),
        runner,
        outputStore: new OutputStore(join(root, "out")),
        eventLog: new EventLog(join(root, "ev")),
        executionGate: coord,
      })
      try {
        const d = scheduler.schedule(makeReq({ id: "opt", cwd: "/srv/app", command: "custom-work --apply" }))
        assert.equal(d.action, "run_now")
        assert.equal(d.preExecution, undefined)
        const deadline = Date.now() + 1000
        while (runner.started.length === 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
        assert.deepEqual(runner.started, ["opt"])
        assert.equal(optOutClient.helperRequests.length, 0)
        assert.equal(optOutClient.execCalls.length, 0)
        assert.equal(scheduler.getTask("opt")?.coordination, undefined)
      } finally {
        scheduler.dispose()
        await coord.dispose()
        rmSync(root, { recursive: true, force: true })
      }
    }
  })

  it("exposes conflicts through daemon schedule decisions, CLI exit code and MCP guidance, and gates transfers before side effects", async () => {
    const conflictClient = makeCoordinatorFakeClient({
      beginTask: () => ({
        ok: true,
        data: { taskId: "88888888-8888-4888-8888-888888888888", leaseToken: "c", conflicts: [CONFLICT], observed: [] },
      }),
    })
    const coord = new DaemonCoordination({
      enabled: true,
      resolveConnection: () => ({ getFinalClient: () => conflictClient as unknown as Client, getHostId: () => "target@host:22", isConnected: () => true }),
      identity: identity(),
      timeoutMs: 500,
    })
    const root = mkdtempSync(join(tmpdir(), "acd-visible-"))
    const runner = new HoldingRunner()
    const scheduler = new SchedulerService({
      persistence: new PersistenceStore(join(root, "state")),
      runner,
      outputStore: new OutputStore(join(root, "out")),
      eventLog: new EventLog(join(root, "ev")),
      executionGate: coord,
    })
    const daemon = new SSHDaemon({ pipePath: join(root, "d.sock"), scheduler })
    try {
      const decision = await (daemon as any).handleSchedule({
        id: "req-1",
        action: "schedule",
        params: makeReq({ id: "conflict-task", cwd: "/srv/app", command: "custom-work --apply" }),
      })
      assert.equal(decision.ok, true)
      assert.equal(decision.data.action, "needs_confirmation")
      assert.equal(decision.data.coordination.state, "needs_confirmation")
      assert.equal(decision.data.conflicts.length, 1)
      assert.ok(decision.data.reason.includes("was not executed"))
      assert.notEqual(scheduleDecisionExitCode(decision.data), 0)
      const guidance = guidanceForScheduleDecision(decision.data)
      assert.ok(guidance.some(line => line.includes("Nothing was executed")))
      assert.deepEqual(runner.started, [])
      assert.equal(conflictClient.actualCommands.length, 0)
      assert.equal(conflictClient.finishRequests.length, 1)
      assert.equal(conflictClient.finishRequests[0].outcome, "cancelled")
    } finally {
      await daemon.stop().catch(() => {})
      scheduler.dispose()
      await coord.dispose()
    }

    // Transfer gate: conflict performs zero SFTP/transfer side effects and releases lease.
    const transferClient = makeCoordinatorFakeClient({
      beginTask: () => ({
        ok: true,
        data: { taskId: "99999999-9999-4999-8999-999999999999", leaseToken: "t", conflicts: [CONFLICT], observed: [] },
      }),
    })
    let executed = 0
    const blockedTransfer = await runCoordinatedTransfer({
      enabled: true,
      client: transferClient as unknown as Client,
      sessionKey: "target@host:22",
      identity: identity(),
      registrar: new CoordinatorClientRegistrar(identity(), 300),
      registrationKey: "transfer-key",
      direction: "upload",
      remotePath: "/srv/app",
      execute: async () => { executed++; return { success: true, path: "/srv/app", size: 1, duration: 1 } },
    })
    assert.equal(blockedTransfer.status, "needs_confirmation")
    assert.equal(executed, 0)
    assert.equal(transferClient.finishRequests.length, 1)
    assert.equal(transferClient.finishRequests[0].outcome, "cancelled")

    let forceExecuted = 0
    const forcedTransfer = await runCoordinatedTransfer({
      enabled: true,
      client: transferClient as unknown as Client,
      sessionKey: "target@host:22",
      identity: identity(),
      registrar: new CoordinatorClientRegistrar(identity(), 300),
      registrationKey: "transfer-key-force",
      direction: "download",
      remotePath: "/srv/app",
      force: true,
      execute: async () => { forceExecuted++; return { success: true, path: "/srv/app", size: 1, duration: 1 } },
    })
    assert.equal(forcedTransfer.status, "executed")
    assert.equal(forceExecuted, 1)
    assert.equal(transferClient.helperRequests.filter(r => r.action === "beginTask").at(-1)?.force, true)
    assert.equal(transferClient.finishRequests.length, 2)
    assert.equal(transferClient.finishRequests[1].outcome, "success")

    // Daemon handleTransfer returns a structured needs_confirmation result without touching SFTP.
    const daemonTransferClient = makeCoordinatorFakeClient({
      beginTask: () => ({ ok: true, data: { taskId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", leaseToken: "dt", conflicts: [CONFLICT], observed: [] } }),
    })
    const d2root = mkdtempSync(join(tmpdir(), "acd-transfer-daemon-"))
    const d2 = new SSHDaemon({ pipePath: join(d2root, "d.sock"), enableCoordinator: true, scheduler })
    try {
      const fakeConn = { isConnected: () => true, getFinalClient: () => daemonTransferClient, getHostId: () => "target@host:22" }
      ;(d2 as any).gateway.sessions.getConnection = () => fakeConn
      ;(d2 as any).gateway.sessions.acquireActivity = () => () => {}
      ;(d2 as any).sessionMap.set("cfg", { sessionId: "s1", configHash: "cfg", targetHash: "th", hostname: "target.example.com" })
      const resp = await (d2 as any).handleTransfer({
        id: "tr",
        action: "transfer",
        params: { sessionId: "s1", action: "upload", localPath: "/local", remotePath: "/srv/app" },
      })
      assert.equal(resp.ok, true)
      assert.equal(resp.data.success, false)
      assert.equal(resp.data.action, "needs_confirmation")
      assert.equal(resp.data.coordination.state, "needs_confirmation")
      assert.equal(daemonTransferClient.finishRequests.length, 1)
      assert.equal(daemonTransferClient.finishRequests[0].outcome, "cancelled")
      assert.equal(daemonTransferClient.actualCommands.length, 0)
    } finally {
      await d2.stop().catch(() => {})
      rmSync(d2root, { recursive: true, force: true })
      await coord.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("keeps queued cancellations and background tasks on the same task-ID gate contract", async () => {
    const client = makeCoordinatorFakeClient({
      beginTask: (request) => ({
        ok: true,
        data: {
          taskId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
          leaseToken: "tok",
          conflicts: request.force || !String(request.task.summary).includes("bg-conflict") ? [] : [CONFLICT],
          observed: [],
        },
      }),
    })
    const coord = new DaemonCoordination({
      enabled: true,
      resolveConnection: () => ({ getFinalClient: () => client as unknown as Client, getHostId: () => "target@host:22", isConnected: () => true }),
      identity: identity(),
      timeoutMs: 500,
    })
    const root = mkdtempSync(join(tmpdir(), "acd-bg-"))
    const startedBackground: string[] = []
    let holdFirst: (() => void) | undefined
    const runner: TaskRunner = {
      start: (task) => new Promise(resolve => { holdFirst = () => resolve({ code: 0, stdout: "", stderr: "" }) }),
      startBackground: (task, _onOutput, onClose) => {
        startedBackground.push(task.id)
        if (!task.id.includes("force")) {
          return { stop: () => onClose(130, "SIGTERM") }
        }
        queueMicrotask(() => onClose(0))
        return { stop: () => onClose(130, "SIGTERM") }
      },
    }
    const scheduler = new SchedulerService({
      persistence: new PersistenceStore(join(root, "state")),
      runner,
      outputStore: new OutputStore(join(root, "out")),
      eventLog: new EventLog(join(root, "ev")),
      executionGate: coord,
      maxTotalRunning: 1,
    })
    try {
      // First foreground task occupies the only slot, and its coordinator lease stays active.
      const first = scheduler.schedule(makeReq({ id: "holder", reason: "holder", cwd: "/srv/app", command: "custom-work --apply", host: makeHost("host-1") }))
      assert.equal(first.action, "run_now")
      const deadline = Date.now() + 1000
      while (!holdFirst && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
      assert.ok(holdFirst)
      const queued = scheduler.schedule(makeReq({ id: "queued-cancel", reason: "queued-cancel", cwd: "/srv/app", command: "custom-work --apply", host: makeHost("host-1") }))
      assert.equal(queued.action, "queued")
      assert.equal(scheduler.cancelTask("queued-cancel"), true)
      assert.equal(scheduler.getTask("queued-cancel")?.status, "cancelled")
      assert.equal(client.helperRequests.filter(r => r.action === "beginTask").length, 1, "cancelled queued task never begins a lease")
      holdFirst()
      await scheduler.waitTask("holder", 1000)

      // Background conflict: zero startBackground calls and visible task-ID status.
      const bgConflict = scheduler.schedule(makeReq({ id: "bg-conflict", reason: "bg-conflict", cwd: "/srv/app", command: "custom-work --apply", background: true, force: false }))
      assert.equal(bgConflict.action, "run_now")
      const conflictTask = await scheduler.waitTask("bg-conflict", 1000)
      assert.equal(conflictTask.status, "failed")
      assert.equal(conflictTask.coordination?.state, "needs_confirmation")
      assert.deepEqual(startedBackground, [])

      // Background force confirmation checks again and starts exactly once.
      const bgForce = scheduler.schedule(makeReq({ id: "bg-force", reason: "bg-force", cwd: "/srv/app", command: "custom-work --apply", background: true, force: true }))
      assert.equal(bgForce.action, "run_now")
      const forcedTask = await scheduler.waitTask("bg-force", 1000)
      assert.equal(forcedTask.status, "completed")
      assert.equal(forcedTask.coordination?.state, "released")
      assert.deepEqual(startedBackground, ["bg-force"])
      const begins = client.helperRequests.filter(r => r.action === "beginTask")
      assert.equal(begins.at(-1)?.force, true)
      await new Promise(resolve => setTimeout(resolve, 20))
      assert.equal(client.finishRequests.at(-1)?.outcome, "success")
      assert.equal(client.finishRequests.filter(r => r.outcome === "cancelled").length, 1, "conflict path releases without execution; queued cancel never opens a lease")
    } finally {
      scheduler.dispose()
      await coord.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("keeps conflict decisions non-success and visible in CLI printing and MCP envelopes", () => {
    const decision = {
      action: "needs_confirmation" as const,
      taskId: "t_conflict",
      status: "failed" as const,
      reason: "Coordination conflict in /srv/app",
      recommendedNextStep: "Confirm and retry with force=true.",
      coordination: {
        available: true,
        state: "needs_confirmation" as const,
        workspace: "/srv/app",
        summary: "Coordination conflict in /srv/app: 1 active task: build by alice",
        conflicts: [CONFLICT],
      },
      conflicts: [CONFLICT],
    }
    const envelope = scheduleDecisionEnvelope(decision)
    assert.equal(envelope.action, "needs_confirmation")
    assert.equal((envelope.data as any).coordination.state, "needs_confirmation")
    const compact = JSON.parse(jsonText(envelope, true))
    assert.equal(compact.ok, true)
    assert.equal(compact.data.action, "needs_confirmation")
    assert.equal(compact.data.coordination.state, "needs_confirmation")
    assert.equal(compact.data.conflicts.length, 1)
    assert.ok(guidanceForScheduleDecision(decision).some(line => /Nothing was executed/.test(line)))

    const logs: string[] = []
    const errors: string[] = []
    const originalLog = console.log
    const originalError = console.error
    const originalExit = process.exitCode
    try {
      console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")) }
      console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")) }
      process.exitCode = 0
      printScheduledResponse({ id: "r", ok: true, data: decision }, false, "t_conflict")
      assert.equal(process.exitCode, 1)
      const printed = JSON.parse(logs.join("\n"))
      assert.equal(printed.action, "needs_confirmation")
      assert.equal(printed.coordination.state, "needs_confirmation")
      assert.equal(errors.length, 0)
    } finally {
      console.log = originalLog
      console.error = originalError
      process.exitCode = originalExit
    }
  })

  it("resolves the actual remote cwd when no explicit/virtual cwd exists and degrades explicitly when unknown", async () => {
    // Known actual cwd flows into beginTask workspace.
    const knownClient = makeCoordinatorFakeClient({ pwd: "/srv/actual" })
    const coordKnown = new DaemonCoordination({
      enabled: true,
      resolveConnection: () => ({ getFinalClient: () => knownClient as unknown as Client, getHostId: () => "target@host:22", isConnected: () => true }),
      identity: identity(),
      timeoutMs: 500,
    })
    const root = mkdtempSync(join(tmpdir(), "acd-cwd-"))
    const runner = new HoldingRunner()
    const scheduler = new SchedulerService({
      persistence: new PersistenceStore(join(root, "state")),
      runner,
      outputStore: new OutputStore(join(root, "out")),
      eventLog: new EventLog(join(root, "ev")),
      executionGate: coordKnown,
    })
    try {
      scheduler.schedule(makeReq({ id: "cwd-known", command: "custom-work --apply" }))
      const deadline = Date.now() + 1000
      while (runner.started.length === 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
      assert.deepEqual(runner.started, ["cwd-known"])
      const begin = knownClient.helperRequests.find(r => r.action === "beginTask")
      assert.equal(begin?.task.workspace, "/srv/actual")
      const task = scheduler.getTask("cwd-known")!
      assert.equal(task.coordination?.workspaceSource, "remote-cwd")
      assert.equal(task.coordination?.workspace, "/srv/actual")
      runner.finish("cwd-known")
      await scheduler.waitTask("cwd-known", 1000)
    } finally {
      scheduler.dispose()
      await coordKnown.dispose()
    }

    // Unknown cwd degrades explicitly instead of falling back to "/".
    const unknownClient = makeCoordinatorFakeClient({ pwd: () => undefined })
    const coordUnknown = new DaemonCoordination({
      enabled: true,
      resolveConnection: () => ({ getFinalClient: () => unknownClient as unknown as Client, getHostId: () => "target@host:22", isConnected: () => true }),
      identity: identity(),
      timeoutMs: 200,
    })
    const runner2 = new HoldingRunner()
    const scheduler2 = new SchedulerService({
      persistence: new PersistenceStore(join(root, "state2")),
      runner: runner2,
      outputStore: new OutputStore(join(root, "out2")),
      eventLog: new EventLog(join(root, "ev2")),
      executionGate: coordUnknown,
    })
    try {
      scheduler2.schedule(makeReq({ id: "cwd-unknown", command: "custom-work --apply" }))
      const deadline = Date.now() + 1500
      while (runner2.started.length === 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
      assert.deepEqual(runner2.started, ["cwd-unknown"])
      assert.equal(unknownClient.helperRequests.length, 0, "unknown cwd must not call beginTask with /")
      const task = scheduler2.getTask("cwd-unknown")!
      assert.equal(task.coordination?.state, "unavailable")
      assert.equal(task.coordination?.workspaceSource, "unknown")
      assert.match(task.coordination?.warning ?? "", /working directory is unknown/)
      runner2.finish("cwd-unknown")
      await scheduler2.waitTask("cwd-unknown", 1000)
    } finally {
      scheduler2.dispose()
      await coordUnknown.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("keeps lease heartbeat shorter than TTL, surfaces heartbeat failure, and retries failed registration", async () => {
    const scopeCalls: any[] = []
    const scope = new CoordinatorTaskScope(new RemoteCoordinatorClient({
      async request(request: any) {
        scopeCalls.push(request)
        if (request.action === "beginTask") return { ok: true, data: { taskId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", leaseToken: "tok", conflicts: [], observed: [] } }
        if (request.action === "heartbeat") return { ok: false, errorCode: "LEASE_EXPIRED", message: "lease expired" }
        return { ok: true, data: {} }
      },
    }), {
      clientId: "22222222-2222-4222-8222-222222222222",
      workspace: "/srv/app",
      kind: "write",
      summary: "write",
      ttlMs: 30_000,
    }, false, 30_000)
    await scope.begin()
    assert.ok(scope.getHeartbeatIntervalMs() < 30_000, "heartbeat interval must be shorter than TTL")
    assert.equal(scope.getMetadata().ttlMs, 30_000)
    assert.equal(scope.getMetadata().heartbeatIntervalMs, scope.getHeartbeatIntervalMs())
    await scope.heartbeat()
    assert.match(scope.getMetadata().heartbeatError ?? "", /lease expired/i)
    assert.match(scope.getMetadata().warning ?? "", /heartbeat failed/)
    await scope.finish("success")
    assert.equal(scopeCalls.filter(r => r.action === "finishTask").length, 1)

    let attempts = 0
    const registrar = new CoordinatorClientRegistrar(identity(), 300)
    const fakeClient = new RemoteCoordinatorClient({
      async request(request: any) {
        if (request.action === "registerClient") {
          attempts++
          return attempts === 1
            ? { ok: false, errorCode: "COORDINATION_UNAVAILABLE", message: "offline" }
            : { ok: true, data: { registered: true } }
        }
        return { ok: true, data: {} }
      },
    })
    assert.deepEqual(await registrar.ensure(fakeClient, "target"), { ok: false, message: "offline" })
    assert.deepEqual(await registrar.ensure(fakeClient, "target"), { ok: true })
    assert.deepEqual(await registrar.ensure(fakeClient, "target"), { ok: true })
    assert.equal(attempts, 2, "failed registration is retried, successful registration is cached")
    assert.equal(formatConflictSummary("/srv/app", [CONFLICT]).includes("alice"), true)
  })
})

describe("ACD v1 step 4: shutdown verification and module smoke", () => {
  it("reports accepted vs stopped for the same instance and never reports success on unconfirmed shutdown", async () => {
    const root = mkdtempSync(join(tmpdir(), "acd-shutdown-"))
    const pipePath = join(root, "d.sock")
    const daemon = new SSHDaemon({ pipePath })
    const client = new DaemonClient(pipePath)
    try {
      await daemon.start()
      await client.connect()
      const before = await client.ping()
      const originalId = (before as any).data.instanceId
      // Force the daemon's stop to hang so the client cannot confirm exit.
      const realStop = (daemon as any).stop.bind(daemon)
      ;(daemon as any).shutdown = () => new Promise<void>(() => {})
      const unconfirmed = await client.shutdown({ timeoutMs: 250 })
      assert.equal(unconfirmed.ok, false)
      assert.match((unconfirmed as any).error, /SHUTDOWN_UNKNOWN/)
      ;(daemon as any).shutdown = () => realStop()
      client.disconnect()

      // Normal shutdown confirms the original instance exited.
      await daemon.stop()
      client.disconnect()
      const second = new SSHDaemon({ pipePath })
      await second.start()
      const client2 = new DaemonClient(pipePath)
      await client2.connect()
      const ping2 = await client2.ping()
      assert.equal(ping2.ok, true)
      assert.notEqual((ping2 as any).data.instanceId, originalId)
      const stopped = await client2.shutdown({ timeoutMs: 3000 })
      assert.equal(stopped.ok, true)
      assert.equal((stopped.data as any).accepted, true)
      assert.equal((stopped.data as any).stopped, true)
      assert.equal((stopped.data as any).instanceId, (ping2.data as any).instanceId)
      assert.equal((stopped.data as any).status, "stopped")
    } finally {
      client.disconnect()
      await daemon.stop().catch(() => {})
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("does not stop a replacement instance and leaves the original CLI exit as non-zero when uncertain", async () => {
    const root = mkdtempSync(join(tmpdir(), "acd-shutdown-replace-"))
    const pipePath = join(root, "d.sock")
    const daemon = new SSHDaemon({ pipePath })
    try {
      const client = new DaemonClient(pipePath)
      let shutdownRequests = 0
      ;(client as any).connect = async () => {}
      ;(client as any).disconnect = () => {}
      ;(client as any).send = async (req: any) => {
        if (req.action === "ping") return { id: req.id, ok: true, data: { instanceId: "original-instance" } }
        if (req.action === "shutdown") {
          shutdownRequests++
          assert.equal(req.params?.expectedInstanceId, "original-instance")
          return { id: req.id, ok: true, data: { accepted: true, instanceId: "original-instance" } }
        }
        return { id: req.id, ok: false, error: "unexpected" }
      }
      ;(client as any).probeInstanceAt = async (path: string) => {
        assert.equal(path, pipePath)
        return { kind: "alive", instanceId: "replacement-instance" }
      }
      const stopped = await client.shutdown({ timeoutMs: 500 })
      assert.equal(stopped.ok, true)
      assert.equal((stopped.data as any).instanceId, "original-instance")
      assert.equal((stopped.data as any).replacementInstanceId, "replacement-instance")
      assert.equal(shutdownRequests, 1, "must not send shutdown to the replacement instance")
      client.disconnect()

      // Timeout while same instance still responds must return ok=false (CLI non-zero).
      const stuck = new DaemonClient(pipePath)
      ;(stuck as any).connect = async () => {}
      ;(stuck as any).disconnect = () => {}
      ;(stuck as any).send = async (req: any) => {
        if (req.action === "ping") return { id: req.id, ok: true, data: { instanceId: "still-running" } }
        if (req.action === "shutdown") return { id: req.id, ok: true, data: { accepted: true, instanceId: "still-running" } }
        return { id: req.id, ok: false, error: "unexpected" }
      }
      ;(stuck as any).probeInstanceAt = async () => ({ kind: "alive", instanceId: "still-running" })
      const failed = await stuck.shutdown({ timeoutMs: 150 })
      assert.equal(failed.ok, false)
      assert.match((failed as any).error, /still responds/)
      stuck.disconnect()
    } finally {
      await daemon.stop().catch(() => {})
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("rejects stale unbound queued review and keeps daemon module files importable", async () => {
    // Smoke: extracted modules are real ES modules with expected exports.
    const sshExec = await import("../daemon/ssh-execution.js")
    assert.equal(typeof sshExec.createDaemonTaskRunner, "function")
    assert.equal(typeof sshExec.execScheduledStream, "function")
    const conn = await import("../daemon/connection-registry.js")
    assert.equal(typeof conn.DaemonConnectionRegistry, "function")
    const ipc = await import("../daemon/ipc-router.js")
    assert.equal(typeof ipc.DaemonIpcRouter, "function")
    const mcpConfig = await import("../mcp/config.js")
    assert.equal(typeof mcpConfig.loadSshConfig, "function")
    assert.equal(typeof mcpConfig.loadSecurityPolicy, "function")
    const helpers = await import("../mcp/helpers.js")
    assert.equal(typeof helpers.buildExistsCommand, "function")
    const commandTools = await import("../mcp/command-tools.js")
    assert.equal(typeof commandTools.registerCommandTools, "function")
    const schedulerTools = await import("../mcp/scheduler-tools.js")
    assert.equal(typeof schedulerTools.registerSchedulerTools, "function")
    assert.equal(typeof targetIdentityHash({ host: "h", port: 22, username: "u" }), "string")
    // Ensure a queued task without a connection binding remains review-only.
    const root = mkdtempSync(join(tmpdir(), "acd-unbound-"))
    try {
      const store = new PersistenceStore(root)
      store.saveTaskSync(makeTask({ id: "boundless", status: "queued", durableQueue: true, requestIdentity: "req" }))
      const runner = new HoldingRunner()
      const scheduler = new SchedulerService({
        persistence: new PersistenceStore(root),
        runner,
        outputStore: new OutputStore(join(root, "out")),
        eventLog: new EventLog(join(root, "ev")),
        isConnectionReady: () => true,
      })
      try {
        scheduler.notifyConnectionReady("anything")
        assert.equal(scheduler.getTask("boundless")?.status, "queued")
        assert.equal(scheduler.getTask("boundless")?.recoveryState, "needs_review")
        assert.deepEqual(runner.started, [])
      } finally {
        scheduler.dispose()
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
