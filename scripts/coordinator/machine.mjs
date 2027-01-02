#!/usr/bin/env node
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { hostname, tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { DaemonClient } from "../../dist/daemon-client.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"

const scriptPath = fileURLToPath(import.meta.url)
const repoRoot = resolve(dirname(scriptPath), "../..")
const cliPath = join(repoRoot, "dist/cli/ssh-exec.js")
const mcpPath = join(repoRoot, "dist/mcp-server.js")
const HOLD_TIMEOUT_MS = 150000
const CLI_TIMEOUT_MS = 25000
const DAEMON_TIMEOUT_MS = 15000
const CONNECT_TIMEOUT_MS = 20000
const CALL_TIMEOUT_MS = 30000
const WAIT_TASK_TIMEOUT_MS = 15000
const SIDE_WORKSPACE_PATTERN = /^\/tmp\/ssh-tool-verify-[0-9a-f]{32}\/(local|peer)$/
const CHILD_WORKSPACE_PATTERN = /^\/tmp\/ssh-tool-verify-[0-9a-f]{32}\/(local|peer)\/child$/

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function say(data) {
  process.stdout.write(JSON.stringify(data) + "\n")
}

function withTimeout(promise, timeoutMs, code = "timeout") {
  let timer = null
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(code)), Math.max(1, timeoutMs))
    timer.unref?.()
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

function childEnv(extra) {
  const env = { ...process.env }
  if (typeof process.env.PATH === "string") env.PATH = process.env.PATH
  return { ...env, ...extra }
}

function parseArgs(argv) {
  const positional = []
  const flags = new Map()
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === "--profile" || token === "--dir" || token === "--ref") {
      if (index + 1 >= argv.length) throw new Error("arguments")
      flags.set(token.slice(2), argv[index + 1])
      index += 1
    } else if (token.startsWith("--")) {
      throw new Error("arguments")
    } else {
      positional.push(token)
    }
  }
  const op = positional.shift() ?? null
  const profile = flags.get("profile") ?? process.env.SSH_TOOL_VERIFY_PROFILE ?? null
  const dir = flags.get("dir") ?? positional.shift() ?? null
  const ref = flags.get("ref") ?? positional.shift() ?? null
  return { op, profile, dir, ref }
}

function validateOperationArguments(op, profile, dir, ref) {
  if (op === "info") return
  if (op === "status" || op === "wait") {
    if (typeof ref !== "string" || ref.length === 0) throw new Error("arguments")
    return
  }
  if (typeof profile !== "string" || profile.length === 0) throw new Error("arguments")
  if (op === "hold") {
    if (typeof dir !== "string" || !SIDE_WORKSPACE_PATTERN.test(dir)) throw new Error("arguments")
    return
  }
  if (op === "read" || op === "write" || op === "attempt") {
    if (typeof dir !== "string" || !CHILD_WORKSPACE_PATTERN.test(dir)) throw new Error("arguments")
    return
  }
  throw new Error("arguments")
}

async function pingDaemon(daemon) {
  let response
  try {
    response = await withTimeout(daemon.ping(), DAEMON_TIMEOUT_MS)
  } catch {
    throw new Error("runtime")
  }
  if (!response || response.ok !== true || !isObject(response.data)) {
    throw new Error("runtime")
  }
  if (typeof response.data.instanceId !== "string" || response.data.instanceId.length === 0) {
    throw new Error("runtime")
  }
  return response.data
}

