import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { Client } from "ssh2"
import { runCoordinatedTransfer, resolveTransferWorkspace } from "../coordinator/transfer-coordinator.js"
import { CoordinatorClientRegistrar } from "../coordinator/coordination-gate.js"
import type { ClientIdentity } from "../coordinator/protocol.js"
import { handleMcpReadFile } from "../mcp-file-tools.js"
import { executeTrustedReadOnlyCommand } from "../mcp/readonly-exec.js"
import { handleMcpReadFile as readFileWithTrustedPath } from "../mcp-file-tools.js"
import { buildExistsCommand } from "../mcp/helpers.js"
import { buildReadFileContentCommand, buildReadFileMetadataCommand, MAX_READ_FILE_BYTES } from "../remote-file-tools.js"
import { classifyCommand } from "../scheduler/command-classifier.js"
import { shellQuote } from "../shell-quote.js"
import type { ExecResult } from "../remote-shell.js"

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("waitFor timed out")
    await sleep(5)
  }
}

function identity(): ClientIdentity {
  return {
    clientId: "44444444-4444-4444-8444-444444444444",
    installationId: "55555555-5555-4555-8555-555555555555",
    operatorLabel: "deadline-fixture",
    sshUser: "alice",
    toolVersion: "test",
  }
}

function makeDeadlineClient(options: { beginDelayMs?: number; pwdDelayMs?: number; pwd?: string } = {}) {
  const helperRequests: any[] = []
  const finishRequests: any[] = []
  const actualExecCommands: string[] = []
  const beginDelayMs = options.beginDelayMs ?? 0
  const pwdDelayMs = options.pwdDelayMs ?? 0
  const client = {
    helperRequests,
    finishRequests,
    actualExecCommands,
    exec(command: string, callback: (err: Error | null, stream: any) => void) {
      const makeStream = () => {
        const stream = new EventEmitter() as any
        stream.stderr = new EventEmitter()
        stream.close = () => {}
        return stream
      }
      if (command.includes("pwd -P")) {
        const stream = makeStream()
        setTimeout(() => {
          stream.emit("data", Buffer.from((options.pwd ?? "/srv/app") + "\n"))
          stream.emit("close", 0)
        }, pwdDelayMs)
        callback(null, stream)
        return
      }
      if (command !== "ssh-tool-coordinator-helper") {
        actualExecCommands.push(command)
        const stream = makeStream()
        process.nextTick(() => {
          stream.emit("data", Buffer.from("unexpected actual exec\n"))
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
            if (beginDelayMs > 0) await sleep(beginDelayMs)
            return {
              ok: true,
              data: {
                taskId: randomUUID(),
                leaseToken: "late-token",
                conflicts: [],
                observed: [],
                totalConflicts: 0,
                conflictsOmitted: 0,
                totalObserved: 0,
                observedOmitted: 0,
              },
            }
          }
          if (request.action === "finishTask") {
            finishRequests.push(request)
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

describe("ACD v4: single monotonic transfer deadline", () => {
  it("rejects budget-limited begin/probe timeouts deterministically even 1ms around the boundary", async () => {
    let rejected = 0
    let executed = 0
    let lateReleases = 0
    for (let i = 0; i < 12; i++) {
      const client = makeDeadlineClient({ beginDelayMs: 21 })
      let didExecute = 0
      try {
        await runCoordinatedTransfer({
          enabled: true,
          client: client as unknown as Client,
          sessionKey: "u@h:22",
          identity: identity(),
          registrar: new CoordinatorClientRegistrar(identity(), 300),
          registrationKey: `boundary-abs-${i}`,
          direction: "upload",
          remotePath: "/srv/app/file.bin",
          timeoutMs: 20,
          execute: async () => { didExecute++; return { success: true, path: "/srv/app/file.bin", size: 1, duration: 1 } },
        })
      } catch (error) {
        assert.match(String((error as Error).message), /timed out|deadline/i)
        rejected++
      }
      executed += didExecute
      await waitFor(() => client.finishRequests.filter(r => r.action === "finishTask").length === 1, 1500)
      lateReleases += client.finishRequests.filter(r => r.action === "finishTask" && r.outcome === "cancelled").length
    }
    assert.equal(rejected, 12)
    assert.equal(executed, 0)
    assert.equal(lateReleases, 12, "each late lease after budget expiry released once as cancelled")

    let relativeRejected = 0
    let relativeExecuted = 0
    for (let i = 0; i < 12; i++) {
      const client = makeDeadlineClient({ pwdDelayMs: 21 })
      let didExecute = 0
      try {
        await runCoordinatedTransfer({
          enabled: true,
          client: client as unknown as Client,
          sessionKey: "u@h:22",
          identity: identity(),
          registrar: new CoordinatorClientRegistrar(identity(), 300),
          registrationKey: `boundary-rel-${i}`,
          direction: "upload",
          remotePath: "relative/file.bin",
          timeoutMs: 20,
          execute: async () => { didExecute++; return { success: true, path: "relative/file.bin", size: 1, duration: 1 } },
        })
      } catch (error) {
        assert.match(String((error as Error).message), /timed out|deadline/i)
        relativeRejected++
      }
      relativeExecuted += didExecute
      assert.equal(client.helperRequests.length, 0, "budget-limited probe must fail before any coordinator request")
    }
    assert.equal(relativeRejected, 12)
    assert.equal(relativeExecuted, 0)

    // Timeout that fires with a tiny positive monotonic fragment must still
    // be attributed to the total deadline (no 1ms rounded leak).
    const zeroClient = makeDeadlineClient({ pwdDelayMs: 1000 })
    let zeroExecuted = 0
    await assert.rejects(
      () => runCoordinatedTransfer({
        enabled: true,
        client: zeroClient as unknown as Client,
        sessionKey: "u@h:22",
        identity: identity(),
        registrar: new CoordinatorClientRegistrar(identity(), 300),
        registrationKey: "boundary-zero",
        direction: "upload",
        remotePath: "relative/zero.bin",
        timeoutMs: 0,
        execute: async () => { zeroExecuted++; return { success: true, path: "relative/zero.bin", size: 1, duration: 1 } },
      }),
      /timed out|deadline/i,
    )
    assert.equal(zeroExecuted, 0)
    assert.equal(zeroClient.helperRequests.length, 0)
  })

  it("allows explicit degraded execution when the independent coordination timeout wins with valid total time left", async () => {
    const previous = process.env.SSH_TOOL_COORDINATION_TIMEOUT_MS
    process.env.SSH_TOOL_COORDINATION_TIMEOUT_MS = "25"
    try {
      const client = makeDeadlineClient({ beginDelayMs: 700 })
      let executed = 0
      let observedRemaining: number | undefined
      const outcome = await runCoordinatedTransfer({
        enabled: true,
        client: client as unknown as Client,
        sessionKey: "u@h:22",
        identity: identity(),
        registrar: new CoordinatorClientRegistrar(identity(), 300),
        registrationKey: "independent-timeout",
        direction: "upload",
        remotePath: "/srv/app/file.bin",
        timeoutMs: 500,
        execute: async (remainingMs) => {
          executed++
          observedRemaining = remainingMs
          return { success: true, path: "/srv/app/file.bin", size: 1, duration: 1 }
        },
      })
      assert.equal(outcome.status, "executed")
      assert.equal(executed, 1)
      assert.equal(outcome.coordination?.state, "unavailable")
      assert.equal(outcome.coordination?.coordinationUnavailable, true)
      assert.equal(outcome.coordination?.timedOutBy, "coordination")
      assert.match(outcome.coordination?.warning ?? "", /begin timed out after 25ms/i)
      assert.ok(typeof observedRemaining === "number" && observedRemaining > 300 && observedRemaining <= 500, `remaining=${observedRemaining}`)
      assert.equal(client.finishRequests.length, 0, "degraded execution happens before the late lease arrives")
      await waitFor(() => client.finishRequests.length === 1, 2500)
      assert.equal(client.finishRequests.length, 1, "late lease after degraded execution released once")
      assert.equal(client.finishRequests[0].outcome, "success")
    } finally {
      if (previous === undefined) delete process.env.SSH_TOOL_COORDINATION_TIMEOUT_MS
      else process.env.SSH_TOOL_COORDINATION_TIMEOUT_MS = previous
    }
  })

  it("keeps a successful coordinated roundtrip working with relative path resolution and shared budget", async () => {
    const root = mkdtempSync(join(tmpdir(), "acd4-roundtrip-"))
    try {
      const client = makeDeadlineClient({ beginDelayMs: 5, pwd: "/srv/work" })
      const workspace = await resolveTransferWorkspace(client as unknown as Client, "nested/file.bin", "u@h:22")
      assert.equal(workspace.workspace, "/srv/work/nested/file.bin")
      let executed = 0
      const outcome = await runCoordinatedTransfer({
        enabled: true,
        client: client as unknown as Client,
        sessionKey: "u@h:22",
        identity: identity(),
        registrar: new CoordinatorClientRegistrar(identity(), 300),
        registrationKey: "roundtrip",
        direction: "upload",
        remotePath: "nested/file.bin",
        timeoutMs: 500,
        execute: async (remainingMs) => {
          executed++
          assert.ok(typeof remainingMs === "number" && remainingMs > 300 && remainingMs <= 500, `remaining=${remainingMs}`)
          const target = join(root, "roundtrip-output.txt")
          writeFileSync(target, "roundtrip payload")
          return { success: true, path: "nested/file.bin", size: 16, duration: 1 }
        },
      })
      assert.equal(outcome.status, "executed")
      assert.equal(executed, 1)
      assert.equal(existsSync(join(root, "roundtrip-output.txt")), true)
      assert.equal(readFileSync(join(root, "roundtrip-output.txt"), "utf8"), "roundtrip payload")
      assert.equal(client.finishRequests.length, 1)
      assert.equal(client.finishRequests[0].outcome, "success")
      assert.equal(client.actualExecCommands.length, 0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("ACD v4: trusted internal read-only MCP file path", () => {
  function mockExec(outputs: Array<Partial<ExecResult> & { stdout: string }>) {
    const commands: string[] = []
    const remoteExec = async (_client: unknown, command: string): Promise<ExecResult> => {
      commands.push(command)
      const next = outputs.shift()
      if (!next) throw new Error(`unexpected command: ${command}`)
      return { stdout: next.stdout, stderr: next.stderr ?? "", code: next.code ?? 0, signal: next.signal }
    }
    return { commands, remoteExec }
  }

  it("retains read metadata/content schema, offsets, bounds, strict mode, escaping and dialects", async () => {
    const path = "/srv/space dir/a'b $(boom).txt"
    const { commands, remoteExec } = mockExec([
      { stdout: "size_bytes=12\ntotal_lines=2\nbinary_detected=false\nencoding=utf-8\n" },
      { stdout: "line1\nline2\n" },
    ])
    const result = await handleMcpReadFile({
      client: {} as any,
      remoteExec: remoteExec as any,
      path,
      offset: 1,
      limit: 1,
      strict: true,
      kind: "posix",
    })
    assert.equal(result.ok, true)
    assert.equal(result.data?.content, "2\tline1\n3\tline2")
    assert.equal(commands.length, 2)
    assert.equal(commands[0], buildReadFileMetadataCommand(path, { kind: "posix" }))
    assert.ok(commands[0].includes(shellQuote(path)), "metadata command must shell-quote path")
    assert.ok(commands[1].includes(shellQuote(path)), "content command must shell-quote path")
    assert.match(commands[1], /sed -n '2,2p'/)
    assert.ok(commands[1].includes(`dd bs=1 count=${MAX_READ_FILE_BYTES + 1}`), "strict read must use dd fallback")

    const psMeta = buildReadFileMetadataCommand("/srv/a'b.txt", { kind: "powershell" })
    const psContent = buildReadFileContentCommand("/srv/a'b.txt", 0, 10, { kind: "powershell" })
    assert.ok(psMeta.includes("Get-Item"))
    assert.ok(psMeta.includes("'/srv/a''b.txt'"), psMeta)
    assert.ok(psContent.includes("Get-Content"))
    assert.ok(psContent.includes("'/srv/a''b.txt'"), psContent)

    // Binary metadata still avoids content read.
    const binary = await handleMcpReadFile({
      client: {} as any,
      remoteExec: mockExec([{ stdout: "size_bytes=9\ntotal_lines=0\nbinary_detected=true\nencoding=utf-8\n" }]).remoteExec as any,
      path: "/srv/blob.bin",
    })
    assert.equal(binary.ok, true)
    assert.equal(binary.data?.binaryDetected, true)
    assert.equal(binary.data?.content, "")
  })

  it("executes trusted read/exists commands without the scheduler classifier and keeps raw compound policy intact", async () => {
    const path = "/srv/space dir/a'b.txt"
    const commands: string[] = []
    const outputs = [
      "size_bytes=5\ntotal_lines=1\nbinary_detected=false\nencoding=utf-8\n",
      "hello\n",
      "exists\n",
      "not_found\n",
    ]
    const client = {
      exec(command: string, callback: (err: Error | null, stream: any) => void) {
        commands.push(command)
        const stream = new EventEmitter() as any
        stream.stderr = new EventEmitter()
        stream.close = () => {}
        const output = outputs.shift() ?? ""
        process.nextTick(() => {
          stream.emit("data", Buffer.from(output))
          stream.emit("close", 0)
        })
        callback(null, stream)
        return stream
      },
    } as unknown as Client
    const metadataCommand = buildReadFileMetadataCommand(path, { kind: "posix" })
    const contentCommand = buildReadFileContentCommand(path, 0, 10, { kind: "posix" })
    assert.equal(classifyCommand(metadataCommand).risky, true, "raw classifier must still flag compound metadata command")
    const existsCommand = buildExistsCommand(path)
    assert.equal(classifyCommand(existsCommand).risky, true, "raw classifier must still flag compound exists command")

    // Trusted internal path executes these exact built read-only commands
    // successfully even though the raw classifier considers them compound.
    const readResult = await handleMcpReadFile({
      client,
      remoteExec: (c, command, options) => executeTrustedReadOnlyCommand(c, command, options),
      path,
      limit: 10,
      kind: "posix",
    })
    assert.equal(readResult.ok, true)
    assert.equal(readResult.data?.content, "1\thello")
    const present = await executeTrustedReadOnlyCommand(client, existsCommand, { timeout: 5000 })
    assert.equal(present.stdout.trim(), "exists")
    const absent = await executeTrustedReadOnlyCommand(client, buildExistsCommand(path + ".nope"), { timeout: 5000 })
    assert.equal(absent.stdout.trim(), "not_found")
    assert.ok(commands[0].includes(metadataCommand) || commands[0].includes("size_bytes="), "trusted exec ran metadata builder")
    assert.ok(commands[1].includes(contentCommand) || commands[1].includes("sed -n"), "trusted exec ran content builder")

    // Raw compound policy is untouched.
    assert.equal(classifyCommand("echo ok; rm -rf missing").risky, true)
    assert.equal(classifyCommand("cd /srv/app && npm run build").intent, "build")
  })
  it("runs strict read through the trusted path against a real local shell/file", async () => {
    const root = mkdtempSync(join(tmpdir(), "acd4-strict-"))
    try {
      const filePath = join(root, "space dir 'quote'.txt")
      writeFileSync(filePath, "first line\nsecond line\nthird line\n")
      const client = {
        exec(command: string, callback: (err: Error | null, stream: any) => void) {
          // executeTrustedReadOnlyCommand goes through execRemote, which wraps
          // the command with the POSIX dialect and expects a streaming channel.
          const child = spawn("/bin/sh", ["-c", command], { stdio: ["ignore", "pipe", "pipe"] })
          const stream = new EventEmitter() as any
          stream.stderr = new EventEmitter()
          stream.close = () => { try { child.kill("SIGTERM") } catch {} }
          child.stdout.on("data", d => stream.emit("data", d))
          child.stderr.on("data", d => stream.stderr.emit("data", d))
          child.once("error", e => stream.emit("error", e))
          child.once("close", code => stream.emit("close", code ?? 1))
          callback(null, stream)
          return stream
        },
      } as unknown as Client
      const result = await readFileWithTrustedPath({
        client,
        remoteExec: (c, command, options) => executeTrustedReadOnlyCommand(c, command, options),
        path: filePath,
        offset: 1,
        limit: 1,
        strict: true,
        kind: "posix",
      })
      assert.equal(result.ok, true, JSON.stringify(result))
      assert.equal(result.data?.content, "2\tsecond line")
      assert.equal(result.data?.totalLines, 3)
      assert.equal(result.data?.binaryDetected, false)
      const missing = await readFileWithTrustedPath({
        client,
        remoteExec: (c, command, options) => executeTrustedReadOnlyCommand(c, command, options),
        path: join(root, "does-not-exist.txt"),
        strict: true,
        kind: "posix",
      })
      assert.equal(missing.ok, true)
      assert.equal(missing.data?.content, "")
      assert.equal(missing.data?.sizeBytes, 0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

