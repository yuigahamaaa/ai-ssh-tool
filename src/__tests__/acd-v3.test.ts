import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { Client } from "ssh2"
import { TaskIndex } from "../scheduler/task-index.js"
import { SchedulerService } from "../scheduler/scheduler-service.js"
import { PersistenceStore } from "../scheduler/persistence-store.js"
import { OutputStore } from "../scheduler/output-store.js"
import { EventLog } from "../scheduler/event-log.js"
import type { ScheduleRequest, ScheduledTask, TaskRunner } from "../scheduler/types.js"
import { DaemonCoordination } from "../daemon/coordination.js"
import type { ClientIdentity } from "../coordinator/protocol.js"
import { workspacesOverlap } from "../coordinator/workspace.js"

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("waitFor timed out")
    await sleep(5)
  }
}

function makeHost(id = "host-target") {
  return { id, profileKey: id, targetHost: id, targetUser: "u", displayName: id }
}

function makeReq(overrides: Partial<ScheduleRequest> = {}): ScheduleRequest {
  return {
    agent: { id: "agent-a", name: "agent-a", clientType: "mcp" },
    host: makeHost(),
    sessionId: "sess-1",
    command: "custom-work --apply",
    cwd: "/srv/app",
    scheduler: "auto",
    ...overrides,
  }
}

