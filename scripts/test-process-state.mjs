import { join } from "node:path"
import { mkdirSync } from "node:fs"

// This preload runs before any project import. Child daemons inherit the
// test file's paths without running a second isolation step.
const root = process.env.SSH_TOOL_TEST_ROOT
if (root && process.argv[1]?.endsWith(".test.js")) {
  const dir = join(root, String(process.pid))
  for (const [key, subdir] of Object.entries({
    SSH_TOOL_DATA_DIR: "data",
    SSH_TOOL_CACHE_DIR: "cache",
    SSH_TOOL_SOCKET_DIR: "ipc",
    SSH_TOOL_LOG_DIR: "logs",
    TMPDIR: "t",
    TMP: "t",
    TEMP: "t",
  })) {
    process.env[key] = join(dir, subdir)
    mkdirSync(process.env[key], { recursive: true, mode: 0o700 })
  }
}
