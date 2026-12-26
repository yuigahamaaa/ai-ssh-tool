/**
 * Reliability design v1 regressions.
 *
 * Covers daemon ownership, host-key config mapping, durable scheduler
 * dispatch/recovery, cancellation/CLI exit semantics, wait budgets, split
 * output decoding, late channels, and rotated event-log reads.
 */

import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { EventEmitter, once } from "node:events"
import { spawn } from "node:child_process"
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  statSync,
} from "node:fs"
import { join, dirname } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { SSHDaemon, execScheduledStream, execScheduledStreamHandle } from "../daemon.js"
import { DaemonClient } from "../daemon-client.js"
import { SchedulerService } from "../scheduler/scheduler-service.js"
import { PersistenceStore, BatchedPersistenceStore } from "../scheduler/persistence-store.js"
import { OutputStore } from "../scheduler/output-store.js"
import { EventLog } from "../scheduler/event-log.js"
import type { ScheduleRequest, ScheduledTask, TaskRunner } from "../scheduler/types.js"
import { scheduleDecisionExitCode } from "../cli/ssh-exec.js"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function makeReq(overrides: Partial<ScheduleRequest> = {}): ScheduleRequest {
  return {
    agent: { id: "agent-a", name: "agent-a", clientType: "mcp" },
    host: { id: "host-1", profileKey: "pk-1", targetHost: "target.example.com", targetUser: "root", displayName: "target" },
    sessionId: "sess-1",
    command: "echo ok",
    scheduler: "auto",
    ...overrides,
  }
}

class HoldingRunner implements TaskRunner {
  started: string[] = []
  private resolvers = new Map<string, (result: { code: number; stdout: string; stderr: string; signal?: string }) => void>()

  start(task: ScheduledTask): Promise<{ code: number; stdout: string; stderr: string }> {
    this.started.push(task.id)
    return new Promise((resolve) => {
      this.resolvers.set(task.id, resolve)
    })
  }

  startBackground(): void {}

  cancel(): boolean {
    return true
  }

  finish(taskId: string, code = 0): void {
    const resolve = this.resolvers.get(taskId)
    if (resolve) {
      this.resolvers.delete(taskId)
      resolve({ code, stdout: "", stderr: "" })
    }
  }
}

