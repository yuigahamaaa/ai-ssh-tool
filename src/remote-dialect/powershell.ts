import { assertEnvName } from "../shell-quote.js"
import type { DialectSpec } from "./types.js"

/** PS 单引号字符串：唯一特殊字符是 '，转义为 ''。 */
export function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

/** UTF-16LE→Base64，供 -EncodedCommand 使用（PS 5.1+，无 BOM 可接受）。 */
export function encodePS(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64")
}

const utf8Console = "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)"
const statusSuffix = 'if (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1 }'
// Windows PowerShell 5.1 as an SSH login shell returns 1 for a child
// powershell.exe exiting 7 unless the login shell itself is told to exit with
// $LASTEXITCODE. Keep this suffix on the outer command line for both wrappers.
const loginShellExitSuffix = "; exit $LASTEXITCODE"
const powershellPrefix = "powershell -NoLogo -NoProfile -NonInteractive -OutputFormat Text -EncodedCommand"

/** Build the inner PowerShell script shared by foreground and background exec. */
function buildInnerScript(
  command: string,
  opts: { cwd?: string; env?: Record<string, string> } | undefined,
  includePid: boolean,
): string {
  // Suppress PowerShell module auto-loading progress (CLIXML) so stderr
  // carries only the command's own business output, for both foreground and
  // background execution.
  const lines = ["$ProgressPreference = 'SilentlyContinue'", utf8Console]
  if (includePid) lines.push('[Console]::Error.WriteLine("SSH_TOOL_PID:$PID")')
  if (opts?.cwd) lines.push(`Set-Location -LiteralPath ${psQuote(opts.cwd)} -ErrorAction Stop`)
  if (opts?.env) {
    for (const [k, v] of Object.entries(opts.env)) {
      lines.push(`$env:${assertEnvName(k)} = ${psQuote(v)}`)
    }
  }
  // Evaluate status inside the same script as the user's last statement.
  // In Windows PowerShell an Invoke-Expression boundary can reset $?.
  lines.push(`Invoke-Expression -Command ${psQuote(`${command}\n${statusSuffix}`)}`)
  return lines.join("\n")
}

export const powershellDialect: DialectSpec = {
  kind: "powershell",

  buildExec(command, opts) {
    const inner = buildInnerScript(command, opts, true)
    return `${powershellPrefix} ${encodePS(inner)}${loginShellExitSuffix}`
  },

  buildBackground(command, opts) {
    const inner = buildInnerScript(command, opts, false)
    const innerEncoded = encodePS(inner)
    // Use ProcessStartInfo so stdout/stderr are drained concurrently without
    // Start-Process/Temp files. RedirectStandardInput is closed so a
    // background command cannot inherit and block on the SSH channel stdin.
    const outer = [
      `$psi = [System.Diagnostics.ProcessStartInfo]::new()`,
      `$psi.FileName = 'powershell'`,
      `$psi.Arguments = ${psQuote(`-NoLogo -NoProfile -NonInteractive -OutputFormat Text -EncodedCommand ${innerEncoded}`)}`,
      `$psi.UseShellExecute = $false`,
      `$psi.CreateNoWindow = $true`,
      `$psi.RedirectStandardOutput = $true`,
      `$psi.RedirectStandardError = $true`,
      `$psi.RedirectStandardInput = $true`,
      `$p = [System.Diagnostics.Process]::new()`,
      `$p.StartInfo = $psi`,
      `[void]$p.Start()`,
      `$p.StandardInput.Close()`,
      `[Console]::Error.WriteLine("SSH_TOOL_PID:" + $p.Id)`,
      `$stdoutTask = $p.StandardOutput.BaseStream.CopyToAsync([Console]::OpenStandardOutput())`,
      `$stderrTask = $p.StandardError.BaseStream.CopyToAsync([Console]::OpenStandardError())`,
      `$p.WaitForExit()`,
      `[System.Threading.Tasks.Task]::WaitAll([System.Threading.Tasks.Task[]]@($stdoutTask, $stderrTask))`,
      `exit $p.ExitCode`,
    ].join("\n")
    return `${powershellPrefix} ${encodePS(outer)}${loginShellExitSuffix}`
  },

  buildKill(pid, opts) {
    // Stop-Process 不杀进程树；组终止用 taskkill /T /F。
    if (opts?.group) return `taskkill /PID ${pid} /T /F`
    return `powershell -NoProfile -Command "Stop-Process -Id ${pid} -Force -ErrorAction SilentlyContinue"`
  },

  pidMarkerPattern() {
    return /SSH_TOOL_PID:(\d+)/
  },

  buildCwdResolve(baseCwd) {
    return baseCwd
      ? `Set-Location -LiteralPath ${psQuote(baseCwd)}; (Get-Location).Path`
      : "(Get-Location).Path"
  },

  isValidAbsPath(path: string) {
    return /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\")
  },

  supportsSemicolonSplit() {
    // 命令整体交给 Invoke-Expression，分号由 PS 解析器处理，不做顶层拆分。
    return false
  },
}
