#!/usr/bin/env node

/**
 * Run a test command against disposable ssh-tool state.
 *
 * Every test process gets its own data, cache and Unix socket roots before
 * Node imports any ssh-tool module. This prevents SchedulerService startup
 * cleanup from touching a developer's real task/output/event history.
 */
import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { spawn } from "node:child_process"

const args = process.argv.slice(2)
if (args[0] === "--") args.shift()
if (args.length === 0) {
  console.error("Usage: run-tests-isolated.mjs <command> [args...]")
  process.exit(2)
}

// Windows shells and Node 20 may pass npm's quoted glob through literally.
// Expand only our test directories, and fail if a build produced no tests.
if (args.includes("--test")) {
  for (const dir of ["dist/__tests__", "dist/__tests__/xplat"]) {
    const index = args.indexOf(dir + "/*.test.js")
    if (index < 0) continue
    const files = readdirSync(dir).filter(name => name.endsWith(".test.js")).sort()
    if (!files.length) throw new Error(`No compiled tests found in ${dir}`)
    args.splice(index, 1, ...files.map(name => join(dir, name)))
  }
}

// Nested test fixtures often use Unix sockets. On macOS their whole path
// must fit in 104 bytes, so avoid the long per-user system temp directory.
const base = process.platform === "darwin" && tmpdir().length > 24 ? "/tmp" : tmpdir()
const root = mkdtempSync(join(base, "ssh-t-"))
// node --test runs files in parallel processes. A shared data root allows
// another scheduler's startup cleanup to unlink a live atomic write.
if (args.includes("--test")) {
  // Node 20's runner can stall draining TAP from many concurrent children.
  // Keep parallel coverage while allowing an explicit caller override.
  if (process.versions.node.startsWith("20.") && !args.some(arg => arg.startsWith("--test-concurrency"))) {
    args.splice(1, 0, "--test-concurrency=3")
  }
  args.splice(1, 0, "--import", new URL("./test-process-state.mjs", import.meta.url).href)
}
const env = {
  ...process.env,
  SSH_TOOL_TEST_ROOT: root,
  SSH_TOOL_DATA_DIR: resolve(root, "data"),
  SSH_TOOL_CACHE_DIR: resolve(root, "cache"),
  SSH_TOOL_SOCKET_DIR: resolve(root, "socket"),
  SSH_TOOL_LOG_DIR: resolve(root, "logs"),
}

const child = spawn(args[0], args.slice(1), { stdio: "inherit", env })
const forwardSignal = (signal) => {
  try { child.kill(signal) } catch {}
}
process.once("SIGINT", () => forwardSignal("SIGINT"))
process.once("SIGTERM", () => forwardSignal("SIGTERM"))

child.once("error", (error) => {
  console.error(`[isolated-tests] failed to start ${args[0]}: ${error.message}`)
  rmSync(root, { recursive: true, force: true })
  process.exit(1)
})
child.once("exit", (code, signal) => {
  rmSync(root, { recursive: true, force: true })
  if (signal) process.kill(process.pid, signal)
  else process.exit(code ?? 1)
})
