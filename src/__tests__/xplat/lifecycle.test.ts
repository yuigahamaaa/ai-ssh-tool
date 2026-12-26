/**
 * P9 矩阵测试（二）：cwd 解析 + 后台任务 + kill。
 *
 * 后台/杀进程直接走 dialect.buildBackground/buildKill 并真实执行，
 * 与 daemon 后台流程同一条代码路径。无 sshd/未授权时整组 skip。
 */

import { describe, it, before, after } from "node:test"
import assert from "node:assert/strict"
import { execRemote, remoteExec, resolveRemoteCwd } from "../../remote-shell.js"
import { probeAndDetect, clearDialectCache, getDialect } from "../../remote-dialect/index.js"
import { putCachedDialect } from "../../remote-dialect/cache.js"
import type { DetectedDialect } from "../../remote-dialect/detect.js"
import type { DialectSpec } from "../../remote-dialect/types.js"
import { xplatConfig, connectXplatFixture, sessionKeyFor, closeXplat, remoteFixturePath, removeRemoteFixture } from "./helpers.js"
import type ssh2 from "ssh2"
import { shellQuote } from "../../shell-quote.js"
import { psQuote } from "../../remote-dialect/powershell.js"

/** 直接 exec 后台包装命令，从 stderr 捕获 PID 标记。 */
async function execBackgroundCapturePid(
  client: ssh2.Client,
  bgCommand: string,
  dialect: DialectSpec,
): Promise<{ pid: number; channel: ssh2.ClientChannel }> {
  return new Promise((resolve, reject) => {
    let channel: ssh2.ClientChannel | undefined
    let pending = ""
    const timer = setTimeout(() => {
      reject(new Error(`no complete PID marker within 15s: ${JSON.stringify(pending)}`))
      channel?.close()
    }, 15000)
    const fail = (error: Error) => {
      clearTimeout(timer)
      reject(error)
    }

    client.exec(bgCommand, (err, stream) => {
      if (err) return fail(err)
      channel = stream
      stream.stderr.on("data", (chunk: Buffer) => {
        pending += chunk.toString()
        const lines = pending.split(/\r?\n/)
        pending = lines.pop() ?? ""
        for (const line of lines) {
          const marker = line.match(dialect.pidMarkerPattern())
          if (marker) {
            clearTimeout(timer)
            resolve({ pid: Number(marker[1]), channel: stream })
          }
        }
      })
      stream.on("data", () => { /* drain stdout */ })
      stream.on("close", () => fail(new Error(`channel closed before PID marker: ${JSON.stringify(pending)}`)))
      stream.on("error", fail)
    })
  })
}

describe("xplat cwd + background/kill lifecycle", () => {
  const conf = xplatConfig()
  let client: ssh2.Client | undefined
  let sessionKey = ""
  let detected: DetectedDialect | undefined
  let skipReason: string | undefined

  before(async () => {
    const connection = await connectXplatFixture(conf)
    if ("skipReason" in connection) {
      skipReason = connection.skipReason
      return
    }
    client = connection.client
    sessionKey = sessionKeyFor(conf)
    detected = await probeAndDetect(client)
    putCachedDialect(sessionKey, detected)
  })

  after(async () => {
    clearDialectCache()
    if (client) await closeXplat(client)
  })

  it("resolves a remote cwd and execs inside it", async (t) => {
    if (skipReason) return t.skip(skipReason)
    assert.ok(client && detected)
    const dialect = getDialect(sessionKey)
    const dir = await remoteFixturePath(client, sessionKey, "cwd")
    const mkdir = dialect.kind === "posix"
      ? `mkdir -p ${shellQuote(dir)}`
      : `New-Item -ItemType Directory -Force -Path ${psQuote(dir)} -ErrorAction Stop | Out-Null`
    try {
      const created = await execRemote(client, mkdir, { timeout: 15000, sessionKey })
      assert.equal(created.code, 0, created.stderr)

      const resolved = await resolveRemoteCwd(client, dir, undefined, sessionKey)
      assert.ok(dialect.isValidAbsPath(resolved), `resolved=${resolved}`)

      // Use a plain read-only command through the normal scheduler. The
      // compound expression (Get-Location).Path would require confirmation.
      const pwdCmd = dialect.kind === "posix" ? "pwd -P" : "Write-Output $PWD.Path"
      const pwd = await remoteExec(client, pwdCmd, { cwd: dir, sessionKey, timeout: 15000 })
      assert.equal(pwd.code, 0, pwd.stderr)
      assert.equal(pwd.stdout.replace(/\r?\n$/, ""), resolved)
    } finally {
      await removeRemoteFixture(client, sessionKey, dir)
    }
  })

  it("starts a background process, verifies it is alive, then kills it", async (t) => {
    if (skipReason) return t.skip(skipReason)
    assert.ok(client && detected)
    const dialect = getDialect(sessionKey)
    const cmd = dialect.kind === "posix" ? "exec sleep 30" : "Start-Sleep -Seconds 30"
    const { pid, channel } = await execBackgroundCapturePid(client, dialect.buildBackground(cmd), dialect)
    const aliveCmd = dialect.kind === "posix"
      ? `kill -0 ${pid} 2>/dev/null`
      : `if (Get-Process -Id ${pid} -ErrorAction SilentlyContinue) { exit 0 }; exit 1`
    const kill = () => execRemote(client!, dialect.buildKill(pid), { timeout: 15000, sessionKey })
    let dead = false
    try {
      assert.ok(Number.isSafeInteger(pid) && pid > 0, `captured pid=${pid}`)
      const alive = await execRemote(client, aliveCmd, { timeout: 15000, sessionKey })
      assert.equal(alive.code, 0, `expected process ${pid} alive: ${alive.stderr}`)
      const killed = await kill()
      assert.equal(killed.code, 0, killed.stderr)
      for (let i = 0; i < 20; i++) {
        const check = await execRemote(client, aliveCmd, { timeout: 15000, sessionKey })
        if (check.code === 1) {
          dead = true
          break
        }
        assert.equal(check.code, 0, check.stderr)
        await new Promise((r) => setTimeout(r, 200))
      }
      assert.ok(dead, `process ${pid} still alive after kill`)
    } finally {
      if (!dead && Number.isSafeInteger(pid) && pid > 0) await kill().catch(() => undefined)
      channel.close()
    }
  })
})
