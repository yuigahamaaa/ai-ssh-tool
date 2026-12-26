import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable, Writable } from "node:stream"
import { afterEach, beforeEach, describe, it } from "node:test"
import type { Client } from "ssh2"
import { downloadFile, downloadFolder, uploadFile, uploadFolder } from "../file-transfer.js"
import { clearDialectCache, putCachedDialect } from "../remote-dialect/cache.js"

const target = "C:/remote dir/file name.txt"
const host = "test@mock:22"
const options = { sessionKey: host, overwrite: "backup" as const, timeout: 2500 }
const missing = () => Object.assign(new Error("No such file"), { code: 2 })
const refused = (name: string) => Object.assign(new Error(name), { code: 4 })
const hash = (text: string) => createHash("sha256").update(text).digest("hex")

class MemorySftp extends EventEmitter {
  files = new Map<string, Buffer>()
  directories = new Set(["C:/remote dir"])
  events: string[] = []
  moves: Array<[string, string]> = []
  beforeStat?: (path: string) => Error | undefined
  beforeWrite?: (path: string) => Error | undefined
  onRead?: (path: string, data: Buffer) => Buffer
  renameHook?: (source: string, to: string, commit: () => void, cb: (error?: Error) => void) => void
  endCalls = 0

  client(): Client { return { sftp: (cb: any) => cb(undefined, this) } as Client }
  end(): void { this.endCalls++ }
  stat(path: string, cb: (err?: Error, result?: unknown) => void): void {
    const error = this.beforeStat?.(path)
    if (error) return cb(error)
    const data = this.files.get(path)
    if (this.directories.has(path)) cb(undefined, { mode: 0o040755, size: 0 })
    else if (data) cb(undefined, { mode: 0o100644, size: data.length })
    else cb(missing())
  }
  lstat = this.stat
  createReadStream(path: string): Readable {
    this.events.push(`read ${path}`)
    const data = this.files.get(path)
    if (!data) throw missing()
    return Readable.from([this.onRead?.(path, data) ?? data])
  }
  createWriteStream(path: string): Writable {
    this.events.push(`write ${path}`)
    const error = this.beforeWrite?.(path)
    if (this.files.has(path)) throw refused("exclusive open failed")
    this.files.set(path, Buffer.alloc(0))
    const stream = new Writable({
      write: (data, _encoding, cb) => {
        if (error) return cb(error)
        this.files.set(path, Buffer.concat([this.files.get(path)!, data]))
        cb()
      },
    })
    process.nextTick(() => stream.emit("open"))
    return stream
  }
  unlink(path: string, cb: (err?: Error) => void): void { this.files.delete(path); cb() }
  rmdir(path: string, cb: (err?: Error) => void): void { this.directories.delete(path); cb() }
  mkdir(path: string, _opts: object, cb: (err?: Error) => void): void {
    if (this.directories.has(path)) return cb(refused("directory exists"))
    this.directories.add(path)
    cb()
  }
  readdir(path: string, cb: (err?: Error, entries?: unknown[]) => void): void {
    const prefix = path + "/"
    const children = [...this.directories, ...this.files.keys()].filter((entry) =>
      entry.startsWith(prefix) && !entry.slice(prefix.length).includes("/"),
    )
    cb(undefined, children.map((entry) => ({ filename: entry.slice(prefix.length) })))
  }
  rename(from: string, to: string, cb: (err?: Error) => void): void {
    this.events.push(`rename ${from}`)
    this.moves.push([from, to])
    if (this.files.has(to) || this.directories.has(to)) return cb(refused("rename would overwrite"))
    if (!this.files.has(from) && !this.directories.has(from)) return cb(missing())
    const commit = () => {
      for (const dir of [...this.directories]) {
        if (dir === from || dir.startsWith(from + "/")) {
          this.directories.delete(dir)
          this.directories.add(to + dir.slice(from.length))
        }
      }
      for (const [file, data] of [...this.files]) {
        if (file === from || file.startsWith(from + "/")) {
          this.files.delete(file)
          this.files.set(to + file.slice(from.length), data)
        }
      }
    }
    if (this.renameHook) return this.renameHook(from, to, commit, cb)
    commit()
    cb()
  }
}

