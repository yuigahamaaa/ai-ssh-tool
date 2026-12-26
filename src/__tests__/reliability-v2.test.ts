import assert from "node:assert/strict"
import { execFile, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { SSHDaemon } from "../daemon.js"
import { DaemonClient } from "../daemon-client.js"
import { EventEmitter } from "node:events"
import { EventLog } from "../scheduler/event-log.js"
import { OutputStore } from "../scheduler/output-store.js"
import { PersistenceStore, TaskCommitUncertainError } from "../scheduler/persistence-store.js"
import { SchedulerService } from "../scheduler/scheduler-service.js"
import type { ScheduleRequest, ScheduledTask, TaskRunner } from "../scheduler/types.js"

const runFile = promisify(execFile)

function request(id: string, changes: Partial<ScheduleRequest> = {}): ScheduleRequest {
  return {
    id,
    agent: { id: "agent", clientType: "cli" },
    host: { id: "host", profileKey: "profile", targetHost: "fixture", targetUser: "u", displayName: "fixture" },
    sessionId: "fixture",
    command: "echo fixture",
    cost: "medium",
    ...changes,
  }
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "sv2-"))
  const store = new PersistenceStore(dir)
  const starts: string[] = []
  let finish: ((result: { code: number; stdout: string; stderr: string }) => void) | undefined
  const runner: TaskRunner = {
    start: task => {
      starts.push(task.id)
      return new Promise(resolve => { finish = resolve })
    },
    startBackground: () => {},
    cancel: () => true,
  }
  const open = (taskRunner = runner) => new SchedulerService({
    persistence: store,
    runner: taskRunner,
    outputStore: new OutputStore(join(dir, "out")),
    eventLog: new EventLog(join(dir, "log")),
    maxTotalRunning: 1,
  })
  return { dir, store, starts, open, finish: () => finish?.({ code: 0, stdout: "done", stderr: "" }) }
}

