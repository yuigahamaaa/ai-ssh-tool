import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { powershellDialect } from "../remote-dialect/powershell.js"

/** 解码 -EncodedCommand 外层，还原 PS 脚本原文；同时强制检查登录 shell 退出后缀。 */
function decodePS(cmd: string): string {
  const m = cmd.match(
    /^powershell -NoLogo -NoProfile -NonInteractive -OutputFormat Text -EncodedCommand ([A-Za-z0-9+/=]+)(; exit \$LASTEXITCODE)?$/,
  )
  assert.ok(m, `expected powershell -EncodedCommand wrapper, got: ${cmd}`)
  assert.equal(m![2], "; exit $LASTEXITCODE", "outer login shell must exit with $LASTEXITCODE")
  return Buffer.from(m![1], "base64").toString("utf16le")
}

function decodeBackgroundInner(outerScript: string): string {
  const m = outerScript.match(/-EncodedCommand ([A-Za-z0-9+/=]+)'/)
  assert.ok(m, `expected literal inner EncodedCommand argument, got: ${outerScript}`)
  return Buffer.from(m![1], "base64").toString("utf16le")
}

describe("powershellDialect", () => {
  it("buildExec wraps via -EncodedCommand, emits one PID marker, and appends the outer exit suffix", () => {
    const raw = powershellDialect.buildExec("echo ok")
    assert.ok(raw.endsWith("; exit $LASTEXITCODE"))
    const script = decodePS(raw)
    assert.ok(script.startsWith("$ProgressPreference = 'SilentlyContinue'\n"))
    assert.equal((script.match(/SSH_TOOL_PID:/g) ?? []).length, 1)
    assert.ok(script.includes('[Console]::Error.WriteLine("SSH_TOOL_PID:$PID")'))
    assert.ok(script.includes("Invoke-Expression -Command 'echo ok\n"))
    assert.match(script, /UTF8Encoding/)
    assert.ok(script.includes("if (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1 }"))
  })

  it("preserves quotes, backslashes, pipes and $ inside the user command", () => {
    const cmd = `Get-ChildItem 'C:\\Program Files' | Where-Object { $_.Name -like "*.log" }`
    const script = decodePS(powershellDialect.buildExec(cmd))
    // 反斜杠/管道/$/双引号原样保留；单引号按 PS 规则双写（''），这是唯一转换。
    const expected = `Invoke-Expression -Command '${cmd.replace(/'/g, "''")}\n`
    assert.ok(script.includes(expected))
  })

  it("injects cwd and env before the user command", () => {
    const script = decodePS(
      powershellDialect.buildExec("echo ok", { cwd: "C:\\tmp a", env: { K: "v x" } }),
    )
    assert.ok(script.includes(`Set-Location -LiteralPath 'C:\\tmp a'`))
    assert.ok(script.includes(`$env:K = 'v x'`))
    assert.ok(script.indexOf("Invoke-Expression") > script.indexOf("Set-Location"))
  })

  it("escapes single quotes in values and commands by doubling them", () => {
    const script = decodePS(powershellDialect.buildExec("echo it's", { env: { K: "a'b" } }))
    assert.ok(script.includes(`$env:K = 'a''b'`))
    assert.ok(script.includes(`Invoke-Expression -Command 'echo it''s\n`))
  })

  it("buildExec and buildBackground share UTF8/nonzero inner semantics without a duplicate PID marker", () => {
    const opts = { cwd: "C:\\tmp a", env: { K: "v x" } }
    const foreground = decodePS(powershellDialect.buildExec("cmd /c exit 7", opts))
    const outer = decodePS(powershellDialect.buildBackground("cmd /c exit 7", opts))
    const inner = decodeBackgroundInner(outer)
    const foregroundWithoutPid = foreground.split("\n").filter((line) => !line.includes("SSH_TOOL_PID")).join("\n")
    assert.equal(inner, foregroundWithoutPid)
    assert.ok(foreground.startsWith("$ProgressPreference = 'SilentlyContinue'\n"))
    assert.ok(inner.startsWith("$ProgressPreference = 'SilentlyContinue'\n"))
    assert.ok(inner.indexOf("$ProgressPreference") < inner.indexOf("Set-Location"))
    assert.ok(inner.indexOf("$ProgressPreference") < inner.indexOf("Invoke-Expression"))
    assert.ok(inner.includes("UTF8Encoding"))
    assert.ok(inner.includes(`Set-Location -LiteralPath 'C:\\tmp a'`))
    assert.ok(inner.includes(`$env:K = 'v x'`))
    assert.ok(inner.includes("if (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1 }"))
    assert.ok(!inner.includes("SSH_TOOL_PID"))
    assert.equal((outer.match(/SSH_TOOL_PID:/g) ?? []).length, 1)
    assert.ok(outer.includes('[Console]::Error.WriteLine("SSH_TOOL_PID:" + $p.Id)'))
    assert.ok(!outer.includes("SSH_TOOL_PID:$PID"))
  })

  it("buildBackground starts a hidden ProcessStartInfo child and drains stdout/stderr concurrently before exit", () => {
    const raw = powershellDialect.buildBackground("echo BG_MARK", { cwd: "C:\\BG Dir" })
    assert.ok(raw.endsWith("; exit $LASTEXITCODE"))
    const script = decodePS(raw)
    assert.ok(!script.includes("Start-Process"))
    assert.ok(script.includes("$psi = [System.Diagnostics.ProcessStartInfo]::new()"))
    assert.ok(script.includes("$psi.FileName = 'powershell'"))
    assert.ok(script.includes("$psi.UseShellExecute = $false"))
    assert.ok(script.includes("$psi.CreateNoWindow = $true"))
    assert.ok(script.includes("$psi.RedirectStandardOutput = $true"))
    assert.ok(script.includes("$psi.RedirectStandardError = $true"))
    assert.ok(script.includes("$psi.RedirectStandardInput = $true"))
    assert.ok(script.includes("$p.StandardInput.Close()"))
    assert.ok(script.includes("$p.StandardOutput.BaseStream.CopyToAsync([Console]::OpenStandardOutput())"))
    assert.ok(script.includes("$p.StandardError.BaseStream.CopyToAsync([Console]::OpenStandardError())"))
    assert.ok(script.includes("[System.Threading.Tasks.Task]::WaitAll([System.Threading.Tasks.Task[]]@($stdoutTask, $stderrTask))"))
    assert.ok(script.includes("exit $p.ExitCode"))

    const at = (needle: string) => {
      const index = script.indexOf(needle)
      assert.ok(index >= 0, `missing ${needle}`)
      return index
    }
    const start = at("[void]$p.Start()")
    const pid = at('[Console]::Error.WriteLine("SSH_TOOL_PID:" + $p.Id)')
    const stdoutCopy = at("$stdoutTask = $p.StandardOutput.BaseStream.CopyToAsync([Console]::OpenStandardOutput())")
    const stderrCopy = at("$stderrTask = $p.StandardError.BaseStream.CopyToAsync([Console]::OpenStandardError())")
    const waitExit = at("$p.WaitForExit()")
    const drains = at("[System.Threading.Tasks.Task]::WaitAll([System.Threading.Tasks.Task[]]@($stdoutTask, $stderrTask))")
    const exit = at("exit $p.ExitCode")
    assert.ok(start < pid, "PID must be emitted after child start")
    assert.ok(pid < stdoutCopy && pid < stderrCopy, "PID marker must precede child output forwarding")
    assert.ok(stdoutCopy < waitExit && stderrCopy < waitExit, "both drains must start before waiting for process exit")
    assert.ok(waitExit < drains, "drains must be awaited after process exit to capture tail output")
    assert.ok(drains < exit, "exact child exit code must be returned after drains")
    assert.ok(!/Temp|GetTempFileName/.test(script), "background wrapper must not create temp files")

    const inner = decodeBackgroundInner(script)
    assert.ok(inner.startsWith("$ProgressPreference = 'SilentlyContinue'\n"))
    assert.ok(inner.indexOf("$ProgressPreference") < inner.indexOf("Set-Location"))
    assert.ok(inner.indexOf("$ProgressPreference") < inner.indexOf("Invoke-Expression"))
    assert.ok(inner.includes(`Set-Location -LiteralPath 'C:\\BG Dir'`))
    assert.ok(inner.includes("Invoke-Expression -Command 'echo BG_MARK\n"))
  })

  it("sets ProgressPreference in both inner scripts without filtering business stderr", () => {
    const foreground = decodePS(powershellDialect.buildExec("Write-Error ERR_MARK"))
    const outer = decodePS(powershellDialect.buildBackground("Write-Error ERR_MARK"))
    const backgroundInner = decodeBackgroundInner(outer)
    assert.ok(foreground.startsWith("$ProgressPreference = 'SilentlyContinue'\n"))
    assert.ok(backgroundInner.startsWith("$ProgressPreference = 'SilentlyContinue'\n"))
    assert.ok(foreground.includes("Write-Error ERR_MARK"))
    assert.ok(backgroundInner.includes("Write-Error ERR_MARK"))
    assert.ok(!foreground.includes("CLIXML"))
    assert.ok(!outer.includes("CLIXML"))
    assert.ok(!backgroundInner.includes("CLIXML"))
    assert.equal((outer.match(/SSH_TOOL_PID:/g) ?? []).length, 1)
  })

  it("buildKill stops a single process and taskkills a tree", () => {
    assert.equal(
      powershellDialect.buildKill(4321),
      'powershell -NoProfile -Command "Stop-Process -Id 4321 -Force -ErrorAction SilentlyContinue"',
    )
    assert.equal(powershellDialect.buildKill(4321, { group: true }), "taskkill /PID 4321 /T /F")
  })

  it("pidMarkerPattern captures the $PID marker", () => {
    const m = "SSH_TOOL_PID:1234\n".match(powershellDialect.pidMarkerPattern())
    assert.equal(m?.[1], "1234")
  })

  it("buildCwdResolve / isValidAbsPath / supportsSemicolonSplit are Windows-shaped", () => {
    assert.equal(powershellDialect.isValidAbsPath("C:\\Users\\x"), true)
    assert.equal(powershellDialect.isValidAbsPath("C:/Users/x"), true)
    assert.equal(powershellDialect.isValidAbsPath("/tmp"), false)
    assert.equal(powershellDialect.supportsSemicolonSplit(), false)
    assert.ok(powershellDialect.buildCwdResolve("C:\\x").includes("Set-Location"))
  })
})
