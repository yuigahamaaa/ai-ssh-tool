import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { spawn, spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import ssh2 from "ssh2"
import { createStableEd25519KeyPair } from "./ssh-test-key.js"
import {
  handleMcpExists,
  handleMcpFind,
  handleMcpGrep,
  handleMcpListDir,
  handleMcpReadFile,
  handleMcpStat,
} from "../mcp-file-tools.js"
import { buildExistsCommand } from "../mcp/helpers.js"
import {
  buildFindCommand,
  buildGrepCommand,
  buildListDirCommand,
  buildReadFileContentCommand,
  buildReadFileMetadataCommand,
  buildStatCommand,
  formatReadFileResult,
  MAX_READ_FILE_BYTES,
} from "../remote-file-tools.js"
import { psQuote } from "../remote-dialect/powershell.js"
import { clearDialectCache, putCachedDialect } from "../remote-dialect/cache.js"
import { classifyCommand } from "../scheduler/command-classifier.js"
import type { ExecResult } from "../remote-shell.js"

const hostKey = createStableEd25519KeyPair()
const CHINESE_PATH = "C:\\数据\\文件.txt"
const QUOTE_PATH = "C:\\数据\\a'b.txt"
const CHINESE_TEXT = "第一行中文\n第二行中文\n第三行分页\n"
const MIME_PERMISSION_PATH = "C:\\受限\\secret.txt"
const MIME_WEIRD_PATH = "C:\\异常\\weird.txt"

function mockExec(responses: Array<Partial<ExecResult> & { stdout?: string }>) {
  const commands: string[] = []
  const remoteExec = async (_client: unknown, command: string): Promise<ExecResult> => {
    commands.push(command)
    const next = responses.shift()
    if (!next) throw new Error(`unexpected command: ${command}`)
    return { code: next.code ?? 0, stdout: next.stdout ?? "", stderr: next.stderr ?? "", signal: next.signal }
  }
  return { commands, remoteExec: remoteExec as any }
}

function lineCount(content: string): number {
  const lines = content.split("\n")
  if (lines.length && lines[lines.length - 1] === "") lines.pop()
  return lines.length
}

function contentLines(content: string): string[] {
  const lines = content.split("\n")
  if (lines.length && lines[lines.length - 1] === "") lines.pop()
  return lines
}

function extractInvokeCommand(script: string): string {
  const prefix = "Invoke-Expression -Command '"
  const start = script.indexOf(prefix)
  assert.ok(start >= 0, `missing Invoke-Expression: ${script}`)
  const raw = script.slice(start + prefix.length, script.lastIndexOf("'"))
  return raw.replace(/''/g, "'")
}

function parsePsSingleQuoted(value: string): string {
  return value.replace(/''/g, "'")
}

function matchQuoted(command: string, marker: string): string | undefined {
  const idx = command.indexOf(marker)
  if (idx < 0) return undefined
  const rest = command.slice(idx + marker.length)
  const match = rest.match(/^'((?:[^']|'')*)'/)
  return match ? parsePsSingleQuoted(match[1]) : undefined
}

function wildcardMatch(name: string, pattern: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")
  return new RegExp(`^${escaped}$`).test(name)
}

