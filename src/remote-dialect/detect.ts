import type { Client } from "ssh2"
import { log } from "../logger.js"
import type { DialectKind } from "./types.js"

export interface DetectedDialect {
  kind: DialectKind
  /** 二级探测：posix → gnu|busybox|darwin|bsd；windows → powershell|cmd（推荐执行方言） */
  sub?: string
  detectedAt: number
}

/** 三态探针：必须不经任何 wrapper 直接交给远端默认 shell。 */
// The separate argument ends the PowerShell variable name without using
// braced syntax that a POSIX shell would interpret as a bad substitution.
export const PROBE_COMMAND = "echo __A__%OS%__B__ $env:OS __C__"

export function classifyProbeOutput(output: string): DialectKind {
  // PowerShell writes each echo argument on its own line.
  if (/^__A__Windows_NT__B__\s+\$env:OS\s+__C__$/im.test(output)) return "cmd"
  if (/^__A__%OS%__B__\s+Windows_NT\s+__C__$/im.test(output)) return "powershell"
  // 两端标记都在、无展开 → posix
  if (/__A__.*__B__.*__C__/.test(output)) return "posix"
  // 输出畸形（受限 shell 等）→ 保守回退 posix
  log("dialect", "probe output ambiguous, fallback posix")
  return "posix"
}

function rawExec(
  client: Client,
  command: string,
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string; code?: number }> {
  return new Promise((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const settle = (v: { stdout: string; stderr: string; code?: number }) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(v)
    }
    timer = setTimeout(() => settle({ stdout: "", stderr: "" }), timeoutMs)
    try {
      client.exec(command, (err, stream) => {
        if (err) {
          settle({ stdout: "", stderr: "" })
          return
        }
        const out: string[] = []
        const errOut: string[] = []
        stream.on("data", (d: Buffer) => out.push(d.toString()))
        stream.stderr.on("data", (d: Buffer) => errOut.push(d.toString()))
        stream.on("close", (code?: number) => settle({ stdout: out.join(""), stderr: errOut.join(""), code }))
        stream.on("error", () => settle({ stdout: out.join(""), stderr: errOut.join("") }))
      })
    } catch {
      settle({ stdout: "", stderr: "" })
    }
  })
}

export async function probeAndDetect(
  client: Client,
  timeoutMs = 2000,
  isActive?: () => boolean,
): Promise<DetectedDialect> {
  const probe = await rawExec(client, PROBE_COMMAND, timeoutMs)
  const kind = classifyProbeOutput(probe.stdout + probe.stderr)
  const detected: DetectedDialect = { kind, detectedAt: Date.now() }
  if (isActive && !isActive()) return detected

  if (kind === "posix") {
    const uname = await rawExec(client, "uname -s 2>/dev/null || true", timeoutMs)
    if (isActive && !isActive()) return detected
    const u = (uname.stdout + uname.stderr).trim()
    if (u.startsWith("Darwin")) detected.sub = "darwin"
    else if (u.includes("BSD")) detected.sub = "bsd"
    else if (u.startsWith("Linux")) {
      const stat = await rawExec(client, "LC_ALL=C stat --version", timeoutMs)
      if (isActive && !isActive()) return detected
      if (stat.code === 0 && /GNU coreutils/i.test(stat.stdout)) detected.sub = "gnu"
      else if (/BusyBox/i.test(stat.stdout + stat.stderr)) detected.sub = "busybox"
      else {
        // Linux distributions can ship a GNU-compatible stat with a different
        // version banner. Verify the format and separator we actually use.
        const format = await rawExec(client, "LC_ALL=C stat -c '%s\t%a' -- /dev/null", timeoutMs)
        if (format.code === 0 && /^0\t[0-7]{3,4}$/.test(format.stdout.trim())) detected.sub = "gnu"
      }
    }
  } else {
    const ps = await rawExec(client, 'powershell -NoProfile -Command "exit 0"', timeoutMs)
    detected.sub = ps.code === 0 ? "powershell" : "cmd"
  }
  return detected
}