test("real symlinked CLI and daemon help work, importing both leaves socket untouched", {
  skip: process.platform === "win32",
}, () => {
  const { dir } = fixture()
  try {
    const modules = ["../cli/ssh-exec.js", "../daemon.js"].map(name => new URL(name, import.meta.url))
    for (const [index, module] of modules.entries()) {
      const bin = join(dir, `bin-${index}`)
      symlinkSync(fileURLToPath(module), bin)
      const result = spawnSync(process.execPath, [bin, "--help"], { encoding: "utf8", timeout: 5000 })
      assert.equal(result.status, 0, result.stderr)
      assert.match(result.stdout, /Usage:|用法:/)
    }
    const result = spawnSync(process.execPath, [
      "--input-type=module", "-e",
      `await import(${JSON.stringify(modules[0].href)}); await import(${JSON.stringify(modules[1].href)});`,
    ], { encoding: "utf8", timeout: 5000, env: { ...process.env, SSH_TOOL_SOCKET_DIR: join(dir, "ipc") } })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stdout, "")
    assert.equal(existsSync(join(dir, "ipc")), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("same-process ownership is exclusive and a silent IPC peer keeps its socket", {
  skip: process.platform === "win32",
}, async () => {
  const { dir, open } = fixture()
  const pipePath = join(dir, "d.sock")
  const scheduler = open()
  const first = new SSHDaemon({ pipePath, scheduler })
  const second = new SSHDaemon({ pipePath })
  const silent = createServer(socket => { socket.on("error", () => {}); socket.resume() })
  try {
    await new Promise<void>(resolve => silent.listen(pipePath, resolve))
    const inode = statSync(pipePath).ino
    await assert.rejects(second.start(), /already running/)
    assert.equal(statSync(pipePath).ino, inode)
    assert.ok(silent.listening)
    await new Promise<void>(resolve => silent.close(() => resolve()))
    const results = await Promise.allSettled([first.start(), second.start()])
    assert.equal(results.filter(x => x.status === "fulfilled").length, 1)
    const otherPipe = join(dir, "other.sock")
    const sameData = new SSHDaemon({ pipePath: otherPipe })
    try {
      await assert.rejects(sameData.start(), /scheduler data directory is owned/)
      assert.equal(existsSync(otherPipe + ".lock"), false)
    } finally {
      await sameData.stop()
    }
    const daemonBin = fileURLToPath(new URL("../daemon.js", import.meta.url))
    const otherData = join(dir, "independent-data")
    const ownerInode = statSync(pipePath).ino
    const pidPath = pipePath + ".pid"
    const ownerPid = readFileSync(pidPath, "utf8")
    await assert.rejects(runFile(process.execPath, [daemonBin, "--pipe", pipePath], {
      timeout: 4000,
      env: { ...process.env, SSH_TOOL_DATA_DIR: otherData, SSH_TOOL_CACHE_DIR: join(dir, "independent-cache") },
    }), (err: any) => {
      assert.equal(err.code, 1)
      assert.match(err.stderr, /already running/)
      return true
    })
    assert.equal(statSync(pipePath).ino, ownerInode)
    assert.equal(readFileSync(pidPath, "utf8"), ownerPid)
    const client = new DaemonClient(pipePath)
    try {
      assert.equal((await client.ping()).ok, true)
    } finally {
      client.disconnect()
    }
  } finally {
    silent.close()
    await first.stop()
    await second.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("queue admission and cancellation are fenced and restart lookup is read-only", async () => {
  const { dir, store, starts, open, finish } = fixture()
  const scheduler = open()
  let fresh: SchedulerService | undefined
  const save = store.saveTaskSync.bind(store)
  const faults = new Set<string>()
  store.saveTaskSync = (task: ScheduledTask) => {
    if (faults.has(`${task.id}:${task.status}`)) throw new Error("disk fixture unavailable")
    save(task)
    if (task.id === "uncertain-queue") throw new TaskCommitUncertainError(new Error("directory fsync failure"))
  }
  try {
    scheduler.schedule(request("first"))
    faults.add("no-queue:queued")
    assert.equal(scheduler.schedule(request("no-queue")).action, "rejected")
    assert.equal(scheduler.schedule(request("no-queue")).action, "rejected")
    assert.equal(store.loadTask("no-queue"), null)
    const uncertain = scheduler.schedule(request("uncertain-queue"))
    assert.equal(uncertain.action, "rejected")
    assert.equal(uncertain.status, "unknown")
    assert.equal(uncertain.taskId, "uncertain-queue")
    assert.equal(scheduler.schedule(request("uncertain-queue")).status, "unknown")

    for (const id of ["cancel", "dequeue", "retained"]) {
      assert.equal(scheduler.schedule(request(id)).action, "queued")
      assert.equal(store.loadTask(id)?.durableQueue, true)
      assert.match(store.loadTask(id)?.requestIdentity ?? "", /^[0-9a-f]{64}$/)
    }
    faults.add("cancel:cancelled")
    assert.equal(scheduler.cancelTask("cancel"), false, "cannot confirm cancellation without committing it")
    assert.match((await scheduler.waitTask("cancel")).persistenceError ?? "", /disk fixture/)
    assert.equal(scheduler.dequeueTask("dequeue"), true)
    assert.equal(store.loadTask("dequeue")?.status, "cancelled")

    finish()
    assert.equal((await scheduler.waitTask("first")).status, "completed")
    assert.deepEqual(starts, ["first", "retained"])
    assert.equal(store.loadTask("first")?.status, "completed")
    assert.equal(store.loadTask("retained")?.status, "running")
    faults.add("retained:completed")
    finish()
    assert.match((await scheduler.waitTask("retained")).persistenceError ?? "", /disk fixture/)
    assert.equal(store.loadTask("retained")?.status, "running")

    fresh = open()
    assert.equal((await fresh.waitTask("first")).status, "completed")
    assert.equal((await fresh.waitTask("retained")).status, "stale")
    assert.equal((await fresh.waitTask("dequeue")).status, "cancelled")
    assert.equal(fresh.schedule(request("retained")).deduplicated, true)
    assert.equal(fresh.schedule(request("uncertain-queue")).action, "queued")
    assert.equal(fresh.schedule(request("retained", { background: true })).action, "rejected")
    assert.equal(fresh.schedule(request("retained", { cwd: "/another" })).action, "rejected")
    assert.equal(fresh.schedule(request("retained", { sessionId: "another" })).action, "rejected")
    assert.deepEqual(starts, ["first", "retained"])
  } finally {
    fresh?.dispose()
    scheduler.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("client submit and wait use separate requests and never replay ambiguous sends", async () => {
  const client = new DaemonClient()
  const calls: string[] = []
  const parameters: unknown[] = []
  const req: Record<string, unknown> = { id: "fixture", timeoutMs: 100 }
  let mode: "split" | "old" | "rejected" | "disconnected" = "split"
  client.send = async r => {
    calls.push(r.action)
    parameters.push("params" in r ? r.params : undefined)
    if (r.action === "submitSchedule" && (mode === "old" || mode === "rejected")) {
      return { id: r.id, ok: false, error: mode === "old" ? "Unknown action: submitSchedule" : "rejected" }
    }
    if (r.action === "waitTask" && mode === "disconnected") throw new Error("socket closed")
    const result = r.action === "submitSchedule"
      ? { action: "run_now", taskId: req.id }
      : { status: "completed", result: { code: 0 } }
    return { id: r.id, ok: true, data: result }
  }
  assert.equal((await client.submitSchedule(req)).ok, true)
  assert.deepEqual(calls.splice(0), ["submitSchedule"])
  assert.equal((await client.schedule(req)).ok, true)
  assert.deepEqual(calls.splice(0), ["submitSchedule", "waitTask"])
  assert.deepEqual(parameters[2], { taskId: "fixture", timeoutMs: 100, scheduleResult: true })
  mode = "old"
  assert.equal((await client.schedule(req)).ok, true)
  assert.deepEqual(calls.splice(0), ["submitSchedule", "schedule"])
  assert.equal((await client.submitSchedule(req)).ok, false)
  assert.deepEqual(calls.splice(0), ["submitSchedule"])
  mode = "rejected"
  assert.equal((await client.schedule(req)).ok, false)
  assert.deepEqual(calls.splice(0), ["submitSchedule"])
  mode = "disconnected"
  await assert.rejects(client.schedule(req), { taskId: "fixture", code: "IPC_UNKNOWN" })
  assert.deepEqual(calls, ["submitSchedule", "waitTask"])
})

test("both CLI dispatch paths submit without waiting and preserve synchronous exit codes", {
  skip: process.platform === "win32",
}, async () => {
  const { dir, open } = fixture()
  const pipeDir = join(dir, "ipc")
  const captured: any[] = []
  const scheduler = open({
    start: task => {
      if (task.command === "echo pending") return new Promise(() => {})
      return Promise.resolve({ code: 7, stdout: "fixture output\n", stderr: "" })
    },
    startBackground: () => {},
    cancel: () => true,
  })
  const daemon = new SSHDaemon({ pipePath: join(pipeDir, "daemon.sock"), scheduler })
  ;(daemon as any).handleConnectJson = async (req: any) => {
    captured.push(JSON.parse(req.params.configJson))
    return { id: req.id, ok: true, data: { sessionId: "fixture", configHash: "config" } }
  }
  const cli = fileURLToPath(new URL("../cli/ssh-exec.js", import.meta.url))
  const profile = JSON.stringify({ chain: [
    { host: "jump", port: 22, auth: { username: "jump" }, strictHostKeyChecking: "no", knownHostsPath: "/jump" },
    { host: "target", port: 22, auth: { username: "target" }, strictHostKeyChecking: "accept-new", knownHostsPath: "/target" },
  ] })
  const opts = { env: { ...process.env, SSH_TOOL_SOCKET_DIR: pipeDir }, timeout: 4000 }
  try {
    await daemon.start()
    for (const prefix of [[], ["daemon", "exec"]]) {
      const args = [cli, ...prefix, "--profile-json", profile]
      await assert.rejects(runFile(process.execPath, [...args, "--command", "echo fail"], opts), (err: any) => {
        assert.equal(err.code, 7)
        assert.equal(err.stdout, "fixture output\n")
        return true
      })
      await assert.rejects(runFile(process.execPath, [
        ...args, "--command", "echo pending", "--timeout", "50",
      ], opts), (err: any) => {
        assert.equal(err.code, 1)
        const outcome = JSON.parse(err.stdout)
        assert.equal(outcome.status, "running")
        assert.equal(outcome.waitTimedOut, true)
        assert.equal(scheduler.cancelTask(outcome.taskId), true)
        return true
      })
      const submitted = await runFile(process.execPath, [
        ...args, "--command", "echo pending", "--submit",
      ], opts)
      const ack = JSON.parse(submitted.stdout)
      assert.equal(ack.action, "run_now")
      assert.equal(scheduler.getTask(ack.taskId)?.status, "running")
      const client = new DaemonClient(join(pipeDir, "daemon.sock"))
      try {
        const visible = await client.getTaskStatus(ack.taskId)
        assert.equal(visible.ok, true)
        assert.equal("requestIdentity" in (visible.data as object), false)
        assert.equal("durableQueue" in (visible.data as object), false)
        const waited = await client.waitTask(ack.taskId, 10)
        assert.equal(waited.ok, true)
        assert.equal("requestIdentity" in (waited.data as object), false)
      } finally {
        client.disconnect()
      }
      assert.equal(scheduler.cancelTask(ack.taskId), true)
    }
    assert.equal(captured.length, 6)
    for (const config of captured) {
      assert.equal(config.gateways[0].strictHostKeyChecking, "no")
      assert.equal(config.gateways[0].knownHostsPath, "/jump")
      assert.equal(config.target.strictHostKeyChecking, "accept-new")
      assert.equal(config.target.knownHostsPath, "/target")
    }
  } finally {
    await daemon.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})


test("default foreground runner supports pre-PID cancellation and records real deadlines", async () => {
  const { dir } = fixture()
  const daemon = new SSHDaemon({ pipePath: join(dir, "timeout.sock") })
  let released = 0
  ;(daemon as any).acquireSessionActivity = () => () => { released++ }
  let onChannel: ((err: unknown, channel: EventEmitter) => void) | undefined
  ;(daemon as any).resolveTaskConnection = () => ({
    getFinalClient: () => ({
      exec: (_command: string, callback: typeof onChannel) => { onChannel = callback },
    }),
  })
  const scheduler = (daemon as any).scheduler as SchedulerService
  try {
    scheduler.schedule(request("before-pid", { timeoutMs: 3000 }))
    assert.equal(scheduler.cancelTask("before-pid"), true)
    let closed = 0
    const channel = Object.assign(new EventEmitter(), {
      stderr: new EventEmitter(),
      close() { closed++; channel.emit("close", 0) },
    })
    onChannel!(null, channel)
    assert.equal(closed, 1)
    assert.equal((await scheduler.waitTask("before-pid")).status, "cancelled")
    assert.equal(released, 1)

    scheduler.schedule(request("real-deadline", { timeoutMs: 35 }))
    onChannel!(null, channel)
    const timedOut = await scheduler.waitTask("real-deadline", 1000)
    assert.equal(timedOut.status, "timeout")
    assert.equal(timedOut.exitCode, 124)
    assert.equal(released, 2)
    assert.equal(closed, 2, "timeout closes the channel even if it reports a synchronous exit")
  } finally {
    await daemon.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("terminal output write loss survives restart without changing the exit code", {
  skip: process.platform === "win32",
}, async () => {
  const { dir, store, open } = fixture()
  const id = "lost-output"
  mkdirSync(join(dir, "out"))
  mkdirSync(join(dir, "out", `${id}.stdout`))
  const scheduler = open({
    start: async () => ({ code: 0, stdout: "lost stdout", stderr: "saved stderr" }),
    startBackground: () => {},
  })
  const pipePath = join(dir, "output.sock")
  const daemon = new SSHDaemon({ pipePath, scheduler })
  const client = new DaemonClient(pipePath)
  let fresh: SSHDaemon | undefined
  try {
    await daemon.start()
    const done = await client.schedule(request(id) as unknown as Record<string, unknown>)
    assert.equal(done.ok, true)
    const result = (done.data as any).result
    assert.equal(result.code, 0)
    assert.equal(result.stdout, "lost stdout")
    assert.equal(result.stderr, "saved stderr")
    assert.deepEqual(result.outputIncomplete, { stdout: true })
    assert.equal(result.stdoutFileTruncated, true)
    assert.equal(result.stderrFileTruncated, false)
    assert.deepEqual(store.loadTask(id)?.outputIncomplete, { stdout: true })
    const liveFull = await client.getTaskOutput(id, "full")
    assert.equal(liveFull.ok, true)
    assert.deepEqual((liveFull.data as any).outputIncomplete, { stdout: true })
    assert.equal((liveFull.data as any).stdout, "")
    assert.equal((liveFull.data as any).stderr, "saved stderr")
    client.disconnect()
    await daemon.stop()

    fresh = new SSHDaemon({ pipePath, scheduler: open() })
    await fresh.start()
    const state = await client.getTaskStatus(id)
    assert.equal(state.ok, true)
    assert.equal((state.data as any).exitCode, 0)
    assert.deepEqual((state.data as any).outputIncomplete, { stdout: true })
    const waited = await client.waitTask(id)
    assert.equal(waited.ok, true)
    assert.deepEqual((waited.data as any).outputIncomplete, { stdout: true })
    const recovered = await client.getTaskOutput(id, "full")
    assert.equal(recovered.ok, true)
    assert.equal((recovered.data as any).stdoutBytes, Buffer.byteLength("lost stdout"))
    assert.equal((recovered.data as any).stdoutFileTruncated, true)
    assert.deepEqual((recovered.data as any).outputIncomplete, { stdout: true })
  } finally {
    client.disconnect()
    await fresh?.stop()
    await daemon.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})