async function createFakeWindowsServer(): Promise<{
  port: number
  commands: string[]
  scripts: string[]
  close: () => Promise<void>
}> {
  const commands: string[] = []
  const scripts: string[] = []
  const files = new Map<string, string>([
    [CHINESE_PATH, CHINESE_TEXT],
    [QUOTE_PATH, "引用路径\n"],
  ])
  const dirs = new Map<string, string[]>([
    ["C:\\数据", ["文件.txt", "a'b.txt", "子目录"]],
  ])
  const clients = new Set<any>()

  const finish = (stream: any, result: { stdout?: string; stderr?: string; code?: number }) => {
    try {
      if (result.stdout) stream.write(result.stdout)
      const stderr = `SSH_TOOL_PID:4321\r\n${result.stderr ?? ""}`
      stream.stderr.write(stderr)
      stream.exit(result.code ?? 0)
      stream.close()
    } catch {}
  }

  const dirEntries = (base: string) => {
    const names = dirs.get(base) ?? []
    return names.map(name => {
      const full = `${base}\\${name}`
      const content = files.get(full)
      return { name, full, content, isDir: content === undefined }
    })
  }

  const allFilesUnder = (base: string) => {
    const prefix = `${base}\\`
    return Array.from(files.entries()).filter(([path]) => path.startsWith(prefix))
  }

  const runScript = (stream: any, command: string) => {
    if (command.includes("Test-Path")) {
      const path = matchQuoted(command, "Get-Item -LiteralPath ") ?? matchQuoted(command, "Test-Path -LiteralPath ")
      assert.ok(path)
      if (path === MIME_PERMISSION_PATH) {
        finish(stream, { stderr: "Access is denied\r\n", code: 1 })
        return
      }
      if (path === MIME_WEIRD_PATH) {
        finish(stream, { stdout: "maybe\r\n", code: 0 })
        return
      }
      const exists = files.has(path) || dirs.has(path)
      finish(stream, { stdout: exists ? "exists\r\n" : "not_found\r\n", code: 0 })
      return
    }
    if (command.includes("size_bytes=$size")) {
      const path = matchQuoted(command, "Get-Item -LiteralPath ")
      assert.ok(path)
      if (path === MIME_PERMISSION_PATH) {
        finish(stream, { stderr: "Access is denied\r\n", code: 1 })
        return
      }
      const content = files.get(path)
      if (content === undefined) {
        finish(stream, { stdout: "size_bytes=0\ntotal_lines=0\nbinary_detected=false\nencoding=utf-8\n" })
        return
      }
      finish(stream, {
        stdout: `size_bytes=${Buffer.byteLength(content, "utf8")}\ntotal_lines=${lineCount(content)}\nbinary_detected=false\nencoding=utf-8\n`,
      })
      return
    }
    if (command.includes("Get-Content -LiteralPath ") && command.includes("$lines[")) {
      const path = matchQuoted(command, "Get-Content -LiteralPath ")
      assert.ok(path)
      const content = files.get(path) ?? ""
      const lines = contentLines(content)
      const range = command.match(/\$lines\[\((\d+)-1\)\.\.\(\[Math\]::Min\((\d+),\$lines\.Count\)-1\)\]/)
      assert.ok(range, command)
      const start = Number(range[1])
      const end = Number(range[2])
      const selected = start > lines.length ? [] : lines.slice(start - 1, Math.min(end, lines.length))
      finish(stream, { stdout: selected.join("\n") })
      return
    }
    if (command.includes("Select-String -LiteralPath")) {
      const path = matchQuoted(command, "Get-Item -LiteralPath ")
      const pattern = matchQuoted(command, "-Pattern ")
      assert.ok(path && pattern)
      const caseSensitive = command.includes("-CaseSensitive")
      const needle = caseSensitive ? pattern : pattern.toLowerCase()
      const out: string[] = []
      for (const [filePath, content] of allFilesUnder(path)) {
        for (const [index, line] of contentLines(content).entries()) {
          const haystack = caseSensitive ? line : line.toLowerCase()
          if (haystack.includes(needle)) out.push(`${filePath}:${index + 1}:${line}\n`)
        }
      }
      finish(stream, { stdout: out.join("") })
      return
    }
    if (command.includes("Get-ChildItem -LiteralPath ") && command.includes("-Recurse")) {
      const base = matchQuoted(command, "Get-ChildItem -LiteralPath ")
      assert.ok(base)
      const namePattern = matchQuoted(command, "Name -like ")
      const wantsDir = command.includes("PSIsContainer -eq $True")
      const wantsFile = command.includes("PSIsContainer -eq $False")
      const entries: string[] = []
      if (!dirs.has(base)) {
        finish(stream, { stderr: "Path not found\r\n", code: 1 })
        return
      }
      for (const entry of dirEntries(base)) {
        if (((wantsDir && !entry.isDir) || (wantsFile && entry.isDir))) continue
        if (namePattern && !wildcardMatch(entry.name, namePattern)) continue
        const type = entry.isDir ? "d" : "f"
        const bytes = entry.content === undefined ? 0 : Buffer.byteLength(entry.content, "utf8")
        entries.push(`${entry.full}\t${type}\t${bytes}\t1735689600\n`)
      }
      finish(stream, { stdout: entries.join("") })
      return
    }
    if (command.includes("Get-ChildItem -LiteralPath ")) {
      const base = matchQuoted(command, "Get-ChildItem -LiteralPath ")
      assert.ok(base)
      if (!dirs.has(base)) {
        finish(stream, { stderr: "Path not found\r\n", code: 1 })
        return
      }
      const hiddenFilter = command.includes("StartsWith('.')")
      const out = dirEntries(base)
        .filter(entry => !hiddenFilter || !entry.name.startsWith("."))
        .map(entry => {
          const type = entry.isDir ? "d" : "f"
          const bytes = entry.content === undefined ? 0 : Buffer.byteLength(entry.content, "utf8")
          return `${entry.name}\t${type}\t${bytes}\t0\t1735689600\t${entry.full}\n`
        })
      finish(stream, { stdout: out.join("") })
      return
    }
    if (command.includes("$i=Get-Item -LiteralPath ") && command.includes("$i.FullName")) {
      const path = matchQuoted(command, "Get-Item -LiteralPath ")
      assert.ok(path)
      if (path === MIME_PERMISSION_PATH) {
        finish(stream, { stderr: "Access is denied\r\n", code: 1 })
        return
      }
      const content = files.get(path)
      const isDir = dirs.has(path)
      if (content === undefined && !isDir) {
        finish(stream, { stderr: "Path not found\r\n", code: 1 })
        return
      }
      const type = isDir ? "directory" : "file"
      const bytes = content === undefined ? 0 : Buffer.byteLength(content, "utf8")
      finish(stream, { stdout: `${type}\t${bytes}\t0\t\t\t1735689600\t${path}\n` })
      return
    }
    finish(stream, { stderr: `unexpected script command: ${command.slice(0, 120)}\n`, code: 127 })
  }

  const server = new ssh2.Server({ hostKeys: [hostKey.private] }, (client: any) => {
    clients.add(client)
    client.on("close", () => clients.delete(client))
    client.on("error", () => {})
    client.on("authentication", (ctx: any) => {
      if (ctx.method === "password" && ctx.username === "testuser" && ctx.password === "testpass") ctx.accept()
      else ctx.reject()
    })
    client.on("ready", () => {
      client.on("session", (accept: any) => {
        const session = accept()
        session.on("pty", (a: any) => a?.())
        session.on("shell", (a: any) => { const s = a(); s.on("error", () => {}) })
        session.on("exec", (acceptExec: any, _rejectExec: any, info: any) => {
          const stream = acceptExec()
          stream.on("error", () => {})
          const command = info.command as string
          commands.push(command)
          if (command === "echo __A__%OS%__B__ $env:OS __C__") {
            finish(stream, { stdout: "__A__%OS%__B__\r\nWindows_NT\r\n__C__\r\n" })
            return
          }
          if (command === 'powershell -NoProfile -Command "exit 0"') {
            finish(stream, { code: 0 })
            return
          }
          const encoded = command.match(/^powershell -NoLogo -NoProfile -NonInteractive -OutputFormat Text -EncodedCommand ([A-Za-z0-9+/=]+); exit \$LASTEXITCODE$/)
          if (!encoded) {
            finish(stream, { stderr: "not a powershell command\n", code: 127 })
            return
          }
          const script = Buffer.from(encoded[1], "base64").toString("utf16le")
          scripts.push(script)
          runScript(stream, extractInvokeCommand(script))
        })
        session.on("sftp", (acceptSftp: any) => {
          const sftp = acceptSftp()
          sftp.on("error", () => {})
          sftp.on("STAT", (reqId: any) => sftp.status(reqId, 2))
          sftp.on("LSTAT", (reqId: any) => sftp.status(reqId, 2))
          sftp.on("REALPATH", (reqId: any, path: string) => sftp.name(reqId, [{ filename: path, longname: path, attrs: {} }]))
        })
      })
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve() })
  })
  const address = server.address()
  assert.ok(address && typeof address === "object")
  return {
    port: address.port,
    commands,
    scripts,
    close: async () => {
      for (const client of clients) { try { client.end() } catch {} }
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

describe("ACD v5: dialect propagation for read-only MCP file tools", () => {
  it("builds PowerShell templates with UTF8 metadata, byte-aware bounds and escaped paths", () => {
    const meta = buildReadFileMetadataCommand(CHINESE_PATH, { kind: "powershell" })
    assert.ok(meta.includes("-Encoding UTF8"), meta)
    assert.ok(meta.includes("@(Get-Content"), meta)
    assert.ok(meta.includes(psQuote(CHINESE_PATH)), meta)
    const content = buildReadFileContentCommand(CHINESE_PATH, 1, 1, { kind: "powershell" })
    assert.ok(content.includes("-Encoding UTF8"), content)
    assert.ok(content.includes("$lines[(2-1)..([Math]::Min(2,$lines.Count)-1)]"), content)
    const quotePath = buildStatCommand(QUOTE_PATH, { kind: "powershell" })
    assert.ok(quotePath.includes(psQuote(QUOTE_PATH)), quotePath)
    assert.ok(quotePath.includes("a''b.txt"), quotePath)
    assert.ok(buildListDirCommand(CHINESE_PATH, false, { kind: "powershell" }).includes("Get-ChildItem -LiteralPath"))
    assert.ok(buildFindCommand({ path: CHINESE_PATH, name: "*.txt", type: "f" }, { kind: "powershell" }).includes("-Recurse"))
    assert.ok(buildGrepCommand({ path: CHINESE_PATH, pattern: "中文" }, { kind: "powershell" }).includes("Select-String"))

    const metadata = {
      sizeBytes: Buffer.byteLength("中文".repeat(MAX_READ_FILE_BYTES), "utf8"),
      totalLines: 10_000,
      binaryDetected: false,
      encoding: "utf-8",
    }
    const capped = formatReadFileResult({
      path: CHINESE_PATH,
      metadata,
      rawContent: "中文".repeat(MAX_READ_FILE_BYTES),
      offset: 0,
      limit: 10_000,
    })
    assert.ok(capped.contentBytes <= MAX_READ_FILE_BYTES)
    assert.ok(Buffer.byteLength(capped.content) >= 0)
    assert.equal(capped.content.includes("\uFFFD"), false, "UTF-8 cap must not split a Chinese code point")
    assert.equal(capped.truncated, true)
  })

  it("passes powershell kind to every handler and never falls back to POSIX templates", async () => {
    const read = mockExec([
      { stdout: `size_bytes=${Buffer.byteLength(CHINESE_TEXT, "utf8")}\ntotal_lines=3\nbinary_detected=false\nencoding=utf-8\n` },
      { stdout: "第二行中文" },
    ])
    const readResult = await handleMcpReadFile({
      client: {} as any,
      remoteExec: read.remoteExec,
      path: CHINESE_PATH,
      offset: 1,
      limit: 1,
      kind: "powershell",
    })
    assert.equal(readResult.ok, true)
    assert.equal(readResult.data?.content, "2\t第二行中文")
    assert.equal(readResult.data?.sizeBytes, Buffer.byteLength(CHINESE_TEXT, "utf8"))
    assert.equal(readResult.data?.totalLines, 3)
    assert.equal(readResult.data?.truncated, true)
    assert.ok(read.commands[0].includes("Get-Item -LiteralPath 'C:\\数据\\文件.txt'"))
    assert.ok(read.commands[1].includes("Get-Content -LiteralPath 'C:\\数据\\文件.txt' -Encoding UTF8"))
    assert.equal(read.commands.some(command => command.includes("sed -n")), false)
    assert.equal(read.commands.some(command => command.includes("LC_ALL=C")), false)

    for (const [name, kindResult, expected] of [
      ["list", await handleMcpListDir({
        client: {} as any,
        remoteExec: mockExec([{ code: 1, stderr: "Access is denied" }]).remoteExec,
        path: "C:\\数据",
        kind: "powershell",
      }), "Access is denied"],
      ["stat", await handleMcpStat({
        client: {} as any,
        remoteExec: mockExec([{ code: 1, stderr: "Access is denied" }]).remoteExec,
        path: CHINESE_PATH,
        kind: "powershell",
      }), "Access is denied"],
      ["grep", await handleMcpGrep({
        client: {} as any,
        remoteExec: mockExec([{ code: 1, stderr: "Access is denied" }]).remoteExec,
        pattern: "中文",
        path: "C:\\数据",
        kind: "powershell",
      }), "Access is denied"],
      ["find", await handleMcpFind({
        client: {} as any,
        remoteExec: mockExec([{ code: 1, stderr: "Access is denied" }]).remoteExec,
        path: "C:\\数据",
        kind: "powershell",
      }), "Access is denied"],
    ] as const) {
      assert.equal(kindResult.ok, false, name)
      assert.match(kindResult.error ?? "", new RegExp(expected))
    }

    const listOk = mockExec([{ stdout: "文件.txt\tf\t5\t0\t2\tC:\\数据\\文件.txt\n" }])
    const listed = await handleMcpListDir({ client: {} as any, remoteExec: listOk.remoteExec, path: "C:\\数据", kind: "powershell" })
    assert.equal(listed.ok, true)
    assert.equal(listed.data?.entries[0].name, "文件.txt")
    assert.equal(listOk.commands.length, 1)

    const statOk = mockExec([{ stdout: "file\t5\t0\t\t\t2\tC:\\数据\\文件.txt\n" }])
    const stated = await handleMcpStat({ client: {} as any, remoteExec: statOk.remoteExec, path: CHINESE_PATH, kind: "powershell" })
    assert.equal(stated.ok, true)
    assert.equal(stated.data?.sizeBytes, 5)
    assert.equal(statOk.commands.length, 1)

    const grepOk = mockExec([{ stdout: "C:\\数据\\文件.txt:2:第二行中文\n" }])
    const grepped = await handleMcpGrep({ client: {} as any, remoteExec: grepOk.remoteExec, pattern: "第二行", path: "C:\\数据", kind: "powershell" })
    assert.equal(grepped.ok, true)
    assert.equal(grepped.data?.matches[0].line, 2)
    assert.equal(grepped.data?.matches[0].text, "第二行中文")
    assert.equal(grepOk.commands.length, 1)

    const findOk = mockExec([{ stdout: "C:\\数据\\文件.txt\tf\t5\t2\n" }])
    const found = await handleMcpFind({ client: {} as any, remoteExec: findOk.remoteExec, path: "C:\\数据", name: "*.txt", type: "f", kind: "powershell" })
    assert.equal(found.ok, true)
    assert.equal(found.data?.results[0].path, CHINESE_PATH)
    assert.equal(findOk.commands.length, 1)

    // Legacy POSIX remains default and still uses the POSIX fallback chain.
    const legacyList = mockExec([
      { code: 1, stderr: "find: -printf: unknown" },
      { stdout: "a.txt\tf\t1\t-rw-r--r--\t0\t/x/a.txt\n" },
    ])
    const legacy = await handleMcpListDir({ client: {} as any, remoteExec: legacyList.remoteExec, path: "/x" })
    assert.equal(legacy.ok, true)
    assert.equal(legacy.data?.entries[0].name, "a.txt")
    assert.equal(legacyList.commands.length, 2)
    assert.ok(legacyList.commands[0].startsWith("find '/x'"))
  })

  it("distinguishes exists, absent, permission errors and unexpected output", async () => {
    putCachedDialect("win@host:22", { kind: "powershell", sub: "powershell", detectedAt: Date.now() })
    try {
      const present = mockExec([{ stdout: "exists\r\n" }])
      const presentResult = await handleMcpExists({ client: {} as any, remoteExec: present.remoteExec, path: CHINESE_PATH, sessionKey: "win@host:22", kind: "powershell" })
      assert.equal(presentResult.ok, true)
      assert.equal(presentResult.data?.exists, true)
      assert.ok(present.commands[0].includes("Test-Path"))
      assert.ok(present.commands[0].includes("C:\\数据\\文件.txt"))

      const absent = mockExec([{ stdout: "not_found\r\n" }])
      const absentResult = await handleMcpExists({ client: {} as any, remoteExec: absent.remoteExec, path: "C:\\数据\\nope.txt", sessionKey: "win@host:22" })
      assert.equal(absentResult.ok, true)
      assert.equal(absentResult.data?.exists, false)

      const denied = mockExec([{ code: 1, stderr: "Access is denied\r\n" }])
      const deniedResult = await handleMcpExists({ client: {} as any, remoteExec: denied.remoteExec, path: CHINESE_PATH, sessionKey: "win@host:22" })
      assert.equal(deniedResult.ok, false)
      assert.match(deniedResult.error ?? "", /Access is denied/)
      assert.equal(deniedResult.data, undefined, "permission error must not be reported as exists=false")

      const weird = mockExec([{ stdout: "maybe\r\n", code: 0 }])
      const weirdResult = await handleMcpExists({ client: {} as any, remoteExec: weird.remoteExec, path: CHINESE_PATH, sessionKey: "win@host:22" })
      assert.equal(weirdResult.ok, false)
      assert.match(weirdResult.error ?? "", /unexpected output/)
    } finally {
      clearDialectCache()
    }
    assert.equal(buildExistsCommand("/x"), `test -e '/x' && echo "exists" || echo "not_found"`)
    assert.equal(buildExistsCommand(CHINESE_PATH), `test -e ${psQuote(CHINESE_PATH)} && echo "exists" || echo "not_found"`)
  })

  it("distinguishes POSIX permission errors from absence without regressing the legacy template", () => {
    const root = mkdtempSync(join(tmpdir(), "acd5-posix-exists-"))
    try {
      const deniedDir = join(root, "denied")
      const deniedFile = join(deniedDir, "file.txt")
      mkdirSync(deniedDir)
      writeFileSync(deniedFile, "secret")
      chmodSync(deniedDir, 0o000)
      const presentCmd = buildExistsCommand(deniedFile, "posix-host")
      const missingCmd = buildExistsCommand(join(root, "missing.txt"), "posix-host")
      assert.match(presentCmd, /LC_ALL=C ls -ld/)
      const present = spawnSync("/bin/sh", ["-c", presentCmd], { encoding: "utf8" })
      assert.notEqual(present.status, 0)
      assert.match(present.stderr, /Permission denied|denied/i)
      const missing = spawnSync("/bin/sh", ["-c", missingCmd], { encoding: "utf8" })
      assert.equal(missing.status, 0, missing.stderr)
      assert.equal(missing.stdout.trim(), "not_found")
      chmodSync(deniedDir, 0o700)
    } finally {
      try { chmodSync(join(root, "denied"), 0o700) } catch {}
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("keeps raw scheduler classification policy unchanged", () => {
    const metadata = buildReadFileMetadataCommand(CHINESE_PATH, { kind: "powershell" })
    assert.equal(classifyCommand("echo ok; rm -rf missing").risky, true)
    assert.equal(classifyCommand("cd /srv/app && npm run build").intent, "build")
    assert.equal(classifyCommand(metadata).risky, true)
  })
})

describe("ACD v5: packaged Windows fake SSH MCP entry", () => {
  it("runs read/stat/exists/absent/list/find/grep through powershell and reports Chinese UTF8 metadata/pagination", async () => {
    const fake = await createFakeWindowsServer()
    const root = mkdtempSync(join(tmpdir(), "acd5-win-mcp-"))
    const profileJson = JSON.stringify({
      id: "win-synthetic",
      name: "win-synthetic",
      chain: [{
        name: "target",
        host: "127.0.0.1",
        port: fake.port,
        auth: { username: "testuser", password: "testpass" },
        strictHostKeyChecking: "no",
      }],
    })
    const env = {
      ...process.env,
      HOME: root,
      USERPROFILE: root,
      SSH_TOOL_DATA_DIR: join(root, "data"),
      SSH_TOOL_CACHE_DIR: join(root, "cache"),
      SSH_TOOL_SOCKET_DIR: join(root, "socket"),
      SSH_TOOL_LOG_DIR: join(root, "logs"),
      SSH_TOOL_MCP_RESPONSE: "full",
    }
    const serverEntry = process.env.ACD_V5_MCP_SERVER_ENTRY || fileURLToPath(new URL("../mcp-server.js", import.meta.url))
    const child = spawn(process.execPath, [serverEntry], { cwd: root, env, stdio: ["pipe", "pipe", "pipe"] })
    let stderr = ""
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString() })
    const responses = new Map<number, any>()
    let buffer = ""
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString()
      let idx: number
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).trim()
        buffer = buffer.slice(idx + 1)
        if (!line) continue
        try {
          const msg = JSON.parse(line)
          if (typeof msg.id === "number") responses.set(msg.id, msg)
        } catch { /* ignore non-JSON logs */ }
      }
    })
    const send = (msg: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n")
    const waitFor = async (id: number, timeoutMs = 15000) => {
      const deadline = Date.now() + timeoutMs
      while (!responses.has(id)) {
        if (Date.now() > deadline) throw new Error(`MCP response ${id} timeout; stderr=${stderr}`)
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      return responses.get(id)
    }
    const tool = async (id: number, name: string, args: object) => {
      send({ id, method: "tools/call", params: { name, arguments: { profile_json: profileJson, ...args } } })
      const response = await waitFor(id)
      assert.ok(response.result, `tool ${name} missing result: ${JSON.stringify(response)} stderr=${stderr}`)
      return { raw: response.result, body: JSON.parse(response.result.content[0].text) }
    }
    try {
      send({
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "acd-v5", version: "1" } },
      })
      await waitFor(1)
      send({ method: "notifications/initialized" })

      const readFull = await tool(2, "ssh_read_file", { path: CHINESE_PATH })
      assert.equal(readFull.body.ok, true, JSON.stringify(readFull.body))
      assert.equal(readFull.body.data.sizeBytes, Buffer.byteLength(CHINESE_TEXT, "utf8"))
      assert.equal(readFull.body.data.totalLines, 3)
      assert.equal(readFull.body.data.content, "1\t第一行中文\n2\t第二行中文\n3\t第三行分页")
      assert.equal(readFull.body.data.truncated, false)

      const page = await tool(3, "ssh_read_file", { path: CHINESE_PATH, offset: 1, limit: 1 })
      assert.equal(page.body.ok, true, JSON.stringify(page.body))
      assert.equal(page.body.data.content, "2\t第二行中文")
      assert.equal(page.body.data.contentBytes, Buffer.byteLength("第二行中文", "utf8"))
      assert.equal(page.body.data.truncated, true)

      const tailPage = await tool(4, "ssh_read_file", { path: CHINESE_PATH, offset: 2, limit: 5 })
      assert.equal(tailPage.body.ok, true, JSON.stringify(tailPage.body))
      assert.equal(tailPage.body.data.content, "3\t第三行分页")
      assert.equal(tailPage.body.data.truncated, false)

      const quoted = await tool(5, "ssh_read_file", { path: QUOTE_PATH })
      assert.equal(quoted.body.ok, true, JSON.stringify(quoted.body))
      assert.equal(quoted.body.data.content, "1\t引用路径")

      const falseStart = await tool(6, "ssh_read_file", { path: CHINESE_PATH, offset: 9, limit: 1 })
      assert.equal(falseStart.body.ok, true, JSON.stringify(falseStart.body))
      assert.equal(falseStart.body.data.content, "")

      const stat = await tool(7, "ssh_stat", { path: CHINESE_PATH })
      assert.equal(stat.body.ok, true, JSON.stringify(stat.body))
      assert.equal(stat.body.data.type, "file")
      assert.equal(stat.body.data.sizeBytes, Buffer.byteLength(CHINESE_TEXT, "utf8"))
      assert.equal(stat.body.data.path, CHINESE_PATH)

      const exists = await tool(8, "ssh_exists", { path: CHINESE_PATH })
      assert.equal(exists.body.ok, true, JSON.stringify(exists.body))
      assert.equal(exists.body.data.exists, true)

      const absent = await tool(9, "ssh_exists", { path: "C:\\数据\\不存在.txt" })
      assert.equal(absent.body.ok, true, JSON.stringify(absent.body))
      assert.equal(absent.body.data.exists, false)

      const denied = await tool(10, "ssh_exists", { path: MIME_PERMISSION_PATH })
      assert.equal(denied.body.ok, false, JSON.stringify(denied.body))
      assert.match(denied.body.error, /Access is denied/)
      assert.equal(denied.body.data, undefined)

      const weird = await tool(11, "ssh_exists", { path: MIME_WEIRD_PATH })
      assert.equal(weird.body.ok, false, JSON.stringify(weird.body))
      assert.match(weird.body.error, /unexpected output/)

      const list = await tool(12, "ssh_list_dir", { path: "C:\\数据" })
      assert.equal(list.body.ok, true, JSON.stringify(list.body))
      const names = list.body.data.entries.map((entry: any) => entry.name)
      assert.ok(names.includes("文件.txt"), JSON.stringify(names))
      assert.ok(names.includes("a'b.txt"), JSON.stringify(names))
      assert.ok(names.includes("子目录"), JSON.stringify(names))

      const find = await tool(13, "ssh_find", { path: "C:\\数据", name: "*.txt", type: "f" })
      assert.equal(find.body.ok, true, JSON.stringify(find.body))
      assert.ok(find.body.data.results.some((entry: any) => entry.path === CHINESE_PATH), JSON.stringify(find.body.data))
      assert.equal(find.body.data.results.some((entry: any) => entry.type === "directory"), false)

      const grep = await tool(14, "ssh_grep", { pattern: "第二行", path: "C:\\数据" })
      assert.equal(grep.body.ok, true, JSON.stringify(grep.body))
      assert.equal(grep.body.data.count, 1)
      assert.equal(grep.body.data.matches[0].file, CHINESE_PATH)
      assert.equal(grep.body.data.matches[0].line, 2)
      assert.equal(grep.body.data.matches[0].text, "第二行中文")

      const readMissing = await tool(15, "ssh_read_file", { path: "C:\\数据\\missing.txt" })
      assert.equal(readMissing.body.ok, true, JSON.stringify(readMissing.body))
      assert.equal(readMissing.body.data.sizeBytes, 0)
      assert.equal(readMissing.body.data.content, "")

      const statMissing = await tool(16, "ssh_stat", { path: "C:\\数据\\missing.txt" })
      assert.equal(statMissing.body.ok, false, JSON.stringify(statMissing.body))
      assert.match(statMissing.body.error, /Path not found/)

      const listMissing = await tool(17, "ssh_list_dir", { path: "C:\\不存在" })
      assert.equal(listMissing.body.ok, false, JSON.stringify(listMissing.body))

      const fileToolsCommands = fake.commands.filter(command =>
        !command.includes("__A__%OS%__B__") && !command.includes('powershell -NoProfile -Command "exit 0"'),
      )
      assert.ok(fileToolsCommands.length >= 15, `commands=${fileToolsCommands.length}`)
      for (const command of fileToolsCommands) {
        assert.match(command, /^powershell -NoLogo -NoProfile -NonInteractive -OutputFormat Text -EncodedCommand [A-Za-z0-9+/=]+; exit \$LASTEXITCODE$/, command)
      }
      assert.equal(fileToolsCommands.some(command => /\b(find|stat -c|grep -RIn|sed -n)\b/.test(command)), false)
      assert.ok(fake.scripts.some(script => script.includes("Get-ChildItem")), "powershell list/find script used")
      assert.ok(fake.scripts.some(script => script.includes("Select-String")), "powershell grep script used")
      assert.ok(fake.scripts.some(script => script.includes("Test-Path")), "powershell exists script used")
      assert.ok(fake.scripts.some(script => script.includes("-Encoding UTF8")), "powershell UTF8 metadata/content used")
    } finally {
      try { child.stdin.end() } catch {}
      try { child.kill("SIGTERM") } catch {}
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => { try { child.kill("SIGKILL") } catch {}; resolve() }, 1000)
        child.once("close", () => { clearTimeout(timer); resolve() })
      })
      await fake.close()
      rmSync(root, { recursive: true, force: true })
    }
  })
})