function makeTempRoot(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

describe("daemon startup ownership (v1)", () => {
  it("two processes racing for one socket leave one owner and stale recovery works", async () => {
    // Keep the socket path short for platforms with a ~104-byte sun_path limit
    // while staying under the isolated TMPDIR.
    const root = makeTempRoot("r-")
    const pipePath = join(root, "s", "d.sock")
    const env = {
      ...process.env,
      HOME: join(root, "home"),
      TMPDIR: join(root, "tmp"),
      SSH_TOOL_DATA_DIR: join(root, "data"),
      SSH_TOOL_CACHE_DIR: join(root, "cache"),
      SSH_TOOL_SOCKET_DIR: join(root, "socket"),
      SSH_TOOL_LOG_DIR: join(root, "logs"),
      SSH_TOOL_ENABLE_COORDINATOR: "0",
    }
    mkdirSync(env.HOME, { recursive: true })
    mkdirSync(env.TMPDIR, { recursive: true })
    const daemonScript = fileURLToPath(new URL("../daemon.js", import.meta.url))
    const launch = () => {
      const child = spawn(process.execPath, [daemonScript, "--pipe", pipePath, "--idle-timeout", "60"], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      })
      const info = { child, stdout: "", stderr: "", exit: null as number | null }
      child.stdout.on("data", (chunk) => { info.stdout += chunk.toString() })
      child.stderr.on("data", (chunk) => { info.stderr += chunk.toString() })
      child.on("exit", (code) => { info.exit = code })
      return info
    }
    const stopChild = async (child: ReturnType<typeof launch>["child"]) => {
      if (child.exitCode !== null || child.signalCode !== null) return
      const exited = once(child, "exit")
      child.kill("SIGTERM")
      const timer = setTimeout(() => { try { child.kill("SIGKILL") } catch {} }, 2000)
      await exited
      clearTimeout(timer)
    }

    const a = launch()
    const b = launch()
    try {
      const deadline = Date.now() + 8000
      while (Date.now() < deadline) {
        if (a.stdout.includes("[daemon] listening") || b.stdout.includes("[daemon] listening")) break
        if (a.exit !== null && b.exit !== null) break
        await sleep(20)
      }
      const winners = [a, b].filter((x) => x.stdout.includes("[daemon] listening"))
      assert.equal(winners.length, 1, `exactly one daemon should listen\nA=${a.stdout}|${a.stderr}\nB=${b.stdout}|${b.stderr}`)
      const winner = winners[0]
      const loser = winner === a ? b : a
      const loserDeadline = Date.now() + 5000
      while (Date.now() < loserDeadline && loser.exit === null) await sleep(20)
      assert.ok(loser.exit !== null && loser.exit !== 0, `loser must exit non-zero, got ${loser.exit}: ${loser.stderr}`)
      assert.equal(statSync(dirname(pipePath)).mode & 0o777, 0o700, "socket parent must be private")
      assert.equal(Number(readFileSync(`${pipePath}.pid`, "utf-8").trim()), winner.child.pid)
      const originalIno = statSync(pipePath).ino

      const existingClient = new DaemonClient(pipePath)
      await existingClient.connect()
      const before = await existingClient.ping()
      assert.equal(before.ok, true)
      assert.ok(typeof (before.data as any).instanceId === "string")

      // A third competitor must not disturb the live owner or its socket.
      const c = launch()
      const cDeadline = Date.now() + 5000
      while (Date.now() < cDeadline && c.exit === null) await sleep(20)
      assert.ok(c.exit !== null && c.exit !== 0, "second competitor must exit non-zero")
      assert.equal(statSync(pipePath).ino, originalIno, "socket inode must not change")
      assert.equal(Number(readFileSync(`${pipePath}.pid`, "utf-8").trim()), winner.child.pid)
      const after = await existingClient.ping()
      assert.equal(after.ok, true, "existing connection must remain pingable")
      existingClient.disconnect()

      // Simulate a crashed owner: lock/pid/socket remain on disk.
      const winnerExit = once(winner.child, "exit")
      winner.child.kill("SIGKILL")
      await winnerExit
      assert.equal(existsSync(pipePath), true)
      assert.equal(existsSync(`${pipePath}.pid`), true)
      assert.equal(existsSync(`${pipePath}.lock`), true)

      // New daemon reclaims stale lock even though a live PID file points at
      // a dead process, removes the stale socket, and serves pings.
      const replacement = launch()
      try {
        const rDeadline = Date.now() + 8000
        while (Date.now() < rDeadline && !replacement.stdout.includes("[daemon] listening") && replacement.exit === null) {
          await sleep(20)
        }
        assert.ok(replacement.stdout.includes("[daemon] listening"), `replacement failed: ${replacement.stdout}|${replacement.stderr}`)
        const client = new DaemonClient(pipePath)
        await client.connect()
        const ping = await client.ping()
        assert.equal(ping.ok, true)
        client.disconnect()
      } finally {
        await stopChild(replacement.child)
      }
      assert.equal(existsSync(pipePath), false, "clean stop removes socket")
      assert.equal(existsSync(`${pipePath}.pid`), false, "clean stop removes pid")
      assert.equal(existsSync(`${pipePath}.lock`), false, "clean stop removes lock")
    } finally {
      await stopChild(a.child)
      await stopChild(b.child)
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("daemon connect config mapping (v1)", () => {
  it("forwards strictHostKeyChecking and knownHostsPath for JSON and file entries", async () => {
    const root = makeTempRoot("ssh-config-map-")
    const daemon = new SSHDaemon({ pipePath: join(root, "daemon.sock") })
    const captured: any[] = []
    ;(daemon as any).gateway.connectSimple = async (opts: any) => {
      captured.push(opts)
      return { id: `sess-${captured.length}`, status: "connected" }
    }
    try {
      const jsonConfig = {
        gateways: [{
          host: "jump-json.example",
          port: 2222,
          username: "jump-user",
          password: "jp",
          privateKey: "jk",
          strictHostKeyChecking: "no",
          knownHostsPath: "/known/json-jump",
        }],
        target: {
          host: "json.example",
          port: 22,
          username: "deploy",
          password: "p",
          privateKey: "k",
          strictHostKeyChecking: "accept-new",
          knownHostsPath: "/known/json-target",
        },
      }
      const jsonResp = await (daemon as any).handleConnectJson({
        id: "c-json",
        action: "connectJson",
        params: { configJson: JSON.stringify(jsonConfig) },
      })
      assert.equal(jsonResp.ok, true)

      const fileConfig = {
        gateways: [{
          host: "jump-file.example",
          port: 2200,
          username: "jump-file",
          password: "fp",
          privateKey: "fk",
          strictHostKeyChecking: "no",
          knownHostsPath: "/known/file-jump",
        }],
        target: {
          host: "file.example",
          port: 2222,
          username: "file-user",
          password: "fp2",
          privateKey: "fk2",
          strictHostKeyChecking: "accept-new",
          knownHostsPath: "/known/file-target",
        },
      }
      const configPath = join(root, "config.json")
      writeFileSync(configPath, JSON.stringify(fileConfig))
      const fileResp = await (daemon as any).handleConnect({
        id: "c-file",
        action: "connect",
        params: { configPath },
      })
      assert.equal(fileResp.ok, true)
      assert.equal(captured.length, 2)

      assert.deepEqual(captured[0], {
        host: "json.example",
        port: 22,
        username: "deploy",
        password: "p",
        privateKey: "k",
        strictHostKeyChecking: "accept-new",
        knownHostsPath: "/known/json-target",
        jumpHosts: [{
          host: "jump-json.example",
          port: 2222,
          username: "jump-user",
          password: "jp",
          privateKey: "jk",
          strictHostKeyChecking: "no",
          knownHostsPath: "/known/json-jump",
        }],
        name: "daemon-json.example",
      })
      assert.deepEqual(captured[1], {
        host: "file.example",
        port: 2222,
        username: "file-user",
        password: "fp2",
        privateKey: "fk2",
        strictHostKeyChecking: "accept-new",
        knownHostsPath: "/known/file-target",
        jumpHosts: [{
          host: "jump-file.example",
          port: 2200,
          username: "jump-file",
          password: "fp",
          privateKey: "fk",
          strictHostKeyChecking: "no",
          knownHostsPath: "/known/file-jump",
        }],
        name: "daemon-file.example",
      })
    } finally {
      await daemon.shutdown().catch(() => {})
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("scheduler durability/recovery/dedupe (v1)", () => {
  it("persists running before the runner and restart marks it stale instead of replaying", async () => {
    const root = makeTempRoot("ssh-sched-durable-")
    const disk = new PersistenceStore(root)
    const batched = new BatchedPersistenceStore(disk, 10_000)
    const runner1 = new HoldingRunner()
    const s1 = new SchedulerService({
      persistence: batched,
      runner: runner1,
      outputStore: new OutputStore(join(root, "out1")),
      eventLog: new EventLog(join(root, "ev1")),
      maxTotalRunning: 1,
    })
    let s2: SchedulerService | undefined
    try {
      const block = s1.schedule(makeReq({ id: "t_block", command: "echo block", cost: "medium" }))
      assert.equal(block.action, "run_now")
      const queued = s1.schedule(makeReq({ id: "t_queued", command: "echo queued", cost: "medium", ifBusy: "queue" }))
      assert.equal(queued.action, "queued")
      batched.flushSync()
      assert.equal(disk.loadTask("t_queued")?.status, "queued")

      assert.equal(s1.cancelTask("t_block"), true)
      // startTask persisted running synchronously even though the batch timer
      // is still far in the future.
      assert.equal(disk.loadTask("t_queued")?.status, "running")
      assert.deepEqual(runner1.started, ["t_block", "t_queued"])

      const runner2 = new HoldingRunner()
      s2 = new SchedulerService({
        persistence: new PersistenceStore(root),
        runner: runner2,
        outputStore: new OutputStore(join(root, "out2")),
        eventLog: new EventLog(join(root, "ev2")),
        maxTotalRunning: 1,
      })
      assert.equal(s2.getTask("t_queued")?.status, "stale")
      const next = s2.schedule(makeReq({ id: "t_next", command: "echo next", cost: "tiny" }))
      assert.equal(next.action, "run_now")
      assert.deepEqual(runner2.started, ["t_next"])
    } finally {
      s1.dispose()
      s2?.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("forbids dispatch on persistence failure, releases locks/wakes waiters, and leaves no resumable queued snapshot", async () => {
    const root = makeTempRoot("ssh-sched-fail-")
    const disk = new PersistenceStore(root)
    const batched = new BatchedPersistenceStore(disk, 10_000)
    const originalSaveTaskSync = batched.saveTaskSync.bind(batched)
    let failId: string | null = null
    ;(batched as any).saveTaskSync = (task: ScheduledTask) => {
      if (task.id === failId) throw new Error("disk full")
      return originalSaveTaskSync(task)
    }
    const runner = new HoldingRunner()
    const s1 = new SchedulerService({
      persistence: batched,
      runner,
      outputStore: new OutputStore(join(root, "out1")),
      eventLog: new EventLog(join(root, "ev1")),
      maxQueueSize: 10,
      maxTotalRunning: 1,
    })
    let s2: SchedulerService | undefined
    try {
      const block = s1.schedule(makeReq({
        id: "t_block", command: "kubectl apply -f deploy.yaml", intent: "deploy", cost: "exclusive", force: true,
      }))
      assert.equal(block.action, "run_now")
      const doomed = s1.schedule(makeReq({
        id: "t_fail", command: "kubectl apply -f deploy2.yaml", intent: "deploy", cost: "exclusive", force: true, ifBusy: "queue",
      }))
      assert.equal(doomed.action, "queued")
      const follow = s1.schedule(makeReq({
        id: "t_after", command: "echo after", cost: "tiny", ifBusy: "queue",
      }))
      assert.equal(follow.action, "queued")
      batched.flushSync()
      assert.equal(disk.loadTask("t_fail")?.status, "queued")

      failId = "t_fail"
      const doomedWait = s1.waitTask("t_fail", 2000)
      assert.equal(s1.cancelTask("t_block"), true)
      const waited = await doomedWait
      assert.equal(waited.status, "failed")
      assert.notEqual(waited.exitCode, 0)
      assert.match(waited.decisionReason ?? "", /persist/i)
      assert.ok(!runner.started.includes("t_fail"), "runner must never start when running state cannot be persisted")
      assert.ok(runner.started.includes("t_after"), "queued work must be woken after failure/unlock")
      assert.equal(s1.queueStatus("host-1").locks?.length, 0, "failed task must release its lock")
      assert.equal(disk.loadTask("t_fail"), null, "failed dispatch must not leave a resumable queued snapshot")

      const runner2 = new HoldingRunner()
      s2 = new SchedulerService({
        persistence: new PersistenceStore(root),
        runner: runner2,
        outputStore: new OutputStore(join(root, "out2")),
        eventLog: new EventLog(join(root, "ev2")),
        maxTotalRunning: 1,
      })
      assert.equal(runner2.started.length, 0, "never-dispatched queued state must not resurrect execution")
      assert.notEqual(s2.getTask("t_fail")?.status, "running")
    } finally {
      s1.dispose()
      s2?.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("deduplicates same task id and getTask only falls back to unexpired safe terminal snapshots", async () => {
    const root = makeTempRoot("ssh-sched-dedupe-")
    const store = new PersistenceStore(root)
    const runner = new HoldingRunner()
    const scheduler = new SchedulerService({
      persistence: store,
      runner,
      outputStore: new OutputStore(join(root, "out")),
      eventLog: new EventLog(join(root, "ev")),
    })
    try {
      const req = makeReq({ id: "stable-1", command: "echo once", cost: "tiny" })
      const first = scheduler.schedule(req)
      assert.equal(first.action, "run_now")
      const second = scheduler.schedule({ ...req })
      assert.equal(second.deduplicated, true)
      assert.equal(second.taskId, "stable-1")
      assert.deepEqual(runner.started, ["stable-1"])
      const conflicting = scheduler.schedule({ ...req, command: "echo other" })
      assert.equal(conflicting.action, "rejected")
      assert.deepEqual(runner.started, ["stable-1"])

      // Persisted terminal snapshot is queryable after a fresh scheduler.
      const completedAt = Date.now() - 1000
      store.saveTask({
        ...(scheduler.getTask("stable-1") as ScheduledTask),
        id: "done-disk",
        status: "completed",
        exitCode: 0,
        finishedAt: completedAt,
        updatedAt: completedAt,
      })
      const expiredAt = Date.now() - 2 * 60 * 60 * 1000
      store.saveTask({
        ...(scheduler.getTask("stable-1") as ScheduledTask),
        id: "done-expired",
        status: "completed",
        exitCode: 0,
        finishedAt: expiredAt,
        updatedAt: expiredAt,
      })
      store.saveTask({
        ...(scheduler.getTask("stable-1") as ScheduledTask),
        id: "queued-disk",
        status: "queued",
        startedAt: undefined,
        pid: null,
        updatedAt: Date.now(),
      })
      const fresh = new SchedulerService({
        persistence: store,
        runner: new HoldingRunner(),
        outputStore: new OutputStore(join(root, "out2")),
        eventLog: new EventLog(join(root, "ev2")),
      })
      try {
        assert.equal(fresh.getTask("done-disk")?.status, "completed")
        assert.equal(fresh.getTask("done-expired"), undefined)
        // Older queued snapshots lack a durable admission marker.
        assert.equal(fresh.getTask("queued-disk")?.status, "stale")
        assert.equal(store.loadTask("queued-disk")?.status, "queued")
        assert.equal(fresh.getTask("../outside"), undefined)
      } finally {
        fresh.dispose()
      }

      // A queued snapshot written after construction is not returned by the
      // getTask disk fallback as an executable task.
      const fresh2 = new SchedulerService({
        persistence: new PersistenceStore(root),
        runner: new HoldingRunner(),
        outputStore: new OutputStore(join(root, "out3")),
        eventLog: new EventLog(join(root, "ev3")),
      })
      try {
        store.saveTask({
          ...(scheduler.getTask("stable-1") as ScheduledTask),
          id: "late-queued-disk",
          status: "queued",
          startedAt: undefined,
          pid: null,
          updatedAt: Date.now(),
        })
        assert.equal(fresh2.getTask("late-queued-disk")?.status, "stale")
      } finally {
        fresh2.dispose()
      }
    } finally {
      scheduler.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("daemon schedule cancellation/cli exit (v1)", () => {
  it("reports cancelled status and non-zero exit code, and CLI treats rejected/incomplete as non-success", async () => {
    const root = makeTempRoot("ssh-sched-cancel-")
    const runner = new HoldingRunner()
    const scheduler = new SchedulerService({
      persistence: new PersistenceStore(root),
      runner,
      outputStore: new OutputStore(join(root, "out")),
      eventLog: new EventLog(join(root, "ev")),
    })
    const daemon = new SSHDaemon({ pipePath: join(root, "d.sock"), scheduler })
    try {
      const pending = (daemon as any).handleSchedule({
        id: "ipc-req",
        params: makeReq({ id: "cancel-me", command: "echo cancel", cost: "tiny" }),
      })
      assert.deepEqual(runner.started, ["cancel-me"])
      assert.equal(scheduler.cancelTask("cancel-me"), true)
      const resp = await pending
      assert.equal(resp.ok, true)
      assert.equal(resp.data.status, "cancelled")
      assert.equal(resp.data.result.status, "cancelled")
      assert.notEqual(resp.data.result.code, 0)
      assert.equal(resp.data.result.code, 130)
      assert.equal(scheduleDecisionExitCode(resp.data), 130)

      // Missing exit code on a completed task is still non-zero.
      const stubDaemon = new SSHDaemon({
        pipePath: join(root, "stub.sock"),
        scheduler: {
          schedule: () => ({ action: "run_now", taskId: "stub-task", reason: "stub" }),
          waitTask: async () => ({ id: "stub-task", status: "completed", updatedAt: Date.now(), stdoutTail: "", stderrTail: "", stdoutBytes: 0, stderrBytes: 0 }),
          getTaskOutput: () => ({ stdout: "", stderr: "", stdoutBytes: 0, stderrBytes: 0, stdoutPath: "", stderrPath: "", outputFiles: { stdout: "", stderr: "" }, truncated: false, stdoutTruncated: false, stderrTruncated: false, stdoutFileTruncated: false, stderrFileTruncated: false }),
        } as any,
      })
      const missing = await (stubDaemon as any).handleSchedule({
        id: "ipc-stub",
        params: { ...makeReq(), background: false },
      })
      assert.equal(missing.ok, true)
      assert.equal(missing.data.status, "completed")
      assert.notEqual(missing.data.result.code, 0)
      assert.notEqual(scheduleDecisionExitCode(missing.data), 0)

      for (const decision of [
        { action: "rejected", reason: "no" },
        { action: "needs_confirmation", reason: "confirm" },
        { action: "queued", taskId: "q", reason: "queued" },
        { action: "run_now", waitTimedOut: true, reason: "still running" },
      ]) {
        assert.notEqual(scheduleDecisionExitCode(decision), 0, `expected non-success for ${decision.action}`)
      }
      assert.equal(scheduleDecisionExitCode({ action: "run_now", result: { code: 0, status: "completed" } }), 0)
      assert.equal(scheduleDecisionExitCode({ action: "run_now", result: { code: 0 } }), 1)
      assert.equal(scheduleDecisionExitCode({ action: "run_now", result: { code: 7, status: "failed" } }), 7)
      assert.notEqual(scheduleDecisionExitCode({ action: "run_now", result: { code: 0, status: "cancelled" } }), 0)
    } finally {
      await daemon.shutdown().catch(() => {})
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("daemon client schedule budget (v1)", () => {
  it("uses execution timeout +5s, allocates stable id, and reports task id/instructions on IPC timeout", async () => {
    const client = new DaemonClient("/nonexistent/schedule.sock")
    const calls: any[] = []
    ;(client as any).send = async (req: any, limit: number) => {
      calls.push({ req: JSON.parse(JSON.stringify(req)), limit })
      const data = req.action === "submitSchedule"
        ? { action: "run_now", taskId: req.params.id, reason: "accepted" }
        : { status: "completed", result: { code: 0 } }
      return { id: req.id, ok: true, data }
    }
    const req: Record<string, unknown> = { timeoutMs: 180000 }
    await client.schedule(req)
    const firstId = req.id
    assert.equal(typeof firstId, "string")
    assert.match(firstId as string, /^t_/)
    assert.equal(calls[0].req.params.id, firstId)
    assert.equal(calls[0].req.params.timeoutMs, 180000)
    assert.equal(calls[0].req.action, "submitSchedule")
    assert.equal(calls[0].limit, 5000)
    assert.equal(calls[1].req.action, "waitTask")
    assert.equal(calls[1].req.params.taskId, firstId)
    assert.equal(calls[1].limit, 185000)
    await client.schedule(req)
    assert.equal(req.id, firstId, "stable id must persist across retries of the same request object")
    assert.equal(calls[2].req.params.id, firstId)

    ;(client as any).send = async () => {
      throw new Error("IPC request timed out after 185000ms: schedule")
    }
    await assert.rejects(
      () => client.schedule({ timeoutMs: 180000, id: "known-task" }),
      (err: any) => {
        assert.equal(err.taskId, "known-task")
        assert.ok(err.message.includes("known-task"))
        assert.ok(err.message.includes("185000"))
        assert.match(err.message, /ssh_exec_status|ssh_wait_task/)
        assert.match(err.message, /Do not replay/i)
        return true
      },
    )
    const noIdReq: Record<string, unknown> = { timeoutMs: 180000 }
    await assert.rejects(
      () => client.schedule(noIdReq),
      (err: any) => {
        assert.equal(err.taskId, noIdReq.id)
        assert.ok(err.message.includes(noIdReq.id as string))
        return true
      },
    )
  })
})

describe("daemon output decoding / late channels (v1)", () => {
  it("decodes split UTF-8 and split PID markers in foreground streams", async () => {
    const stream = new EventEmitter() as any
    stream.stderr = new EventEmitter()
    stream.close = () => {}
    let stdout = ""
    let stderr = ""
    let pid: number | null = null
    const resultPromise = execScheduledStream(
      { exec: (_cmd: string, cb: Function) => cb(null, stream) } as any,
      "echo fixture",
      5000,
      (out, err) => { stdout += out; stderr += err },
      (value) => { pid = value },
    )
    await new Promise((resolve) => setImmediate(resolve))
    const zh = Buffer.from("中文", "utf8")
    stream.emit("data", zh.subarray(0, 2))
    stream.emit("data", zh.subarray(2))
    stream.stderr.emit("data", Buffer.from("SSH_TOOL_"))
    stream.stderr.emit("data", Buffer.from("PID:12"))
    stream.stderr.emit("data", Buffer.from("34\n"))
    const errText = Buffer.from("错误", "utf8")
    stream.stderr.emit("data", errText.subarray(0, 2))
    stream.stderr.emit("data", errText.subarray(2))
    stream.emit("close", 0)
    const result = await resultPromise
    assert.equal(result.code, 0)
    assert.equal(pid, 1234)
    assert.equal(stdout, "中文")
    assert.equal(stderr, "错误")
    assert.ok(!stderr.includes("SSH_TOOL_PID"))
  })

  it("stop closes a late foreground channel immediately without publishing output or leaking timers", async () => {
    let execCb: ((err: any, stream: any) => void) | null = null
    let outputs = 0
    const client = { exec: (_cmd: string, cb: any) => { execCb = cb } }
    const handle = execScheduledStreamHandle(client as any, "echo late", 5000, () => { outputs++ })
    handle.stop()
    const result = await handle.promise
    assert.equal(result.code, 130)
    const late = new EventEmitter() as any
    late.stderr = new EventEmitter()
    let closes = 0
    late.close = () => { closes++ }
    execCb!(null, late)
    late.emit("data", Buffer.from("late"))
    late.emit("close", 0)
    assert.equal(closes, 1, "late channel must be closed immediately")
    assert.equal(outputs, 0, "late channel must not publish output")

    // Foreground timeout is enforced from before exec callback arrives.
    let timedOutCb: ((err: any, stream: any) => void) | null = null
    let timedOutOutputs = 0
    const started = Date.now()
    const timedOut = await execScheduledStream(
      { exec: (_cmd: string, cb: any) => { timedOutCb = cb } } as any,
      "echo never",
      40,
      () => { timedOutOutputs++ },
    )
    const elapsed = Date.now() - started
    assert.equal(timedOut.code, 124)
    assert.ok(elapsed < 1000, `timeout should respect timeoutMs, took ${elapsed}ms`)
    const lateTimeout = new EventEmitter() as any
    lateTimeout.stderr = new EventEmitter()
    let lateCloses = 0
    lateTimeout.close = () => { lateCloses++ }
    timedOutCb!(null, lateTimeout)
    lateTimeout.emit("data", Buffer.from("late-after-timeout"))
    assert.equal(lateCloses, 1)
    assert.equal(timedOutOutputs, 0)
  })

  it("background stop/timeout closes late channels and respects task timeoutMs", async () => {
    const root = makeTempRoot("ssh-bg-late-")
    let callback: ((err: any, stream: any) => void) | null = null
    const daemon = new SSHDaemon({ pipePath: join(root, "d.sock") })
    let released = 0
    ;(daemon as any).acquireSessionActivity = () => () => { released++ }
    ;(daemon as any).resolveTaskConnection = () => ({
      getFinalClient: () => ({
        exec: (_cmd: string, cb: any) => { callback = cb },
      }),
      getHostId: () => "mock",
    }) as any
    try {
      let outputs = 0
      let terminals = 0
      let terminalCode = 0
      const handle = (daemon as any).scheduler.getRunner().startBackground(
        { id: "bg-late", command: "echo fixture", timeoutMs: 5000 },
        () => { outputs++ },
        (code: number) => { terminals++; terminalCode = code },
      )
      handle.stop()
      const late = new EventEmitter() as any
      late.stderr = new EventEmitter()
      let closes = 0
      late.close = () => { closes++ }
      callback!(null, late)
      late.emit("data", Buffer.from("late"))
      late.stderr.emit("data", Buffer.from("late-err"))
      assert.equal(closes, 1)
      assert.equal(outputs, 0)
      assert.equal(terminals, 1)
      assert.equal(terminalCode, 143)
      assert.equal(released, 1)

      // Task timeoutMs is honored even when exec callback never arrives.
      let timeoutTerminal: { code: number; signal?: string; at: number } | null = null
      const started = Date.now()
      ;(daemon as any).scheduler.getRunner().startBackground(
        { id: "bg-timeout", command: "echo fixture", timeoutMs: 50 },
        () => {},
        (code: number, signal?: string) => { timeoutTerminal = { code, signal, at: Date.now() } },
      )
      const deadline = Date.now() + 1000
      while (!timeoutTerminal && Date.now() < deadline) await sleep(10)
      assert.ok(timeoutTerminal, "background timeout must fire")
      const t: { code: number; signal?: string; at: number } = timeoutTerminal!
      assert.equal(t.code, 124)
      assert.equal(released, 2)
      assert.ok(t.at - started < 500, `background timeout should respect timeoutMs, took ${t.at - started}ms`)
    } finally {
      await daemon.shutdown().catch(() => {})
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("event log rotations (v1)", () => {
  it("supplements recent events across rotated files, caches safely, and bounds scans", () => {
    const root = makeTempRoot("ssh-event-rot-")
    try {
      const log = new EventLog(root)
      for (let i = 0; i < 1000; i++) {
        log.log("task_started", { taskId: `t${i}`, hostId: i % 2 === 0 ? "host-a" : "host-b" })
        if (i % 100 === 99) log.flushSync()
      }
      const recent3 = log.getRecent(3)
      assert.equal(recent3.length, 3)
      assert.deepEqual(recent3.map((e) => e.taskId), ["t999", "t998", "t997"])
      log.log("task_started", { taskId: "t1000", hostId: "host-a" })
      const recentAcross = log.getRecent(5)
      assert.deepEqual(recentAcross.map((e) => e.taskId), ["t1000", "t999", "t998", "t997", "t996"])
      // Repeated reads use cached snapshots and stay consistent.
      assert.deepEqual(log.getRecent(5).map((e) => e.taskId), ["t1000", "t999", "t998", "t997", "t996"])
      const hostA = log.getRecent(3, "host-a")
      assert.equal(hostA.length, 3)
      assert.ok(hostA.every((e) => e.hostId === "host-a"))
      assert.deepEqual(hostA.map((e) => e.taskId), ["t1000", "t998", "t996"])
      log.log("task_started", { taskId: "t1001", hostId: "host-a" })
      assert.equal(log.getRecent(1)[0].taskId, "t1001")

      // Bounded tail scan: a file larger than the scan budget is not read in
      // full as a fallback; the newest events are still returned.
      const hugeDir = join(root, "huge")
      mkdirSync(hugeDir, { recursive: true })
      const lines: string[] = []
      const payload = "x".repeat(120)
      for (let i = 0; i < 20000; i++) {
        lines.push(JSON.stringify({ id: `e${i}`, type: "task_created", timestamp: Date.now(), data: { payload } }))
      }
      writeFileSync(join(hugeDir, `events-2025-01-01.jsonl`), lines.join("\n") + "\n")
      const huge = new EventLog(hugeDir)
      const newest = huge.getRecent(5)
      assert.equal(newest.length, 5)
      assert.deepEqual(newest.map((e) => e.id), ["e19999", "e19998", "e19997", "e19996", "e19995"])
      const capped = huge.getRecent(20000)
      assert.ok(capped.length > 0 && capped.length < 20000, `tail scan must be bounded, got ${capped.length}`)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