function taskSummary(response, requestedId) {
  const base = {
    ok: true,
    found: false,
    taskId: requestedId,
    status: null,
    coordinationState: null,
    coordinationAvailable: null,
    coordinationUnavailable: false,
    coordinationForceUsed: false,
    leaseId: null,
    exitCode: null,
  }
  if (!response || response.ok !== true || !isObject(response.data)) return base
  const task = response.data
  const coordination = isObject(task.coordination) ? task.coordination : {}
  return {
    ok: true,
    found: true,
    taskId: requestedId,
    status: typeof task.status === "string" ? task.status : null,
    coordinationState: typeof coordination.state === "string" ? coordination.state : null,
    coordinationAvailable: typeof coordination.available === "boolean" ? coordination.available : null,
    coordinationUnavailable: coordination.coordinationUnavailable === true,
    coordinationForceUsed: coordination.force === true,
    leaseId: typeof coordination.taskId === "string" ? coordination.taskId : null,
    exitCode: Number.isInteger(task.exitCode) ? task.exitCode : null,
  }
}

async function callTool(client, name, args) {
  const response = await withTimeout(client.callTool({ name, arguments: args }), CALL_TIMEOUT_MS)
  if (!response || !Array.isArray(response.content) || !response.content[0] ||
      typeof response.content[0].text !== "string") {
    throw new Error("protocol")
  }
  if (response.isError === true) throw new Error("tool")
  let envelope
  try {
    envelope = JSON.parse(response.content[0].text)
  } catch {
    throw new Error("protocol")
  }
  if (!isObject(envelope)) throw new Error("protocol")
  if (JSON.stringify(envelope).includes("leaseToken")) throw new Error("protocol")
  return envelope
}

async function withMcp(profile, action) {
  const client = new Client({ name: "verify-helper", version: "1" }, { capabilities: {} })
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [mcpPath],
    cwd: repoRoot,
    env: childEnv({ SSH_TOOL_MCP_RESPONSE: "compact", SSH_TOOL_ENABLE_COORDINATOR: "1" }),
    stderr: "pipe",
  })
  try {
    await withTimeout(client.connect(transport), CONNECT_TIMEOUT_MS)
    if (transport.stderr && typeof transport.stderr.on === "function") {
      transport.stderr.on("data", () => {})
    }
    const call = (name, args) => callTool(client, name, { profile_name: profile, ...args })
    return await action(call)
  } finally {
    try { await client.close() } catch {}
  }
}

function responseData(envelope) {
  if (isObject(envelope.data)) return envelope.data
  return envelope
}

function extractConflicts(envelope) {
  const data = responseData(envelope)
  const result = isObject(data.result) ? data.result : {}
  const coordination = isObject(data.coordination) ? data.coordination : {}
  const conflicts = Array.isArray(data.conflicts)
    ? data.conflicts
    : (Array.isArray(coordination.conflicts) ? coordination.conflicts : [])
  const leaseIds = []
  for (const conflict of conflicts) {
    if (isObject(conflict) && typeof conflict.taskId === "string" && conflict.taskId.length > 0) {
      leaseIds.push(conflict.taskId)
    }
  }
  return {
    data,
    leaseIds,
    forceUsed: coordination.force === true,
    available: typeof coordination.available === "boolean" ? coordination.available : null,
    unavailable: coordination.coordinationUnavailable === true,
    action: typeof data.action === "string" ? data.action : null,
    status: typeof data.status === "string"
      ? data.status
      : (typeof result.status === "string" ? result.status : null),
    resultStatus: typeof result.status === "string" ? result.status : null,
    waitTimedOut: data.waitTimedOut === true,
  }
}

function extractRead(envelope) {
  const data = responseData(envelope)
  const result = isObject(data.result) ? data.result : {}
  return {
    marker: typeof result.stdout === "string" ? result.stdout.trim() : null,
    action: typeof data.action === "string" ? data.action : null,
    status: typeof data.status === "string"
      ? data.status
      : (typeof result.status === "string" ? result.status : null),
    resultStatus: typeof result.status === "string" ? result.status : null,
    exitCode: Number.isInteger(result.code) ? result.code : null,
  }
}

