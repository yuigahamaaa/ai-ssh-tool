import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import {
  COMPLETED_OBSERVATION_SCAN_TTL_MS,
  CoordinatorStore,
  MAX_COMPLETED_OBSERVATION_SCANS,
  MAX_PENDING_OBSERVATION_SCANS,
  OBSERVED_RETENTION_MS,
  OBSERVATION_BATCH_TTL_MS,
  OBSERVER_STALE_TTL_MS,
} from "../coordinator/store.js"
import { createClientIdentity, type ObservedProcess } from "../coordinator/protocol.js"

const identity = { peerUid: 1000, peerUsername: "alice", identityTrust: "peer-uid" as const }

function observedProcess(overrides: Partial<ObservedProcess> = {}): ObservedProcess {
  return {
    observationId: "10:100",
    pid: 10,
    parentPid: 1,
    uid: 1000,
    username: "alice",
    cwd: "/srv/app",
    command: "npm run build",
    commandTruncated: false,
    riskKind: "build",
    firstSeenAt: 1000,
    lastSeenAt: 1000,
    source: "process-observer",
    confidence: "low",
    ...overrides,
  }
}

describe("coordinator store", () => {
  it("registers clients and returns overlapping leases", () => {
    const store = new CoordinatorStore()
    const client = createClientIdentity("alice", "alice", "2.0.0")
    store.registerClient(client)
    const first = store.beginTask({ clientId: client.clientId, workspace: "/srv/app", kind: "build", summary: "build", ttlMs: 60_000 }, identity)
    const second = store.beginTask({ clientId: client.clientId, workspace: "/srv/app/api", kind: "write", summary: "edit api", ttlMs: 60_000 }, identity)
    assert.equal(second.conflicts.length, 1)
    assert.equal(second.conflicts[0].taskId, first.taskId)
    store.close()
  })

  it("treats root workspace tasks as overlapping child workspaces", () => {
    const store = new CoordinatorStore()
    const client = createClientIdentity("alice", "alice", "2.0.0")
    const root = store.beginTask({ clientId: client.clientId, workspace: "/", kind: "write", summary: "root task", ttlMs: 60_000 }, identity)
    const child = store.beginTask({ clientId: client.clientId, workspace: "/srv/app", kind: "build", summary: "child task", ttlMs: 60_000 }, identity)
    assert.equal(child.conflicts.some((entry) => entry.taskId === root.taskId), true)
    const sibling = store.beginTask({ clientId: client.clientId, workspace: "/srv/app2", kind: "build", summary: "sibling task", ttlMs: 60_000 }, identity)
    assert.equal(sibling.conflicts.some((entry) => entry.taskId === root.taskId), true)
    assert.equal(sibling.conflicts.some((entry) => entry.workspace === "/srv/app"), false)
    store.close()
  })

  it("requires the original lease token", () => {
    const store = new CoordinatorStore()
    const client = createClientIdentity("alice", "alice", "2.0.0")
    const task = store.beginTask({ clientId: client.clientId, workspace: "/srv/app", kind: "write", summary: "edit", ttlMs: 60_000 }, identity)
    assert.throws(() => store.heartbeat(task.taskId, "wrong"), /LEASE_TOKEN_MISMATCH/)
    store.heartbeat(task.taskId, task.leaseToken)
    store.finishTask(task.taskId, task.leaseToken, "success")
    assert.equal(store.listActive().length, 0)
    store.close()
  })

  it("expires leases and keeps observer records separate", () => {
    const store = new CoordinatorStore()
    const client = createClientIdentity("alice", "alice", "2.0.0")
    const task = store.beginTask({ clientId: client.clientId, workspace: "/srv/app", kind: "write", summary: "edit", ttlMs: 30_000 }, identity, 1000)
    store.cleanupExpired(31_000)
    assert.equal(store.listActive(undefined, 31_000).length, 0)
    store.submitObservations([], [observedProcess()], 1000)
    assert.equal(store.listObserved("/srv/app", 1000).length, 1)
    assert.equal(store.listObserved("/srv/application", 1000).length, 0)
    assert.equal(store.listActive(undefined, 1000).some((entry) => entry.taskId === task.taskId), false)
    store.close()
  })

  it("commits only complete batches and never counts incomplete or duplicate batches as absence", () => {
    const store = new CoordinatorStore()
    const first = observedProcess({ observationId: "10:100", pid: 10 })
    const second = observedProcess({ observationId: "20:200", pid: 20, cwd: "/srv/app/api" })
    store.submitObservations([], [first], 1000)
    assert.equal(store.listObserved(undefined, 1000).length, 1)

    const partial = store.submitObservationBatch({ scanId: "scan-a", sequence: 0, final: false, sessions: [], processes: [second] }, 2000)
    assert.deepEqual(partial, { accepted: true, committed: false, duplicate: false })
    assert.deepEqual(store.listObserved(undefined, 2000).map((entry) => entry.pid), [10])
    assert.equal(store.getObserverStatus(2000).lastCompleteScanAt, 1000)

    const duplicate = store.submitObservationBatch({ scanId: "scan-a", sequence: 0, final: false, sessions: [], processes: [second] }, 2100)
    assert.deepEqual(duplicate, { accepted: true, committed: false, duplicate: true })
    assert.equal(store.listObserved(undefined, 2100).length, 1)

    const complete = store.submitObservationBatch({ scanId: "scan-b", sequence: 0, final: true, sessions: [], processes: [] }, 3000)
    assert.deepEqual(complete, { accepted: true, committed: true, duplicate: false })
    // First complete scan that omits the old process only increments absence; it is still active.
    assert.equal(store.listObserved(undefined, 3000).length, 1)

    const secondComplete = store.submitObservationBatch({ scanId: "scan-c", sequence: 0, final: true, sessions: [], processes: [] }, 4000)
    assert.equal(secondComplete.committed, true)
    assert.equal(store.listObserved(undefined, 4000).length, 0)

    const duplicateAfterCommit = store.submitObservationBatch({ scanId: "scan-c", sequence: 0, final: true, sessions: [], processes: [] }, 4001)
    assert.deepEqual(duplicateAfterCommit, { accepted: true, committed: false, duplicate: true })
    assert.equal(store.listObserved(undefined, 4001).length, 0)
    store.close()
  })

  it("assembles out-of-order batches and waits for missing parts without changing the previous snapshot", () => {
    const store = new CoordinatorStore()
    const first = observedProcess({ observationId: "10:100", pid: 10, firstSeenAt: 1000, lastSeenAt: 1000 })
    const third = observedProcess({ observationId: "30:300", pid: 30, cwd: "/srv/app/web", firstSeenAt: 1000, lastSeenAt: 1000 })
    store.submitObservations([], [first], 1000)

    store.submitObservationBatch({ scanId: "scan-gap", sequence: 2, final: true, sessions: [], processes: [third] }, 2000)
    assert.equal(store.getObserverStatus(2000).lastCompleteScanAt, 1000)
    assert.deepEqual(store.listObserved(undefined, 2000).map((entry) => entry.pid), [10])

    store.submitObservationBatch({ scanId: "scan-gap", sequence: 0, final: false, sessions: [], processes: [first] }, 2001)
    assert.equal(store.getObserverStatus(2001).lastCompleteScanAt, 1000)
    assert.deepEqual(store.listObserved(undefined, 2001).map((entry) => entry.pid), [10])

    const completed = store.submitObservationBatch({ scanId: "scan-gap", sequence: 1, final: false, sessions: [], processes: [] }, 2002)
    assert.deepEqual(completed, { accepted: true, committed: true, duplicate: false })
    assert.equal(store.getObserverStatus(2002).lastCompleteScanAt, 2002)
    const active = store.listObserved(undefined, 2002)
    assert.deepEqual(active.map((entry) => entry.pid).sort((a, b) => (a ?? 0) - (b ?? 0)), [10, 30])
    assert.equal(active.find((entry) => entry.pid === 10)?.firstSeenAt, 1000)
    store.close()
  })

  it("bounds staged scans and reclaims timed-out partial batches", () => {
    const store = new CoordinatorStore()
    for (let index = 0; index < MAX_PENDING_OBSERVATION_SCANS + 3; index++) {
      store.submitObservationBatch({ scanId: `partial-${index}`, sequence: 0, final: false, sessions: [], processes: [observedProcess()] }, 1000)
    }
    assert.equal(store.getObservationStagingStats().scans, MAX_PENDING_OBSERVATION_SCANS)
    store.cleanupObservationBatches(1000 + OBSERVATION_BATCH_TTL_MS + 1)
    assert.deepEqual(store.getObservationStagingStats(), { scans: 0, batches: 0, bytes: 0, completedScans: 0 })
    store.close()
  })

  it("uses process start time for stable identity and keeps reused PIDs distinct", () => {
    const store = new CoordinatorStore()
    const original = observedProcess({ observationId: "42:100", pid: 42, firstSeenAt: 1000, lastSeenAt: 1000 })
    store.submitObservations([], [original], 1000)
    store.submitObservations([], [observedProcess({ observationId: "42:100", pid: 42, firstSeenAt: 2000, lastSeenAt: 2000 })], 2000)
    const single = store.listObserved(undefined, 2000)
    assert.equal(single.length, 1)
    assert.equal(single[0].firstSeenAt, 1000)

    const reusedPid = observedProcess({ observationId: "42:500", pid: 42, command: "git status", riskKind: "write", firstSeenAt: 3000, lastSeenAt: 3000 })
    store.submitObservations([], [reusedPid], 3000)
    const both = store.listObserved(undefined, 3000)
    assert.equal(both.length, 2)
    assert.equal(both.find((entry) => entry.command === "git status")?.firstSeenAt, 3000)
    assert.equal(both.find((entry) => entry.command === "npm run build")?.firstSeenAt, 1000)
    store.submitObservations([], [reusedPid], 4000)
    const remaining = store.listObserved(undefined, 4000)
    assert.equal(remaining.length, 1)
    assert.equal(remaining[0].command, "git status")
    assert.equal(remaining[0].firstSeenAt, 3000)
    store.close()
  })

  it("marks the observer stale after its last complete scan TTL and purges old active snapshots", () => {
    const store = new CoordinatorStore()
    const oldProcess = observedProcess({ observationId: "10:100", pid: 10 })
    store.submitObservations([], [oldProcess], 1000)
    assert.equal(store.getObserverStatus(1000).stale, false)
    const staleAt = 1000 + OBSERVER_STALE_TTL_MS + 1
    assert.equal(store.getObserverStatus(staleAt).stale, true)
    assert.equal(store.getObserverStatus(staleAt).lastCompleteScanAt, 1000)
    assert.equal(store.listObserved(undefined, staleAt).length, 0)

    store.cleanupExpired(staleAt)
    const fresh = observedProcess({ observationId: "50:500", pid: 50, cwd: "/srv/app" })
    store.submitObservations([], [fresh], staleAt + 1000)
    const active = store.listObserved(undefined, staleAt + 1000)
    assert.equal(active.length, 1)
    assert.equal(active[0].pid, 50)

    const dayLater = staleAt + 24 * 60 * 60 * 1000
    assert.equal(store.getObserverStatus(dayLater).stale, true)
    assert.equal(store.listObserved(undefined, dayLater).length, 0)
    store.close()
  })

  it("hard-deletes process command history after the 24 hour retention window", () => {
    const store = new CoordinatorStore()
    store.submitObservations([], [observedProcess()], 1000)
    const db = (store as any).db
    const count = (): number => Number(db.prepare("SELECT COUNT(*) AS count FROM observed_process_history").get().count)
    assert.equal(count(), 1)
    store.cleanupExpired(1000 + OBSERVED_RETENTION_MS + 1)
    assert.equal(count(), 0)
    store.close()
  })

  it("persists bounded completed-scan dedup across store restart without counting absence twice", () => {
    const dir = mkdtempSync(join(tmpdir(), "cs-"))
    const dbPath = join(dir, "state.db")
    const first = observedProcess({ observationId: "10:100", pid: 10 })
    const second = observedProcess({ observationId: "20:200", pid: 20, cwd: "/srv/app/api" })
    let store = new CoordinatorStore(dbPath)
    assert.equal(store.submitObservationBatch({ scanId: "restart-scan", sequence: 0, final: false, sessions: [], processes: [first] }, 1000).committed, false)
    assert.equal(store.submitObservationBatch({ scanId: "restart-scan", sequence: 1, final: true, sessions: [], processes: [second] }, 1001).committed, true)
    assert.equal(store.listObserved(undefined, 1001).length, 2)
    store.close()

    store = new CoordinatorStore(dbPath)
    assert.equal(store.getObservationStagingStats().completedScans, 1)
    assert.deepEqual(
      store.submitObservationBatch({ scanId: "restart-scan", sequence: 0, final: false, sessions: [], processes: [first] }, 2000),
      { accepted: true, committed: false, duplicate: true },
    )
    assert.deepEqual(
      store.submitObservationBatch({ scanId: "restart-scan", sequence: 1, final: true, sessions: [], processes: [second] }, 2001),
      { accepted: true, committed: false, duplicate: true },
    )
    assert.equal(store.listObserved(undefined, 2001).length, 2)
    const db = (store as any).db
    const absentRows = db.prepare("SELECT absent_scans FROM observed_processes ORDER BY observation_id").all() as Array<Record<string, unknown>>
    assert.deepEqual(absentRows.map((row) => Number(row.absent_scans)), [0, 0])
    assert.equal(Number(db.prepare("SELECT COUNT(*) AS count FROM observed_process_history").get().count), 2)

    // Legacy complete frames have no scanId and keep their previous replay behavior.
    store.submitObservations([], [first], 3000)
    store.submitObservations([], [first], 3001)
    assert.equal(Number(db.prepare("SELECT COUNT(*) AS count FROM observed_process_history").get().count), 4)

    // The persisted dedup ring is bounded by TTL; a replay after expiry is accepted.
    const expiredAt = 1001 + COMPLETED_OBSERVATION_SCAN_TTL_MS + 1
    const expiredReplay = store.submitObservationBatch({ scanId: "restart-scan", sequence: 0, final: true, sessions: [], processes: [first] }, expiredAt)
    assert.equal(expiredReplay.committed, true)
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it("bounds the persisted completed-scan dedup cache", () => {
    const store = new CoordinatorStore()
    const total = MAX_COMPLETED_OBSERVATION_SCANS + 4
    for (let index = 0; index < total; index++) {
      const result = store.submitObservationBatch({ scanId: `dedup-${index}`, sequence: 0, final: true, sessions: [], processes: [] }, 1000 + index)
      assert.equal(result.committed, true)
    }
    assert.equal(store.getObservationStagingStats().completedScans, MAX_COMPLETED_OBSERVATION_SCANS)
    assert.equal(store.submitObservationBatch({ scanId: `dedup-${total - 1}`, sequence: 0, final: true, sessions: [], processes: [] }, 2000).duplicate, true)
    assert.equal(store.submitObservationBatch({ scanId: "dedup-0", sequence: 0, final: true, sessions: [], processes: [] }, 2001).committed, true)
    store.cleanupObservationBatches(3001 + COMPLETED_OBSERVATION_SCAN_TTL_MS)
    assert.equal(store.getObservationStagingStats().completedScans, 0)
    store.close()
  })

  it("rejects incoherent final and contradictory duplicate batches before mutating staged or committed state", () => {
    const store = new CoordinatorStore()
    const base = observedProcess({ observationId: "10:100", pid: 10 })
    const other = observedProcess({ observationId: "20:200", pid: 20, cwd: "/srv/app/api" })
    store.submitObservations([], [base], 1000)

    assert.equal(store.submitObservationBatch({ scanId: "coherent", sequence: 2, final: false, sessions: [], processes: [other] }, 1100).committed, false)
    assert.throws(
      () => store.submitObservationBatch({ scanId: "coherent", sequence: 0, final: true, sessions: [], processes: [base] }, 1101),
      /final observation batch precedes staged sequence/,
    )
    assert.equal(store.getObservationStagingStats().scans, 1)
    assert.equal(store.getObservationStagingStats().batches, 1)
    assert.throws(
      () => store.submitObservationBatch({ scanId: "coherent", sequence: 2, final: true, sessions: [], processes: [other] }, 1102),
      /contradictory duplicate observation batch/,
    )
    assert.equal(store.getObservationStagingStats().batches, 1)
    assert.equal(store.getObserverStatus(1102).lastCompleteScanAt, 1000)
    assert.equal(store.submitObservationBatch({ scanId: "coherent", sequence: 3, final: true, sessions: [], processes: [] }, 1103).committed, false)
    assert.equal(store.submitObservationBatch({ scanId: "coherent", sequence: 0, final: false, sessions: [], processes: [base] }, 1104).committed, false)
    assert.equal(store.submitObservationBatch({ scanId: "coherent", sequence: 1, final: false, sessions: [], processes: [] }, 1105).committed, true)
    assert.equal(store.getObserverStatus(1105).lastCompleteScanAt, 1105)

    // A final-first scan whose final frame is contradicted by a non-final retry
    // must stay pending and commit only when all lower sequences arrive.
    assert.equal(store.submitObservationBatch({ scanId: "final-first", sequence: 2, final: true, sessions: [], processes: [base] }, 2000).committed, false)
    assert.throws(
      () => store.submitObservationBatch({ scanId: "final-first", sequence: 2, final: false, sessions: [], processes: [base] }, 2001),
      /contradictory duplicate observation batch/,
    )
    assert.equal(store.getObserverStatus(2001).lastCompleteScanAt, 1105)
    assert.equal(store.submitObservationBatch({ scanId: "final-first", sequence: 0, final: false, sessions: [], processes: [] }, 2002).committed, false)
    assert.equal(store.submitObservationBatch({ scanId: "final-first", sequence: 1, final: false, sessions: [], processes: [] }, 2003).committed, true)
    assert.equal(store.getObserverStatus(2003).lastCompleteScanAt, 2003)
    assert.throws(
      () => store.submitObservationBatch({ scanId: "bad-final", sequence: 0, final: "yes" as any, sessions: [], processes: [] }, 2004),
      /incomplete observation batch metadata/,
    )
    store.close()
  })
})