function makeTask(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: "t_task",
    agentId: "agent-a",
    hostId: "host-1",
    hostname: "example.com",
    profileKey: "host-1",
    sessionId: "sess-1",
    command: "echo ok",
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

function identity(tag = "fixture"): ClientIdentity {
  return {
    clientId: "22222222-2222-4222-8222-222222222222",
    installationId: "33333333-3333-4333-8333-333333333333",
    operatorLabel: tag,
    sshUser: "alice",
    toolVersion: "test",
  }
}

class ImmediateRunner implements TaskRunner {
  started: string[] = []
  async start(task: ScheduledTask) {
    this.started.push(task.id)
    return { code: 0, stdout: "", stderr: "" }
  }
  startBackground(): void {}
}

class HoldingRunner implements TaskRunner {
  started: string[] = []
  private pending = new Map<string, (result: { code: number; stdout: string; stderr: string }) => void>()
  start(task: ScheduledTask) {
    this.started.push(task.id)
    return new Promise<{ code: number; stdout: string; stderr: string }>(resolve => {
      this.pending.set(task.id, resolve)
    })
  }
  startBackground(): void {}
  finish(taskId: string, result = { code: 0, stdout: "", stderr: "" }) {
    const resolve = this.pending.get(taskId)
    if (!resolve) return
    this.pending.delete(taskId)
    resolve(result)
  }
}

interface FakeLease {
  taskId: string
  workspace: string
  kind: string
  clientId: string
}

function makeStatefulCoordinatorClient(options: { finishDelayMs?: number } = {}) {
  const active = new Map<string, FakeLease>()
  const eventLog: Array<{ event: string; at: number }> = []
  const helperRequests: any[] = []
  const finishRequests: any[] = []
  let finishDelayMs = options.finishDelayMs ?? 0
  const log = (event: string) => { eventLog.push({ event, at: Date.now() }) }
  const state = {
    active,
    eventLog,
    helperRequests,
    finishRequests,
    setFinishDelay(ms: number) { finishDelayMs = ms },
    addLease(taskId: string, workspace: string, kind = "build", clientId = "external-client") {
      active.set(taskId, { taskId, workspace, kind, clientId })
    },
    events(): string[] { return eventLog.map(entry => entry.event) },
  }
  const client = {
    ...state,
    exec(command: string, callback: (err: Error | null, stream: any) => void) {
      const makeStream = () => {
        const stream = new EventEmitter() as any
        stream.stderr = new EventEmitter()
        stream.close = () => {}
        return stream
      }
      if (command !== "ssh-tool-coordinator-helper") {
        const stream = makeStream()
        process.nextTick(() => {
          if (command.includes("pwd")) stream.emit("data", Buffer.from("/srv/app\n"))
          stream.emit("close", 0)
        })
        callback(null, stream)
        return
      }
      const stream = makeStream()
      stream.write = (chunk: string) => {
        let request: any
        try { request = JSON.parse(chunk.toString().split("\n")[0]) } catch { return true }
        helperRequests.push(request)
        const respond = async (): Promise<any> => {
          if (request.action === "registerClient") return { ok: true, data: { registered: true } }
          if (request.action === "heartbeat") return { ok: true, data: { renewed: true } }
          if (request.action === "beginTask") {
            const task = request.task
            const conflicts = Array.from(active.values())
              .filter(lease => task.kind !== "read" && lease.kind !== "read" && workspacesOverlap(task.workspace, lease.workspace))
              .map(lease => ({
                taskId: lease.taskId,
                workspace: lease.workspace,
                kind: lease.kind,
                operatorLabel: "alice",
                startedAt: Date.now(),
                expiresAt: Date.now() + 120_000,
                identityTrust: "peer-uid",
                source: "ssh-tool",
                confidence: "high",
              }))
            const taskId = randomUUID()
            active.set(taskId, { taskId, workspace: task.workspace, kind: task.kind, clientId: task.clientId })
            log(`begin:${task.workspace}:conflicts=${conflicts.length}`)
            return {
              ok: true,
              data: {
                taskId,
                leaseToken: `token-${taskId}`,
                conflicts,
                observed: [],
                totalConflicts: conflicts.length,
                conflictsOmitted: 0,
                totalObserved: 0,
                observedOmitted: 0,
              },
            }
          }
          if (request.action === "finishTask") {
            finishRequests.push(request)
            log(`finishStart:${request.taskId}:${request.outcome}`)
            if (finishDelayMs > 0) await sleep(finishDelayMs)
            active.delete(request.taskId)
            log(`finishEnd:${request.taskId}:${request.outcome}`)
            return { ok: true, data: { finished: true } }
          }
          return { ok: true, data: {} }
        }
        void respond().then(response => {
          process.nextTick(() => {
            stream.emit("data", Buffer.from(JSON.stringify(response) + "\n"))
            stream.emit("close", 0)
          })
        })
        return true
      }
      stream.end = () => {}
      callback(null, stream)
    },
  }
  return client
}

function makeScheduler(root: string, runner: TaskRunner, executionGate?: DaemonCoordination, maxTotalRunning = 4): SchedulerService {
  return new SchedulerService({
    persistence: new PersistenceStore(join(root, "state")),
    runner,
    outputStore: new OutputStore(join(root, "out")),
    eventLog: new EventLog(join(root, "ev")),
    executionGate,
    maxTotalRunning,
  })
}

function makeCoordination(client: ReturnType<typeof makeStatefulCoordinatorClient>, opts: { timeoutMs?: number; enabled?: boolean } = {}): DaemonCoordination {
  return new DaemonCoordination({
    enabled: opts.enabled ?? true,
    resolveConnection: () => ({
      getFinalClient: () => client as unknown as Client,
      getHostId: () => "target@host:22",
      isConnected: () => true,
    }),
    identity: identity(),
    timeoutMs: opts.timeoutMs ?? 2000,
  })
}

describe("ACD v3: TaskIndex extraction", () => {
  it("preserves queued order, ties, host filtering, removals and duplicate protection", () => {
    const tasks = new Map<string, ScheduledTask>()
    const index = new TaskIndex({ lookup: id => tasks.get(id) })
    const addQueued = (id: string, hostId: string, queuedAt: number, extra: Partial<ScheduledTask> = {}) => {
      const task = makeTask({ id, hostId, status: "queued", queuedAt, ...extra })
      tasks.set(id, task)
      index.addActiveTask(task)
      return task
    }
    addQueued("a", "h1", 5)
    addQueued("b", "h1", 1)
    addQueued("c", "h1", 1)
    addQueued("d", "h1", 3)
    addQueued("e", "h2", 2)
    index.addActiveTask(tasks.get("a")!) // duplicate add must not duplicate membership
    assert.deepEqual(index.getQueuedTasks("h1").map(t => t.id), ["b", "c", "d", "a"], "queuedAt order with stable ties")
    assert.deepEqual(index.getQueuedIds("h1"), ["a", "b", "c", "d"])
    assert.deepEqual(index.getQueuedIds("h1").length, 4)
    assert.deepEqual(index.getQueuedTasks().map(t => t.id), ["b", "c", "e", "d", "a"])
    index.removeActiveTask(tasks.get("c")!)
    assert.deepEqual(index.getQueuedTasks("h1").map(t => t.id), ["b", "d", "a"])
    index.removeActiveTask(tasks.get("missing" as never) ?? makeTask({ id: "c", hostId: "h1", status: "queued" }))
    assert.equal(index.getQueuedIds("h1").filter(id => id === "c").length, 0)
    // Same task id re-added after removal appears once.
    index.addActiveTask(tasks.get("c")!)
    assert.equal(index.getQueuedIds("h1").filter(id => id === "c").length, 1)
    // Running index keeps per-host queries and no duplicates.
    const r1 = makeTask({ id: "r1", hostId: "h1", status: "running" })
    const r2 = makeTask({ id: "r2", hostId: "h2", status: "running" })
    tasks.set("r1", r1); tasks.set("r2", r2)
    index.addActiveTask(r1); index.addActiveTask(r1); index.addActiveTask(r2)
    assert.deepEqual(index.getRunningTasks("h1").map(t => t.id), ["r1"])
    assert.deepEqual(index.getRunningIds("h1"), ["r1"])
    assert.equal(index.getRunningIds().length, 2)
    assert.equal(index.hasActiveTask("r1"), true)
    // Lookup-driven source of truth: removed task from map disappears from query.
    tasks.delete("r1")
    assert.deepEqual(index.getRunningTasks("h1"), [])
  })

  it("keeps finished order for ties, filters before limit, deduplicates, cancels and expires", () => {
    const tasks = new Map<string, ScheduledTask>()
    const index = new TaskIndex({ lookup: id => tasks.get(id) })
    const addFinished = (id: string, finishedAt: number, extra: Partial<ScheduledTask> = {}) => {
      const task = makeTask({
        id,
        status: "completed",
        finishedAt,
        updatedAt: finishedAt,
        hostname: extra.hostname ?? "web.example.com",
        ...extra,
      })
      tasks.set(id, task)
      index.addFinishedTask(task)
      return task
    }
    const f1 = addFinished("f1", 1000, { hostId: "h1", hostname: "web.example.com" })
    const f2 = addFinished("f2", 1000, { hostId: "h2", hostname: "db.example.com" })
    const f3 = addFinished("f3", 2000, { hostId: "h1", hostname: "web.example.com" })
    const f4 = addFinished("f4", 3000, { hostId: "h2", hostname: "web.example.com" })
    // Duplicate finished insert must not produce duplicate entries.
    index.addFinishedTask(f3)
    assert.equal(index.getFinishedEntries().length, 4)
    assert.equal(index.getFinishedEntries().filter(e => e.id === "f3").length, 1)
    // Ties keep insertion order in ascending array; newest-first reverse gives f4/f3 then f2/f1.
    assert.deepEqual(index.getFinishedTasks({ limit: 10 }).map(t => t.id), ["f4", "f3", "f2", "f1"])
    // Before-limit filtering: only one matching hostname even when newer nonmatches exist.
    assert.deepEqual(index.getFinishedTasks({ hostname: "web.example.com", limit: 2 }).map(t => t.id), ["f4", "f3"])
    assert.deepEqual(index.getFinishedTasks({ hostname: "db.example.com", limit: 1 }).map(t => t.id), ["f2"])
    assert.deepEqual(index.getFinishedTasks({ hostId: "h1", limit: 1 }).map(t => t.id), ["f3"])
    assert.deepEqual(index.getFinishedTasks({ hostId: "h2", hostname: "db.example.com", limit: 5 }).map(t => t.id), ["f2"])
    // Cancel/remove a tied timestamp entry by id without touching the other tie.
    assert.equal(index.removeFinishedTask(f1), true)
    assert.deepEqual(index.getFinishedTasks({ limit: 10 }).map(t => t.id), ["f4", "f3", "f2"])
    assert.equal(index.removeFinishedTask(f1), false)
    assert.equal(index.getFinishedEntries().length, 3)
    // Re-add same id with a new timestamp must replace, not duplicate.
    f3.finishedAt = 2500; f3.updatedAt = 2500
    index.addFinishedTask(f3)
    assert.equal(index.getFinishedEntries().filter(e => e.id === "f3").length, 1)
    assert.deepEqual(index.getFinishedTasks({ limit: 10 }).map(t => t.id), ["f4", "f3", "f2"])
    // Expiry: strict > ttl; boundary equal ttl is kept; batch respects limit.
    const old = addFinished("old", 1000, { hostname: "old.example.com" })
    const boundary = addFinished("boundary", 2000, { hostname: "old.example.com" })
    const evicted = index.evictExpiredFinished(3000, 1000, 10)
    assert.deepEqual(evicted.map(t => t.id), ["f2", "old"])
    assert.equal(index.getFinishedEntries().some(e => e.id === "old"), false)
    assert.equal(index.getFinishedEntries().some(e => e.id === "f2"), false)
    assert.equal(index.getFinishedEntries().some(e => e.id === boundary.id), true)
    assert.equal(tasks.has("old"), true, "index does not own/delete task state")
    // Status check: a stale map mutation to non-terminal is filtered before limit.
    f4.status = "running"
    assert.deepEqual(index.getFinishedTasks({ limit: 10 }).map(t => t.id), ["f3", "boundary"])
    f4.status = "completed"
    // Batch expiry removes only up to batchSize from oldest end.
    for (let i = 0; i < 5; i++) addFinished(`old${i}`, 100 + i)
    const batch = index.evictExpiredFinished(5000, 1000, 2)
    assert.equal(batch.length, 2)
    assert.deepEqual(batch.map(t => t.id), ["old0", "old1"])
    assert.equal(index.getFinishedEntries().filter(e => e.id.startsWith("old")).length, 3)
  })
})

describe("ACD v3: per-target outstanding lease release tracking", () => {
  it("waits for completion callback release before next same-target begin; release settles once", async () => {
    const root = mkdtempSync(join(tmpdir(), "acd3-completion-"))
    const client = makeStatefulCoordinatorClient({ finishDelayMs: 120 })
    const coord = makeCoordination(client)
    const runner = new ImmediateRunner()
    const scheduler = makeScheduler(root, runner, coord)
    try {
      const first = scheduler.schedule(makeReq({ id: "first" }))
      assert.equal(first.action, "run_now")
      const done1 = await scheduler.waitTask("first", 1000)
      assert.equal(done1.status, "completed")
      // Waiters resolve while the coordinator release is still outstanding.
      assert.equal(coord.getPendingReleaseCount("host-target"), 1)
      const second = scheduler.schedule(makeReq({ id: "second" }))
      assert.equal(second.action, "run_now")
      const done2 = await scheduler.waitTask("second", 1000)
      assert.equal(done2.status, "completed")
      assert.equal(done2.coordination?.state, "released")
      assert.deepEqual(runner.started, ["first", "second"])
      const events = client.events()
      const finishEndFirst = events.indexOf("finishEnd:" + client.finishRequests[0].taskId + ":success")
      const beginSecond = events.findIndex((event, i) => i > finishEndFirst && event.startsWith("begin:/srv/app"))
      assert.ok(finishEndFirst >= 0)
      assert.ok(beginSecond > finishEndFirst, `second begin must follow first release: ${events.join(" | ")}`)
      assert.equal(client.finishRequests.length, 2, "each task released exactly once")
      await waitFor(() => coord.getPendingReleaseCount() === 0)
      assert.equal(coord.getPendingReleaseCount(), 0)
    } finally {
      scheduler.dispose()
      await coord.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("waits for release during queued auto progression without false conflict", async () => {
    const root = mkdtempSync(join(tmpdir(), "acd3-queued-"))
    const client = makeStatefulCoordinatorClient({ finishDelayMs: 120 })
    const coord = makeCoordination(client)
    const runner = new HoldingRunner()
    const scheduler = makeScheduler(root, runner, coord, 1)
    try {
      const first = scheduler.schedule(makeReq({ id: "q1" }))
      assert.equal(first.action, "run_now")
      await waitFor(() => runner.started.length === 1)
      assert.deepEqual(runner.started, ["q1"])
      const second = scheduler.schedule(makeReq({ id: "q2" }))
      assert.equal(second.action, "queued")
      runner.finish("q1")
      await scheduler.waitTask("q1", 1000)
      // Auto progression starts q2; its gate waits for q1 release before beginTask.
      const deadline = Date.now() + 1000
      while (runner.started.length < 2 && Date.now() < deadline) await sleep(5)
      assert.deepEqual(runner.started, ["q1", "q2"])
      const q2 = scheduler.getTask("q2")!
      assert.notEqual(q2.coordination?.state, "needs_confirmation")
      runner.finish("q2")
      const done2 = await scheduler.waitTask("q2", 1000)
      assert.equal(done2.status, "completed")
      const events = client.events()
      const finishEndFirst = events.findIndex(event => event.startsWith("finishEnd:") && event.endsWith(":success"))
      const beginSecond = events.findIndex(event => event.startsWith("begin:"))
      const nextBegin = events.findIndex((event, i) => i > 0 && event.startsWith("begin:"))
      assert.ok(finishEndFirst >= 0 && nextBegin > finishEndFirst, `queued begin after release: ${events.join(" | ")} / ${finishEndFirst}/${beginSecond}/${nextBegin}`)
      assert.equal(client.finishRequests.length, 2)
      await waitFor(() => coord.getPendingReleaseCount() === 0)
      assert.equal(coord.getPendingReleaseCount(), 0)
    } finally {
      scheduler.dispose()
      await coord.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("does not block another host while a release is pending and still blocks another client's real conflict", async () => {
    const root = mkdtempSync(join(tmpdir(), "acd3-hosts-"))
    const client = makeStatefulCoordinatorClient({ finishDelayMs: 250 })
    const coord = makeCoordination(client)
    const runner = new ImmediateRunner()
    const scheduler = makeScheduler(root, runner, coord, 4)
    try {
      const first = scheduler.schedule(makeReq({ id: "host-a-task", host: makeHost("host-a"), cwd: "/srv/a" }))
      assert.equal(first.action, "run_now")
      await scheduler.waitTask("host-a-task", 1000)
      assert.equal(coord.getPendingReleaseCount("host-a"), 1)

      const otherStarted = Date.now()
      const other = scheduler.schedule(makeReq({ id: "host-b-task", host: makeHost("host-b"), cwd: "/srv/b" }))
      assert.equal(other.action, "run_now")
      const otherDone = await scheduler.waitTask("host-b-task", 1000)
      const elapsed = Date.now() - otherStarted
      assert.equal(otherDone.status, "completed")
      assert.ok(elapsed < 180, `other host must not await host-a release, took ${elapsed}ms`)
      const eventsBeforeRelease = client.events()
      const beginB = eventsBeforeRelease.findIndex((event, i) => event.startsWith("begin:/srv/b"))
      const finishEndA = eventsBeforeRelease.findIndex(event => event.startsWith("finishEnd:") && event.endsWith(":success"))
      assert.ok(beginB >= 0 && (finishEndA === -1 || beginB < finishEndA), `other host begin must not wait: ${eventsBeforeRelease.join(" | ")}`)
      assert.equal(coord.getPendingReleaseCount("host-a"), 1)

      // Another client's active lease in the same workspace must still block.
      client.addLease("external-lease", "/srv/a", "build", "other-client")
      const realConflict = scheduler.schedule(makeReq({ id: "real-conflict", host: makeHost("host-a"), cwd: "/srv/a" }))
      assert.equal(realConflict.action, "run_now")
      const conflicted = await scheduler.waitTask("real-conflict", 1000)
      assert.equal(conflicted.status, "failed")
      assert.equal(conflicted.coordination?.state, "needs_confirmation")
      assert.deepEqual(runner.started, ["host-a-task", "host-b-task"], "real conflict executes nothing")
      assert.match(conflicted.coordination?.summary ?? "", /1 active task/)
      await waitFor(() => coord.getPendingReleaseCount() === 0)
      assert.equal(coord.getPendingReleaseCount(), 0)
    } finally {
      scheduler.dispose()
      await coord.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("bounds release wait by deadline and does not ignore a still-active old lease after timeout", async () => {
    const root = mkdtempSync(join(tmpdir(), "acd3-deadline-"))
    const client = makeStatefulCoordinatorClient({ finishDelayMs: 300 })
    const coord = makeCoordination(client, { timeoutMs: 80 })
    const runner = new ImmediateRunner()
    const scheduler = makeScheduler(root, runner, coord, 4)
    try {
      const first = scheduler.schedule(makeReq({ id: "slow-release" }))
      assert.equal(first.action, "run_now")
      await scheduler.waitTask("slow-release", 1000)
      assert.equal(coord.getPendingReleaseCount("host-target"), 1)
      const scheduledAt = Date.now()
      const second = scheduler.schedule(makeReq({ id: "after-timeout" }))
      assert.equal(second.action, "run_now")
      const secondResult = await scheduler.waitTask("after-timeout", 2000)
      assert.equal(secondResult.status, "failed")
      assert.equal(secondResult.coordination?.state, "needs_confirmation")
      const eventsAfterSecond = client.events()
      const beginTimes = client.eventLog.filter(entry => entry.event.startsWith("begin:"))
      assert.equal(beginTimes.length, 2)
      // Release wait was bounded (~80ms) and second begin happened while old lease was still active.
      const waitElapsed = beginTimes[1].at - scheduledAt
      assert.ok(waitElapsed >= 60 && waitElapsed < 220, `release wait should be bounded by timeout, got ${waitElapsed}ms`)
      const finishEndOld = eventsAfterSecond.findIndex(event => event.startsWith("finishEnd:") && event.endsWith(":success"))
      const secondBegin = eventsAfterSecond.findIndex((event, i) => i > 0 && event.startsWith("begin:"))
      assert.ok(secondBegin >= 0 && (finishEndOld === -1 || secondBegin < finishEndOld), `second begin must not wait for full delayed release: ${eventsAfterSecond.join(" | ")}`)
      assert.ok(eventsAfterSecond[secondBegin].includes("conflicts=1"), "old lease still active must be a real conflict")
      assert.deepEqual(runner.started, ["slow-release"], "conflicting task had zero execution")
      await sleep(320)
      assert.equal(coord.getPendingReleaseCount(), 0)
      assert.equal(client.finishRequests.length, 2, "old success and conflict cancel each released once")
    } finally {
      scheduler.dispose()
      await coord.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("shares release tracking with transfers and bounds transfer wait by transfer budget", async () => {
    const root = mkdtempSync(join(tmpdir(), "acd3-transfer-"))
    const client = makeStatefulCoordinatorClient({ finishDelayMs: 150 })
    const coord = makeCoordination(client, { timeoutMs: 1000 })
    const runner = new ImmediateRunner()
    const scheduler = makeScheduler(root, runner, coord, 2)
    try {
      const transferPromise = coord.coordinateTransfer({
        client: client as unknown as Client,
        sessionKey: "target@host:22",
        registrationKey: "host-target",
        direction: "upload",
        remotePath: "/srv/transfers/file.bin",
        execute: async () => ({ success: true, path: "/srv/transfers/file.bin", size: 1, duration: 1 }),
      })
      // Wait until the transfer lease release has started (finishTask delayed).
      const deadline = Date.now() + 1000
      while (!client.events().some(event => event.startsWith("finishStart:")) && Date.now() < deadline) await sleep(5)
      assert.ok(client.events().some(event => event.startsWith("finishStart:")))
      assert.ok(coord.getPendingReleaseCount("host-target") >= 1, "shared transfer release must be tracked")
      const execTask = scheduler.schedule(makeReq({ id: "after-transfer" }))
      assert.equal(execTask.action, "run_now")
      const execResult = await scheduler.waitTask("after-transfer", 1000)
      const transferOutcome = await transferPromise
      assert.equal(transferOutcome.status, "executed")
      assert.equal(execResult.status, "completed")
      const events = client.events()
      const finishEndTransfer = events.findIndex(event => event.startsWith("finishEnd:") && event.endsWith(":success"))
      const beginExec = events.findIndex(event => event.startsWith("begin:/srv/app"))
      assert.ok(finishEndTransfer >= 0 && beginExec > finishEndTransfer, `exec begin must wait for transfer release: ${events.join(" | ")}`)
      assert.equal(client.finishRequests.length, 2)
      await waitFor(() => coord.getPendingReleaseCount() === 0)
      assert.equal(coord.getPendingReleaseCount(), 0)

      // Transfer budget includes waiting for a prior same-target release.
      client.setFinishDelay(300)
      const finishStartsBeforeSlow = client.events().filter(event => event.startsWith("finishStart:")).length
      const slow = coord.coordinateTransfer({
        client: client as unknown as Client,
        sessionKey: "target@host:22",
        registrationKey: "host-target",
        direction: "upload",
        remotePath: "/srv/transfers/slow.bin",
        execute: async () => ({ success: true, path: "/srv/transfers/slow.bin", size: 1, duration: 1 }),
      })
      const waitStart = Date.now()
      while (
        client.events().filter(event => event.startsWith("finishStart:")).length <= finishStartsBeforeSlow
        && Date.now() - waitStart < 1000
      ) await sleep(5)
      assert.ok(coord.getPendingReleaseCount("host-target") >= 1, "slow transfer release must be pending")
      let executedSecond = 0
      const beginsBefore = client.eventLog.filter(e => e.event.startsWith("begin:")).length
      const startedSecond = Date.now()
      await assert.rejects(
        () => coord.coordinateTransfer({
          client: client as unknown as Client,
          sessionKey: "target@host:22",
          registrationKey: "host-target",
          direction: "upload",
          remotePath: "/srv/transfers/second.bin",
          timeoutMs: 80,
          execute: async () => {
            executedSecond++
            return { success: true, path: "/srv/transfers/second.bin", size: 1, duration: 1 }
          },
        }),
        /timed out|deadline/i,
      )
      const transferWaitElapsed = Date.now() - startedSecond
      assert.equal(executedSecond, 0)
      assert.ok(transferWaitElapsed < 220, `transfer release wait must respect budget, got ${transferWaitElapsed}ms`)
      assert.equal(client.eventLog.filter(e => e.event.startsWith("begin:")).length, beginsBefore, "no second begin after budget expiry")
      const slowOutcome = await slow
      assert.equal(slowOutcome.status, "executed")
      await waitFor(() => coord.getPendingReleaseCount() === 0)
      assert.equal(coord.getPendingReleaseCount(), 0)
    } finally {
      scheduler.dispose()
      await coord.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("has no release wait or tracking when coordination is opted out", async () => {
    const client = makeStatefulCoordinatorClient({ finishDelayMs: 200 })
    const coord = makeCoordination(client, { enabled: false, timeoutMs: 50 })
    try {
      const started = Date.now()
      const outcome = await coord.coordinateTransfer({
        client: client as unknown as Client,
        sessionKey: "target@host:22",
        registrationKey: "host-target",
        direction: "upload",
        remotePath: "/srv/app/file.bin",
        timeoutMs: 500,
        execute: async () => ({ success: true, path: "/srv/app/file.bin", size: 1, duration: 1 }),
      })
      assert.equal(outcome.status, "executed")
      assert.ok(Date.now() - started < 100, "opt-out must not wait")
      assert.equal(coord.getPendingReleaseCount(), 0)
      assert.equal(client.helperRequests.length, 0, "opt-out opens no coordinator streams")
    } finally {
      await coord.dispose()
    }
  })
})