async function runInfo(daemon) {
  const data = await pingDaemon(daemon)
  const build = isObject(data.build) ? data.build : {}
  if (typeof build.version !== "string" || typeof build.commit !== "string") {
    throw new Error("runtime")
  }
  say({
    ok: true,
    host: hostname(),
    instance: data.instanceId,
    version: build.version,
    commit: build.commit,
  })
}

async function runHold(profile, dir) {
  if (typeof profile !== "string" || profile.length === 0) throw new Error("arguments")
  if (typeof dir !== "string" || dir.length === 0) throw new Error("arguments")
  let output
  try {
    output = execFileSync(process.execPath, [
      cliPath,
      "--profile-name", profile,
      "--cwd", dir,
      "--command", "sh hold.sh",
      "--reason", "temporary coordination check",
      "--timeout", String(HOLD_TIMEOUT_MS),
      "--submit",
    ], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: CLI_TIMEOUT_MS,
      env: childEnv({ SSH_TOOL_ENABLE_COORDINATOR: "1" }),
    })
  } catch {
    throw new Error("cli")
  }
  let result
  try {
    result = JSON.parse(output)
  } catch {
    throw new Error("protocol")
  }
  if (!isObject(result)) throw new Error("protocol")
  const taskId = typeof result.taskId === "string" && result.taskId.length > 0 ? result.taskId : null
  const action = typeof result.action === "string" ? result.action : null
  if (!taskId || !action) throw new Error("protocol")
  say({ ok: true, taskId, action })
}

async function runStatus(daemon, ref) {
  if (typeof ref !== "string" || ref.length === 0) throw new Error("arguments")
  let response
  try {
    response = await withTimeout(daemon.getTaskStatus(ref), DAEMON_TIMEOUT_MS)
  } catch {
    throw new Error("runtime")
  }
  say(taskSummary(response, ref))
}

async function runWait(daemon, ref) {
  if (typeof ref !== "string" || ref.length === 0) throw new Error("arguments")
  let response
  try {
    response = await withTimeout(daemon.waitTask(ref, WAIT_TASK_TIMEOUT_MS), WAIT_TASK_TIMEOUT_MS + 5000)
  } catch {
    throw new Error("runtime")
  }
  say(taskSummary(response, ref))
}

async function runRead(profile, dir) {
  if (typeof profile !== "string" || profile.length === 0) throw new Error("arguments")
  if (typeof dir !== "string" || dir.length === 0) throw new Error("arguments")
  const envelope = await withMcp(profile, call =>
    call("ssh_exec", { cwd: dir, command: "echo READ_OK" })
  )
  const read = extractRead(envelope)
  say({ ok: true, ...read })
}

async function runWrite(profile, dir) {
  if (typeof profile !== "string" || profile.length === 0) throw new Error("arguments")
  if (typeof dir !== "string" || dir.length === 0) throw new Error("arguments")
  const envelope = await withMcp(profile, call =>
    call("ssh_exec", { cwd: dir, command: "sh write.sh", reason: "temporary post-release check" })
  )
  const data = responseData(envelope)
  const result = isObject(data.result) ? data.result : {}
  const coordination = isObject(data.coordination)
    ? data.coordination
    : (isObject(result.coordination) ? result.coordination : {})
  say({
    ok: true,
    action: typeof data.action === "string" ? data.action : null,
    status: typeof data.status === "string"
      ? data.status
      : (typeof result.status === "string" ? result.status : null),
    resultStatus: typeof result.status === "string" ? result.status : null,
    exitCode: Number.isInteger(result.code) ? result.code : null,
    marker: typeof result.stdout === "string" ? result.stdout.trim() : null,
    taskId: typeof data.taskId === "string" && data.taskId.length > 0 ? data.taskId : null,
    coordinationAvailable: typeof coordination.available === "boolean" ? coordination.available : null,
    coordinationUnavailable: coordination.coordinationUnavailable === true,
    coordinationForceUsed: coordination.force === true,
    coordinationState: typeof coordination.state === "string" ? coordination.state : null,
    waitTimedOut: data.waitTimedOut === true,
  })
}

