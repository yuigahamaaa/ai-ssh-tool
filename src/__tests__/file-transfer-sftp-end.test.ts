import { describe, it, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import { Readable, Writable } from "stream"
import { EventEmitter } from "events"
import { mkdirSync, rmSync, writeFileSync } from "fs"
import { join } from "path"
import { tmpdir } from "os"
import { uploadFile, downloadFile } from "../file-transfer.js"

/**
 * P2-1: verify sftp.end() is invoked exactly once on every code path,
 * including errors that occur mid-stream. A leaking sftp session can hold
 * the SSH channel open and starve subsequent transfers.
 */

class FakeSftp extends EventEmitter {
  endCalls = 0
  endThrows = false
  createWriteStreamThrows = false
  end() {
    this.endCalls += 1
    if (this.endThrows) throw new Error("end failed")
  }
  files = new Map<string, Buffer>([["/remote/x", Buffer.from("hello world")]])
  createReadStream(path: string): Readable {
    return Readable.from([this.files.get(path)!])
  }
  createWriteStream(path: string): Writable {
    if (this.createWriteStreamThrows) throw new Error("create stream boom")
    const chunks: Buffer[] = []
    const writable = new Writable({
      write(chunk, _enc, cb) { chunks.push(chunk); cb() },
      final: (cb) => { this.files.set(path, Buffer.concat(chunks)); cb() },
    })
    process.nextTick(() => writable.emit("open"))
    return writable
  }
  stat(path: string, cb: any) {
    const data = this.files.get(path)
    if (!data) return cb(Object.assign(new Error("No such file"), { code: 2 }))
    cb(null, { size: data.length, mode: 0o100644 })
  }
  rename(from: string, to: string, cb: any) {
    this.files.set(to, this.files.get(from)!)
    this.files.delete(from)
    cb()
  }
  unlink(path: string, cb: any) { this.files.delete(path); cb() }
  fastGet(_remotePath: string, _localPath: string, _opts: any, cb: any) {
    // Unused by uploadFile path
    cb(new Error("not used"))
  }
  fastPut(_localPath: string, _remotePath: string, _opts: any, cb: any) {
    cb(new Error("not used"))
  }
}

function makeFakeClient(sftp: FakeSftp): any {
  return {
    sftp: (_cb: any) => _cb(null, sftp),
  }
}

let testDir = ""

beforeEach(() => {
  testDir = join(tmpdir(), `ssh-tool-p2-1-${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2)}`)
  mkdirSync(testDir, { recursive: true })
})

afterEach(() => {
  try { rmSync(testDir, { recursive: true, force: true }) } catch {}
})

describe("file-transfer P2-1: sftp.end() always released", () => {
  it("times out while the SFTP channel is opening", async () => {
    const localPath = join(testDir, "open-timeout.txt")
    const client = { sftp: () => {} }
    await assert.rejects(
      () => downloadFile(client as any, "/remote/x", localPath, { timeout: 15 }),
      /SFTP open timed out/,
    )
  })

  it("uploadFile calls sftp.end() on success", async () => {
    const sftp = new FakeSftp()
    const localPath = join(testDir, "direct-success.txt")
    writeFileSync(localPath, "small content")
    const client = makeFakeClient(sftp)
    const result = await uploadFile(client as any, localPath, "/remote/x", undefined)
    assert.equal(result.success, true)
    assert.ok(sftp.endCalls >= 1, "sftp.end() should have been called on success")
  })

  it("uploadFile sftp.end() tolerates end() throwing", async () => {
    const sftp = new FakeSftp()
    sftp.endThrows = true
    const localPath = join(testDir, "direct-throws.txt")
    writeFileSync(localPath, "small content")
    const client = makeFakeClient(sftp)
    // Should not throw even though sftp.end() throws inside finally
    const result = await uploadFile(client as any, localPath, "/remote/x", undefined)
    assert.equal(result.success, true)
    assert.ok(sftp.endCalls >= 1)
  })

  it("uploadFile calls sftp.end() when createWriteStream throws synchronously", async () => {
    const sftp = new FakeSftp()
    sftp.createWriteStreamThrows = true
    const localPath = join(testDir, "direct-create-stream-throws.txt")
    writeFileSync(localPath, "small content")
    const client = makeFakeClient(sftp)
    await assert.rejects(
      uploadFile(client as any, localPath, "/remote/x", undefined),
      /create stream boom/,
    )
    assert.equal(sftp.endCalls, 1, "sftp.end() should be called exactly once on sync createWriteStream error")
  })

  it("downloadFile calls sftp.end() on success", async () => {
    const sftp = new FakeSftp()
    const client = makeFakeClient(sftp)
    const localPath = join(testDir, "download-success.txt")
    const result = await downloadFile(client as any, "/remote/x", localPath, undefined)
    assert.equal(result.success, true)
    assert.ok(sftp.endCalls >= 1, "sftp.end() should have been called on download success")
  })

  it("downloadFile calls sftp.end() even when stat fails (no leak)", async () => {
    const sftp = new FakeSftp()
    sftp.stat = (_p: string, cb: any) => cb(new Error("stat boom"))
    const client = makeFakeClient(sftp)
    const localPath = join(testDir, "download-stat-err.txt")
    await assert.rejects(
      downloadFile(client as any, "/remote/missing", localPath, undefined),
      /stat boom/,
    )
    assert.equal(sftp.endCalls, 1, "sftp.end() should have been called exactly once on stat error")
  })
})
