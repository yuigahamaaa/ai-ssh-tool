import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { createClientIdentity, MAX_OBSERVED_COMMAND_BYTES, parseCoordinatorRequest } from "../coordinator/protocol.js"

const client = createClientIdentity("alice", "root", "2.0.0")
const task = { clientId: client.clientId, workspace: "/srv/app", kind: "write", summary: "update config", ttlMs: 60_000 }
const observedProcess = {
  observationId: "42:100",
  pid: 42,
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
}
const observedSession = {
  sessionId: "alice:pts/1",
  uid: 1000,
  username: "alice",
  tty: "pts/1",
  firstSeenAt: 1000,
  lastSeenAt: 1000,
}

describe("coordinator protocol", () => {
  it("parses health and task requests", () => {
    assert.deepEqual(parseCoordinatorRequest(JSON.stringify({ action: "health", protocolVersion: 1 })), { action: "health", protocolVersion: 1 })
    const parsed = parseCoordinatorRequest(JSON.stringify({ action: "beginTask", protocolVersion: 1, task }))
    assert.equal(parsed.action, "beginTask")
    assert.equal(parsed.task.workspace, "/srv/app")
  })

  it("rejects malformed and unknown requests", () => {
    assert.throws(() => parseCoordinatorRequest("{"), /INVALID_REQUEST/)
    assert.throws(() => parseCoordinatorRequest(JSON.stringify({ action: "nope", protocolVersion: 1 })), /INVALID_REQUEST/)
    assert.throws(() => parseCoordinatorRequest(JSON.stringify({ action: "health", protocolVersion: 2 })), /PROTOCOL_VERSION_UNSUPPORTED/)
  })

  it("rejects invalid task fields and unsafe lengths", () => {
    assert.throws(() => parseCoordinatorRequest(JSON.stringify({ action: "beginTask", protocolVersion: 1, task: { ...task, kind: "delete" } })), /invalid task kind/)
    assert.throws(() => parseCoordinatorRequest(JSON.stringify({ action: "beginTask", protocolVersion: 1, task: { ...task, ttlMs: 1 } })), /invalid ttlMs/)
    assert.throws(() => parseCoordinatorRequest(JSON.stringify({ action: "beginTask", protocolVersion: 1, task: { ...task, summary: "x".repeat(513) } })), /invalid summary/)
  })

  it("validates lease and announcement requests", () => {
    const taskId = "00000000-0000-4000-8000-000000000001"
    const finish = parseCoordinatorRequest(JSON.stringify({ action: "finishTask", protocolVersion: 1, taskId, leaseToken: "token", outcome: "success" }))
    assert.equal(finish.action, "finishTask")
    const announcement = parseCoordinatorRequest(JSON.stringify({ action: "announceTask", protocolVersion: 1, source: "ci", task }))
    assert.equal(announcement.action, "announceTask")
  })

  it("accepts legacy complete observation frames and batched observation frames", () => {
    const legacy = parseCoordinatorRequest(JSON.stringify({
      action: "submitObservation",
      protocolVersion: 1,
      sessions: [observedSession],
      processes: [observedProcess],
    }))
    assert.equal(legacy.action, "submitObservation")
    if (legacy.action === "submitObservation") {
      assert.equal(legacy.scanId, undefined)
      assert.equal(legacy.processes[0].observationId, "42:100")
    }

    const batched = parseCoordinatorRequest(JSON.stringify({
      action: "submitObservation",
      protocolVersion: 1,
      scanId: "scan-1",
      sequence: 2,
      final: true,
      sessions: [observedSession],
      processes: [observedProcess],
    }))
    assert.equal(batched.action, "submitObservation")
    if (batched.action === "submitObservation") {
      assert.equal(batched.scanId, "scan-1")
      assert.equal(batched.sequence, 2)
      assert.equal(batched.final, true)
    }
  })

  it("rejects incomplete or malformed observation batches and oversized observations", () => {
    const base = { action: "submitObservation", protocolVersion: 1, sessions: [], processes: [] }
    assert.throws(() => parseCoordinatorRequest(JSON.stringify({ ...base, scanId: "s" })), /invalid sequence|invalid final/)
    assert.throws(() => parseCoordinatorRequest(JSON.stringify({ ...base, scanId: "s", sequence: -1, final: true })), /invalid sequence/)
    assert.throws(() => parseCoordinatorRequest(JSON.stringify({ ...base, scanId: "s", sequence: 0, final: "yes" })), /invalid final/)
    assert.throws(() => parseCoordinatorRequest(JSON.stringify({ ...base, scanId: "x".repeat(129), sequence: 0, final: true })), /invalid scanId/)
    assert.throws(() => parseCoordinatorRequest(JSON.stringify({
      ...base,
      scanId: "s",
      sequence: 0,
      final: true,
      processes: [{ ...observedProcess, command: "x".repeat(MAX_OBSERVED_COMMAND_BYTES + 1) }],
    })), /invalid process command/)
    assert.throws(() => parseCoordinatorRequest(JSON.stringify({
      ...base,
      scanId: "s",
      sequence: 0,
      final: true,
      processes: [{ ...observedProcess, source: "manual" }],
    })), /invalid process source/)
    assert.throws(() => parseCoordinatorRequest(JSON.stringify({
      ...base,
      processes: new Array(2001).fill(null),
    })), /too many observed processes/)
  })
})