async function runAttempt(daemon, profile, dir) {
  if (typeof profile !== "string" || profile.length === 0) throw new Error("arguments")
  if (typeof dir !== "string" || dir.length === 0) throw new Error("arguments")
  let tempDir = null
  try {
    tempDir = mkdtempSync(join(tmpdir(), "ssh-tool-verify-"))
    const uploadFile = join(tempDir, "upload.txt")
    writeFileSync(uploadFile, "verification upload\n")
    let resultData = null
    await withMcp(profile, async call => {
      const readEnvelope = await call("ssh_exec", { cwd: dir, command: "echo READ_OK" })
      const read = extractRead(readEnvelope)
      const commandEnvelope = await call("ssh_exec", {
        cwd: dir,
        command: "sh write.sh",
        reason: "temporary conflict check",
      })
      const command = extractConflicts(commandEnvelope)
      const commandTaskId = typeof command.data.taskId === "string" && command.data.taskId.length > 0
        ? command.data.taskId
        : null
      let commandFound = false
      let commandConflictState = null
      if (commandTaskId) {
        try {
          const statusResponse = await withTimeout(daemon.getTaskStatus(commandTaskId), DAEMON_TIMEOUT_MS)
          if (statusResponse && statusResponse.ok === true && isObject(statusResponse.data)) {
            commandFound = true
            const coordination = isObject(statusResponse.data.coordination)
              ? statusResponse.data.coordination
              : {}
            commandConflictState = typeof coordination.state === "string" ? coordination.state : null
          }
        } catch {
          commandFound = false
        }
      }
      const uploadEnvelope = await call("ssh_upload", {
        local_path: uploadFile,
        remote_path: join(dir, "upload.txt"),
      })
      const upload = extractConflicts(uploadEnvelope)
      resultData = {
        ok: true,
        readMarker: read.marker,
        readAction: read.action,
        readStatus: read.status,
        readResultStatus: read.resultStatus,
        readExitCode: read.exitCode,
        commandAction: command.action,
        commandTaskId,
        commandLeaseIds: command.leaseIds,
        commandForceUsed: command.forceUsed,
        commandAvailable: command.available,
        commandUnavailable: command.unavailable,
        commandFound,
        commandConflictState,
        commandStatus: command.status,
        commandResultStatus: command.resultStatus,
        commandWaitTimedOut: command.waitTimedOut,
        uploadAction: upload.action,
        uploadLeaseIds: upload.leaseIds,
        uploadForceUsed: upload.forceUsed,
        uploadAvailable: upload.available,
        uploadUnavailable: upload.unavailable,
        uploadWaitTimedOut: upload.waitTimedOut,
      }
    })
    if (!resultData) throw new Error("protocol")
    say(resultData)
  } finally {
    if (tempDir) {
      try { rmSync(tempDir, { recursive: true, force: true }) } catch {}
    }
  }
}

async function main() {
  const { op, profile, dir, ref } = parseArgs(process.argv.slice(2))
  validateOperationArguments(op, profile, dir, ref)
  const daemon = new DaemonClient()
  try {
    if (op === "info") {
      await runInfo(daemon)
    } else if (op === "hold") {
      await runHold(profile, dir)
    } else if (op === "status") {
      await runStatus(daemon, ref)
    } else if (op === "wait") {
      await runWait(daemon, ref)
    } else if (op === "read") {
      await runRead(profile, dir)
    } else if (op === "write") {
      await runWrite(profile, dir)
    } else if (op === "attempt") {
      await runAttempt(daemon, profile, dir)
    } else {
      throw new Error("arguments")
    }
  } catch {
    say({ ok: false, error: "operation_failed" })
    process.exitCode = 1
  } finally {
    try { daemon.disconnect() } catch {}
  }
}

main().catch(() => {
  say({ ok: false, error: "operation_failed" })
  process.exitCode = 1
})
