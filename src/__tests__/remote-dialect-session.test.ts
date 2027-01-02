/**
 * Dialect session-lifetime regression tests.
 * Uses real ssh2 Server + SSHGateway + daemon runner with fake commands and an
 * in-memory SFTP backend. No external hosts or credentials are involved.
 */
import { describe, it, afterEach, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import ssh2 from "ssh2"
import { createStableEd25519KeyPair } from "./ssh-test-key.js"
import { SSHGateway } from "../gateway.js"
import { execRemote, remoteExec, resolveRemoteCwd } from "../remote-shell.js"
import { uploadFile } from "../file-transfer.js"
import { createDaemonTaskRunner } from "../daemon/ssh-execution.js"
import { PROBE_COMMAND, type DetectedDialect } from "../remote-dialect/detect.js"
import {
  bindSessionDialect,
  clearDialectCache,
  createSessionDialectToken,
  detectAndCache,
  disposeSessionDialectToken,
  getCachedDialect,
  getDialect,
  getSessionDialect,
  isSessionDialectTokenActive,
  releaseSessionDialect,
  tryBindSessionDialect,
} from "../remote-dialect/index.js"
import { putCachedDialect } from "../remote-dialect/cache.js"

const { Server } = ssh2
const hostKey = createStableEd25519KeyPair()
const TTL = 10 * 60 * 1000

function installFakeClock(t: TestContext, start: number) {
  const original = Date.now
  let now = start
  Date.now = () => now
  t.after(() => {
    Date.now = original
  })
  return {
    advance(ms: number) { now += ms },
    set(value: number) { now = value },
    now: () => now,
  }
}

function scriptedClient(responses: { out?: string; err?: string; code?: number }[], commands: string[] = []): any {
  const client = new EventEmitter() as any
  client.exec = (cmd: string, cb: Function) => {
    commands.push(cmd)
    const response = responses.shift() ?? { code: 0 }
    const stream = new EventEmitter() as any
    stream.stderr = new EventEmitter()
    process.nextTick(() => {
      if (response.out) stream.emit("data", Buffer.from(response.out))
      if (response.err) stream.stderr.emit("data", Buffer.from(response.err))
      stream.emit("close", response.code ?? 0)
    })
    cb(null, stream)
  }
  return client
}

type FakeKind = "powershell" | "cmd" | "posix"

interface FakeServer {
  port: number
  kind: FakeKind
  commands: string[]
  scripts: string[]
  memFs: Map<string, Buffer>
  probeCount: () => number
  subCheckCount: () => number
  waitForCommand: (predicate: (command: string) => boolean, timeoutMs?: number) => Promise<string>
  waitForProbe: (timeoutMs?: number) => Promise<void>
  releaseProbe: () => void
  cleanup: () => Promise<void>
}

function attrsFor(data: Buffer | undefined) {
  const size = data?.length ?? 0
  const now = Math.floor(Date.now() / 1000)
  return {
    mode: data ? 0o100644 : 0o040755,
    size,
    uid: 0,
    gid: 0,
    atime: now,
    mtime: now,
  }
}

async function createFakeServer(kind: FakeKind, opts?: {
  deferProbe?: boolean
  cwdResult?: string
}): Promise<FakeServer> {
  const commands: string[] = []
  const scripts: string[] = []
  const memFs = new Map<string, Buffer>()
  const clients = new Set<any>()
  const heldStreams = new Set<any>()
  let probeCount = 0
  let subCheckCount = 0
  let probeResolve: (() => void) | undefined
  let probeRelease: (() => void) | undefined

  const cleanup = () => new Promise<void>((resolve) => {
    for (const stream of heldStreams) {
      try { stream.close() } catch {}
    }
    heldStreams.clear()
    for (const client of clients) {
      try { client.end() } catch {}
      try { client._sock?.destroy?.() } catch {}
    }
    clients.clear()
    server.close(() => setTimeout(resolve, 20))
  })

  const finish = (stream: any, result: { stdout?: string; stderr?: string; code?: number }) => {
    try {
      if (result.stdout) stream.write(result.stdout)
      if (result.stderr) stream.stderr.write(result.stderr)
      stream.exit(result.code ?? 0)
      stream.close()
    } catch {}
  }

  const respondToExec = (stream: any, command: string) => {
    // Dialect probes first.
    if (command === PROBE_COMMAND) {
      probeCount++
      probeResolve?.()
      probeResolve = undefined
      const response = kind === "powershell"
        ? { stdout: "__A__%OS%__B__\r\nWindows_NT\r\n__C__\r\n" }
        : kind === "cmd"
          ? { stdout: "__A__Windows_NT__B__ $env:OS __C__\r\n" }
          : { stdout: "__A__%OS%__B__ :OS __C__\n" }
      if (opts?.deferProbe) {
        probeRelease = () => finish(stream, response)
        return
      }
      finish(stream, response)
      return
    }
    if (command === 'powershell -NoProfile -Command "exit 0"') {
      subCheckCount++
      finish(stream, { code: kind === "cmd" ? 1 : 0 })
      return
    }
    if (kind === "posix" && (command === "uname -s 2>/dev/null || true")) {
      finish(stream, { stdout: "Linux\n" })
      return
    }
    if (kind === "posix" && command === "LC_ALL=C stat --version") {
      finish(stream, { stdout: "stat (GNU coreutils) 9.4\n" })
      return
    }

    // PowerShell wrapper (foreground and background share the outer exit suffix).
    const encoded = command.match(/^powershell -NoLogo -NoProfile -NonInteractive -OutputFormat Text -EncodedCommand ([A-Za-z0-9+/=]+); exit \$LASTEXITCODE$/)
    if (encoded) {
      const script = Buffer.from(encoded[1], "base64").toString("utf16le")
      scripts.push(script)
      if (script.includes("[System.Diagnostics.ProcessStartInfo]::new()")) {
        const innerMatch = script.match(/-EncodedCommand ([A-Za-z0-9+/=]+)'/)
        if (!innerMatch) {
          finish(stream, { stderr: "missing inner encoded script\n", code: 127 })
          return
        }
        const inner = Buffer.from(innerMatch[1], "base64").toString("utf16le")
        if (inner.includes("BG_FAIL")) {
          finish(stream, { stderr: "SSH_TOOL_PID:2469\r\nbg boom\n", code: 7 })
          return
        }
        if (inner.includes("echo BG_MARK")) {
          finish(stream, { stderr: "SSH_TOOL_PID:2468\r\n", stdout: "BG_MARK\n", code: 0 })
          return
        }
        finish(stream, { stderr: "SSH_TOOL_PID:2470\r\n", stdout: "ok\n", code: 0 })
        return
      }
      if (script.includes("REMOTE_HANG")) {
        stream.stderr.write("SSH_TOOL_PID:9876\r\n")
        heldStreams.add(stream)
        stream.on("close", () => heldStreams.delete(stream))
        return
      }
      if (script.includes("REMOTE_STDERR_HANG")) {
        stream.stderr.write("SSH_TOOL_PID:5555\r\n" + "x".repeat(64))
        stream.exit(0)
        stream.close()
        return
      }
      const pid = 4321
      if (script.includes("(Get-Location).Path")) {
        finish(stream, { stderr: `SSH_TOOL_PID:${pid}\r\n`, stdout: `${opts?.cwdResult ?? "C:\\Resolved\\Path"}\r\n`, code: 0 })
        return
      }
      const output = script.includes("echo LONG_38_0") ? "LONG_38_0\n" : "ok\n"
      finish(stream, { stderr: `SSH_TOOL_PID:${pid}\r\n`, stdout: output, code: 0 })
      return
    }

    // cmd wrapper.
    if (command.startsWith("cmd /d /s /c ")) {
      if (command.includes("&& cd\"")) {
        finish(stream, { stdout: `${opts?.cwdResult ?? "C:\\Resolved\\Path"}\r\n`, code: 0 })
        return
      }
      const output = command.includes("echo LONG_38_0") ? "LONG_38_0\n" : "ok\n"
      finish(stream, { stdout: output, code: 0 })
      return
    }

    // Raw PowerShell/cmd kill commands.
    if (command.startsWith('powershell -NoProfile -Command "Stop-Process')) {
      finish(stream, { code: 0 })
      return
    }
    if (command.startsWith("taskkill /PID ")) {
      finish(stream, { code: 0 })
      return
    }

    finish(stream, { stdout: "", stderr: `unexpected command: ${command}\n`, code: 127 })
  }

  const server = new Server({ hostKeys: [hostKey.private] }, (client: any) => {
    clients.add(client)
    client.on("close", () => clients.delete(client))
    client.on("error", () => {})
    client.on("authentication", (ctx: any) => {
      if (ctx.method === "password" && ctx.password === "testpass") ctx.accept()
      else if (ctx.method === "publickey") ctx.accept()
      else ctx.reject()
    })
    client.on("ready", () => {
      client.on("session", (accept: any) => {
        const session = accept()
        session.on("pty", (acceptPty: any) => acceptPty())
        session.on("window-change", (acceptWin: any) => { if (acceptWin) acceptWin() })
        session.on("shell", (acceptShell: any) => {
          const stream = acceptShell()
          stream.on("error", () => {})
          heldStreams.add(stream)
          stream.on("close", () => heldStreams.delete(stream))
        })
        session.on("exec", (acceptExec: any, _rejectExec: any, info: any) => {
          const stream = acceptExec()
          commands.push(info.command)
          stream.on("error", () => {})
          respondToExec(stream, info.command)
        })
        session.on("sftp", (acceptSftp: any) => {
          const sftpStream = acceptSftp()
          sftpStream.on("error", () => {})
          const handles = new Map<number, { path: string; data: Buffer; writable: boolean }>()
          let nextHandle = 1
          const replyAttrs = (reqId: any, path: string) => {
            const data = memFs.get(path)
            if (!data) {
              sftpStream.status(reqId, 2)
              return
            }
            sftpStream.attrs(reqId, attrsFor(data))
          }
          sftpStream.on("OPEN", (reqId: any, path: any, flags: any) => {
            const writable = (flags & 0x02) !== 0 || (flags & 0x08) !== 0
            if (!writable && !memFs.has(path)) {
              sftpStream.status(reqId, 2)
              return
            }
            const handle = nextHandle++
            handles.set(handle, {
              path,
              data: writable ? Buffer.alloc(0) : (memFs.get(path) ?? Buffer.alloc(0)),
              writable,
            })
            const buf = Buffer.alloc(4)
            buf.writeUInt32BE(handle, 0)
            sftpStream.handle(reqId, buf)
          })
          sftpStream.on("READ", (reqId: any, handle: any, offset: any, len: any) => {
            const entry = handles.get(handle.readUInt32BE(0))
            if (!entry) {
              sftpStream.status(reqId, 2)
              return
            }
            if (offset >= entry.data.length) {
              sftpStream.status(reqId, 1)
              return
            }
            sftpStream.data(reqId, entry.data.subarray(offset, offset + len))
          })
          sftpStream.on("WRITE", (reqId: any, handle: any, offset: any, data: any) => {
            const entry = handles.get(handle.readUInt32BE(0))
            if (!entry) {
              sftpStream.status(reqId, 2)
              return
            }
            const needed = offset + data.length
            if (entry.data.length < needed) {
              const grown = Buffer.alloc(needed)
              entry.data.copy(grown)
              entry.data = grown
            }
            data.copy(entry.data, offset)
            sftpStream.status(reqId, 0)
          })
          sftpStream.on("CLOSE", (reqId: any, handle: any) => {
            const id = handle.readUInt32BE(0)
            const entry = handles.get(id)
            if (entry?.writable) memFs.set(entry.path, entry.data)
            handles.delete(id)
            sftpStream.status(reqId, 0)
          })
          sftpStream.on("LSTAT", (reqId: any, path: any) => replyAttrs(reqId, path))
          sftpStream.on("STAT", (reqId: any, path: any) => replyAttrs(reqId, path))
          sftpStream.on("FSTAT", (reqId: any, handle: any) => {
            const entry = handles.get(handle.readUInt32BE(0))
            if (!entry) {
              sftpStream.status(reqId, 2)
              return
            }
            sftpStream.attrs(reqId, attrsFor(entry.data))
          })
          sftpStream.on("RENAME", (reqId: any, oldPath: any, newPath: any) => {
            const data = memFs.get(oldPath)
            if (!data) {
              sftpStream.status(reqId, 2)
              return
            }
            memFs.delete(oldPath)
            memFs.set(newPath, data)
            sftpStream.status(reqId, 0)
          })
          sftpStream.on("REMOVE", (reqId: any, path: any) => {
            memFs.delete(path)
            sftpStream.status(reqId, 0)
          })
          sftpStream.on("MKDIR", (reqId: any) => sftpStream.status(reqId, 0))
          sftpStream.on("REALPATH", (reqId: any, path: any) => {
            sftpStream.name(reqId, [{ filename: path, longname: "", attrs: attrsFor(undefined) }])
          })
        })
      })
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => resolve())
  })
  const address = server.address()
  assert.ok(address && typeof address !== "string")

  const waitForCommand = async (predicate: (command: string) => boolean, timeoutMs = 1500) => {
    // Bound polling by real timer ticks so a mocked Date.now clock cannot
    // stall the wait.
    const attempts = Math.max(1, Math.ceil(timeoutMs / 5))
    for (let i = 0; i < attempts; i++) {
      const found = commands.find(predicate)
      if (found) return found
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    throw new Error(`Timed out waiting for command; saw ${commands.length} commands`)
  }

  return {
    port: address.port,
    kind,
    commands,
    scripts,
    memFs,
    probeCount: () => probeCount,
    subCheckCount: () => subCheckCount,
    waitForCommand,
    waitForProbe: async (timeoutMs = 1500) => {
      if (probeCount > 0) return
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Timed out waiting for dialect probe")), timeoutMs)
        probeResolve = () => {
          clearTimeout(timer)
          resolve()
        }
      })
    },
    releaseProbe: () => {
      const release = probeRelease
      probeRelease = undefined
      release?.()
    },
    cleanup,
  }
}

function chainFor(server: FakeServer, suffix: string) {
  return [{
    id: "target",
    name: `target-${suffix}`,
    host: "127.0.0.1",
    port: server.port,
    strictHostKeyChecking: "no" as const,
    knownHostsPath: join(tmpdir(), `dialect-known-hosts-${suffix}`),
    auth: { username: "testuser", password: "testpass" },
  }]
}

function assertHostIdPreserved(connection: any, server: FakeServer) {
  assert.equal(connection.getHostId(), `testuser@127.0.0.1:${server.port}`)
}

function runnerFor(gateway: SSHGateway) {
  return createDaemonTaskRunner({
    resolveConnection: (task) => gateway.sessions.getConnection(task.sessionId),
    acquireSessionActivity: (sessionId) => gateway.sessions.acquireActivity(sessionId) ?? (() => {}),
    getConnection: (sessionId) => gateway.sessions.getConnection(sessionId),
  })
}

afterEach(() => {
  clearDialectCache()
})

describe("remote dialect session lifetime cache", () => {
  it("pins referenced host cache past TTL, keeps same-host sessions independent, and expires only after release", (t) => {
    const clock = installFakeClock(t, 1_000_000)
    const detected: DetectedDialect = { kind: "powershell", sub: "powershell", detectedAt: clock.now() }
    const hostId = "user@win:22"
    clearDialectCache()
    // Seed a warm cache entry with the original TTL.
    putCachedDialect(hostId, detected)
    bindSessionDialect("session-a", hostId, detected)
    bindSessionDialect("session-b", hostId, detected)
    // Re-binding the same session is idempotent: no extra hold.
    bindSessionDialect("session-a", hostId, detected)

    clock.advance(TTL + 1)
    assert.equal(getDialect("session-a").kind, "powershell")
    assert.equal(getDialect("session-b").kind, "powershell")
    assert.equal(getDialect(hostId).kind, "powershell")
    assert.equal(getCachedDialect(hostId)?.kind, "powershell")

    // Releasing one same-host session leaves the other hold alive.
    assert.equal(releaseSessionDialect("session-a"), true)
    assert.equal(releaseSessionDialect("session-a"), false)
    assert.equal(getSessionDialect("session-a"), undefined)
    assert.equal(getDialect(hostId).kind, "powershell")
    assert.equal(getDialect("session-b").kind, "powershell")
    assert.equal(getCachedDialect(hostId)?.kind, "powershell")

    // Releasing the last hold un-pins the cache; the original detectedAt is
    // already past TTL, so the unreferenced entry expires and falls back.
    assert.equal(releaseSessionDialect("session-b"), true)
    assert.equal(getCachedDialect(hostId), undefined)
    assert.equal(getDialect(hostId).kind, "posix")
    assert.equal(getDialect("session-b").kind, "posix")
  })

  it("does not refresh the original TTL on warm bind, read, or release, and clear removes both layers", (t) => {
    const clock = installFakeClock(t, 2_000_000)
    const hostId = "user@expire:22"
    const detected: DetectedDialect = { kind: "cmd", sub: "powershell", detectedAt: clock.now() }
    clearDialectCache()
    putCachedDialect(hostId, detected)

    clock.advance(9 * 60 * 1000)
    bindSessionDialect("warm-session", hostId, detected)
    clock.advance(60 * 1000 + 1)
    assert.equal(getDialect("warm-session").kind, "cmd")
    assert.equal(getDialect(hostId).kind, "cmd")
    releaseSessionDialect("warm-session")
    // No TTL refresh happened on read, bind, or release.
    assert.equal(getCachedDialect(hostId), undefined)
    assert.equal(getDialect(hostId).kind, "posix")

    // clearDialectCache removes live holds as well as the host cache.
    const fresh: DetectedDialect = { kind: "powershell", detectedAt: clock.now() }
    putCachedDialect(hostId, fresh)
    bindSessionDialect("live", hostId, fresh)
    assert.equal(getDialect("live").kind, "powershell")
    clearDialectCache()
    assert.equal(getSessionDialect("live"), undefined)
    assert.equal(getCachedDialect(hostId), undefined)
    assert.equal(getDialect("live").kind, "posix")
    assert.equal(getDialect(hostId).kind, "posix")
    assert.equal(releaseSessionDialect("live"), false)
  })

  it("reprobes unreferenced cache after TTL and discards an in-flight probe when the session dies", async (t) => {
    const clock = installFakeClock(t, 3_000_000)
    const commands: string[] = []
    const client = scriptedClient([
      { out: "__A__%OS%__B__\r\nWindows_NT\r\n__C__\r\n" },
      { code: 0 },
      { out: "__A__%OS%__B__\r\nWindows_NT\r\n__C__\r\n" },
      { code: 0 },
    ], commands)
    const first = await detectAndCache(client, "host", 22, "u")
    assert.equal(first.kind, "powershell")
    assert.equal(commands.length, 2)
    clock.advance(TTL + 1)
    assert.equal(getDialect("u@host:22").kind, "posix")
    const second = await detectAndCache(client, "host", 22, "u")
    assert.equal(second.kind, "powershell")
    assert.equal(commands.length, 4)

    // In-flight main probe resolves after session death: no sub-probe, no cache,
    // and no session hold (no ghost).
    clearDialectCache()
    const ghostCommands: string[] = []
    let active = true
    let finishProbe: (() => void) | undefined
    const ghostClient = new EventEmitter() as any
    ghostClient.exec = (cmd: string, cb: Function) => {
      ghostCommands.push(cmd)
      const stream = new EventEmitter() as any
      stream.stderr = new EventEmitter()
      finishProbe = () => {
        stream.emit("data", Buffer.from("__A__%OS%__B__\r\nWindows_NT\r\n__C__\r\n"))
        stream.emit("close", 0)
      }
      cb(null, stream)
    }
    const pending = detectAndCache(ghostClient, "ghost", 22, "u", { isActive: () => active })
    assert.equal(ghostCommands.length, 1)
    active = false
    finishProbe!()
    await pending
    assert.equal(ghostCommands.length, 1)
    assert.equal(getCachedDialect("u@ghost:22"), undefined)
    assert.equal(getSessionDialect("u@ghost:22"), undefined)
    assert.equal(getDialect("u@ghost:22").kind, "posix")

    const inactiveClient = scriptedClient([{ out: "__A__%OS%__B__\r\nWindows_NT\r\n__C__\r\n" }], ghostCommands)
    const before = ghostCommands.length
    await detectAndCache(inactiveClient, "dead", 22, "u", { isActive: () => false })
    assert.equal(ghostCommands.length, before)
    assert.equal(getCachedDialect("u@dead:22"), undefined)
  })

  it("invalidates pending probe tokens on release/clear and discards detectAndCache after clear", async (t) => {
    installFakeClock(t, 4_000_000)
    clearDialectCache()
    const hostId = "u@pending:22"
    const detected: DetectedDialect = { kind: "powershell", detectedAt: Date.now() }

    const releasedToken = createSessionDialectToken("pending-release")
    assert.equal(isSessionDialectTokenActive(releasedToken), true)
    // No hold exists yet, but explicit release must invalidate the pending probe.
    assert.equal(releaseSessionDialect("pending-release"), false)
    assert.equal(isSessionDialectTokenActive(releasedToken), false)
    assert.equal(tryBindSessionDialect("pending-release", hostId, detected, releasedToken), undefined)
    assert.equal(getSessionDialect("pending-release"), undefined)
    disposeSessionDialectToken(releasedToken)

    const clearedToken = createSessionDialectToken("pending-clear")
    assert.equal(isSessionDialectTokenActive(clearedToken), true)
    clearDialectCache()
    assert.equal(isSessionDialectTokenActive(clearedToken), false)
    assert.equal(tryBindSessionDialect("pending-clear", hostId, detected, clearedToken), undefined)
    disposeSessionDialectToken(clearedToken)

    // Direct detectAndCache invocation also observes cache clear during probe.
    clearDialectCache()
    let finishProbe: (() => void) | undefined
    let clearCalls = 0
    const clearClient = new EventEmitter() as any
    clearClient.exec = (_cmd: string, cb: Function) => {
      clearCalls++
      const stream = new EventEmitter() as any
      stream.stderr = new EventEmitter()
      cb(null, stream)
      if (clearCalls === 1) {
        finishProbe = () => {
          stream.emit("data", Buffer.from("__A__%OS%__B__\r\nWindows_NT\r\n__C__\r\n"))
          stream.emit("close", 0)
        }
      } else {
        process.nextTick(() => stream.emit("close", 0))
      }
    }
    const pending = detectAndCache(clearClient, "clear-host", 22, "u")
    clearDialectCache()
    finishProbe!()
    await pending
    assert.equal(getCachedDialect("u@clear-host:22"), undefined)
    assert.equal(getDialect("u@clear-host:22").kind, "posix")
  })
})


describe("real gateway + daemon runner dialect lifetime", () => {
  it("keeps PowerShell command/cwd/kill/transfer dialect past 10 min active and idle windows with no extra probes", async (t) => {
    const clock = installFakeClock(t, 10_000_000)
    const server = await createFakeServer("powershell")
    const gateway = new SSHGateway({ connectionTimeout: 5000 })
    const localDir = mkdtempSync(join(tmpdir(), "dialect-ps-"))
    t.after(async () => {
      await gateway.disconnectAll()
      await server.cleanup()
      rmSync(localDir, { recursive: true, force: true })
    })

    const session = await gateway.connectByChain(chainFor(server, "ps"))
    const connection = gateway.sessions.getConnection(session.id)!
    const hostId = connection.getHostId()
    assertHostIdPreserved(connection, server)
    assert.equal(getDialect(hostId).kind, "powershell")
    assert.equal(getSessionDialect(session.id)?.kind, "powershell")
    assert.equal(server.probeCount(), 1)
    assert.equal(server.subCheckCount(), 1)
    const probesAfterConnect = server.probeCount() + server.subCheckCount()

    clock.advance(TTL + 1)
    // Active window >10 min: command through the real daemon runner with cwd.
    const runner = runnerFor(gateway)
    let out = ""
    let errOut = ""
    const task = {
      id: "task-active",
      sessionId: session.id,
      hostId: "target-hash",
      connectionKey: "config",
      command: "echo LONG_38_0",
      timeoutMs: 5000,
      effectiveCwd: "C:\\Work Dir",
    } as any
    const result: any = await runner.start(task, (stdout: string, stderr: string) => {
      out += stdout
      errOut += stderr
    })
    assert.equal(result.code, 0)
    assert.match(out, /LONG_38_0/)
    assert.equal(errOut, "")
    assert.ok(server.scripts.length >= 1)
    const script = server.scripts.at(-1)!
    assert.ok(script.startsWith("$ProgressPreference = 'SilentlyContinue'\n"), script)
    assert.ok(script.includes("Set-Location -LiteralPath 'C:\\Work Dir'"), script)
    assert.ok(script.includes("Invoke-Expression -Command 'echo LONG_38_0"), script)
    assert.equal(server.probeCount() + server.subCheckCount(), probesAfterConnect)

    // cwd resolution uses the same session-bound PowerShell dialect.
    const resolved = await resolveRemoteCwd(connection.getFinalClient(), "C:\\Target", undefined, hostId)
    assert.equal(resolved, "C:\\Resolved\\Path")
    assert.ok(server.scripts.at(-1)!.includes("(Get-Location).Path"))

    // kill on timeout uses PowerShell Stop-Process, not POSIX kill.
    const timedOut = await remoteExec(connection.getFinalClient(), "REMOTE_HANG", { timeout: 80, sessionKey: hostId })
    assert.equal(timedOut.code, 124)
    const killCommand = await server.waitForCommand((cmd) => cmd.includes("Stop-Process -Id 9876"))
    assert.match(killCommand, /^powershell -NoProfile -Command "Stop-Process -Id 9876 -Force/)
    assert.equal(server.commands.some((cmd) => /kill -TERM[^;]* 9876/.test(cmd)), false)

    // stderr-overflow timeout/kill path also uses PowerShell kill.
    const stderrLimited = await execRemote(connection.getFinalClient(), "REMOTE_STDERR_HANG", {
      timeout: 5000,
      maxBufferBytes: 32,
      sessionKey: hostId,
    })
    assert.equal(stderrLimited.code, 124)
    assert.equal(stderrLimited.stderrTruncated, true)
    const overflowKill = await server.waitForCommand((cmd) => cmd.includes("Stop-Process -Id 5555"))
    assert.match(overflowKill, /^powershell -NoProfile -Command "Stop-Process -Id 5555 -Force/)

    // Transfer uses Windows dialect: slash-normalized remote path and CRLF.
    const localFile = join(localDir, "soak.txt")
    writeFileSync(localFile, "line1\nline2\n")
    const uploaded = await uploadFile(connection.getFinalClient(), localFile, "C:\\Remote Dir\\soak.txt", {
      sessionKey: hostId,
      lineEnding: "auto",
      timeout: 5000,
    })
    assert.equal(uploaded.success, true)
    assert.equal(uploaded.finalPath, "C:/Remote Dir/soak.txt")
    assert.equal(server.memFs.get("C:/Remote Dir/soak.txt")?.toString("utf8"), "line1\r\nline2\r\n")

    // Idle window >10 min with no commands: still bound, no re-probe.
    const commandsBeforeIdle = server.commands.length
    clock.advance(TTL + 1)
    assert.equal(getDialect(hostId).kind, "powershell")
    out = ""
    const idleTask = { ...task, id: "task-idle" }
    const idleResult: any = await runner.start(idleTask, (stdout: string) => { out += stdout })
    assert.equal(idleResult.code, 0)
    assert.match(out, /LONG_38_0/)
    assert.ok(server.scripts.at(-1)!.includes("Invoke-Expression -Command 'echo LONG_38_0"))
    assert.equal(server.probeCount() + server.subCheckCount(), probesAfterConnect)
    // Exactly one new command executed for the idle task, no probe traffic.
    assert.equal(server.commands.length, commandsBeforeIdle + 1)
  })

  it("simulates background PowerShell wrapper PID/cwd/stdout/stderr/nonzero through daemon runner", async (t) => {
    installFakeClock(t, 15_000_000)
    const server = await createFakeServer("powershell")
    const gateway = new SSHGateway({ connectionTimeout: 5000 })
    t.after(async () => {
      await gateway.disconnectAll()
      await server.cleanup()
    })
    const session = await gateway.connectByChain(chainFor(server, "ps-bg"))
    const connection = gateway.sessions.getConnection(session.id)!
    assert.equal(connection.getHostId(), `testuser@127.0.0.1:${server.port}`)
    const probesAfterConnect = server.probeCount() + server.subCheckCount()
    const runner = runnerFor(gateway)

    const runBackground = (task: any, output: { stdout: string; stderr: string }) =>
      new Promise<{ code: number | undefined; signal?: string; timedOut?: boolean }>((resolve) => {
        const handle = runner.startBackground(task, (stdout: string, stderr: string) => {
          output.stdout += stdout
          output.stderr += stderr
        }, (code: number, signal?: string, timedOut?: boolean) => resolve({ code, signal, timedOut }))
        assert.ok(handle)
      })

    const extractInner = (outerScript: string): string => {
      const match = outerScript.match(/-EncodedCommand ([A-Za-z0-9+/=]+)'/)
      assert.ok(match)
      return Buffer.from(match[1], "base64").toString("utf16le")
    }

    // Background success: one PID marker, cwd applied, stdout tail delivered.
    const successOutput = { stdout: "", stderr: "" }
    const successTask = {
      id: "bg-success",
      sessionId: session.id,
      hostId: "target-hash",
      connectionKey: "config",
      command: "echo BG_MARK",
      timeoutMs: 5000,
      effectiveCwd: "C:\\BG Dir",
    } as any
    const success = await runBackground(successTask, successOutput)
    assert.equal(success.code, 0)
    assert.equal(successTask.pid, 2468)
    assert.equal(successOutput.stdout, "BG_MARK\n")
    assert.equal(successOutput.stderr, "")
    const successRaw = server.commands.at(-1)!
    assert.ok(successRaw.endsWith("; exit $LASTEXITCODE"))
    const successOuter = server.scripts.at(-1)!
    assert.equal((successOuter.match(/SSH_TOOL_PID:/g) ?? []).length, 1)
    assert.ok(successOuter.includes("CreateNoWindow = $true"))
    assert.ok(successOuter.includes("CopyToAsync([Console]::OpenStandardOutput())"))
    assert.ok(successOuter.includes("CopyToAsync([Console]::OpenStandardError())"))
    const successInner = extractInner(successOuter)
    assert.ok(successInner.startsWith("$ProgressPreference = 'SilentlyContinue'\n"))
    assert.ok(successInner.includes("Set-Location -LiteralPath 'C:\\BG Dir'"))
    assert.ok(successInner.includes("Invoke-Expression -Command 'echo BG_MARK\n"))
    assert.ok(!successInner.includes("SSH_TOOL_PID"))
    assert.equal(server.probeCount() + server.subCheckCount(), probesAfterConnect)

    // Background failure: child stderr and exact nonzero code survive.
    const failOutput = { stdout: "", stderr: "" }
    const failTask = {
      ...successTask,
      id: "bg-fail",
      command: "BG_FAIL",
    } as any
    const failed = await runBackground(failTask, failOutput)
    assert.equal(failed.code, 7)
    assert.equal(failTask.pid, 2469)
    assert.equal(failOutput.stdout, "")
    assert.equal(failOutput.stderr, "bg boom\n")
    const failInner = extractInner(server.scripts.at(-1)!)
    assert.ok(failInner.startsWith("$ProgressPreference = 'SilentlyContinue'\n"))
    assert.ok(failInner.includes("Invoke-Expression -Command 'BG_FAIL\n"))
    assert.ok(failInner.includes("if (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1 }"))
    assert.equal(server.probeCount() + server.subCheckCount(), probesAfterConnect)

    // Cancellation still uses the tree-kill command for the captured child PID.
    const cancelled = runner.cancel!({ sessionId: session.id, pid: successTask.pid } as any)
    assert.equal(cancelled, true)
    const killCommand = await server.waitForCommand((cmd) => cmd.includes("taskkill /PID 2468 /T /F"))
    assert.equal(killCommand, "taskkill /PID 2468 /T /F")
    await gateway.disconnect(session.id)
  })

  it("keeps cmd command/cwd/kill/transfer dialect past 10 min active window", async (t) => {
    const clock = installFakeClock(t, 20_000_000)
    const server = await createFakeServer("cmd")
    const gateway = new SSHGateway({ connectionTimeout: 5000 })
    const localDir = mkdtempSync(join(tmpdir(), "dialect-cmd-"))
    t.after(async () => {
      await gateway.disconnectAll()
      await server.cleanup()
      rmSync(localDir, { recursive: true, force: true })
    })

    const session = await gateway.connectByChain(chainFor(server, "cmd"))
    const connection = gateway.sessions.getConnection(session.id)!
    const hostId = connection.getHostId()
    assertHostIdPreserved(connection, server)
    assert.equal(getDialect(hostId).kind, "cmd")
    assert.equal(getSessionDialect(session.id)?.kind, "cmd")
    assert.equal(server.probeCount(), 1)
    assert.equal(server.subCheckCount(), 1)
    const probesAfterConnect = server.probeCount() + server.subCheckCount()

    clock.advance(TTL + 1)
    const runner = runnerFor(gateway)
    let out = ""
    const task = {
      id: "cmd-active",
      sessionId: session.id,
      hostId: "target-hash",
      connectionKey: "config",
      command: "echo LONG_38_0",
      timeoutMs: 5000,
      effectiveCwd: "C:\\Work Dir",
    } as any
    const result: any = await runner.start(task, (stdout: string) => { out += stdout })
    assert.equal(result.code, 0)
    assert.match(out, /LONG_38_0/)
    const command = server.commands.find((cmd) => cmd.startsWith("cmd /d /s /c "))!
    assert.ok(command, "expected cmd wrapper")
    assert.ok(command.includes('cd /d "C:\\Work Dir"'), command)
    assert.ok(command.includes("echo LONG_38_0"), command)
    assert.equal(server.probeCount() + server.subCheckCount(), probesAfterConnect)

    const resolved = await resolveRemoteCwd(connection.getFinalClient(), "C:\\Target", undefined, hostId)
    assert.equal(resolved, "C:\\Resolved\\Path")
    assert.ok(server.commands.some((cmd) => cmd.includes('cd /d "C:\\Target" && cd')))

    // Runner cancel kills with taskkill /T /F in cmd dialect.
    const cancelled = runner.cancel!({ sessionId: session.id, pid: 4321 } as any)
    assert.equal(cancelled, true)
    const killCommand = await server.waitForCommand((cmd) => cmd.includes("taskkill /PID 4321 /T /F"))
    assert.equal(killCommand, "taskkill /PID 4321 /T /F")
    assert.equal(server.commands.some((cmd) => /kill -TERM[^;]* 4321/.test(cmd)), false)

    const localFile = join(localDir, "cmd.txt")
    writeFileSync(localFile, "a\nb\n")
    const uploaded = await uploadFile(connection.getFinalClient(), localFile, "C:\\Remote Dir\\cmd.txt", {
      sessionKey: hostId,
      lineEnding: "auto",
      timeout: 5000,
    })
    assert.equal(uploaded.success, true)
    assert.equal(uploaded.finalPath, "C:/Remote Dir/cmd.txt")
    assert.equal(server.memFs.get("C:/Remote Dir/cmd.txt")?.toString("utf8"), "a\r\nb\r\n")
    assert.equal(server.probeCount() + server.subCheckCount(), probesAfterConnect)
  })

  it("warm reconnect binds without probe, unreferenced expiry reprobes, and two same-host refs survive delayed disconnect", async (t) => {
    const clock = installFakeClock(t, 30_000_000)
    const server = await createFakeServer("powershell")
    const gateway = new SSHGateway({ connectionTimeout: 5000 })
    t.after(async () => {
      await gateway.disconnectAll()
      await server.cleanup()
    })

    // First session performs fresh detection.
    const first = await gateway.connectByChain(chainFor(server, "first"))
    const firstConn = gateway.sessions.getConnection(first.id)!
    const hostId = firstConn.getHostId()
    assert.equal(server.probeCount(), 1)
    assert.equal(server.subCheckCount(), 1)
    const probeCallsAfterFresh = server.commands.length

    // Disconnect, then reconnect within TTL: warm cache binds without probing.
    await gateway.disconnect(first.id)
    assert.equal(getSessionDialect(first.id), undefined)
    assert.equal(getCachedDialect(hostId)?.kind, "powershell")
    clock.advance(60 * 1000)
    const warm = await gateway.connectByChain(chainFor(server, "warm"))
    assert.equal(getSessionDialect(warm.id)?.kind, "powershell")
    assert.equal(server.probeCount(), 1)
    assert.equal(server.subCheckCount(), 1)
    assert.equal(server.commands.length, probeCallsAfterFresh)

    // Two live same-host refs: second connection uses the referenced cache
    // past TTL without another probe.
    clock.advance(TTL + 1)
    const second = await gateway.connectByChain(chainFor(server, "second"))
    assert.notEqual(second.id, warm.id)
    assert.equal(gateway.sessions.getConnection(warm.id)!.getHostId(), hostId)
    assert.equal(gateway.sessions.getConnection(second.id)!.getHostId(), hostId)
    assert.equal(server.probeCount(), 1)
    assert.equal(getSessionDialect(second.id)?.kind, "powershell")

    // Delayed/duplicate disconnect event for the older session must not clear
    // the newer session's hold.
    const runner = runnerFor(gateway)
    const taskFor = (sessionId: string, id: string) => ({
      id,
      sessionId,
      hostId: "target-hash",
      connectionKey: "config",
      command: "echo LONG_38_0",
      timeoutMs: 5000,
    }) as any
    let out = ""
    const beforeDisconnect: any = await runner.start(taskFor(warm.id, "t-before"), (stdout: string) => { out += stdout })
    assert.equal(beforeDisconnect.code, 0)
    assert.match(out, /LONG_38_0/)
    await gateway.disconnect(warm.id)
    // Late disconnect event for warm must not touch second.
    gateway.sessions.emit("session-event", { type: "disconnected", sessionId: warm.id })
    assert.equal(getSessionDialect(second.id)?.kind, "powershell")
    assert.equal(getSessionDialect(warm.id), undefined)
    out = ""
    const afterDisconnect: any = await runner.start(taskFor(second.id, "t-after"), (stdout: string) => { out += stdout })
    assert.equal(afterDisconnect.code, 0)
    assert.match(out, /LONG_38_0/)
    assert.equal(server.probeCount(), 1)

    // Disconnect the last session -> unreferenced entry is older than the
    // original TTL (warm bind never refreshed it) and must expire/reprobe.
    await gateway.disconnect(second.id)
    assert.equal(getCachedDialect(hostId), undefined)
    assert.equal(getDialect(hostId).kind, "posix")
    const reconnect = await gateway.connectByChain(chainFor(server, "reconnect"))
    assert.equal(getSessionDialect(reconnect.id)?.kind, "powershell")
    assert.equal(server.probeCount(), 2)
    assert.equal(server.subCheckCount(), 2)
  })

  it("clears session hold on error/disconnect/explicit release and leaves no ghost when disconnecting while probing", async (t) => {
    const clock = installFakeClock(t, 40_000_000)
    const server = await createFakeServer("powershell")
    const gateway = new SSHGateway({ connectionTimeout: 5000 })
    t.after(async () => {
      await gateway.disconnectAll()
      await server.cleanup()
    })

    const session = await gateway.connectByChain(chainFor(server, "release"))
    const hostId = gateway.sessions.getConnection(session.id)!.getHostId()
    assert.equal(getSessionDialect(session.id)?.kind, "powershell")
    clock.advance(TTL + 1)
    // Explicit release clears only the session hold; cache is already past TTL.
    assert.equal(gateway.releaseSessionDialect(session.id), true)
    assert.equal(gateway.releaseSessionDialect(session.id), false)
    assert.equal(getSessionDialect(session.id), undefined)
    assert.equal(getDialect(hostId).kind, "posix")

    // Error event also clears a live hold.
    await gateway.disconnect(session.id)
    const errorSession = await gateway.connectByChain(chainFor(server, "error"))
    clock.advance(TTL + 1)
    assert.equal(getSessionDialect(errorSession.id)?.kind, "powershell")
    gateway.sessions.emit("session-event", { type: "error", sessionId: errorSession.id, error: "simulated" })
    assert.equal(getSessionDialect(errorSession.id), undefined)
    assert.equal(getDialect(gateway.sessions.getConnection(errorSession.id)!.getHostId()).kind, "posix")
    await gateway.disconnect(errorSession.id)

    // No ghost if disconnected while the probe is in flight.
    clearDialectCache()
    const delayServer = await createFakeServer("powershell", { deferProbe: true })
    t.after(async () => { await delayServer.cleanup() })
    const delayGateway = new SSHGateway({ connectionTimeout: 5000 })
    t.after(async () => { await delayGateway.disconnectAll() })
    let connectedSessionId = ""
    delayGateway.sessions.on("session-event", (event) => {
      if (event.type === "connected") connectedSessionId = event.sessionId
    })
    const connectPromise = delayGateway.connectByChain(chainFor(delayServer, "ghost"))
    await delayServer.waitForProbe()
    while (!connectedSessionId) await new Promise((resolve) => setTimeout(resolve, 5))
    const ghostHostId = `testuser@127.0.0.1:${delayServer.port}`
    await delayGateway.disconnect(connectedSessionId)
    delayServer.releaseProbe()
    await connectPromise
    assert.equal(getSessionDialect(connectedSessionId), undefined)
    assert.equal(getCachedDialect(ghostHostId), undefined)
    assert.equal(getDialect(ghostHostId).kind, "posix")
  })

  it("invalidates a pending probe when its captured connection is replaced under the same session id", async (t) => {
    installFakeClock(t, 50_000_000)
    const server = await createFakeServer("powershell", { deferProbe: true })
    const gateway = new SSHGateway({ connectionTimeout: 5000 })
    t.after(async () => {
      await gateway.disconnectAll()
      await server.cleanup()
    })
    let connectedSessionId = ""
    gateway.sessions.on("session-event", (event) => {
      if (event.type === "connected") connectedSessionId = event.sessionId
    })
    const connectPromise = gateway.connectByChain(chainFor(server, "identity"))
    await server.waitForProbe()
    while (!connectedSessionId) await new Promise((resolve) => setTimeout(resolve, 5))
    const hostId = `testuser@127.0.0.1:${server.port}`
    const manager = gateway.sessions as any
    const entry = manager.sessions.get(connectedSessionId)
    const original = entry.connection
    const replacement = {
      isConnected: () => true,
      getFinalClient: () => original.getFinalClient(),
      getFinalHost: () => original.getFinalHost(),
      getHostId: () => original.getHostId(),
      disconnect: async () => {},
    }
    entry.connection = replacement
    assert.notEqual(gateway.sessions.getConnection(connectedSessionId), original)
    server.releaseProbe()
    await connectPromise
    assert.equal(server.subCheckCount(), 0)
    assert.equal(getSessionDialect(connectedSessionId), undefined)
    assert.equal(getCachedDialect(hostId), undefined)
    assert.equal(getDialect(hostId).kind, "posix")
    entry.connection = original
    await gateway.disconnect(connectedSessionId)
  })

  it("explicit release during pending detection cannot restore a hold or host cache", async (t) => {
    installFakeClock(t, 55_000_000)
    const server = await createFakeServer("powershell", { deferProbe: true })
    const gateway = new SSHGateway({ connectionTimeout: 5000 })
    t.after(async () => {
      await gateway.disconnectAll()
      await server.cleanup()
    })
    let connectedSessionId = ""
    gateway.sessions.on("session-event", (event) => {
      if (event.type === "connected") connectedSessionId = event.sessionId
    })
    const connectPromise = gateway.connectByChain(chainFor(server, "pending-release"))
    await server.waitForProbe()
    while (!connectedSessionId) await new Promise((resolve) => setTimeout(resolve, 5))
    const hostId = `testuser@127.0.0.1:${server.port}`
    assert.equal(gateway.releaseSessionDialect(connectedSessionId), false)
    server.releaseProbe()
    await connectPromise
    assert.equal(server.subCheckCount(), 0)
    assert.equal(getSessionDialect(connectedSessionId), undefined)
    assert.equal(getCachedDialect(hostId), undefined)
    assert.equal(getDialect(hostId).kind, "posix")
    await gateway.disconnect(connectedSessionId)
  })

  it("clearDialectCache during pending detection prevents cache or hold resurrection", async (t) => {
    installFakeClock(t, 60_000_000)
    const server = await createFakeServer("powershell", { deferProbe: true })
    const gateway = new SSHGateway({ connectionTimeout: 5000 })
    t.after(async () => {
      await gateway.disconnectAll()
      await server.cleanup()
    })
    let connectedSessionId = ""
    gateway.sessions.on("session-event", (event) => {
      if (event.type === "connected") connectedSessionId = event.sessionId
    })
    const connectPromise = gateway.connectByChain(chainFor(server, "pending-clear"))
    await server.waitForProbe()
    while (!connectedSessionId) await new Promise((resolve) => setTimeout(resolve, 5))
    const hostId = `testuser@127.0.0.1:${server.port}`
    clearDialectCache()
    server.releaseProbe()
    await connectPromise
    assert.equal(server.subCheckCount(), 0)
    assert.equal(getSessionDialect(connectedSessionId), undefined)
    assert.equal(getCachedDialect(hostId), undefined)
    assert.equal(getDialect(hostId).kind, "posix")
    await gateway.disconnect(connectedSessionId)
  })
})
