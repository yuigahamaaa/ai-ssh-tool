import { describe, it, before, after } from "node:test"
import assert from "node:assert/strict"
import { writeFileSync, unlinkSync, existsSync, mkdirSync, readFileSync, symlinkSync } from "fs"
import { join } from "path"
import { tmpdir } from "os"
import { createHash } from "crypto"
import ssh2 from "ssh2"
import { SSHConnection } from "../connection.js"
import { uploadFile, downloadFile } from "../file-transfer.js"
import type { TransferResult } from "../file-transfer.js"
import type { SSHHostConfig } from "../types.js"

import { createStableEd25519KeyPair } from "./ssh-test-key.js"
import { clearDialectCache, putCachedDialect } from "../remote-dialect/cache.js"

const { Server } = ssh2
const hostKey = createStableEd25519KeyPair()
const memFs = new Map<string, Buffer>()
const remoteExecResults = new Map<string, { stdout: string, stderr: string }>()
const remoteExecQueue: Array<{ stdout: string, stderr?: string }> = []
/** 记录 server 收到的原始 exec 命令（wrapper 未解开），供方言断言使用。 */
const execCommands: string[] = []

function enqueueExecResponse(stdout: string, stderr = "") {
  remoteExecQueue.push({ stdout, stderr })
}

function unquoteShellSingle(value: string): string {
  return value.slice(1, -1).replace(/'\\''/g, "'")
}

/**
 * exec-task-manager wraps every exec as:
 *   echo "SSH_TOOL_PID:$$" >&2; exec sh -c '<shellQuoted command>'
 * Undo the wrapper so command matchers below see the original command.
 */
function unwrapExecCommand(raw: string): string {
  const prefix = `echo "SSH_TOOL_PID:$$" >&2; exec sh -c `
  if (!raw.startsWith(prefix)) return raw
  const quoted = raw.slice(prefix.length)
  if (!quoted.startsWith("'") || !quoted.endsWith("'")) return raw
  return quoted.slice(1, -1).replace(/'\\''/g, "'")
}

const sftpCalls: Array<{ action: string; from: string; to?: string }> = []

function createTestServer(): Promise<{
  server: InstanceType<typeof Server>
  port: number
  hostConfig: Omit<SSHHostConfig, "id">
  cleanup: () => Promise<void>
}> {
  return new Promise((resolve, reject) => {
    const server = new Server({ hostKeys: [hostKey.private] }, (client: any) => {
      client.on("authentication", (ctx: any) => {
        if (ctx.method === "password" && ctx.password === "testpass") ctx.accept()
        else ctx.reject()
      })
      client.on("ready", () => {
        client.on("session", (accept: any) => {
          const session = accept()
          session.on("pty", (accept: any) => { accept() })
          session.on("window-change", (accept: any) => { if (accept) accept() })
          session.on("shell", (accept: any) => {
            const stream = accept()
            stream.on("close", () => {})
          })
          session.on("exec", (acceptExec: any, _rejectExec: any, info: any) => {
            const stream = acceptExec()
            execCommands.push(String(info?.command ?? ""))
            const queuedResult = remoteExecQueue.shift()
            const testResult = remoteExecResults.get("test")
            if (queuedResult) {
              stream.write(queuedResult.stdout)
              stream.write(queuedResult.stderr ?? "")
            } else if (testResult) {
              stream.write(testResult.stdout)
              stream.write(testResult.stderr)
              remoteExecResults.delete("test")
            } else if (typeof info?.command === "string") {
              const command = unwrapExecCommand(info.command)
              const existsMatch = command.match(/test -e ('(?:'\\''|[^'])*'|"(?:\\.|[^"])*") && echo "YES" \|\| echo "NO"/)
              if (existsMatch) {
                const remotePath = existsMatch[1].startsWith("'")
                  ? unquoteShellSingle(existsMatch[1])
                  : JSON.parse(existsMatch[1])
                stream.write(memFs.has(remotePath) ? "YES\n" : "NO\n")
              } else {
                stream.write("ok\n")
              }
            } else {
              stream.write("ok\n")
            }
            stream.exit(0)
            stream.close()
          })
          session.on("sftp", (acceptSftp: any) => {
            const sftpStream = acceptSftp()
            const handles = new Map<number, { path: string; data?: Buffer; pos: number }>()
            let nextHandle = 1
            sftpStream.on("OPEN", (reqId: any, path: any, flags: any) => {
              const h = nextHandle++
              if (flags & 0x02) {
                handles.set(h, { path, data: Buffer.alloc(0), pos: 0 })
              } else {
                const data = memFs.get(path)
                if (data) handles.set(h, { path, data, pos: 0 })
                else { sftpStream.status(reqId, 2); return }
              }
              const buf = Buffer.alloc(4); buf.writeUInt32BE(h, 0); sftpStream.handle(reqId, buf)
            })
            sftpStream.on("READ", (reqId: any, handle: any, offset: any, len: any) => {
              const h = handle.readUInt32BE(0); const entry = handles.get(h)
              if (!entry?.data) { sftpStream.status(reqId, 2); return }
              if (offset >= entry.data.length) { sftpStream.status(reqId, 1); return }
              sftpStream.data(reqId, entry.data.subarray(offset, offset + len))
            })
            sftpStream.on("WRITE", (reqId: any, handle: any, offset: any, data: any) => {
              const h = handle.readUInt32BE(0); const entry = handles.get(h)
              if (!entry) { sftpStream.status(reqId, 2); return }
              const needed = offset + data.length
              if (!entry.data || entry.data.length < needed) {
                const grown = Buffer.alloc(needed); if (entry.data) entry.data.copy(grown); entry.data = grown
              }
              data.copy(entry.data, offset); sftpStream.status(reqId, 0)
            })
            sftpStream.on("CLOSE", (reqId: any, handle: any) => {
              const h = handle.readUInt32BE(0); const entry = handles.get(h)
              if (entry?.data && entry.path) memFs.set(entry.path, entry.data)
              handles.delete(h); sftpStream.status(reqId, 0)
            })
            sftpStream.on("RENAME", (reqId: any, oldPath: any, newPath: any) => {
              sftpCalls.push({ action: "rename", from: oldPath, to: newPath })
              if (memFs.has(newPath)) { sftpStream.status(reqId, 4); return }
              const data = memFs.get(oldPath)
              if (!data) { sftpStream.status(reqId, 2); return }
              memFs.set(newPath, data); memFs.delete(oldPath); sftpStream.status(reqId, 0)
            })
            const statPath = (reqId: any, path: any) => {
              const data = memFs.get(path)
              if (data) sftpStream.attrs(reqId, { mode: 0o100644, size: data.length, uid: 0, gid: 0, atime: 0, mtime: 0 })
              else sftpStream.status(reqId, 2)
            }
            sftpStream.on("STAT", statPath)
            sftpStream.on("LSTAT", (reqId: number, path: string) => {
              sftpCalls.push({ action: "lstat", from: path })
              statPath(reqId, path)
            })
            sftpStream.on("REMOVE", (reqId: any, path: string) => {
              sftpStream.status(reqId, memFs.delete(path) ? 0 : 2)
            })
            sftpStream.on("REALPATH", (reqId: any, path: any) => {
              sftpStream.name(reqId, [{ filename: path, longname: "", attrs: {} as any }])
            })
          })
        })
      })
    })
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address()
      if (!addr || typeof addr === "string") { reject(new Error("Failed")); return }
      resolve({
        server,
        port: addr.port,
        hostConfig: { name: "test", host: "127.0.0.1", port: addr.port, auth: { username: "testuser", password: "testpass" } },
        cleanup: () => new Promise<void>((res) => { memFs.clear(); server.close(() => setTimeout(res, 50)) }),
      })
    })
    server.on("error", reject)
  })
}

describe("File Transfer - Upload Basic", () => {
  let srv: Awaited<ReturnType<typeof createTestServer>>
  let conn: SSHConnection
  let tmpDir: string

  before(async () => {
    srv = await createTestServer()
    conn = new SSHConnection()
    await conn.connect({ chain: [{ id: "t1", ...srv.hostConfig }], timeout: 5000 })
    tmpDir = join(tmpdir(), "ssh-tool-test-upload")
    if (!existsSync(tmpDir)) mkdirSync(tmpDir, { recursive: true })
  })

  after(async () => {
    await conn.disconnect()
    await srv.cleanup()
  })

  it("uploads a small text file", async () => {
    const localPath = join(tmpDir, "test.txt")
    writeFileSync(localPath, "Hello World")
    memFs.clear()
    const result = await uploadFile(conn.getFinalClient(), localPath, "/remote/test.txt")
    assert.equal(result.success, true)
    assert.equal(result.size, 11)
    assert.equal(result.sourceBytes, 11)
    assert.equal(result.bytesTransferred, 11)
    assert.equal(result.verification?.sizeMatched, true)
    assert.equal(result.checksum?.algorithm, "sha256")
    assert.equal(result.checksum?.source, createHash("sha256").update("Hello World").digest("hex"))
    assert.ok(result.duration >= 0)
    assert.ok(memFs.has("/remote/test.txt"))
    assert.equal(memFs.get("/remote/test.txt")?.toString(), "Hello World")
  })

  it("uploads a file into an existing remote directory using the local basename", async () => {
    const localPath = join(tmpDir, "dir-target.txt")
    writeFileSync(localPath, "directory target")
    memFs.clear()
    enqueueExecResponse("NO\n")

    const result = await uploadFile(conn.getFinalClient(), localPath, "/remote/uploads/")

    assert.equal(result.success, true)
    assert.equal(result.path, "/remote/uploads/dir-target.txt")
    assert.equal(result.finalPath, "/remote/uploads/dir-target.txt")
    assert.equal(result.targetType, "file")
    assert.equal(result.action, "uploaded")
    assert.equal(memFs.get("/remote/uploads/dir-target.txt")?.toString(), "directory target")
  })

  it("uploads binary content", async () => {
    const localPath = join(tmpDir, "binary.bin")
    const data = Buffer.from([0x00, 0x01, 0x02, 0xFF, 0xFE])
    writeFileSync(localPath, data)
    memFs.clear()
    const result = await uploadFile(conn.getFinalClient(), localPath, "/remote/binary.bin")
    assert.equal(result.success, true)
    assert.deepEqual(memFs.get("/remote/binary.bin"), data)
  })

  it("reports progress via callback", async () => {
    const localPath = join(tmpDir, "test.txt")
    writeFileSync(localPath, "Progress test data")
    const progressEvents: number[] = []
    await uploadFile(conn.getFinalClient(), localPath, "/remote/progress.txt", {
      onProgress: (p) => { progressEvents.push(p.percent) },
    })
    assert.ok(progressEvents.length > 0)
  })
})

describe("File Transfer - Overwrite Strategies", () => {
  let srv: Awaited<ReturnType<typeof createTestServer>>
  let conn: SSHConnection
  let tmpDir: string

  before(async () => {
    srv = await createTestServer()
    conn = new SSHConnection()
    await conn.connect({ chain: [{ id: "t1", ...srv.hostConfig }], timeout: 5000 })
    tmpDir = join(tmpdir(), "ssh-tool-test-overwrite")
    if (!existsSync(tmpDir)) mkdirSync(tmpDir, { recursive: true })
  })

  after(async () => {
    await conn.disconnect()
    await srv.cleanup()
  })

  it("overwrites existing file by default", async () => {
    const localPath = join(tmpDir, "overwrite.txt")
    writeFileSync(localPath, "new content")
    memFs.set("/remote/overwrite.txt", Buffer.from("old content"))
    const result = await uploadFile(conn.getFinalClient(), localPath, "/remote/overwrite.txt", { overwrite: "overwrite" })
    assert.equal(result.success, true)
    assert.equal(memFs.get("/remote/overwrite.txt")?.toString(), "new content")
  })

  it("skips existing file with skip strategy", async () => {
    const localPath = join(tmpDir, "skip.txt")
    writeFileSync(localPath, "new content")
    memFs.set("/remote/skip.txt", Buffer.from("old content"))
    const result = await uploadFile(conn.getFinalClient(), localPath, "/remote/skip.txt", { overwrite: "skip" })
    assert.equal(result.success, true)
    assert.equal(result.size, 0)
    assert.equal(result.action, "skipped")
    assert.equal(result.skipped, true)
    assert.equal(result.finalPath, "/remote/skip.txt")
    assert.equal(memFs.get("/remote/skip.txt")?.toString(), "old content")
  })

  it("reports resolved finalPath when skipping upload into a directory target", async () => {
    const localPath = join(tmpDir, "skip-dir-target.txt")
    writeFileSync(localPath, "new content")
    memFs.set("/remote/uploads/skip-dir-target.txt", Buffer.from("old content"))

    const result = await uploadFile(conn.getFinalClient(), localPath, "/remote/uploads/", { overwrite: "skip" })

    assert.equal(result.success, true)
    assert.equal(result.action, "skipped")
    assert.equal(result.skipped, true)
    assert.equal(result.path, "/remote/uploads/skip-dir-target.txt")
    assert.equal(result.finalPath, "/remote/uploads/skip-dir-target.txt")
    assert.equal(result.requestedPath, "/remote/uploads/")
    assert.equal(memFs.get("/remote/uploads/skip-dir-target.txt")?.toString(), "old content")
  })

  it("uses acknowledged SFTP backup and stage renames in a PowerShell session", async () => {
    putCachedDialect("u@h:22", { kind: "powershell", sub: "powershell", detectedAt: Date.now() })
    try {
      const localPath = join(tmpDir, "ps-backup.txt")
      writeFileSync(localPath, "new content")
      memFs.set("/remote/ps-backup.txt", Buffer.from("old content"))
      execCommands.length = 0
      sftpCalls.length = 0
      const result = await uploadFile(conn.getFinalClient(), localPath, "/remote/ps-backup.txt", {
        overwrite: "backup",
        sessionKey: "u@h:22",
      })
      assert.equal(result.success, true)
      assert.equal(result.backupPath, "/remote/ps-backup.txt.bak")
      assert.equal(memFs.get("/remote/ps-backup.txt.bak")?.toString(), "old content")
      assert.equal(memFs.get("/remote/ps-backup.txt")?.toString(), "new content")
      const renames = sftpCalls.filter(({ action }) => action === "rename")
      assert.equal(renames[0]?.from, "/remote/ps-backup.txt")
      assert.equal(renames[0]?.to, "/remote/ps-backup.txt.bak")
      assert.match(renames[1]?.from ?? "", /\.ssh-tool-tmp-/)
      assert.equal(renames[1]?.to, "/remote/ps-backup.txt")
      assert.deepEqual(execCommands, [])
    } finally {
      clearDialectCache()
    }
  })
})

describe("File Transfer - Line Ending Conversion", () => {
  let srv: Awaited<ReturnType<typeof createTestServer>>
  let conn: SSHConnection
  let tmpDir: string

  before(async () => {
    srv = await createTestServer()
    conn = new SSHConnection()
    await conn.connect({ chain: [{ id: "t1", ...srv.hostConfig }], timeout: 5000 })
    tmpDir = join(tmpdir(), "ssh-tool-test-lineendings")
    if (!existsSync(tmpDir)) mkdirSync(tmpDir, { recursive: true })
  })

  after(async () => {
    await conn.disconnect()
    await srv.cleanup()
  })

  it("converts LF to CRLF when specified", async () => {
    const localPath = join(tmpDir, "lf.txt")
    writeFileSync(localPath, "line1\nline2\nline3", "utf8")
    memFs.clear()
    const result = await uploadFile(conn.getFinalClient(), localPath, "/remote/lf.txt", { lineEnding: "crlf" })
    assert.equal(result.success, true)
    const content = memFs.get("/remote/lf.txt")?.toString()
    assert.ok(content?.includes("\r\n"))
    assert.equal(content?.includes("\0"), false)
  })

  it("preserves binary mode", async () => {
    const localPath = join(tmpDir, "binary2.bin")
    const data = Buffer.from([0x0d, 0x0a, 0x0a, 0x0d])
    writeFileSync(localPath, data)
    memFs.clear()
    const result = await uploadFile(conn.getFinalClient(), localPath, "/remote/binary2.bin", { lineEnding: "binary" })
    assert.equal(result.success, true)
    assert.deepEqual(memFs.get("/remote/binary2.bin"), data)
  })
})

describe("File Transfer - Symbolic Links", () => {
  let srv: Awaited<ReturnType<typeof createTestServer>>
  let conn: SSHConnection
  let tmpDir: string

  before(async () => {
    srv = await createTestServer()
    conn = new SSHConnection()
    await conn.connect({ chain: [{ id: "t1", ...srv.hostConfig }], timeout: 5000 })
    tmpDir = join(tmpdir(), "ssh-tool-test-symlinks")
    if (!existsSync(tmpDir)) mkdirSync(tmpDir, { recursive: true })
  })

  after(async () => {
    await conn.disconnect()
    await srv.cleanup()
  })

  it("skips symbolic link when skipSymlinks is true", async () => {
    const targetPath = join(tmpDir, "real.txt")
    const symlinkPath = join(tmpDir, "link.txt")
    writeFileSync(targetPath, "target content")
    try { symlinkSync(targetPath, symlinkPath) } catch {}
    memFs.clear()
    const result = await uploadFile(conn.getFinalClient(), symlinkPath, "/remote/link.txt", { skipSymlinks: true })
    assert.equal(result.success, true)
    assert.equal(result.size, 0)
  })
})

describe("File Transfer - Download Basic", () => {
  let srv: Awaited<ReturnType<typeof createTestServer>>
  let conn: SSHConnection
  let tmpDir: string

  before(async () => {
    srv = await createTestServer()
    conn = new SSHConnection()
    await conn.connect({ chain: [{ id: "t1", ...srv.hostConfig }], timeout: 5000 })
    tmpDir = join(tmpdir(), "ssh-tool-test-download")
    if (!existsSync(tmpDir)) mkdirSync(tmpDir, { recursive: true })
    memFs.set("/remote/download.txt", Buffer.from("downloaded content"))
  })

  after(async () => {
    await conn.disconnect()
    await srv.cleanup()
    try { unlinkSync(join(tmpDir, "download.txt")) } catch {}
  })

  it("downloads an existing file", async () => {
    const localPath = join(tmpDir, "download.txt")
    const result = await downloadFile(conn.getFinalClient(), "/remote/download.txt", localPath)
    assert.equal(result.success, true)
    assert.equal(result.sourceBytes, "downloaded content".length)
    assert.equal(result.bytesTransferred, "downloaded content".length)
    assert.equal(result.verification?.sizeMatched, true)
    assert.equal(result.checksum?.algorithm, "sha256")
    assert.equal(result.checksum?.destination, createHash("sha256").update("downloaded content").digest("hex"))
    assert.ok(existsSync(localPath))
  })

  it("downloads a file into an existing local directory using the remote basename", async () => {
    const localDir = join(tmpDir, "downloads")
    mkdirSync(localDir, { recursive: true })
    memFs.set("/remote/nested/report.txt", Buffer.from("report content"))

    const result = await downloadFile(conn.getFinalClient(), "/remote/nested/report.txt", localDir)

    const expectedPath = join(localDir, "report.txt")
    assert.equal(result.success, true)
    assert.equal(result.path, expectedPath)
    assert.equal(readFileSync(expectedPath, "utf8"), "report content")
  })

  it("uses a no-follow SFTP probe when the session dialect is PowerShell", async () => {
    putCachedDialect("u@h:22", { kind: "powershell", sub: "powershell", detectedAt: Date.now() })
    try {
      execCommands.length = 0
      sftpCalls.length = 0
      memFs.set("/remote/win.txt", Buffer.from("win data"))
      const localPath = join(tmpDir, `dl-win-${Date.now()}.txt`)
      try {
        const result = await downloadFile(conn.getFinalClient(), "/remote/win.txt", localPath, {
          skipSymlinks: true,
          sessionKey: "u@h:22",
        })
        assert.equal(result.success, true)
      } finally {
        try { unlinkSync(localPath) } catch {}
      }
      assert.ok(sftpCalls.some(({ action, from }) => action === "lstat" && from === "/remote/win.txt"))
      assert.deepEqual(execCommands, [])
    } finally {
      clearDialectCache()
    }
  })
})

describe("File Transfer - Download Overwrite Strategies", () => {
  let srv: Awaited<ReturnType<typeof createTestServer>>
  let conn: SSHConnection
  let tmpDir: string

  before(async () => {
    srv = await createTestServer()
    conn = new SSHConnection()
    await conn.connect({ chain: [{ id: "t1", ...srv.hostConfig }], timeout: 5000 })
    tmpDir = join(tmpdir(), "ssh-tool-test-download-overwrite")
    if (!existsSync(tmpDir)) mkdirSync(tmpDir, { recursive: true })
  })

  after(async () => {
    await conn.disconnect()
    await srv.cleanup()
  })

  it("renames local download target when requested", async () => {
    const localPath = join(tmpDir, "rename.txt")
    writeFileSync(localPath, "old local content")
    try { unlinkSync(`${localPath}.1`) } catch {}
    memFs.set("/remote/rename.txt", Buffer.from("new remote content"))

    const result = await downloadFile(conn.getFinalClient(), "/remote/rename.txt", localPath, { overwrite: "rename" })

    assert.equal(result.success, true)
    assert.equal(result.action, "downloaded")
    assert.equal(result.overwriteStrategy, "rename")
    assert.equal(result.renamed, true)
    assert.equal(result.requestedPath, localPath)
    assert.equal(result.finalPath, `${localPath}.1`)
    assert.equal(result.path, `${localPath}.1`)
    assert.equal(readFileSync(localPath, "utf8"), "old local content")
    assert.equal(readFileSync(`${localPath}.1`, "utf8"), "new remote content")
  })

  it("reports backup metadata when backing up local download target", async () => {
    const localPath = join(tmpDir, "backup.txt")
    const backupPath = `${localPath}.bak`
    writeFileSync(localPath, "old local content")
    try { unlinkSync(backupPath) } catch {}
    memFs.set("/remote/backup.txt", Buffer.from("new remote content"))

    const result = await downloadFile(conn.getFinalClient(), "/remote/backup.txt", localPath, { overwrite: "backup" })

    assert.equal(result.success, true)
    assert.equal(result.action, "downloaded")
    assert.equal(result.overwriteStrategy, "backup")
    assert.equal(result.backupPath, backupPath)
    assert.equal(result.overwritten, false)
    assert.equal(readFileSync(backupPath, "utf8"), "old local content")
    assert.equal(readFileSync(localPath, "utf8"), "new remote content")
  })
})

describe("File Transfer - TransferResult structure", () => {
  it("has all required fields", () => {
    const result: TransferResult = { success: true, path: "/test", size: 100, duration: 50 }
    assert.equal(result.success, true)
    assert.equal(result.path, "/test")
    assert.equal(result.size, 100)
    assert.equal(result.duration, 50)
    assert.equal(result.error, undefined)
  })

  it("supports error field", () => {
    const result: TransferResult = { success: false, path: "/fail", size: 0, duration: 10, error: "disk full" }
    assert.equal(result.success, false)
    assert.equal(result.error, "disk full")
  })
})
