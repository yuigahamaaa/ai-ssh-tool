import { describe, it, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import { PersistenceStore } from "../scheduler/persistence-store.js"
import type { ScheduledTask } from "../scheduler/types.js"
import { mkdtempSync, rmSync, readFileSync, readdirSync, existsSync, writeFileSync, mkdirSync } from "fs"
import { join } from "path"
import { tmpdir } from "os"

function makeTask(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: "t_test1",
    agentId: "agent-a",
    hostId: "host-1",
    profileKey: "pk-1",
    sessionId: "sess-1",
    command: "echo ok",
    classification: { intent: "inspect", cost: "tiny", blocking: false, mutates: false, risky: false, source: "auto", reason: "test" },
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

describe("PersistenceStore", () => {
  let tmpDir: string
  let store: PersistenceStore

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "persist-test-"))
    store = new PersistenceStore(tmpDir)
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it("saves and loads a task atomically", () => {
    const task = makeTask()
    store.saveTask(task)

    const loaded = store.loadTask(task.id)
    assert.ok(loaded)
    assert.equal(loaded!.id, task.id)
    assert.equal(loaded!.command, "echo ok")

    const taskPath = join(tmpDir, "tasks", `${task.id}.json`)
    assert.ok(existsSync(taskPath))
    assert.ok(!existsSync(taskPath + ".tmp"))
  })

  it("restores only durably accepted queued tasks", () => {
    store.saveTask(makeTask({ id: "t_q1", status: "queued", durableQueue: true, requestIdentity: "request1" }))
    store.saveTask(makeTask({ id: "t_q2", status: "queued" }))

    const fresh = new PersistenceStore(tmpDir)
    const { queued, stale } = fresh.restore()

    assert.deepEqual(queued.map(t => t.id), ["t_q1"])
    assert.deepEqual(stale.map(t => t.id), ["t_q2"])
    assert.equal(fresh.loadTask("t_q2")?.status, "queued")
  })

  it("restores running tasks as stale", () => {
    store.saveTask(makeTask({ id: "t_r1", status: "running" }))

    const fresh = new PersistenceStore(tmpDir)
    const { queued, stale } = fresh.restore()

    assert.equal(queued.length, 0)
    assert.equal(stale.length, 1)
    assert.equal(stale[0].status, "stale")
    assert.ok(stale[0].decisionReason?.includes("daemon restart"))
  })

  it("handles corrupted file gracefully", () => {
    const tasksDir = join(tmpDir, "tasks")
    mkdirSync(tasksDir, { recursive: true })
    writeFileSync(join(tasksDir, "bad.json"), "not json!!!")

    const fresh = new PersistenceStore(tmpDir)
    const all = fresh.loadAllTasks()
    assert.equal(all.length, 0)
  })

  it("virtual cwd persistence", () => {
    store.saveVirtualCwdMap({
      "agent-a:host-1": { key: "agent-a:host-1", agentId: "agent-a", hostId: "host-1", cwd: "/repo-a", updatedAt: Date.now() },
    })

    const fresh = new PersistenceStore(tmpDir)
    const map = fresh.loadVirtualCwdMap()
    assert.equal(map["agent-a:host-1"]?.cwd, "/repo-a")
  })

  it("scans once at startup without loading terminal history into the active set", () => {
    const old = Date.now() - 48 * 3600_000
    store.saveTask(makeTask({ id: "done", status: "completed" }))
    store.saveTask(makeTask({ id: "expired", status: "failed", updatedAt: old }))
    store.saveTask(makeTask({ id: "live", status: "running", updatedAt: old }))
    store.saveTask(makeTask({ id: "accepted", durableQueue: true, requestIdentity: "req", updatedAt: old }))
    const dir = join(tmpDir, "tasks")
    writeFileSync(join(dir, "unknown.json"), "{")
    writeFileSync(join(dir, "foreign.tmp-note"), "keep")
    writeFileSync(join(dir, "mismatch.json"), JSON.stringify(makeTask({ id: "other" })))
    const readOnly = store.restore()
    assert.ok(existsSync(join(dir, "unknown.json")))
    assert.ok(store.loadTask("expired"))
    const startup = store.restore({ cleanup: true })
    assert.deepEqual(startup, readOnly)
    assert.deepEqual(startup.queued.map(t => t.id), ["accepted"])
    assert.deepEqual(startup.stale.map(t => t.id), ["live"])
    assert.equal(store.loadTask("live")?.status, "running")
    assert.equal(store.loadTask("expired"), null)
    assert.equal(store.loadTask("done")?.status, "completed")
    assert.ok(!existsSync(join(dir, "unknown.json")))
    assert.ok(existsSync(join(dir, "foreign.tmp-note")))
  })

  it("protects another process's in-flight atomic write during startup and manual cleanup", () => {
    const dir = join(tmpDir, "tasks")
    const recent = join(dir, `active.json.tmp-${Date.now()}-abc`)
    const old = join(dir, "abandoned.json.tmp-100-xyz")
    writeFileSync(recent, "pending")
    writeFileSync(old, "orphan")
    store.restore({ cleanup: true })
    assert.equal(store.cleanupTempFiles(), 0)
    assert.ok(!existsSync(old))
    assert.equal(readFileSync(recent, "utf8"), "pending")
  })

  it("bounds deletion work, rechecks replacements and cancels deferred work at shutdown", async () => {
    const dir = join(tmpDir, "tasks")
    for (let i = 0; i < 150; i++) {
      store.saveTask(makeTask({ id: "done_" + i, status: "completed", updatedAt: 1 }))
    }
    store.restore({ cleanup: true })
    const remaining = readdirSync(dir)
    assert.equal(remaining.length, 86)
    const id = remaining[0].slice(0, -5)
    store.saveTask(makeTask({ id, status: "running" }))
    await new Promise<void>(resolve => setImmediate(resolve))
    const afterFirstBatch = readdirSync(dir).length
    assert.ok(afterFirstBatch === 22 || afterFirstBatch === 23)
    store.stopStartupCleanup()
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(readdirSync(dir).length, afterFirstBatch)
    assert.equal(store.loadTask(id)?.status, "running")
    store.restore({ cleanup: true })
    assert.deepEqual(readdirSync(dir), [id + ".json"])
  })
})