describe("staged transfer publication", () => {
  let root: string
  let source: string
  let remote: MemorySftp

  beforeEach(() => {
    putCachedDialect(host, { kind: "cmd", sub: "cmd", detectedAt: Date.now() })
    root = mkdtempSync(join(tmpdir(), "publish unit "))
    source = join(root, "source file.txt")
    writeFileSync(source, "a\nb\n")
    remote = new MemorySftp()
    remote.files.set(target, Buffer.from("old"))
  })
  afterEach(() => {
    clearDialectCache()
    rmSync(root, { recursive: true, force: true })
  })

  const upload = (server: MemorySftp, file: string, extra: object = {}) =>
    uploadFile(server.client(), file, target, { ...options, ...extra })
  const assertOriginal = (server: MemorySftp) => {
    assert.equal(server.files.get(target)?.toString(), "old")
    assert.equal(server.files.has(target + ".bak"), false)
    assert.equal(server.endCalls, 1)
  }

  it("fails preflight without opening a stage or moving the destination", async () => {
    remote.beforeStat = () => refused("preflight denied")
    await assert.rejects(upload(remote, source), /preflight denied/)
    assertOriginal(remote)
    assert.deepEqual(remote.events, [])
  })

  it("leaves the original untouched when starting the source read fails", async () => {
    rmSync(source)
    await assert.rejects(upload(remote, source), /ENOENT/)
    assert.equal(remote.files.get(target)?.toString(), "old")
    assert.deepEqual(remote.events, [])
  })

  it("cleans an opened stage after a write failure, with no backup or publication", async () => {
    remote.beforeWrite = () => new Error("write failed")
    await assert.rejects(upload(remote, source), /write failed/)
    assertOriginal(remote)
    assert.deepEqual([...remote.files.keys()], [target])
    assert.deepEqual(remote.moves, [])
  })

  it("refuses same-size corrupted destination data before backup", async () => {
    remote.onRead = (_path, data) => Buffer.alloc(data.length, 88)
    await assert.rejects(upload(remote, source), /checksum verification/)
    assertOriginal(remote)
    assert.deepEqual(remote.moves, [])
  })

  it("keeps the original intact on backup rejection", async () => {
    remote.renameHook = (_from, _to, _commit, cb) => cb(refused("backup rejected"))
    await assert.rejects(upload(remote, source), /backup rejected/)
    assertOriginal(remote)
    assert.deepEqual(remote.moves, [[target, target + ".bak"]])
    assert.deepEqual([...remote.files.keys()], [target])
  })

  it("restores the original after a confirmed publication failure without replay", async () => {
    remote.renameHook = (from, to, commit, cb) => {
      if (from.includes(".ssh-tool-tmp-") && to === target) return cb(refused("publish rejected"))
      commit()
      cb()
    }
    await assert.rejects(upload(remote, source), /publish rejected/)
    assertOriginal(remote)
    assert.equal(remote.moves.length, 3)
    assert.deepEqual(remote.moves[2], [target + ".bak", target])
    assert.deepEqual([...remote.files.keys()], [target])
  })

  it("keeps the result unknown when the publish acknowledgement is lost and never retries", async () => {
    remote.renameHook = (_from, to, commit, cb) => {
      commit()
      if (to !== target) cb()
    }
    await assert.rejects(upload(remote, source, { timeout: 90 }), /outcome unknown.*file name\.txt\.bak/i)
    assert.equal(remote.files.get(target)?.toString(), "a\nb\n")
    assert.equal(remote.files.get(target + ".bak")?.toString(), "old")
    assert.equal(remote.moves.length, 2)
    assert.equal(remote.endCalls, 1)
  })

  it("leaves the verified stage available when the backup acknowledgement is lost", async () => {
    remote.renameHook = (_from, _to, commit) => { commit() }
    await assert.rejects(upload(remote, source, { timeout: 90 }), /outcome unknown.*SFTP backup/i)
    assert.equal(remote.files.get(target + ".bak")?.toString(), "old")
    assert.ok([...remote.files.keys()].some((p) => p.includes(".ssh-tool-tmp-")))
    assert.equal(remote.files.has(target), false)
    assert.equal(remote.moves.length, 1)
  })

  it("ends an SFTP channel that arrives after the deadline without starting transfer", async () => {
    let deliver: ((err?: Error, channel?: MemorySftp) => void) | undefined
    const client = { sftp: (cb: typeof deliver) => { deliver = cb } } as unknown as Client
    await assert.rejects(uploadFile(client, source, target, { timeout: 15 }), /SFTP open timed out/)
    deliver?.(undefined, remote)
    assertOriginal(remote)
    assert.deepEqual(remote.events, [])
  })

  it("does not start another phase after the data transfer used the deadline", async () => {
    await assert.rejects(upload(remote, source, {
      timeout: 90,
      onProgress: () => { const until = Date.now() + 120; while (Date.now() < until) { /* blocked producer */ } },
    }), /timed out/)
    assertOriginal(remote)
    assert.deepEqual(remote.moves, [])
  })

  it("retains existing backups and counts converted source and destination bytes and checksums", async () => {
    remote.files.set(target + ".bak", Buffer.from("older backup"))
    for (const fileSizeThreshold of [0, 1024]) {
      const result = await upload(remote, source, { lineEnding: "crlf", fileSizeThreshold })
      assert.equal(result.sourceBytes, 4)
      assert.equal(result.bytesTransferred, 6)
      assert.deepEqual(result.checksum, { algorithm: "sha256", source: hash("a\nb\n"), destination: hash("a\r\nb\r\n") })
      assert.deepEqual(result.verification, { sizeMatched: true, checksumMatched: true })
    }
    assert.equal(remote.files.get(target + ".bak")?.toString(), "older backup")
    assert.equal(remote.files.get(target + ".bak.1")?.toString(), "old")
    assert.ok(remote.events.findIndex((event) => event.startsWith("read ")) < remote.events.findIndex((event) => event.startsWith("rename ")))
  })

  it("rejects a changed destination before backup", async () => {
    await assert.rejects(upload(remote, source, { onProgress: () => remote.files.set(target, Buffer.from("changed content")) }),
      /Destination changed during transfer/)
    assert.equal(remote.files.get(target)?.toString(), "changed content")
    assert.deepEqual(remote.moves, [])
  })

  it("checks a truncated download before replacing or backing up the local target", async () => {
    const local = join(root, "local destination.txt")
    writeFileSync(local, "old local")
    remote.onRead = (_path, data) => data.subarray(0, data.length - 1)
    await assert.rejects(downloadFile(remote.client(), target, local, options), /Source size changed/)
    assert.equal(readFileSync(local, "utf8"), "old local")
    assert.deepEqual(readdirSync(root).sort(), ["local destination.txt", "source file.txt"])
  })

  it("follows a directory symlink in a remote parent without replacing the link", async () => {
    const parent = "C:/linked parent"
    const dir = join(root, "local tree")
    mkdirSync(dir)
    writeFileSync(join(dir, "new.txt"), "new")
    remote.directories.add(parent)
    const lstat = remote.lstat.bind(remote)
    remote.lstat = (path, cb) => path === parent ? cb(undefined, { mode: 0o120777, size: 0 }) : lstat(path, cb)
    const report = await uploadFolder(remote.client(), dir, parent + "/tree", options)
    assert.equal(report.success, true, report.error)
    assert.equal(remote.files.get(parent + "/tree/new.txt")?.toString(), "new")
    assert.ok(remote.moves.every(([from, to]) => from !== parent && to !== parent))
  })

  for (const targetType of ["file", "missing", "final link"] as const) {
    it(`rejects a remote symlink with ${targetType} at the checked path`, async () => {
      const dir = join(root, "local tree")
      mkdirSync(dir)
      const parent = "C:/linked parent"
      const destination = parent + "/tree"
      if (targetType === "file") remote.files.set(parent, Buffer.from("not a directory"))
      if (targetType === "final link") {
        remote.directories.add(parent)
        remote.directories.add(destination)
      }
      const link = targetType === "final link" ? destination : parent
      const lstat = remote.lstat.bind(remote)
      remote.lstat = (path, cb) => path === link ? cb(undefined, { mode: 0o120777, size: 0 }) : lstat(path, cb)
      const report = await uploadFolder(remote.client(), dir, destination, options)
      assert.equal(report.success, false)
      assert.match(report.error ?? "", targetType === "final link" ? /Cannot replace symlink/ : /Remote parent is not a directory/)
      assert.deepEqual(remote.moves, [])
    })
  }

  it("merges unrelated old files while publishing a verified Windows SFTP directory", async () => {
    const dir = join(root, "new tree")
    mkdirSync(dir)
    writeFileSync(join(dir, "overwrite.txt"), "new")
    const destination = "C:/remote dir/existing tree"
    remote.directories.add(destination)
    remote.files.set(destination + "/overwrite.txt", Buffer.from("old"))
    remote.files.set(destination + "/keep.txt", Buffer.from("keep"))
    const report = await uploadFolder(remote.client(), dir, destination, { ...options, overwrite: "overwrite" })
    assert.equal(report.success, true, report.error)
    assert.equal(remote.files.get(destination + "/overwrite.txt")?.toString(), "new")
    assert.equal(remote.files.get(destination + "/keep.txt")?.toString(), "keep")
    assert.ok([...remote.directories, ...remote.files.keys()].every((path) => !path.includes(".ssh-tool-tmp-")))
  })

  it("does not replace a Windows SFTP directory when a child transfer fails", async () => {
    const dir = join(root, "failing tree")
    mkdirSync(dir)
    writeFileSync(join(dir, "new.txt"), "new")
    const destination = "C:/remote dir/existing tree"
    remote.directories.add(destination)
    remote.files.set(destination + "/keep.txt", Buffer.from("keep"))
    remote.beforeWrite = () => new Error("write denied")
    const report = await uploadFolder(remote.client(), dir, destination, options)
    assert.equal(report.success, false)
    assert.match(report.error ?? "", /write denied/)
    assert.equal(remote.files.get(destination + "/keep.txt")?.toString(), "keep")
    assert.deepEqual(remote.moves, [])
  })

  it("fails a POSIX extraction without clearing the destination or retrying extraction", async () => {
    const dir = join(root, "tar source")
    mkdirSync(dir)
    writeFileSync(join(dir, "one file.txt"), "new")
    const destination = "/remote dir/existing tree"
    remote.directories.add("/remote dir")
    remote.directories.add(destination)
    remote.files.set(destination + "/keep.txt", Buffer.from("keep"))
    const commands: string[] = []
    const client = Object.assign(remote.client(), {
      exec(command: string, cb: (err: undefined, channel: EventEmitter) => void) {
        commands.push(command)
        const channel = Object.assign(new EventEmitter(), {
          stderr: new EventEmitter(),
          close() { channel.emit("close", 2) },
        })
        cb(undefined, channel)
        process.nextTick(() => channel.emit("close", 2))
      },
    })
    const report = await uploadFolder(client, dir, destination, { timeout: 2500, overwrite: "overwrite" })
    assert.equal(report.success, false)
    assert.match(report.error ?? "", /Failed to extract/)
    assert.equal(remote.files.get(destination + "/keep.txt")?.toString(), "keep")
    assert.equal(commands.length, 1)
    assert.match(commands[0], /tar -xzf '\/remote dir\/\.ssh-tool-tmp-/)
    assert.deepEqual(remote.moves, [])
    assert.ok([...remote.directories, ...remote.files.keys()].every((path) => !path.includes(".ssh-tool-tmp-")))
  })

  it("closes a POSIX extraction channel that opens after the deadline", async () => {
    const dir = join(root, "tar source")
    mkdirSync(dir)
    writeFileSync(join(dir, "one file.txt"), "new")
    const destination = "/remote dir/existing tree"
    remote.directories.add("/remote dir")
    remote.directories.add(destination)
    remote.files.set(destination + "/keep.txt", Buffer.from("keep"))
    let open: ((err: undefined, channel: EventEmitter) => void) | undefined
    let closes = 0
    const client = Object.assign(remote.client(), {
      exec(_command: string, cb: typeof open) { open = cb },
    })
    const report = await uploadFolder(client, dir, destination, { timeout: 250, overwrite: "overwrite" })
    assert.match(report.error ?? "", /Remote extraction timed out/)
    assert.ok(open)
    open(undefined, Object.assign(new EventEmitter(), { close() { closes++ } }))
    assert.equal(closes, 1)
    assert.equal(remote.files.get(destination + "/keep.txt")?.toString(), "keep")
    assert.deepEqual(remote.moves, [])
    assert.equal(remote.endCalls, 1)
  })

  it("preserves unrelated old local files during Windows SFTP folder extraction", async () => {
    const remoteDir = "C:/remote dir/shared tree"
    remote.directories.add(remoteDir)
    remote.files.set(remoteDir + "/same.txt", Buffer.from("new"))
    const existing = join(root, "shared tree")
    mkdirSync(existing)
    writeFileSync(join(existing, "same.txt"), "old")
    writeFileSync(join(existing, "keep.txt"), "keep")
    const report = await downloadFolder(remote.client(), remoteDir, root, { ...options, overwrite: "overwrite" })
    assert.equal(report.success, true, report.error)
    assert.equal(readFileSync(join(existing, "same.txt"), "utf8"), "new")
    assert.equal(readFileSync(join(existing, "keep.txt"), "utf8"), "keep")
    assert.deepEqual(readdirSync(root).sort(), ["shared tree", "source file.txt"])
  })
})
