<div align="center">

# ssh-tool

**SSH tool designed for AI agents — multi-hop jump hosts, MCP server, file/folder transfer, shared VM scheduler, background execution, and cross-agent task visibility.**

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D18-green)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Tests](https://github.com/yuigahamaaa/ai-ssh-tool/actions/workflows/test.yml/badge.svg)](https://github.com/yuigahamaaa/ai-ssh-tool/actions/workflows/test.yml)
[![SSH matrix](https://github.com/yuigahamaaa/ai-ssh-tool/actions/workflows/cross-platform.yml/badge.svg)](https://github.com/yuigahamaaa/ai-ssh-tool/actions/workflows/cross-platform.yml)

**[English](#english)** | **[中文](#中文)**

</div>

---

<a id="english"></a>

## English

The SSH client does not need SQLite. For an account-level Linux installation,
see [Deploy and verify remote coordination](#remote-coordinator). That installer
requires built-in `node:sqlite`. A manual Node 20 installation can instead use
`better-sqlite3` via `npm ci --include=optional`.

### Why

AI coding agents (Claude, Cursor, Copilot, etc.) need to work on remote servers through SSH. Existing tools like `node-ssh` or raw `ssh2` are library-level — they don't provide:

- Multi-hop jump host chains (corporate bastion → internal network)
- Persistent connection reuse (avoid repeated handshakes)
- MCP protocol integration for native AI tool calling
- Folder transfer with automatic compression
- Background command execution with status polling
- **Shared VM scheduler for multiple AI sessions**
- **Default serial execution for tests, builds, installs, and scripts**
- **Cross-agent task visibility and queue status**
- **Large output capture with file-backed logs**
- **Automatic command timeout termination**

**ai-ssh-tool** fills this gap. A complete SSH remote execution platform designed from the ground up for AI agents.

### Features

| Feature | Description |
|---------|-------------|
| **N-hop jump hosts** | Declarative JSON config, connect through any number of bastions |
| **Daemon mode** | Background process keeps connections alive, commands execute instantly |
| **MCP Server** | Standard Model Context Protocol — 38 tools for AI agents |
| **File streaming** | Upload/download large files without loading into memory |
| **Folder transfer** | Compress → transfer → decompress, fully automated |
| **Shared scheduler** | `ssh_exec` and `ssh_exec_background` route through daemon scheduler |
| **Default heavy-task serialization** | Tests, builds, installs, and scripts queue behind other heavy work |
| **Cross-agent task visibility** | Running, queued, and recent tasks are visible to other AI sessions |
| **Large output files** | Returned output is bounded; full stdout/stderr are saved to scheduler output files |
| **Host load monitoring** | Get CPU, memory, process count, and scheduler state |
| **Auto timeout termination** | Automatically kill remote commands on timeout |
| **Atomic scheduler state** | Queued/running task state is persisted safely |
| **Smart cleanup** | Automatic old output cleanup to prevent garbage buildup |
| **SSH Config** | Auto-parse `~/.ssh/config` with ProxyJump support |
| **Profile management** | Save and reuse connection configs |
| **Cross-platform** | Windows (named pipes) + Unix (socket) |
| **Debug logging** | Per-session log files for troubleshooting |

---

### 🔐 Security Best Practices (IMPORTANT!)

**Always use SSH keys instead of passwords in production!**

#### ✅ Recommended: SSH Key Authentication (Most Secure)

```json
{
  "target": {
    "host": "server.example.com",
    "username": "root",
    "privateKey": "~/.ssh/id_ed25519"
  }
}
```

#### ⚠️ Password Usage (For testing only!)

```json
{
  "target": {
    "host": "server.example.com",
    "username": "root",
    "password": "your-password"
  }
}
```

**⚠️ Critical Warnings:**
- **NEVER commit config files with passwords to Git!**
- Add your config files to `.gitignore`!
- ProfileManager uses XOR obfuscation (NOT encryption) for stored passwords - it only prevents casual viewing
- Always use SSH keys in production!

#### 🛡️ Security Measures

| Measure | Description |
|---------|-------------|
| File permissions | `profiles.json` has 600 permissions (owner-only read) |
| Directory permissions | The platform data `profiles/` directory has 700 permissions (owner-only access); legacy `~/.opencode/ssh/` files are still readable |
| Password obfuscation | XOR obfuscation (NOT encryption, just prevents casual viewing) |
| Task file permissions | Task JSON files have 600 permissions |

#### SSH host-key verification

Every SSH hop uses `strictHostKeyChecking: "accept-new"` by default. The first
key is appended to `known_hosts`; a later key change is rejected with the
algorithm, old/new SHA256 fingerprints, and the exact line to review. The
known-hosts file defaults to `~/.ssh/known_hosts`, but can be overridden per
profile or per hop with `knownHostsPath`.

```json
{
  "name": "prod-through-bastion",
  "strictHostKeyChecking": "accept-new",
  "knownHostsPath": "~/.ssh/known_hosts",
  "chain": [
    {
      "name": "pooled-bastion",
      "host": "bastion.example.com",
      "port": 22,
      "strictHostKeyChecking": "no",
      "auth": { "username": "ops", "privateKey": "..." }
    },
    {
      "name": "target",
      "host": "target.example.com",
      "port": 22,
      "auth": { "username": "root", "privateKey": "..." }
    }
  ]
}
```

The profile value is the default for its hops; a hop value wins. Use
`"yes"` to require a matching entry, or explicitly use `"no"` for a pooled or
shared-address jump host whose members intentionally have different keys.
Host-key verification checks the server identity and is orthogonal to login
authentication: it does not ask for another password or key and does not
change the existing profile authentication format. If the file is missing or
cannot be updated, ssh-tool emits a warning and continues; it never replaces
an existing entry. For a changed key, verify the new fingerprint, delete the
reported `known_hosts` line, or set that hop to `strictHostKeyChecking: "no"`.

---

### Quick Start

```bash
# Install
git clone https://github.com/yuigahamaaa/ai-ssh-tool.git
cd ai-ssh-tool
npm install
npm run build

# Create config
echo '{"target":{"host":"server.example.com","username":"root","privateKey":"~/.ssh/id_ed25519"}}' > my-server.json

# Execute command
node dist/cli/ssh-exec.js --config my-server.json --command "uname -a"
```

---

### 🎯 Key New Features

#### 1. Shared VM Scheduler

`ssh_exec` now uses the daemon scheduler by default. Heavy commands such as tests, builds, installs, and scripts are serialized per host so multiple AI sessions do not accidentally compete for the same VM.

```json
{
  "name": "ssh_exec",
  "parameters": {
    "command": "npm test",
    "intent": "test",
    "cost": "large",
    "reason": "Verify changes before reporting."
  }
}
```

If the VM is busy, the command may be queued:

```json
{
  "ok": true,
  "kind": "schedule_decision",
  "action": "queued",
  "taskId": "t_xxx",
  "queuePosition": 1,
  "data": {
    "action": "queued",
    "taskId": "t_xxx",
    "queuePosition": 1,
    "recommendedNextStep": "Do unrelated read-only work; call ssh_wait_task or ssh_queue_status later."
  },
  "agentGuidance": [
    "Task was queued. Do not immediately resubmit the same command..."
  ],
  "recommendedNextStep": "Do unrelated read-only work; call ssh_wait_task or ssh_queue_status later."
}
```

MCP replies use minified JSON. By default, scheduler replies keep both the standard envelope (`ok`, `kind`, `data`, `agentGuidance`) and legacy top-level decision fields.

For low-token clients, set `SSH_TOOL_MCP_RESPONSE=compact` in the MCP server environment and read decisions from `data`. This removes duplicate top-level results, queue previews and redundant file text. Task IDs, exit codes, output paths, errors and truncation flags remain available. Keep the default for clients that depend on the aliases, raw file data, command previews or event history.

Use `ssh_exec_status` with `{"task_id":"…","mode":"status"}` for progress without logs. Use `tail` (default) for diagnostics and `full` for available output within the IPC limit. Compact mode limits previews to the last 6 KiB per stream and marks truncation. Its default text read is 200 lines. Pass `offset` and `limit` to page through files. Prefer `ssh_wait_task` over polling. Never resubmit work solely because the wait timed out.

#### 2. Cross-Agent Task Visibility

Scheduler state is persisted under ssh-tool's platform data directory (`$SSH_TOOL_DATA_DIR/scheduler` when set; otherwise `%LOCALAPPDATA%\ssh-tool`, `~/Library/Application Support/ssh-tool`, or `$XDG_DATA_HOME/ssh-tool`). Legacy `~/.ssh-tool/scheduler/` data remains readable/migratable. Multiple MCP sessions can see what is running, what is queued, and what recently completed. Use `ssh_queue_status`, `ssh_wait_task`, and `ssh_exec_status` instead of rerunning queued or timed-out commands.

#### 3. Large Output Handling

Foreground output is bounded to protect the AI context. Full stdout/stderr are written to internal output files and returned as metadata:

```json
{
  "result": {
    "truncated": true,
    "stdoutBytes": 98304,
    "stderrBytes": 2048,
    "stdoutPath": "<platform-data-dir>/scheduler/outputs/t_xxx.stdout",
    "stderrPath": "<platform-data-dir>/scheduler/outputs/t_xxx.stderr"
  }
}
```

Output metadata distinguishes file-size truncation (`stdoutFileTruncated` / `stderrFileTruncated`, with logical `stdoutBytes` and physical `stdoutStoredBytes`), inline return-limit truncation (`stdoutTruncated` / `stderrTruncated`), and loss (`outputIncomplete` / `outputMissing`). These fields are persisted and reconciled against physical file lengths after a daemon restart; output exactly at the file limit is not reported as truncated.

MCP read-only file tools (`ssh_read_file`, `ssh_stat`, `ssh_exists`, `ssh_list_dir`, `ssh_grep`, `ssh_find`) propagate the actual session key to select one remote dialect for both command construction and execution, and execute their internally constructed, safely quoted templates through a trusted internal read-only path without adding a force bypass; raw `ssh_exec` compound-command policy remains unchanged. PowerShell metadata counts UTF-8 bytes and lines, content pagination is line-based, and existence checks distinguish absence from permission/transport or unexpected command failures; legacy POSIX behavior remains compatible.

Queued tasks admitted durably before a restart wait for their original connection binding and are dispatched automatically once that exact connection is healthy again; they are not replayed for other configurations or after stale/uncertain running records. Legacy queued records without a binding are marked for review instead of executing. Task records store the daemon-bound target `hostname` (not the identity hash): `ssh_list_tasks` and `ssh_queue_status` accept `hostname` filtering before collection limits, while `hostId` remains exact.

Optional remote coordination is opt-in with `SSH_TOOL_ENABLE_COORDINATOR=1`. Non-read commands and transfers perform a bounded pre-execution `beginTask` check after capacity is acquired and before any runner or transfer side effect. Conflicts return `action: "needs_confirmation"` with readable `coordination` metadata and execute nothing; async failed-task guidance keeps conflict results distinct from ordinary failures, and after user confirmation submit a new request with `force=true` (CLI/MCP transfer also accept `force` / `--force`). Relative remote transfer paths are resolved against the actual remote working directory before coordination; registration/begin and path probing share one monotonic total transfer deadline, so a phase timeout caused by that total budget always aborts before transfer side effects, while an independent shorter coordination timeout may still degrade with a warning when valid total time remains. Budgeted coordinator responses expose `totalConflicts`/`conflictsOmitted`/`totalObserved`/`observedOmitted`; conflict blocking remains active whenever counts report conflicts, and force warnings include omitted counts. Observations only add a low-confidence warning. Unavailable coordination degrades with a warning and never blocks ordinary SSH work. `SSH_TOOL_COORDINATION_TIMEOUT_MS` bounds the pre-execution wait.

`daemon stop` binds to the original daemon `instanceId`, socket path and transport (`expectedInstanceId` is also checked by the daemon; bare legacy shutdown IPC remains accepted), probes only the original path within one total deadline, and verifies that same instance exited. It returns non-zero and reports `SHUTDOWN_UNKNOWN` when exit cannot be confirmed; it never reconnects to another candidate or sends shutdown to a replacement instance.

#### 4. Virtual Working Directory

`ssh_cd` sets the default cwd for this AI session on a specific host. Later `ssh_exec` and `ssh_schedule` calls use it when `cwd` is omitted. It does not affect other AI sessions or shared SSH sessions.

Use `ssh_get_cwd` when you want to confirm the current default cwd instead of relying on conversation memory.

Execution-related responses now include `cwdState`, which tells you:

- `effectiveCwd`: the directory actually used for this command
- `virtualCwd`: the stored default cwd for this AI session on this host
- `source`: whether cwd came from `explicit`, `virtual`, or `none`

#### 5. Automatic Timeout Termination

When a command times out:
1. We first send `TERM` signal for graceful termination
2. Wait 100ms for cleanup
3. Send `KILL` if still running
4. Clean up resources

```typescript
// auto-kill on timeout
const result = await remoteExec(client, command, { timeout: 30000 });
```

---

<a id="remote-coordinator"></a>

### Optional remote coordinator and two-client check

The local scheduler shares a queue on one computer. When two computers work in
the same Linux account, the coordinator lets them detect overlapping workspaces
before a write, build, service command or file transfer. Use the actual absolute
remote directory as `cwd`. Plain SSH and clients that have not opted in remain
outside this check.

Use a **source checkout** on both clients. Run `npm ci` and `npm run build` in
each checkout. The examples use Python 3.10+ on client A, an SSH alias
`shared-host` for the Linux account, `client-b` for the second computer and an
SSH Tool profile named `shared` on each client. Replace these example values.
Confirm non-interactive SSH access and host keys in advance.

**1. Install from client A.** The [installer](scripts/coordinator/deploy.py)
previews the local build without connecting. Use a non-root Linux account
with Bash, `/proc`, standard Unix tools and one of `sha256sum`, `shasum` or
`openssl`. Choose a writable directory under the account's home already on
its non-interactive `PATH`. The installer does not edit shell startup files.
Use Node with built-in `node:sqlite` on the target, or pass `--node-binary`
with the absolute path on A to a verified Linux x64 or arm64 Node executable
for the target. Keep the same options for preview and installation.

```bash
python3 scripts/coordinator/deploy.py --host shared-host --bin-dir .local/bin --cron
python3 scripts/coordinator/deploy.py --host shared-host --bin-dir .local/bin --cron --apply
ssh shared-host '~/.ssh-tool-coordinator/current/control status'
```

The service uses private Unix sockets and SQLite under
`~/.ssh-tool-coordinator`. It opens no TCP port and runs no process observer.
The optional `--cron` watchdog requires user crontab access and checks once
a minute. Omitting the flag leaves the existing crontab unchanged. Repeating
the same installation checks the release and re-enables it if disabled.
The installer refuses to replace a different release or an unrelated helper.
If the SSH connection drops during installation, check `control status` and
the account's crontab before retrying.

**2. Enable both clients.** Set `SSH_TOOL_ENABLE_COORDINATOR=1` in each
daemon and MCP launcher environment. Restart an existing daemon only after
checking for running jobs, transfers and forwards. Reload the MCP client too.

```bash
export SSH_TOOL_ENABLE_COORDINATOR=1
node dist/cli/ssh-exec.js daemon start
```

**3. Verify from client A.** The [check](scripts/coordinator/verify.py)
uses the existing profile on each computer. Use two distinct hostnames and
daemon instances. Both must reach the same account from distinct SSH source
addresses. Set the absolute checkout path on B. Use `--peer-node` for an
absolute Node path on B and `--peer-profile` if B uses a different profile
name. Omit `--run` to preview.

```bash
python3 scripts/coordinator/verify.py --host shared-host --peer client-b \
  --profile shared --peer-repo /path/to/ai-ssh-tool --run
```

The live check creates a private directory under `/tmp` on the shared host.
It checks that conflicting writes and uploads are blocked in both directions,
then checks parallel reads, independent directories,
heartbeat renewal and one successful write per client after release. Allow at
least one heartbeat interval (30 seconds). Only a final `overall` result of
`PASS` confirms successful cleanup and zero remaining test leases.
The verifier prints role and check results only. A conflict returns
`needs_confirmation` before execution. Wait for release or ask the user before
retrying with `force`. If coordination is unavailable, the operation may
still run. Check the original task on the submitting client before retrying.
If cleanup fails, check both clients for pending tasks before removing any
test files. Start only one deployment at a time.

**Planned shutdown.** Let active leases finish first. With this installer,
the following command disables automatic restarts and stops the verified
process while keeping the database. Using `stop` alone allows the watchdog
to restart the service.

```bash
ssh shared-host '~/.ssh-tool-coordinator/current/control disable'
```

---

### Usage Modes

#### 1. CLI — Scheduler-Aware Execution

Non-interactive CLI commands use the daemon scheduler. Concurrent clients share a per-target budget of four running commands, including at most one large job by default. Even tiny tasks, `--scheduler bypass` and `if_busy=run_anyway` respect capacity and locks. If the scheduler returns `queued`, wait with the original task ID. Status and cancellation have separate capacity.

An active command, transfer or forward keeps its connection in use. The idle interval starts when the last operation releases the connection. Closing a client does not cancel other clients' jobs.

```bash
# Single command
node dist/cli/ssh-exec.js --config server.json --command "df -h"

# Inline JSON config
node dist/cli/ssh-exec.js --config-json '{"target":{"host":"server.example.com","username":"root"}}' --command "uptime"

# Use saved profile name
node dist/cli/ssh-exec.js --profile-name my-server --command "uptime"

# Use inline profile JSON
node dist/cli/ssh-exec.js --profile-json '{"name":"my-server","chain":[{"name":"target","host":"server.example.com","port":22,"auth":{"username":"root","privateKey": "~/.ssh/id_ed25519"}}]}' --command "uptime"

# Interactive shell
node dist/cli/ssh-exec.js --config server.json --shell
node dist/cli/ssh-exec.js --profile-name my-server --shell
```

#### 2. Daemon — Persistent Connections (Recommended)

```bash
# First call auto-starts daemon, subsequent calls reuse connection
node dist/cli/ssh-exec.js daemon exec --config server.json --command "free -h"
node dist/cli/ssh-exec.js daemon exec --config server.json --command "docker ps"

# Or use profile
node dist/cli/ssh-exec.js daemon exec --profile-name my-server --command "free -h"

# Manage sessions
node dist/cli/ssh-exec.js daemon sessions
node dist/cli/ssh-exec.js daemon stop
```

#### 3. MCP Server — AI Agent Integration (Recommended)

```bash
# Start MCP server (stdio mode)
node dist/mcp-server.js --config server.json

# Or via CLI
node dist/cli/ssh-exec.js mcp --config server.json
```

**Claude Desktop / Cursor / OpenCode config:**

Claude Desktop / Cursor:
```json
{
  "mcpServers": {
    "ssh-remote": {
      "command": "node",
      "args": ["/path/to/ai-ssh-tool/dist/mcp-server.js", "--config", "/path/to/server.json"]
    }
  }
}
```

OpenCode:
```json
{
  "mcpServers": {
    "ssh-remote": {
      "command": "node",
      "args": ["/path/to/ai-ssh-tool/dist/mcp-server.js", "--config", "/path/to/server.json"]
    }
  }
}
```

#### 4. File & Folder Transfer

The unified `upload` and `download` actions auto-detect whether the path is
a file or a folder — no need to choose a separate command for each.

```bash
# Upload a file or folder (auto-detected)
node dist/cli/ssh-exec.js daemon transfer --config server.json \
  --action upload --local ./app.tar.gz --remote /tmp/app.tar.gz
node dist/cli/ssh-exec.js daemon transfer --config server.json \
  --action upload --local ./my-project --remote /opt/my-project

# Download a file or folder (auto-detected)
node dist/cli/ssh-exec.js daemon transfer --config server.json \
  --action download --remote /var/log/syslog --local ./syslog.txt
node dist/cli/ssh-exec.js daemon transfer --config server.json \
  --action download --remote /opt/my-project --local ./downloaded
```

#### 5. Background Execution (Detach)

```bash
# Start a long-running command in background
node dist/cli/ssh-exec.js daemon bg-exec --config server.json \
  --sub start --command "nohup python train.py > train.log 2>&1 &"

# Check status
node dist/cli/ssh-exec.js daemon bg-exec --config server.json \
  --sub status --task-id <taskId>

# Read output
node dist/cli/ssh-exec.js daemon bg-exec --config server.json \
  --sub output --task-id <taskId>

# Cancel
node dist/cli/ssh-exec.js daemon bg-exec --config server.json \
  --sub cancel --task-id <taskId>
```

---

### MCP Tools (38 total)

| Category | Tool | Description |
|----------|------|-------------|
| Execution | `ssh_exec` | Run finite shell command and wait for result |
| File Read | `ssh_read_file` | Structured text read; prefer over `ssh_exec cat/sed/head` |
| File Write | `ssh_write_file` | Structured text write; prefer over shell echo/cat/base64 |
| Directory | `ssh_list_dir` | List directory contents |
| Check | `ssh_exists` | Check if path exists |
| Stats | `ssh_stat` | Get file/dir stats |
| Search | `ssh_grep` | Search patterns in files |
| Find | `ssh_find` | Find files by name/type |
| Upload | `ssh_upload` | Upload file or folder (auto-detect: file→SFTP, folder→tar+gzip) |
| Download | `ssh_download` | Download file or folder (auto-detect: file→SFTP, folder→tar+gzip) |
| Background | `ssh_exec_background` | Start long-running server/watch/log command |
| Status | `ssh_exec_status` | Get status/output for any scheduler taskId |
| Command List | `ssh_command_list` | List saved project command recipes before relying on memory |
| Command Get | `ssh_command_get` | Get one saved project command by `project + name` |
| Command Register | `ssh_command_register` | Save or replace a reusable project command recipe |
| Command Update | `ssh_command_update` | Patch a saved command recipe when it changes |
| Command Delete | `ssh_command_delete` | Delete an obsolete command recipe |
| Command Run | `ssh_command_run` | Look up or managed-run a saved command with scheduler-managed logs |
| Cancel | `ssh_exec_cancel` | Cancel running task |
| List Tasks | `ssh_list_tasks` | List all tasks (exec + background, cross-process visible) |
| Host Load | `ssh_get_host_load` | Get remote host load plus scheduler state |
| Port Forward | `ssh_local_forward` | Local port forwarding (local:port -> remote:port |
| Remote Forward | `ssh_remote_forward` | Remote port forwarding (remote:port -> local:port |
| Stop Forward | `ssh_stop_forward` | Stop port forwarding by id |
| List Forwards | `ssh_list_forwards` | List active port forwards |
| Virtual cwd | `ssh_cd` | Set this AI session's default cwd on the host |
| Cwd Status | `ssh_get_cwd` | Show this AI session's default cwd on the host |
| Profiles | `ssh_list_profiles` | List saved connection profiles |
| Sessions | `ssh_list_sessions` | List active SSH sessions |
| Disconnect | `ssh_disconnect` | Disconnect a session |

### Project Command Recipes

Use command recipes for project-specific commands that are easy for AI agents to forget or reconstruct incorrectly. Recipes are keyed by `project + name` and stored in a versioned compatibility envelope:

```json
{
  "schemaVersion": 1,
  "commands": [
    {
      "schemaVersion": 1,
      "project": "ssh-tool",
      "name": "test",
      "command": "npm test",
      "cwd": "/repo/ssh-tool",
      "execution": { "mode": "background", "intent": "test", "cost": "large" },
      "log": { "mode": "managed" }
    }
  ]
}
```

Recipes are persisted under the scheduler state directory (`<platform-data-dir>/scheduler/state/commands.json` by default, or `$SSH_TOOL_DATA_DIR/scheduler/state/commands.json` when overridden). Register/update/delete operations take a small cross-process file lock and re-read the latest file before writing, so separate MCP sessions do not normally lose each other's command changes.

`ssh_command_run` defaults to `run_mode=managed`, which submits the saved command through ssh-tool's shared scheduler and returns a scheduler `taskId`; logs remain managed by the scheduler and can be read with `ssh_exec_status`. It does not bypass VM coordination: commands follow the same `intent`/`cost`/`if_busy` scheduling and locking rules as `ssh_exec`, `ssh_schedule`, and `ssh_exec_background`. Use `run_mode=lookup` when the agent should only retrieve the recipe and then decide whether to call `ssh_exec`, `ssh_schedule`, or `ssh_exec_background` itself.

### File Tool Return Contract

All MCP file tools return a JSON envelope with `ok`, `kind`, `data`, `error`, and `agentGuidance`.

- `ssh_read_file`: `data.content` is line-numbered text, with `offset`, `limit`, `sizeBytes`, `totalLines`, `contentBytes`, `maxContentBytes`, `binaryDetected`, and `truncated`. If `binaryDetected` is true, use `ssh_download`; do not manually base64 through shell commands.
- `ssh_list_dir`: `data.entries[]` contains `name`, `path`, `type`, `sizeBytes`, `mode`, and `mtime`.
- `ssh_stat`: `data` contains `path`, `type`, `sizeBytes`, `mode`, `owner`, `group`, and `mtime`.
- `ssh_grep`: `data.matches[]` contains `file`, `line`, and `text`, plus `count` and `noMatches`.
- `ssh_find`: `data.results[]` contains `path`, `type`, `sizeBytes`, and `mtime`, plus `count` and `noResults`.

`ssh_read_file` reads metadata before content, refuses binary text rendering, and caps inline text at 1 MiB. Use `offset`/`limit` for another slice or `ssh_download` for lossless full-file transfer.

### Transfer Tool Return Contract

`ssh_upload` and `ssh_download` are binary-safe and lossless. Prefer them for full files, large files, archives, and binary data; do not use shell/base64 unless the user explicitly asks.

- Both tools return `ok/kind/data/agentGuidance`, where `data` contains `success`, `action`, `targetType`, `sourcePath`, `requestedPath`, `finalPath`, `size`, `sourceBytes`, `bytesTransferred`, `checksum`, `verification`, `overwriteStrategy`, `skipped`, `overwritten`, `renamed`, and `backupPath` when applicable.
- Overwrite strategies are non-interactive: `overwrite` (default), `skip`, `rename`, or `backup`. There is no `ask` mode in MCP.
- File upload targets: pass `/dir/name.ext` for an exact remote filename, or `/dir/` / an existing remote directory to keep the local basename.
- File download targets: pass an exact local file path, or an existing/local path ending in `/` to keep the remote basename.
- Folder downloads treat `local_path` as the destination parent directory. If the extracted folder already exists, `skip`, `rename`, and `backup` are reflected in `action/finalPath/skipped/renamed/backupPath`.

Transfers stage content next to the destination and verify it before publishing. Verification reads back the staged bytes, which adds network traffic for uploads. Budget space for the old and staged copies. Folder overwrite preserves unrelated entries. Backup keeps an existing `.bak` and selects a free suffix. A remote rename can lose its reply. If the outcome is unknown, inspect the reported destination, backup and staging paths before any retry. A replacement involving two renames can briefly leave the destination unavailable.
- Always use `data.finalPath` for follow-up operations; it may differ from `requestedPath` after directory-target resolution or `rename`.

---

### Configuration

**Direct connection:**

```json
{
  "target": { "host": "server.example.com", "port": 22, "username": "root", "privateKey": "~/.ssh/id_ed25519" }
}
```

**Via jump hosts:**

```json
{
  "gateways": [
    { "host": "bastion.example.com", "username": "ops", "privateKey": "~/.ssh/id_ed25519" },
    { "host": "gateway.example.com", "username": "admin", "privateKey": "~/.ssh/id_ed25519" }
  ],
  "target": { "host": "target.example.com", "username": "root", "privateKey": "~/.ssh/id_ed25519" }
}
```

| Field | Required | Default | Description |
|-------|----------|---------|-------------|
| `target.host` | Yes | — | Server hostname/IP |
| `target.username` | Yes | — | SSH username |
| `target.password` | No | — | Password (or use privateKey) |
| `target.port` | No | 22 | SSH port |
| `target.privateKey` | No | — | Local private key file path or key content |
| `gateways` | No | [] | Jump host chain |
| `strictHostKeyChecking` | No | `accept-new` | Host-key policy (`accept-new`, `yes`, or `no`) |
| `knownHostsPath` | No | `~/.ssh/known_hosts` | Known-hosts file path; profile/hop override |
| `timeout` | No | 30000 | Connection timeout (ms) |

---

### Command Reference

| Command | Description |
|---------|-------------|
| `--config <file>` | SSH config file path |
| `--config-json '<JSON>'` | Inline JSON config |
| `--profile-name <name>` | Use saved profile name |
| `--profile-json '<JSON>'` | Inline profile JSON |
| `--command "<cmd>"` | Command to execute |
| `--shell` | Interactive shell |
| `--debug` | Enable debug logging |
| `daemon start` | Start daemon |
| `daemon stop` | Stop daemon |
| `daemon exec` | Execute via daemon |
| `daemon sessions` | List active sessions |
| `daemon disconnect <id>` | Disconnect session |
| `daemon ping` | Check daemon status |
| `daemon transfer` | File/folder transfer |
| `daemon bg-exec` | Background execution |
| `mcp` | Start MCP server |

---

### Testing

```bash
npm run test:ci
```

CI runs the fast and transfer suites on Node 20, 22 and 24. Node 22 also builds the package and runs every top-level test with `npm run test:all`. A separate matrix exercises real loopback SSH on Ubuntu, macOS and Windows with PowerShell.

Extended suites are available manually:

```bash
npm run test:transfer
npm run test:ssh
npm run test:integration
npm run test:performance
```

---

### Debugging

```bash
node dist/cli/ssh-exec.js --debug --config server.json --command "ls"
# Example under SSH_TOOL_LOG_DIR (defaults to logs/)
# debug-server.example.com-1234-1-20260531-021557.log
```

| Log Keyword | Issue | Fix |
|-------------|-------|-----|
| `All configured authentication methods failed` | Auth failure | Check username/password |
| `getaddrinfo ENOTFOUND` | DNS failure | Check IP address |
| `Timed out while waiting for handshake` | Connection timeout | Check network/firewall |
| `ENOENT daemon.sock` / `ENOENT .ssh-exec-daemon.sock` | Daemon not running or using an old socket path | `daemon start`; new clients also try the legacy socket path |

---

### Project Structure

```
src/
├── connection.ts        # SSH connection chain (N-hop)
├── session-manager.ts   # Multi-session management
├── gateway.ts           # Main facade
├── daemon.ts            # Background daemon process
├── daemon-client.ts     # IPC client for daemon
├── ipc-protocol.ts      # IPC message framing
├── mcp-server.ts        # MCP protocol server
├── file-transfer.ts     # File/folder transfer (streaming)
├── scheduler/           # Shared scheduler (default exec path)
├── background-exec.ts   # Legacy detached execution wrapper
├── exec-task-manager.ts # Legacy local task store for compatibility
├── remote-fs.ts         # SFTP file operations
├── remote-shell.ts      # Remote command execution
├── remote-tools.ts      # Tool definitions for AI
├── profile-manager.ts   # Connection profile storage
├── ssh-config.ts        # ~/.ssh/config parser
├── logger.ts            # Debug logging
├── check-deps.ts        # Dependency checker
├── types.ts             # TypeScript type definitions
└── cli/
    ├── ssh-exec.ts      # CLI entry point
    └── daemon-commands.ts
```

---

### Comparison

| Capability | This Tool | Raw SSH | node-ssh | VS Code Remote |
|------------|-----------|---------|----------|----------------|
| N-hop jump hosts | JSON declarative | ProxyJump | jumpHost | Auto |
| Connection reuse | Daemon auto | Manual | Not supported | Auto |
| AI tool integration | 31 MCP tools | None | None | Copilot |
| Folder transfer | Auto compress | Needs scp | None | Built-in |
| Background exec | Detach mode | screen/tmux | None | None |
| **Unified task tracking** | ✅ All tasks | ❌ | ❌ | ❌ |
| **Cross-process visibility** | ✅ | ❌ | ❌ | ❌ |
| **Host load monitoring** | ✅ | ❌ | ❌ | ❌ |
| **Auto timeout termination** | ✅ | ❌ | ❌ | ❌ |
| Runtime | Node.js | System | Node.js | VS Code |

---

### License

MIT

---

<a id="中文"></a>

## 中文

普通 SSH 客户端无需 SQLite。[远端协调服务部署和双机验证](#remote-coordinator-zh) 中的账号级安装脚本依赖内置 `node:sqlite`。手动部署到 Node 20 时，可用 `npm ci --include=optional` 安装 `better-sqlite3`。

### 为什么需要这个工具

AI 编程助手（Claude、Cursor、Copilot 等）需要通过 SSH 操作远程服务器。现有的 `node-ssh` 或原生 `ssh2` 只是库级别的封装，缺少：

- 多级跳板机链路（公司堡垒机 → 内网服务器）
- 持久连接复用（避免重复握手）
- MCP 协议集成（AI 原生工具调用）
- 文件夹自动压缩传输
- 后台命令执行 + 状态轮询
- **多 AI 会话共享 VM 调度器**
- **测试、构建、安装、脚本默认串行**
- **跨 Agent 任务可见性和队列状态**
- **大输出自动落盘，避免塞爆 AI 上下文**
- **命令超时自动终止**

**ai-ssh-tool** 专为解决这些问题而生，是一个为 AI Agent 从零设计的完整 SSH 远程执行平台。

### 核心能力

| 能力 | 说明 |
|------|------|
| **N 级跳板机** | JSON 声明式配置，支持任意级跳转 |
| **Daemon 持久化** | 后台进程保持连接，命令秒级执行 |
| **MCP Server** | 标准 MCP 协议，38 个工具供 AI 调用 |
| **流式文件传输** | 大文件上传/下载，不占内存 |
| **文件夹传输** | 压缩 → 传输 → 解压，全自动 |
| **共享调度器** | `ssh_exec` 和 `ssh_exec_background` 默认走 daemon scheduler |
| **重任务默认串行** | 测试、构建、安装、脚本会排队，避免多个 AI 抢 VM |
| **跨 Agent 任务可见** | running、queued、recent 任务对其他 AI 会话可见 |
| **大输出落盘** | 内联输出有界，完整 stdout/stderr 保存为调度器输出文件 |
| **主机负载监控** | 获取 CPU、内存、进程数和 scheduler 状态 |
| **超时自动终止** | 命令超时后自动终止远程进程 |
| **调度状态原子写入** | queued/running 任务状态安全持久化 |
| **智能清理** | 自动清理旧输出，防止垃圾堆积 |
| **SSH Config** | 自动解析 `~/.ssh/config`，支持 ProxyJump |
| **配置管理** | 保存和复用连接配置 |
| **跨平台** | Windows（命名管道）+ Unix（Socket） |
| **调试日志** | 每个会话独立日志文件，便于排查 |

---

### 🔐 安全最佳实践（必读！）

**生产环境请务必使用 SSH 密钥，不要使用密码！**

#### ✅ 推荐方式：SSH 密钥认证（最安全）

```json
{
  "target": {
    "host": "server.example.com",
    "username": "root",
    "privateKey": "~/.ssh/id_ed25519"
  }
}
```

#### ⚠️ 密码认证（仅用于测试环境！）

```json
{
  "target": {
    "host": "server.example.com",
    "username": "root",
    "password": "你的密码"
  }
}
```

**⚠️ 重要警告：**
- **永远不要把包含密码的配置文件提交到 Git！**
- 把你的配置文件添加到 `.gitignore`！
- ProfileManager 使用 XOR 混淆（**不是加密**）存储密码 - 仅防止随手查看
- 生产环境必须使用 SSH 密钥！

#### 🛡️ 已有的安全措施

| 措施 | 说明 |
|------|------|
| 文件权限 | `profiles.json` 权限为 600（仅所有者可读） |
| 目录权限 | 平台数据目录下的 `profiles/` 权限为 700（仅所有者可访问）；旧版 `~/.opencode/ssh/` 仍可读取 |
| 密码混淆 | XOR 混淆（非加密，仅防随手看） |
| 任务文件权限 | 任务 JSON 文件权限为 600 |

#### SSH 主机密钥校验

每一跳默认使用 `strictHostKeyChecking: "accept-new"`：首次连接会把主机
密钥追加到 `known_hosts`，之后指纹变化会拒绝连接，并提示算法、新旧
SHA256 指纹以及应检查的具体行。默认路径是 `~/.ssh/known_hosts`，也可以
在 profile 或单独某一跳设置 `knownHostsPath`。

```json
{
  "name": "prod-through-bastion",
  "strictHostKeyChecking": "accept-new",
  "knownHostsPath": "~/.ssh/known_hosts",
  "chain": [
    {
      "name": "pooled-bastion",
      "host": "bastion.example.com",
      "port": 22,
      "strictHostKeyChecking": "no",
      "auth": { "username": "ops", "privateKey": "..." }
    },
    {
      "name": "target",
      "host": "target.example.com",
      "port": 22,
      "auth": { "username": "root", "privateKey": "..." }
    }
  ]
}
```

profile 级策略会作为各跳默认值，单跳字段优先；`"yes"` 要求已有匹配条目，
池化/共享地址的跳转机可显式设 `"no"` 维持原有行为。主机密钥校验与登录
认证正交：它只校验服务器身份，不关心跳转机有没有密码、客户端使用密码还是
密钥/agent，不需要用户额外输入凭据，也不改变现有 profile 认证字段。文件
不存在或不可写时只告警并继续，已有条目不会被覆盖。指纹变化时，请先核验新
指纹，再删除错误提示中的 `known_hosts` 行，或把该跳设为
`strictHostKeyChecking: "no"`。

---

### 🎯 新增核心功能

#### 1. 共享 VM 调度器

`ssh_exec` 现在默认进入 daemon scheduler。测试、构建、安装、脚本等重任务会按 host 串行，避免多个 AI 会话同时抢同一台 VM。

```json
{
  "name": "ssh_exec",
  "parameters": {
    "command": "npm test",
    "intent": "test",
    "cost": "large",
    "reason": "Verify changes before reporting."
  }
}
```

如果 VM 正忙，命令可能进入队列：

```json
{
  "ok": true,
  "kind": "schedule_decision",
  "action": "queued",
  "taskId": "t_xxx",
  "queuePosition": 1,
  "data": {
    "action": "queued",
    "taskId": "t_xxx",
    "queuePosition": 1,
    "recommendedNextStep": "Do unrelated read-only work; call ssh_wait_task or ssh_queue_status later."
  },
  "agentGuidance": [
    "Task was queued. Do not immediately resubmit the same command..."
  ],
  "recommendedNextStep": "Do unrelated read-only work; call ssh_wait_task or ssh_queue_status later."
}
```

MCP 默认返回无缩进 JSON。调度结果包含 `ok`、`kind`、`data`、`agentGuidance`，并保留旧客户端依赖的顶层字段。

客户端已从 `data` 读取调度结果时，可在 MCP 服务进程环境中设置 `SSH_TOOL_MCP_RESPONSE=compact`。精简模式去掉重复的顶层结果、任务日志副本、队列预览和重复文件正文。依赖原始文件字段、任务命令预览或事件明细的客户端应使用默认模式。取消环境变量并重启该 MCP 进程即可恢复默认行为。

只查进度可调用 `ssh_exec_status` 并传 `{"task_id":"…","mode":"status"}`。诊断用默认 `tail`。精简模式对命令输出和错误输出分别预览最后 6 KiB，截断时有标记。确需完整可用输出时用 `full`，仍受 IPC 和文件留存限制。精简模式默认读 200 行文本，可传 `offset` 和 `limit` 分页。优先使用 `ssh_wait_task`，等待超时后用原任务号继续查询。

#### 2. 跨 Agent 任务可见性

调度状态持久化在 ssh-tool 的平台数据目录下（设置 `$SSH_TOOL_DATA_DIR` 时为 `$SSH_TOOL_DATA_DIR/scheduler`；否则为 `%LOCALAPPDATA%\ssh-tool`、`~/Library/Application Support/ssh-tool` 或 `$XDG_DATA_HOME/ssh-tool` 下的 `scheduler`）。旧版 `~/.ssh-tool/scheduler/` 数据仍可读取/迁移。多个 MCP 会话可以看到当前 running、queued、recent 任务。queued 或 wait timeout 后，应使用 `ssh_queue_status`、`ssh_wait_task`、`ssh_exec_status` 查询同一个 `taskId`，不要重复提交命令。

#### 3. 大输出处理

前台返回的 stdout/stderr 是有界 tail，避免占满 AI 上下文。完整输出会落盘并在结果里返回路径：

```json
{
  "result": {
    "truncated": true,
    "stdoutBytes": 98304,
    "stderrBytes": 2048,
    "stdoutPath": "<platform-data-dir>/scheduler/outputs/t_xxx.stdout",
    "stderrPath": "<platform-data-dir>/scheduler/outputs/t_xxx.stderr"
  }
}
```

输出元数据区分文件大小截断（`stdoutFileTruncated` / `stderrFileTruncated`，同时给出逻辑长度 `stdoutBytes` 与落盘长度 `stdoutStoredBytes`）、返回长度截断（`stdoutTruncated` / `stderrTruncated`）和丢失（`outputIncomplete` / `outputMissing`）。重启后会和物理文件长度核对恢复；恰好达到文件上限不会误报截断。

MCP 只读文件工具（`ssh_read_file`、`ssh_stat`、`ssh_exists`、`ssh_list_dir`、`ssh_grep`、`ssh_find`）使用真实会话键选择同一种远端方言来构造并执行内部固定模板，经可信内部只读执行路径运行而不新增 force 旁路；原始 `ssh_exec` 复合命令策略不变。PowerShell 元数据统计按 UTF-8 字节与行数计算，内容按行分页；存在性检查区分不存在与权限/传输/异常命令失败；旧 POSIX 行为保持兼容。

重启前已持久受理的排队任务只等待原连接绑定，原配置重新健康后自动派发一次，不会被其他配置或残留运行记录唤醒/重放；缺少绑定的旧排队记录会明确标记待核查而不会执行。任务记录保存 daemon 连接绑定的真实目标 `hostname`（不是标识 hash）：`ssh_list_tasks` 和 `ssh_queue_status` 支持 `hostname` 筛选并在各集合 limit 前生效，`hostId` 仍保持精确匹配。

可选远端协作需显式设置 `SSH_TOOL_ENABLE_COORDINATOR=1`。写/构建/服务类命令和传输在获得容量后、真实执行器或传输副作用前执行有界 `beginTask` 检查。存在冲突时返回 `action: "needs_confirmation"` 和可读 `coordination` 摘要，且零执行；异步任务的失败态指引不会把冲突当成普通失败去重跑，用户确认后以新请求加 `force=true` 重试（CLI/MCP 传输也支持 `force` / `--force`）。相对远端传输路径先在真实远端工作目录下解析；注册、begin 和工作目录探测共享同一个单调总 deadline，若阶段超时由总预算触发则绝不开始传输副作用；独立的更短协调超时且仍有有效总时间时才显式降级并携带 warning。受预算裁剪的协调响应会给出 `totalConflicts`/`conflictsOmitted`/`totalObserved`/`observedOmitted`；只要计数显示有冲突就保持阻断，force 告警会包含省略数量。观察记录只作为低可信提示附带 warning。协调器不可用时有界降级并携带 warning，不阻断普通 SSH 功能。`SSH_TOOL_COORDINATION_TIMEOUT_MS` 可调有界等待时间。

`daemon stop` 绑定原 `instanceId`、socket 路径和原传输连接（daemon 也会校验可选 `expectedInstanceId`，仍兼容无参数旧 shutdown IPC），只探测原路径并在同一总限时内确认原实例退出；无法确认时非零退出并报告 `SHUTDOWN_UNKNOWN`，不会自动重连其他候选路径，也不会向替代实例发送 shutdown。

#### 4. 虚拟工作目录

`ssh_cd` 设置当前 AI 会话在某个 host 上的默认 cwd。后续 `ssh_exec` / `ssh_schedule` 没显式传 `cwd` 时会使用它。它不影响其他 AI 或共享 SSH 会话。

如果不确定当前默认目录，优先用 `ssh_get_cwd` 查询，不要只靠对话上下文记忆。

执行相关返回现在会包含 `cwdState`：

- `effectiveCwd`：本次命令实际使用的目录
- `virtualCwd`：当前 AI 会话在该 host 上保存的默认目录
- `source`：cwd 来源是 `explicit`、`virtual` 还是 `none`

#### 5. 超时自动终止

当命令超时时：
1. 首先发送 `TERM` 信号让进程优雅终止
2. 等待 100ms 让进程清理
3. 如果还在运行，发送 `KILL` 强制终止
4. 清理所有资源

```typescript
// 超时自动终止
const result = await remoteExec(client, command, { timeout: 30000 });
```

---

### 快速开始

```bash
# 安装
git clone https://github.com/yuigahamaaa/ai-ssh-tool.git
cd ai-ssh-tool
npm install
npm run build

# 创建配置
echo '{"target":{"host":"server.example.com","username":"root","privateKey":"~/.ssh/id_ed25519"}}' > my-server.json

# 执行命令
node dist/cli/ssh-exec.js --config my-server.json --command "uname -a"
```

---

<a id="remote-coordinator-zh"></a>

### 远端协调服务与双机验证（可选）

同一台电脑上的客户端共享本地调度队列。两台电脑使用同一个 Linux 账号时，可开启远端协调，在写入、构建、服务操作和传输前检查工作目录是否重叠。请将 `cwd` 设为实际操作的远端绝对目录。普通 SSH 和未接入的客户端不会自动登记。

两台客户端都要从源码仓库执行 `npm ci` 和 `npm run build`。以下示例在客户端 A 使用 Python 3.10+。`shared-host` 是共享 Linux 主机的 SSH 别名，`client-b` 是第二台电脑的 SSH 别名，`shared` 是两台电脑各自保存的 SSH Tool 配置名。请替换示例值，事先核对主机密钥并确认非交互式 SSH 连接可用。

**1. 在 A 上部署。** [部署脚本](scripts/coordinator/deploy.py) 默认只预览本地构建，不发起连接。请使用非 root 的 Linux 账号，远端需要 Bash、`/proc`、常用 Unix 工具，以及 `sha256sum`、`shasum`、`openssl` 中的任意一种。`--bin-dir` 相对于远端家目录，须可写且已在非交互式 `PATH` 中。脚本不会修改 shell 启动文件。

远端 Node 需要内置 `node:sqlite`。也可以用 `--node-binary` 指定 A 上已校验、与目标 Linux 架构匹配的 Node 可执行文件绝对路径（x64 或 arm64）。预览和实际安装使用相同选项。

```bash
python3 scripts/coordinator/deploy.py --host shared-host --bin-dir .local/bin --cron
python3 scripts/coordinator/deploy.py --host shared-host --bin-dir .local/bin --cron --apply
ssh shared-host '~/.ssh-tool-coordinator/current/control status'
```

服务在 `~/.ssh-tool-coordinator` 内使用私有 Unix socket 和 SQLite，不开放 TCP 端口，不启动全机进程观察器。`--cron` 需要用户级 crontab 权限，每分钟检查一次。省略该参数会保留现有定时任务。重复执行相同的安装命令会校验版本并重新启用已停用的服务。脚本拒绝覆盖不同版本或其他来源的同名 helper。安装途中断线时，请先核对 `control status` 和用户 crontab，再决定是否重试。

**2. 在两台电脑上启用。** 为 daemon 和 MCP 启动环境都设置 `SSH_TOOL_ENABLE_COORDINATOR=1`。如果 daemon 已在运行，请先检查任务、传输和端口转发，空闲时停止旧实例，再按下例启动。MCP 客户端也要重新加载。

```bash
export SSH_TOOL_ENABLE_COORDINATOR=1
node dist/cli/ssh-exec.js daemon start
```

**3. 从 A 发起双机验证。** [验证脚本](scripts/coordinator/verify.py) 使用各机现有配置。两台电脑的主机名和 daemon 实例须不同，且须从不同的 SSH 来源地址访问同一账号。填入 B 上的仓库绝对路径，必要时用 `--peer-node` 和 `--peer-profile` 指定 B 的 Node 路径和配置名。省略 `--run` 只预览。

```bash
python3 scripts/coordinator/verify.py --host shared-host --peer client-b \
  --profile shared --peer-repo /path/to/ai-ssh-tool --run
```

脚本在共享主机的 `/tmp` 下创建私有临时目录，检查双向写入和上传拦截、并行读取、不同目录同时工作、心跳续租，以及释放后双方分别写入一次。至少预留一个心跳周期（30 秒）。输出仅列出角色、检查项和结果。最后一条 `overall` 为 `PASS`，才表示本次测试租约已归零、临时目录已清理，所有检查均通过。

遇到 `needs_confirmation` 时操作尚未执行，等待租约释放，或征得用户确认后再用 `force`。协调不可用时操作仍可能执行，重试前请在原提交端核对任务。如果清理失败，先核对两端在途任务，再处理遗留测试文件。同一账号的部署请逐次执行。

**计划停用。** 先等活跃租约结束。对本脚本安装的服务，以下命令会禁用自动重启，确认进程归属后停止服务，并保留数据库。只执行 `stop` 时，保活任务仍可重启服务。

```bash
ssh shared-host '~/.ssh-tool-coordinator/current/control disable'
```

---

### 使用方式

#### 1. CLI 调度感知执行

非交互式 CLI 命令默认交给守护进程调度。多个客户端共享同一目标的执行额度，默认最多同时运行 4 条命令，其中大型任务最多 1 个。轻量命令、`--scheduler bypass`、`if_busy=run_anyway` 也受容量和锁限制。返回 `queued` 后用原任务号等待。状态查询和取消请求有单独的处理额度。

命令、文件传输和端口转发使用中的连接不会被空闲扫描回收。最后一个操作结束后才开始计算空闲时间。关闭客户端不会取消其他客户端的任务。

```bash
# 执行单条命令
node dist/cli/ssh-exec.js --config server.json --command "df -h"

# 直接传 JSON（不需要配置文件）
node dist/cli/ssh-exec.js --config-json '{"target":{"host":"server.example.com","username":"root"}}' --command "uptime"

# 使用保存的配置
node dist/cli/ssh-exec.js --profile-name my-server --command "uptime"

# 使用直接传 profile JSON
node dist/cli/ssh-exec.js --profile-json '{"name":"my-server","chain":[{"name":"target","host":"server.example.com","port":22,"auth":{"username":"root","privateKey": "~/.ssh/id_ed25519"}}]}' --command "uptime"

# 交互式 shell
node dist/cli/ssh-exec.js --config server.json --shell
node dist/cli/ssh-exec.js --profile-name my-server --shell
```

#### 2. Daemon 持久化模式（推荐）

```bash
# 首次自动启动 daemon，后续复用连接，无需重复握手
node dist/cli/ssh-exec.js daemon exec --config server.json --command "free -h"
node dist/cli/ssh-exec.js daemon exec --config server.json --command "docker ps"

# 管理会话
node dist/cli/ssh-exec.js daemon sessions
node dist/cli/ssh-exec.js daemon stop
```

#### 3. MCP Server — AI Agent 集成（推荐）

```bash
# 启动 MCP 服务器（stdio 模式）
node dist/mcp-server.js --config server.json

# 或通过 CLI 启动
node dist/cli/ssh-exec.js mcp --config server.json
```

**Claude Desktop / Cursor / OpenCode 配置示例：**

Claude Desktop / Cursor:
```json
{
  "mcpServers": {
    "ssh-remote": {
      "command": "node",
      "args": ["/path/to/ai-ssh-tool/dist/mcp-server.js", "--config", "/path/to/server.json"]
    }
  }
}
```

OpenCode:
```json
{
  "mcpServers": {
    "ssh-remote": {
      "command": "node",
      "args": ["/path/to/ai-ssh-tool/dist/mcp-server.js", "--config", "/path/to/server.json"]
    }
  }
}
```

#### 4. 文件 / 文件夹传输

`upload` 和 `download` 自动判断路径是文件还是文件夹，无需再选子命令。

```bash
# 上传文件 / 文件夹（自动判断）
node dist/cli/ssh-exec.js daemon transfer --config server.json \
  --action upload --local ./app.tar.gz --remote /tmp/app.tar.gz
node dist/cli/ssh-exec.js daemon transfer --config server.json \
  --action upload --local ./my-project --remote /opt/my-project

# 下载文件 / 文件夹（自动判断）
node dist/cli/ssh-exec.js daemon transfer --config server.json \
  --action download --remote /var/log/syslog --local ./syslog.txt
node dist/cli/ssh-exec.js daemon transfer --config server.json \
  --action download --remote /opt/my-project --local ./downloaded
```

#### 5. 后台执行（detach 模式）

```bash
# 启动后台命令，立即返回 task handle
node dist/cli/ssh-exec.js daemon bg-exec --config server.json \
  --sub start --command "nohup python train.py > train.log 2>&1 &"

# 查询任务状态
node dist/cli/ssh-exec.js daemon bg-exec --config server.json \
  --sub status --task-id <taskId>

# 读取输出日志
node dist/cli/ssh-exec.js daemon bg-exec --config server.json \
  --sub output --task-id <taskId>

# 取消任务
node dist/cli/ssh-exec.js daemon bg-exec --config server.json \
  --sub cancel --task-id <taskId>
```

---

### MCP 核心工具列表（共 38 个，下面列常用入口）

| 类别 | 工具名 | 说明 |
|------|--------|------|
| 执行 | `ssh_exec` | 执行会结束的命令并等待结果 |
| 读文件 | `ssh_read_file` | 结构化读取文本，优先于 `ssh_exec cat/sed/head` |
| 写文件 | `ssh_write_file` | 结构化写入文本，优先于 shell echo/cat/base64 |
| 目录 | `ssh_list_dir` | 列出目录内容 |
| 检查 | `ssh_exists` | 检查路径是否存在 |
| 信息 | `ssh_stat` | 获取文件/目录 stat 信息 |
| 搜索 | `ssh_grep` | 在远程文件中搜索正则 |
| 查找 | `ssh_find` | 按名称/类型查找文件 |
| 上传 | `ssh_upload` | 上传文件 / 文件夹（自动判断：文件→SFTP，目录→tar+gzip） |
| 下载 | `ssh_download` | 下载文件 / 文件夹（自动判断：文件→SFTP，目录→tar+gzip） |
| 后台 | `ssh_exec_background` | 启动服务/watch/log 等长运行命令 |
| 状态 | `ssh_exec_status` | 查询任意 scheduler taskId 的状态和输出 |
| 命令列表 | `ssh_command_list` | 运行记忆里的项目命令前先查已保存配方 |
| 命令查询 | `ssh_command_get` | 按 `project + name` 查询一个命令配方 |
| 命令保存 | `ssh_command_register` | 保存或覆盖可复用项目命令 |
| 命令修改 | `ssh_command_update` | 命令、cwd、说明或执行模式变化时局部修改 |
| 命令删除 | `ssh_command_delete` | 删除过期命令配方 |
| 命令运行 | `ssh_command_run` | 查询或托管运行命令，日志由 scheduler 托管 |
| 取消 | `ssh_exec_cancel` | 取消运行中的任务 |
| 任务列表 | `ssh_list_tasks` | 列出所有任务（exec + background，跨进程可见） |
| 主机负载 | `ssh_get_host_load` | 获取远程主机负载和 scheduler 状态 |
| 端口转发 | `ssh_local_forward` | 本地端口转发（本地端口 → 远程端口） |
| 远程转发 | `ssh_remote_forward` | 远程端口转发（远程端口 → 本地端口） |
| 停止转发 | `ssh_stop_forward` | 按 id 停止端口转发 |
| 转发列表 | `ssh_list_forwards` | 列出活跃的端口转发 |
| 虚拟 cwd | `ssh_cd` | 设置当前 AI 会话在该 host 上的默认 cwd |
| cwd 状态 | `ssh_get_cwd` | 查询当前 AI 会话在该 host 上的默认 cwd |
| 配置列表 | `ssh_list_profiles` | 列出保存的连接配置 |
| 会话列表 | `ssh_list_sessions` | 列出活跃的 SSH 会话 |
| 断开连接 | `ssh_disconnect` | 断开指定会话 |

### 项目命令配方

项目命令配方适合保存测试、构建、启动服务、部署脚本等容易被 AI 记错的长命令。配方以 `project + name` 为键，保存 `command`、可选 `cwd`、说明、执行元数据和托管日志策略。

默认存储位置是 scheduler 状态目录（通常为 `<platform-data-dir>/scheduler/state/commands.json`；设置 `$SSH_TOOL_DATA_DIR` 时跟随该目录）。`ssh_command_register` / `ssh_command_update` / `ssh_command_delete` 写入时会拿跨进程文件锁，并在锁内重新读取最新文件再合并写回，避免多个 MCP 会话同时保存时互相覆盖。

`ssh_command_run` 默认 `run_mode=managed`，会走共享 scheduler/background 托管执行并返回 `taskId`，日志由 scheduler/output store 托管，后续用 `ssh_exec_status` 查询即可。它不会绕过同一台 VM 上其他人的任务：测试、构建、安装、部署等仍按现有 `intent`、`cost`、`if_busy` 和锁规则排队或串行。只想查配方自己决定怎么跑时，用 `run_mode=lookup`。

### 文件工具返回契约

所有 MCP 文件工具都返回 JSON envelope：`ok`、`kind`、`data`、`error`、`agentGuidance`。

- `ssh_read_file`：`data.content` 是带行号文本，并包含 `offset`、`limit`、`sizeBytes`、`totalLines`、`contentBytes`、`maxContentBytes`、`binaryDetected`、`truncated`。如果 `binaryDetected=true`，不要自己用 shell/base64 传输，应该用 `ssh_download`。
- `ssh_list_dir`：`data.entries[]` 包含 `name`、`path`、`type`、`sizeBytes`、`mode`、`mtime`。
- `ssh_stat`：`data` 包含 `path`、`type`、`sizeBytes`、`mode`、`owner`、`group`、`mtime`。
- `ssh_grep`：`data.matches[]` 包含 `file`、`line`、`text`，并带 `count`、`noMatches`。
- `ssh_find`：`data.results[]` 包含 `path`、`type`、`sizeBytes`、`mtime`，并带 `count`、`noResults`。

`ssh_read_file` 会先读取元数据，不把二进制当文本返回，并把内联文本限制在 1 MiB。需要继续读时用 `offset`/`limit` 分片；需要完整无损文件时用 `ssh_download`。

### 传输工具返回契约

`ssh_upload` 和 `ssh_download` 是二进制安全、无损传输路径。完整文件、大文件、压缩包、二进制数据应优先使用它们；除非用户明确要求，不要用 shell/base64 自己搬运。

- 两个工具都返回 `ok/kind/data/agentGuidance`，其中 `data` 包含 `success`、`action`、`targetType`、`sourcePath`、`requestedPath`、`finalPath`、`size`、`sourceBytes`、`bytesTransferred`、`checksum`、`verification`、`overwriteStrategy`、`skipped`、`overwritten`、`renamed`、`backupPath` 等字段。
- 覆盖策略是非交互式：`overwrite`（默认）、`skip`、`rename`、`backup`。MCP 里没有 `ask`。

传输先在目标旁暂存和校验，再替换原文件。上传会回读暂存内容，因此会增加网络流量。请为旧版和暂存副本留足空间。目录覆盖保留无关条目，备份遇到已有 `.bak` 时会选用空闲编号。两次改名之间目标路径可能短暂不可用。如果远端改名的回执丢失，先核对返回的目标、备份和暂存路径，确认结果后再决定是否重试。
- 上传文件目标：传 `/dir/name.ext` 表示精确远端文件名；传 `/dir/` 或已存在远端目录表示保留本地 basename。
- 下载文件目标：传精确本地文件路径；或传已存在目录 / 以 `/` 结尾路径表示保留远端 basename。
- 下载文件夹时，`local_path` 是目标父目录。若解压后的同名文件夹已存在，`skip`、`rename`、`backup` 会体现在 `action/finalPath/skipped/renamed/backupPath`。
- 后续操作始终使用 `data.finalPath`；它可能因目录目标识别或 `rename` 与 `requestedPath` 不同。

---

### 配置说明

**直连：**

```json
{
  "target": { "host": "server.example.com", "port": 22, "username": "root", "privateKey": "~/.ssh/id_ed25519" }
}
```

**通过跳板机：**

```json
{
  "gateways": [
    { "host": "bastion.example.com", "username": "ops", "privateKey": "~/.ssh/id_ed25519" },
    { "host": "gateway.example.com", "username": "admin", "privateKey": "~/.ssh/id_ed25519" }
  ],
  "target": { "host": "target.example.com", "username": "root", "privateKey": "~/.ssh/id_ed25519" }
}
```

| 字段 | 必填 | 默认值 | 说明 |
|------|------|--------|------|
| `target.host` | 是 | — | 服务器地址 |
| `target.username` | 是 | — | 登录用户名 |
| `target.password` | 否 | — | 密码（和 privateKey 二选一） |
| `target.port` | 否 | 22 | SSH 端口 |
| `target.privateKey` | 否 | — | 本地私钥文件路径或私钥内容 |
| `gateways` | 否 | [] | 跳板机列表 |
| `timeout` | 否 | 30000 | 连接超时（毫秒） |

---

### 命令速查

| 命令 | 说明 |
|------|------|
| `--config <文件>` | 配置文件路径 |
| `--config-json '<JSON>'` | 直接传 JSON 配置 |
| `--profile-name <名称>` | 使用保存的配置名称 |
| `--profile-json '<JSON>'` | 直接传 profile JSON |
| `--command "<命令>"` | 要执行的命令 |
| `--shell` | 交互式 shell |
| `--debug` | 调试日志 |
| `daemon start` | 启动 daemon |
| `daemon stop` | 停止 daemon |
| `daemon exec` | 通过 daemon 执行命令 |
| `daemon sessions` | 查看活跃会话 |
| `daemon disconnect <id>` | 断开指定连接 |
| `daemon ping` | 检查 daemon 状态 |
| `daemon transfer` | 文件/文件夹传输 |
| `daemon bg-exec` | 后台执行管理 |
| `mcp` | 启动 MCP 服务器 |

---

### 测试

```bash
npm run test:ci
```

CI 在 Node 20、22 和 24 上运行快速回归和传输测试。Node 22 还会构建并检查发布包，用 `npm run test:all` 运行全部顶层测试文件。独立矩阵在 Ubuntu、macOS 和 Windows PowerShell 上使用真实的本机 SSH 服务验证。

扩展测试可手动运行：

```bash
npm run test:transfer
npm run test:ssh
npm run test:integration
npm run test:performance
```

---

### 调试

```bash
node dist/cli/ssh-exec.js --debug --config server.json --command "ls"
# 日志目录由 SSH_TOOL_LOG_DIR 指定，默认 logs/
# 示例 debug-server.example.com-1234-1-20260531-021557.log
```

| 日志关键字 | 问题 | 处理 |
|-----------|------|------|
| `All configured authentication methods failed` | 认证失败 | 检查用户名/密码 |
| `getaddrinfo ENOTFOUND` | DNS 解析失败 | 检查 IP 地址 |
| `Timed out while waiting for handshake` | 连接超时 | 检查网络/防火墙 |
| `ENOENT daemon.sock` / `ENOENT .ssh-exec-daemon.sock` | Daemon 未启动或仍在旧 socket 路径 | 执行 `daemon start`；新版客户端也会尝试旧 socket 路径 |

---

### 项目结构

```
src/
├── connection.ts        # SSH 连接链（N 级跳转）
├── session-manager.ts   # 多会话管理
├── gateway.ts           # 主门面
├── daemon.ts            # 后台守护进程
├── daemon-client.ts     # IPC 客户端
├── ipc-protocol.ts      # IPC 消息协议
├── mcp-server.ts        # MCP 协议服务器
├── file-transfer.ts     # 文件/文件夹传输（流式）
├── scheduler/           # 共享调度器（默认执行路径）
├── background-exec.ts   # legacy 后台执行包装器
├── exec-task-manager.ts # legacy 本地任务存储（兼容旧后台执行）
├── remote-fs.ts         # SFTP 文件操作
├── remote-shell.ts      # 远程命令执行
├── remote-tools.ts      # AI 工具定义
├── profile-manager.ts   # 连接配置管理
├── ssh-config.ts        # ~/.ssh/config 解析
├── logger.ts            # 调试日志
├── check-deps.ts        # 依赖检查
├── types.ts             # TypeScript 类型定义
└── cli/
    ├── ssh-exec.ts      # CLI 入口
    └── daemon-commands.ts
```

---

### 与其他方案对比

| 能力 | 本工具 | 原生 SSH | node-ssh | VS Code Remote |
|------|--------|----------|----------|----------------|
| N 级跳板机 | JSON 声明式 | ProxyJump | jumpHost | 自动 |
| 连接复用 | Daemon 自动 | 手动 | 不支持 | 自动 |
| AI 工具集成 | 38 个 MCP 工具 | 无 | 无 | Copilot |
| 文件夹传输 | 自动压缩 | 需 scp | 无 | 内置 |
| 后台执行 | detach 模式 | screen/tmux | 无 | 无 |
| **统一任务追踪** | ✅ 所有任务 | ❌ | ❌ | ❌ |
| **跨进程可见性** | ✅ | ❌ | ❌ | ❌ |
| **主机负载监控** | ✅ | ❌ | ❌ | ❌ |
| **超时自动终止** | ✅ | ❌ | ❌ | ❌ |
| 运行时 | Node.js | 系统自带 | Node.js | VS Code |

---

### 许可证

MIT
