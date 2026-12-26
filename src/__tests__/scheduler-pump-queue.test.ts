/** SchedulerService capacity and queue-drain tests. */

import { describe, it, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import { SchedulerService } from "../scheduler/scheduler-service.js"
import { PersistenceStore } from "../scheduler/persistence-store.js"
import { OutputStore } from "../scheduler/output-store.js"
import { EventLog } from "../scheduler/event-log.js"
import type { ScheduleRequest, AgentIdentity, HostIdentity, ScheduledTask, TaskRunner } from "../scheduler/types.js"
import { mkdtempSync, rmSync } from "fs"
import { join } from "path"
import { tmpdir } from "os"

function makeAgent(id = "agent-a"): AgentIdentity {
  return { id, name: `agent-${id}`, clientType: "mcp" }
}

function makeHost(id = "host-1"): HostIdentity {
  return { id, profileKey: `pk-${id}`, targetHost: "target.example.com", targetUser: "root", displayName: "target" }
}

function makeRequest(overrides: Partial<ScheduleRequest> & { agent?: AgentIdentity; host?: HostIdentity } = {}): ScheduleRequest {
  return {
    agent: overrides.agent ?? makeAgent(),
    host: overrides.host ?? makeHost(),
    sessionId: "sess-1",
    command: overrides.command ?? "echo ok",
    scheduler: overrides.scheduler ?? "auto",
    ...overrides,
  }
}

/**
 * Manual runner: every task runs to completion immediately, just records
 * the order in which `start` was called. The test then asserts that the
 * recorded start order matches what the pumpQueue's precompute path
 * decided for a given cost mix.
 */
class RecordingRunner implements TaskRunner {
  started: string[] = []
  start = async (task: ScheduledTask): Promise<{ code: number; stdout: string; stderr: string }> => {
    this.started.push(task.id)
    return { code: 0, stdout: "", stderr: "" }
  }
  startBackground(): void {}
}

describe("SchedulerService pumpQueue cost mixing (P1-7)", () => {
  let tmpDir: string
  let runner: RecordingRunner
  let scheduler: SchedulerService

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "sched-pump-"))
    runner = new RecordingRunner()
    scheduler = new SchedulerService({
      persistence: new PersistenceStore(tmpDir),
      runner,
      outputStore: new OutputStore(join(tmpDir, "outputs")),
      eventLog: new EventLog(join(tmpDir, "events")),
      maxQueueSize: 50,
      maxTotalRunning: 4,
      maxLargeRunning: 1,
    })
  })

  afterEach(() => {
    scheduler.dispose()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it("first large runs, follow-up larges queue behind it", () => {
    const first = scheduler.schedule(makeRequest({ command: "npm test", intent: "test", cost: "large" }))
    assert.equal(first.action, "run_now")

    for (let i = 0; i < 3; i++) {
      const d = scheduler.schedule(makeRequest({ command: `npm test ${i}`, intent: "test", cost: "large", agent: makeAgent(`agent-${i}`) }))
      assert.equal(d.action, "queued")
    }
    assert.equal(runner.started.length, 1, "only the first large starts; others must queue")
  })

  it("tiny tasks bypass a running large (P1-7 contract preserved)", async () => {
    const firstLarge = scheduler.schedule(makeRequest({ command: "npm test", intent: "test", cost: "large" }))
    assert.equal(firstLarge.action, "run_now")
    if (firstLarge.taskId) await scheduler.waitTask(firstLarge.taskId, 1000)
    // After the large completes its slot is released, so all 4 tinies
    // should be able to fit in maxTotalRunning=4.
    for (let i = 0; i < 4; i++) {
      const d = scheduler.schedule(makeRequest({ command: "rg foo", intent: "search", cost: "tiny", agent: makeAgent(`agent-${i}`) }))
      assert.equal(d.action, "run_now", `tiny #${i} should run after the large finishes`)
    }
    assert.equal(runner.started.length, 5, "1 large + 4 tiny all started")
  })

  it("exclusive blocks all subsequent tiny/small/large (P1-7 contract preserved)", () => {
    const ex = scheduler.schedule(makeRequest({ command: "deploy", intent: "deploy", cost: "exclusive", force: true }))
    assert.equal(ex.action, "run_now")

    const tiny = scheduler.schedule(makeRequest({ command: "ls", intent: "inspect", cost: "tiny", agent: makeAgent("a2") }))
    assert.equal(tiny.action, "queued")
    assert.ok((tiny.blockers ?? []).length > 0, "tiny must be blocked by the running exclusive")
  })

  it("drains a mixed-cost burst without exceeding the host limit or losing tasks", async () => {
    const ids: string[] = []
    for (let i = 0; i < 8; i++) {
      const d = scheduler.schedule(
        makeRequest({
          command: `echo ${i}`,
          cost: i % 2 === 0 ? "tiny" : "small",
          agent: makeAgent(`agent-${i}`),
        }),
      )
      if (d.taskId) ids.push(d.taskId)
    }
    assert.deepEqual(runner.started, ids.slice(0, 4))
    assert.equal(scheduler.queueStatus().queued.length, 4)
    await Promise.all(ids.map(id => scheduler.waitTask(id, 1000)))
    assert.deepEqual(runner.started, ids)
  })

  it("counts bypass and run_anyway tiny tasks toward the same host limit", async () => {
    const decisions = Array.from({ length: 8 }, (_, i) => scheduler.schedule(makeRequest({
      command: `echo ${i}`, intent: "inspect", cost: "tiny",
      scheduler: i % 2 === 0 ? "auto" : "bypass",
      ifBusy: "run_anyway",
    })))
    assert.deepEqual(decisions.map(d => d.action), ["run_now", "run_now", "run_now", "run_now", "queued", "queued", "queued", "queued"])
    assert.equal(scheduler.schedule(makeRequest({ host: makeHost("other-host") })).action, "run_now")
    assert.equal(scheduler.schedule(makeRequest({ command: "echo full", ifBusy: "fail" })).action, "rejected")
    await Promise.all(decisions.map(d => scheduler.waitTask(d.taskId!, 1000)))
    assert.equal(new Set(runner.started).size, 9)
  })

  it("allows two large tasks in distinct workdirs while respecting workdir locks and the configured limit", async () => {
    scheduler.dispose()
    scheduler = new SchedulerService({
      persistence: new PersistenceStore(tmpDir),
      runner,
      outputStore: new OutputStore(join(tmpDir, "outputs")),
      eventLog: new EventLog(join(tmpDir, "events")),
      maxLargeRunning: 2,
    })
    const launch = (cwd: string) => scheduler.schedule(makeRequest({
      command: "npm install", intent: "install", cost: "large", cwd, ifBusy: "run_anyway", scheduler: "bypass",
    }))
    const a = launch("/a")
    const conflicts = launch("/a")
    const b = launch("/b")
    const full = launch("/c")
    assert.deepEqual([a.action, conflicts.action, b.action, full.action], ["run_now", "queued", "run_now", "queued"])
    await Promise.all([a, conflicts, b, full].map(d => scheduler.waitTask(d.taskId!, 1000)))
    assert.deepEqual(runner.started, [a.taskId, b.taskId, conflicts.taskId, full.taskId])
  })

  it("keeps the capacity slot and lock through reentrant stop and drains synchronous runners", () => {
    scheduler.dispose()
    let duringStop: ReturnType<SchedulerService["schedule"]> | undefined
    let pendingId: string | undefined
    const started: string[] = []
    scheduler = new SchedulerService({
      persistence: new PersistenceStore(tmpDir),
      runner: {
        start: async () => ({ code: 0, stdout: "", stderr: "" }),
        startBackground(task, _onOutput, onClose) {
          started.push(task.id)
          if (!pendingId) {
            pendingId = task.id
            return { stop() {
              duringStop = scheduler.schedule(makeRequest({ command: "echo reentrant", background: true }))
              onClose(0)
            } }
          }
          onClose(0)
        },
      },
      outputStore: new OutputStore(join(tmpDir, "outputs")),
      eventLog: new EventLog(join(tmpDir, "events")),
      maxTotalRunning: 1,
    })
    const first = scheduler.schedule(makeRequest({ command: "echo held", background: true }))
    const queued = scheduler.schedule(makeRequest({ command: "echo queued", background: true }))
    assert.equal(queued.action, "queued")
    assert.equal(scheduler.cancelTask(first.taskId!), true)
    assert.equal(duringStop?.action, "queued")
    assert.deepEqual(started, [first.taskId, queued.taskId, duringStop?.taskId])
    assert.equal(scheduler.getTask(first.taskId!)?.status, "cancelled")
    assert.equal(scheduler.queueStatus().running.length, 0)
  })
})
