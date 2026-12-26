import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"

// Exercise the actual handlers over stdio. Stub the daemon boundary in a
// disposable child so neither a real socket nor a remote host is contacted.
function runServer(script: string, calls: object[] = [], listTools = false) {
  const home = mkdtempSync(join(tmpdir(), "ssh-mcp-wire-"))
  try {
    const messages = [
      { id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } } },
      { method: "notifications/initialized" },
      ...(listTools ? [{ id: "tools", method: "tools/list" }] : []),
      ...calls.map((params, i) => ({ id: i + 2, method: "tools/call", params })),
    ]
    return spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: fileURLToPath(new URL("../", import.meta.url)),
      input: messages.map(m => JSON.stringify({ jsonrpc: "2.0", ...m })).join("\n") + "\n",
      timeout: 8000, encoding: "utf8",
      env: { ...process.env, HOME: home, USERPROFILE: home, SSH_TOOL_DATA_DIR: home,
        SSH_TOOL_CACHE_DIR: home, SSH_TOOL_SOCKET_DIR: home, SSH_TOOL_LOG_DIR: home, SSH_TOOL_MCP_RESPONSE: "compact" },
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

describe("MCP stdio contracts", () => {
  it("returns status without fetching logs and preserves errors and explicit full output", () => {
    const child = runServer(`
      import { DaemonClient } from "./daemon-client.js"
      Object.assign(DaemonClient.prototype, {
        ensureDaemon: async () => {},
        getTaskStatus: async id => {
          if (id === "missing") throw new Error("fixture missing")
          if (id === "unknown") throw Object.assign(new Error("IPC timeout"), { taskId: "t_pending" })
          const loss = id === "loss" ? { outputIncomplete: { stderr: true }, persistenceError: "fixture persistence error" } : {}
          return {ok:true, data:{id, status:"completed", exitCode:0, stdoutTail:"duplicate", ...loss}}
        },
        getTaskOutput: async (id,mode) => {
          if (mode !== "full") throw new Error("unexpected output fetch")
          return {ok:true, data:{stdout:"完整日志",stderr:""}}
        }
      })
      await import("./mcp-server.js")
    `, ["status", "full", "missing", "unknown", "loss"].map(mode => ({
      name: "ssh_exec_status", arguments: { task_id: mode, mode: ["missing", "unknown"].includes(mode) ? "tail" : mode === "loss" ? "status" : mode },
    })))
    assert.equal(child.status, 0, child.stderr)
    const responses = child.stdout.trim().split("\n").map(line => JSON.parse(line))
    const result = (id: number) => responses.find(r => r.id === id).result
    const body = (id: number) => JSON.parse(result(id).content[0].text)
    assert.deepEqual(body(2).data, {task:{id:"status",status:"completed",exitCode:0},mode:"status"})
    assert.equal(body(3).data.output.stdout, "完整日志")
    assert.doesNotMatch(result(3).content[0].text, /duplicate/)
    assert.equal(result(4).isError, true)
    assert.equal(body(4).ok, false)
    assert.equal(body(4).error, "fixture missing")
    assert.match(body(4).agentGuidance[0], /ssh_exec_status/)
    assert.deepEqual(body(5).data, { taskId: "t_pending", status: "unknown" })
    assert.match(body(5).agentGuidance[0], /Do not rerun/)
    assert.deepEqual(body(6).data.task.outputIncomplete, { stderr: true })
    assert.equal(body(6).data.task.persistenceError, "fixture persistence error")
    assert.match(body(6).agentGuidance.at(-1), /could not be saved/)
  })

  it("submits ssh_schedule and managed schedule without waiting, keeps exec waiting, and preserves unknown IDs", () => {
    const profile_json = JSON.stringify({ id: "test", name: "test", chain: [{ host: "fixture.invalid", auth: { username: "test" } }] })
    const child = runServer(`
      import { DaemonClient } from "./daemon-client.js"
      import { CommandRegistryStore } from "./command-registry.js"
      CommandRegistryStore.prototype.get = (project,name) => ({
        project, name, command: "echo " + name, execution: {mode: "schedule"},
      })
      const seen = new Map()
      const waitAllowed = new Set(["echo direct-exec", "echo managed-exec"])
      DaemonClient.prototype.ensureDaemon = async () => {}
      DaemonClient.prototype.connectHostJson = async () => ({ ok: true, data: { sessionId: "fixture" } })
      DaemonClient.prototype.send = async (request, limit) => {
        const { id, action, params } = request
        if (action === "submitSchedule") {
          if (seen.has(params.id) || Array.from(seen.values()).includes(params.command)) process.exit(42)
          seen.set(params.id, params.command)
          if (params.command === "echo unknown-submit") throw new Error("socket closed")
          return { id, ok:true, data:{ action:"run_now", taskId:params.id, reason:action } }
        }
        if (action === "waitTask") {
          if (!waitAllowed.delete(seen.get(params.taskId)) || limit !== 125000) process.exit(43)
          return { id, ok:true, data:{ status:"completed", result:{ status:"completed", code:0, stdout:"from waitTask", stderr:"" } } }
        }
        process.exit(44)
      }
      await import("./mcp-server.js")
    `, [
      { name: "ssh_schedule", arguments: { profile_json, command: "echo submitted" } },
      { name: "ssh_command_run", arguments: { profile_json, project: "test", name: "managed-scheduled" } },
      { name: "ssh_exec", arguments: { profile_json, command: "echo direct-exec" } },
      { name: "ssh_command_run", arguments: { profile_json, project: "test", name: "managed-exec", execution_mode: "exec" } },
      { name: "ssh_schedule", arguments: { profile_json, command: "echo unknown-submit" } },
    ], true)
    assert.equal(child.status, 0, child.stderr)
    const responses = child.stdout.trim().split("\n").map(line => JSON.parse(line))
    assert.equal(responses.find(r => r.id === "tools").result.tools.length, 38)
    const body = (id: number) => JSON.parse(responses.find(r => r.id === id).result.content[0].text)
    assert.match(body(2).data.taskId, /^t_/)
    assert.equal(body(2).data.reason, "submitSchedule")
    assert.equal(body(2).data.result, undefined)
    assert.match(body(3).data.run.taskId, /^t_/)
    assert.equal(body(3).data.run.decision.result, undefined)
    assert.equal(body(4).data.result.stdout, "from waitTask")
    assert.equal(body(5).data.run.decision.result.stdout, "from waitTask")
    assert.equal(body(6).ok, false)
    assert.match(body(6).data.taskId, /^t_/)
    assert.equal(body(6).data.status, "unknown")
    assert.match(body(6).agentGuidance[0], /Do not rerun/)
  })

  it("never sends a daemon-wide cancellation when a client loses stdio", () => {
    const child = runServer(`
      import { DaemonClient } from "./daemon-client.js"
      DaemonClient.prototype.send = async () => { process.exit(42) }
      await import("./mcp-server.js")
      process.emit("uncaughtException", new Error("write EPIPE"))
    `)
    assert.match(child.stderr, /Fatal error: write EPIPE/)
    assert.equal(child.status, 1)
  })

  it("does not replay a write after an uncertain connection failure", () => {
    const child = runServer(`
      import { SSHGateway } from "./gateway.js"
      let attempts=0
      SSHGateway.prototype.connectByChain = async function() {
        this.sessions.acquireActivity = () => () => {}
        this.sessions.getConnection = () => ({
          getHostId: () => "host", getFinalClient: () => ({ sftp(cb) {
            if (++attempts > 1) process.exit(42)
            cb(new Error("ECONNRESET"))
          } })
        })
        return {id:"mock"}
      }
      await import("./mcp-server.js")
    `, [{name:"ssh_write_file",arguments:{ path:"/file",content:"text",
      profile_json:JSON.stringify({id:"test",name:"test",chain:[{host:"fixture.invalid",auth:{username:"test"}}]}) }}])
    assert.equal(child.status, 0, child.stderr)
    assert.match(child.stdout, /Verify the destination before retrying/)
  })
  it("reports a lost upload publication acknowledgement without replaying it", () => {
    const child = runServer(`
      import { SSHGateway } from "./gateway.js"
      import { writeFileSync } from "node:fs"
      import { join } from "node:path"
      import { Readable, Writable } from "node:stream"
      process.chdir(process.env.HOME)
      writeFileSync(join(process.env.HOME, "source"), "content")
      const paths = new Map([["/target", Buffer.from("original")]])
      let publications = 0
      const sftp = {
        lstat(path, cb) { this.stat(path, cb) },
        stat(path, cb) {
          const data = paths.get(path)
          if (data) cb(null, { mode: 0o100644, size: data.length })
          else cb(Object.assign(new Error("missing"), { code: 2 }))
        },
        createWriteStream(path) {
          const chunks = []
          return new Writable({
            write(chunk, _encoding, done) { chunks.push(chunk); done() },
            final(done) { paths.set(path, Buffer.concat(chunks)); done() },
          })
        },
        createReadStream(path) { return Readable.from([paths.get(path)]) },
        rename(from, to, cb) {
          paths.set(to, paths.get(from))
          paths.delete(from)
          if (to !== "/target") return cb()
          if (++publications !== 1) process.exit(42)
          console.error("PUBLICATION_SENT")
          cb(new Error("ECONNRESET"))
        },
        end() {},
      }
      SSHGateway.prototype.connectByChain = async function() {
        this.sessions.acquireActivity = () => () => {}
        this.sessions.getConnection = () => ({
          isConnected: () => true, getHostId: () => "host",
          getFinalClient: () => ({ sftp: cb => cb(null, sftp) }),
        })
        return { id: "mock" }
      }
      await import("./mcp-server.js")
    `, [{ name: "ssh_upload", arguments: {
      local_path: "source", remote_path: "/target", overwrite: "backup",
      profile_json: JSON.stringify({ id: "test", name: "test", chain: [{ host: "fixture.invalid", auth: { username: "test" } }] }),
    } }])
    assert.equal(child.status, 0, child.stderr)
    assert.equal(child.stderr.match(/PUBLICATION_SENT/g)?.length, 1)
    const response = child.stdout.trim().split("\n").map(line => JSON.parse(line)).find(record => record.id === 2)
    assert.equal(response.result.isError, true)
    const body = JSON.parse(response.result.content[0].text)
    assert.equal(body.kind, "transfer_result")
    assert.deepEqual(body.data, { outcome: "unknown" })
    assert.match(body.error, /destination \/target; stage \/\.ssh-tool-tmp-.*; backup \/target\.bak.*ECONNRESET/)
    assert.match(body.agentGuidance[0], /Inspect the destination, staging path, and backup/)
  })

})
