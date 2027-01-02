import { lstatSync } from "fs"
import type { SSHProfile } from "../types.js"
import { createRemoteFs } from "../remote-fs.js"
import { assertOctalMode, shellQuote } from "../shell-quote.js"
import { getDialect } from "../remote-dialect/index.js"
import { psQuote, encodePS } from "../remote-dialect/powershell.js"
import { remoteParentDir } from "../remote-path.js"

export function buildCwdGuidance(virtualCwd: string | null | undefined): string[] {
  return virtualCwd
    ? []
    : ["当前 host 上未查询到默认 cwd：可能尚未调用过 ssh_cd，或 MCP server 重启导致会话身份变化（虚拟 cwd 按 AI 会话隔离）。需要时重新调用 ssh_cd 设置。"]
}

export function assertLocalPathSafeForTransfer(localPath: string, operation: string): void {
  try {
    if (lstatSync(localPath).isSymbolicLink()) {
      throw new Error(`${operation} local path is a symbolic link: ${localPath}. Use the real path, or set skip_symlinks to skip symlinks instead.`)
    }
  } catch (err: any) {
    if (err?.code === "ENOENT") return
    throw err
  }
}

export async function sftpMkdirP(client: any, dir: string): Promise<void> {
  if (!dir || dir === "/") return
  const sftp = await new Promise<any>((resolve, reject) => {
    client.sftp((err: any, s: any) => (err ? reject(err) : resolve(s)))
  })
  try {
    const parts = dir.split("/").filter(Boolean)
    let cur = dir.startsWith("/") ? "/" : ""
    for (const part of parts) {
      if (/^[A-Za-z]:$/.test(part)) {
        cur = part
        continue
      }
      cur = cur === "/" ? `/${part}` : cur ? `${cur}/${part}` : part
      await new Promise<void>((resolve, reject) => {
        sftp.mkdir(cur, (err: any) => {
          if (!err) return resolve()
          sftp.stat(cur, (statErr: any, st: any) => {
            if (!statErr && typeof st?.isDirectory === "function" && st.isDirectory()) return resolve()
            reject(err)
          })
        })
      })
    }
  } finally {
    try { sftp.end() } catch { /* best-effort */ }
  }
}

export async function writeRemoteFileViaSftp(
  client: any,
  path: string,
  content: string | Buffer,
  mode?: string,
): Promise<void> {
  await sftpMkdirP(client, remoteParentDir(path))
  const fs = await createRemoteFs(client)
  try {
    await fs.writeFile(path, content, mode ? { mode: parseInt(assertOctalMode(mode), 8) } : undefined)
  } finally {
    try { fs.close() } catch { /* preserve the result of the write */ }
  }
}

export function buildExistsCommand(path: string, sessionKey?: string): string {
  switch (getDialect(sessionKey).kind) {
    case "powershell":
      return `try { $i=Get-Item -LiteralPath ${psQuote(path)} -Force -ErrorAction Stop; if ($i -or (Test-Path -LiteralPath ${psQuote(path)})) { 'exists' } else { 'not_found' } } catch { if ($_.CategoryInfo.Category -eq 'ObjectNotFound') { 'not_found' } else { [Console]::Error.WriteLine($_.Exception.Message); exit 1 } }`
    case "cmd":
      return `if exist "${path}" (echo exists) else (echo not_found)`
    default:
      if (!sessionKey) return `test -e ${shellQuote(path)} && echo "exists" || echo "not_found"`
      return `if test -e ${shellQuote(path)}; then printf 'exists\n'; else err=$(LC_ALL=C ls -ld -- ${shellQuote(path)} 2>&1 >/dev/null); case "$err" in *"No such file or directory"*) printf 'not_found\n' ;; *) if [ -n "$err" ]; then printf '%s\n' "$err" >&2; else printf 'Unable to check path\n' >&2; fi; exit 1 ;; esac; fi`
  }
}

export function buildHostLoadCommands(sessionKey?: string): { uptime: string; memory: string; proc: string } {
  const kind = getDialect(sessionKey).kind
  if (kind === "powershell") {
    return {
      uptime: "(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToString()",
      memory: "Get-CimInstance Win32_OperatingSystem | Select-Object TotalVisibleMemorySize,FreePhysicalMemory | Format-List",
      proc: "(Get-Process | Measure-Object).Count",
    }
  }
  if (kind === "cmd") {
    const ps = (script: string) => `powershell -NoProfile -EncodedCommand ${encodePS(script)}`
    return {
      uptime: ps("(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToString()"),
      memory: ps("Get-CimInstance Win32_OperatingSystem | Select-Object TotalVisibleMemorySize,FreePhysicalMemory | Format-List"),
      proc: ps("(Get-Process | Measure-Object).Count"),
    }
  }
  return {
    uptime: "cat /proc/loadavg 2>/dev/null || sysctl -n vm.loadavg",
    memory: "cat /proc/meminfo 2>/dev/null | head -n 8 || vm_stat | head -n 8",
    proc: "ps -e -o comm 2>/dev/null | wc -l || ps aux --no-headers | wc -l",
  }
}

export function profileFromInitialConfig(initialConfig: { gateways?: any[]; target: any }): SSHProfile {
  return {
    id: "default",
    name: "default",
    chain: [
      ...(initialConfig.gateways || []).map((g: any) => ({
        name: g.host,
        host: g.host,
        port: g.port ?? 22,
        strictHostKeyChecking: g.strictHostKeyChecking,
        knownHostsPath: g.knownHostsPath,
        auth: {
          username: g.username,
          password: g.password,
          privateKey: g.privateKey,
        },
      })),
      {
        name: initialConfig.target.host,
        host: initialConfig.target.host,
        port: initialConfig.target.port ?? 22,
        strictHostKeyChecking: initialConfig.target.strictHostKeyChecking,
        knownHostsPath: initialConfig.target.knownHostsPath,
        auth: {
          username: initialConfig.target.username,
          password: initialConfig.target.password,
          privateKey: initialConfig.target.privateKey,
        },
      },
    ],
  } as SSHProfile
}
