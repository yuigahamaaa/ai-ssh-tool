#!/usr/bin/env node

/**
 * SSH Daemon - persistent background process that keeps SSH connections alive
 *
 * Usage:
 *   node daemon.js                    # start with defaults
 *   node daemon.js --idle-timeout 600 # 10 min idle timeout
 *   node daemon.js --help
 *
 * Listens on IPC (named pipe / Unix socket) for commands from CLI.
 */

import { createServer, connect as netConnect, type Server, type Socket } from "net"
import type { Client, ClientChannel } from "ssh2"
import { readFileSync, writeFileSync, unlinkSync, existsSync, mkdirSync, chmodSync, lstatSync, realpathSync, linkSync, renameSync, openSync, writeSync, fsyncSync, closeSync } from "fs"
import { createHash, randomUUID } from "crypto"
import { spawn } from "child_process"
import { pathToFileURL } from "url"
import { dirname, resolve, join } from "path"
import { StringDecoder } from "string_decoder"
import { SSHGateway } from "./gateway.js"
import { resolveRemoteCwd } from "./remote-shell.js"
import { ExecTaskManager } from "./exec-task-manager.js"
import { targetIdentityHash } from "./scheduler/connection-contract.js"
import { upload, download } from "./file-transfer.js"
import { PortForwardManager } from "./port-forwarding.js"
import { enableDebug, log, logError } from "./logger.js"
import {
  getPipePath,
  getPidPath,
  getPidPathCandidates,
  encodeMessage,
  IPCMessageParser,
  type IPCRequest,
  type IPCResponse,
  normalizeConfig,
} from "./ipc-protocol.js"
import { SchedulerService } from "./scheduler/scheduler-service.js"
import { BatchedPersistenceStore, PersistenceStore } from "./scheduler/persistence-store.js"
import { migrateExecTasks } from "./scheduler/migrator.js"
import type { AgentIdentity, HostIdentity, ScheduleRequest, ScheduledTask, TaskOutputResult, TaskRunResult } from "./scheduler/types.js"
import { getDialect } from "./remote-dialect/index.js"
import {
  getLegacyExecTasksDir,
  getSchedulerDir,
  getSchedulerTasksDir,
  getSchedulerOutputsDir,
  getLegacyDaemonPidPath,
  getLegacyDaemonSocketPath,
} from "./paths.js"
import { SshExecCoordinatorTransport, RemoteCoordinatorClient } from "./coordinator/client.js"
import { CoordinatorTaskScope } from "./coordinator/task-scope.js"
import { buildInfo } from "./build-info.js"

interface DaemonSession {
  sessionId: string
  configHash: string
  /** Remote target identity hash (host/port/user). Scheduler tasks are keyed
   *  by this, so rebinding can find the session even when the config hash
   *  (which includes credentials) differs from the task's hostId. */
  targetHash?: string
}

interface CachedConfig {
  hash: string
  mtime: number
  content: string           // raw JSON string, avoids re-read on cache hit
  parsed?: Record<string, unknown>  // pre-parsed config object, avoids double JSON.parse
}

const BACKGROUND_HANDLE_TIMEOUT_MS = 5 * 60 * 1000
/**
 * Safest "full" output size to ship over IPC. IPCMessageParser rejects frames
 * over 16MB; JSON serialization adds ~1.5-2x, so staying well under the frame
 * cap avoids both transfer failures and multi-copy memory spikes on the daemon.
 */
const FULL_IPC_SAFE_LIMIT = 8 * 1024 * 1024

/** IPC request lanes. Heavy resource users (exec/transfer/wait) are bounded
 *  independently; light requests are never blocked by them. */
type RequestLane = "control" | "light" | "exec" | "transfer" | "wait"

interface DaemonResourceLimits {
  maxInflightPerSocket: number
  maxInflightExec: number
  maxInflightTransfers: number
  maxInflightWaits: number
}

const DEFAULT_DAEMON_RESOURCE_LIMITS: DaemonResourceLimits = {
  maxInflightPerSocket: 16,
  maxInflightExec: 4,
  maxInflightTransfers: 2,
  maxInflightWaits: 32,
}

const PID_MARKER_PREFIX = "SSH_TOOL_PID:"
const DAEMON_OWNERSHIP_WAIT_MS = 5000

/**
 * Incrementally decodes one output stream (UTF-8 code points may be split
 * across chunks) and optionally strips/captures the dialect PID marker even
 * when the marker itself is split across arbitrary chunk boundaries.
 */
class IncrementalOutputFilter {
  private decoder = new StringDecoder("utf8")
  private pending = ""
  private ended = false
  private markerResolved = false

  constructor(
    private readonly onText: (text: string) => void,
    private readonly tryCapturePid?: (pid: number) => boolean,
  ) {}

  write(chunk: Buffer): void {
    if (this.ended) return
    const text = this.decoder.write(chunk)
    if (!text) return
    if (!this.tryCapturePid || this.markerResolved) {
      this.onText(text)
      return
    }
    this.pending += text
    this.drain(false)
  }

  end(): void {
    if (this.ended) return
    this.ended = true
    const tail = this.decoder.end()
    if (tail) {
      if (this.tryCapturePid && !this.markerResolved) this.pending += tail
      else this.onText(tail)
    }
    if (this.tryCapturePid && !this.markerResolved) {
      this.drain(true)
      if (this.pending) {
        const rest = this.pending
        this.pending = ""
        this.onText(rest)
      }
    } else if (this.pending) {
      const rest = this.pending
      this.pending = ""
      this.onText(rest)
    }
  }

  private drain(final: boolean): void {
    if (!this.tryCapturePid || this.markerResolved) {
      if (this.pending) {
        const text = this.pending
        this.pending = ""
        this.onText(text)
      }
      return
    }
    while (this.pending.length > 0) {
      const idx = this.pending.indexOf(PID_MARKER_PREFIX)
      if (idx < 0) {
        if (final) {
          const text = this.pending
          this.pending = ""
          this.onText(text)
          return
        }
        let keep = 0
        const max = Math.min(this.pending.length, PID_MARKER_PREFIX.length - 1)
        for (let len = max; len > 0; len--) {
          if (PID_MARKER_PREFIX.startsWith(this.pending.slice(-len))) {
            keep = len
            break
          }
        }
        const emitLen = this.pending.length - keep
        if (emitLen > 0) {
          const text = this.pending.slice(0, emitLen)
          this.pending = this.pending.slice(emitLen)
          this.onText(text)
        }
        return
      }
      if (idx > 0) {
        const text = this.pending.slice(0, idx)
        this.pending = this.pending.slice(idx)
        this.onText(text)
        continue
      }
      if (this.pending.length <= PID_MARKER_PREFIX.length) {
        if (final) {
          const text = this.pending
          this.pending = ""
          this.markerResolved = true
          this.onText(text)
        }
        return
      }
      const rest = this.pending.slice(PID_MARKER_PREFIX.length)
      const digitMatch = /^(\d+)/.exec(rest)
      if (!digitMatch) {
        const text = this.pending
        this.pending = ""
        this.markerResolved = true
        this.onText(text)
        return
      }
      const digits = digitMatch[1]
      const afterDigits = rest.slice(digits.length)
      if ((afterDigits.length === 0 || afterDigits === "\r") && !final) {
        // Wait for the terminating character so split digits ("12" + "34")
        // are not captured as a truncated PID, and so split CRLF terminators
        // are consumed as part of the marker.
        return
      }
      const pid = parseInt(digits, 10)
      let consume = PID_MARKER_PREFIX.length + digits.length
      if (this.pending[consume] === "\r" && this.pending[consume + 1] === "\n") consume += 2
      else if (this.pending[consume] === "\n") consume += 1
      else if (this.pending[consume] === "\r" && final) consume += 1
      const captured = this.tryCapturePid(pid)
      if (captured) {
        this.pending = this.pending.slice(consume)
        this.markerResolved = true
      } else {
        const text = this.pending
        this.pending = ""
        this.markerResolved = true
        this.onText(text)
        return
      }
    }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms))
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err: any) {
    return err?.code === "EPERM"
  }
}

function readLockRecord(lockPath: string): Record<string, any> | null {
  try {
    const parsed = JSON.parse(readFileSync(lockPath, "utf-8"))
    return parsed && typeof parsed === "object" ? parsed : null
  } catch {
    return null
  }
}

function createLockAtomically(lockPath: string, record: Record<string, unknown>): boolean {
  const payload = JSON.stringify(record)
  const tmpPath = `${lockPath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`
  try {
    writeFileSync(tmpPath, payload, { mode: 0o600 })
    try {
      // link(2) is atomic and publishes a fully written lock record.
      linkSync(tmpPath, lockPath)
      return true
    } catch (err: any) {
      if (err?.code === "EEXIST") return false
      if (err?.code === "EPERM" || err?.code === "ENOTSUP" || err?.code === "EXDEV") {
        // Fallback for filesystems without hard links.
        let fd: number | null = null
        try {
          fd = openSync(lockPath, "wx", 0o600)
          writeSync(fd, payload)
          fsyncSync(fd)
          return true
        } catch (fallbackErr: any) {
          if (fallbackErr?.code === "EEXIST") return false
          throw fallbackErr
        } finally {
          if (fd !== null) {
            try { closeSync(fd) } catch {}
          }
        }
      }
      throw err
    }
  } finally {
    try { unlinkSync(tmpPath) } catch {}
  }
}

async function probeDaemonIpc(socketPath: string, timeoutMs = 400): Promise<"occupied" | "stale" | "unknown"> {
  return new Promise((resolveProbe) => {
    const socket = netConnect(socketPath)
    const finish = (result: "occupied" | "stale" | "unknown") => {
      clearTimeout(timer)
      socket.destroy()
      resolveProbe(result)
    }
    const timer = setTimeout(() => finish("unknown"), timeoutMs)
    socket.once("connect", () => finish("occupied"))
    socket.once("error", (err: NodeJS.ErrnoException) => {
      finish(err.code === "ECONNREFUSED" || err.code === "ENOENT" ? "stale" : "unknown")
    })
    socket.once("close", () => finish("unknown"))
  })
}

function mapLegacyHost(host: any): {
  host: string
  port: number
  username: string
  password?: string
  privateKey?: string
  strictHostKeyChecking?: any
  knownHostsPath?: string
} {
  return {
    host: host.host,
    port: host.port ?? 22,
    username: host.username,
    password: host.password,
    privateKey: host.privateKey,
    strictHostKeyChecking: host.strictHostKeyChecking,
    knownHostsPath: host.knownHostsPath,
  }
}

function buildLegacyConnectConfig(config: any, name: string) {
  return {
    ...mapLegacyHost(config.target),
    jumpHosts: (config.gateways ?? []).map((g: any) => mapLegacyHost(g)),
    name,
  }
}

function publicTask(task: ScheduledTask): Omit<ScheduledTask, "requestIdentity" | "durableQueue" | "submissionRejected" | "submissionUncertain" | "connectionKey"> {
  const { requestIdentity, durableQueue, submissionRejected, submissionUncertain, connectionKey, ...result } = task
  return result
}

function scheduleResultExitCode(task: ScheduledTask): number {
  const raw = task.exitCode
  if (task.status === "completed") {
    return typeof raw === "number" ? raw : 1
  }
  if (task.status === "cancelled") {
    return typeof raw === "number" && raw !== 0 ? raw : 130
  }
  if (task.status === "timeout") {
    return typeof raw === "number" && raw !== 0 ? raw : 124
  }
  if (task.status === "failed" || task.status === "stale") {
    return typeof raw === "number" && raw !== 0 ? raw : 1
  }
  return typeof raw === "number" && raw !== 0 ? raw : 1
}

interface SocketRequestState {
  inflight: number
  controlInflight: number
  closed: boolean
}

interface DaemonOwnershipPaths {
  pidPath: string
  lockPath: string
  legacyPidPaths: string[]
  legacySocketPaths: string[]
  isolated: boolean
}

interface ScheduledStreamHandle {
  promise: Promise<TaskRunResult>
  stop: () => void
}

function execScheduledStreamSingle(
  client: Client,
  command: string,
  timeoutMs: number,
  onOutput?: (stdout: string, stderr: string) => void,
  onPid?: (pid: number) => void,
  sessionKey?: string,
  cwd?: string,
): ScheduledStreamHandle {
  let stopHandle: () => void = () => {}
  const promise = new Promise<TaskRunResult>((resolve, reject) => {
    const wrappedCommand = getDialect(sessionKey).buildExec(command, cwd ? { cwd } : undefined)
    let pid: number | null = null
    let pidCaptured = false
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    let streamRef: ClientChannel | null = null
    const capturePid = (value: number): boolean => {
      if (pidCaptured) return false
      pid = value
      pidCaptured = true
      onPid?.(value)
      return true
    }
    const stdoutFilter = new IncrementalOutputFilter((text) => {
      if (!settled) onOutput?.(text, "")
    })
    const stderrFilter = new IncrementalOutputFilter((text) => {
      if (!settled) onOutput?.("", text)
    }, capturePid)
    let filtersEnded = false
    const finishFilters = (): void => {
      if (filtersEnded) return
      filtersEnded = true
      stdoutFilter.end()
      stderrFilter.end()
    }

    const settle = (fn: () => void): void => {
      if (settled) return
      settled = true
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      fn()
    }
    stopHandle = () => {
      if (settled) return
      settle(() => resolve({ code: 130, stdout: "", stderr: "", signal: "SIGTERM" }))
      if (pid) {
        const killCmd = getDialect(sessionKey).buildKill(pid)
        try { client.exec(killCmd, () => {}) } catch {}
      }
      if (streamRef) {
        try { streamRef.close() } catch {}
      }
    }

    // Start the deadline before asking ssh2 to open a channel. A dead or
    // half-open connection can leave the exec callback pending forever.
    timer = setTimeout(() => {
      if (settled) return
      finishFilters()
      settle(() => resolve({ code: 124, stdout: "", stderr: "", signal: "TERM", timedOut: true }))
      if (pid) {
        const killCmd = getDialect(sessionKey).buildKill(pid)
        try { client.exec(killCmd, () => {}) } catch {}
      }
      if (streamRef) {
        try { streamRef.close() } catch {}
      }
    }, timeoutMs)

    try {
      client.exec(wrappedCommand, (err: Error | undefined, stream: ClientChannel) => {
        if (err) {
          settle(() => reject(new Error(`Failed to exec: ${err.message}`)))
          return
        }
        streamRef = stream
        if (settled) {
          try { stream.close() } catch {}
          return
        }

        stream.on("data", (data: Buffer) => {
          if (!settled) stdoutFilter.write(data)
        })

        stream.stderr.on("data", (data: Buffer) => {
          if (settled) return
          stderrFilter.write(data)
        })

        stream.on("close", (code?: number, signal?: string) => {
          if (settled) return
          finishFilters()
          if (code === undefined) {
            settle(() => reject(new Error("Stream closed without an exit code (connection may have dropped)")))
            return
          }
          settle(() => resolve({ code, stdout: "", stderr: "", signal }))
        })

        stream.on("error", (streamErr: Error) => {
          if (settled) return
          settle(() => reject(new Error(`Stream error: ${streamErr.message}`)))
        })
      })
    } catch (err) {
      settle(() => reject(err instanceof Error ? err : new Error(String(err))))
    }
  })
  return { promise, stop: () => stopHandle() }
}

export function execScheduledStreamHandle(
  client: Client,
  command: string,
  timeoutMs: number,
  onOutput?: (stdout: string, stderr: string) => void,
  onPid?: (pid: number) => void,
  cwd?: string,
  sessionKey?: string,
): ScheduledStreamHandle {
  // Keep the entire user command in one remote shell. Splitting on `;` here
  // changes shell state and makes the timeout apply once per segment. The
  // dialect wrapper owns cwd construction so Windows never receives a POSIX
  // `cd ... &&` prefix.
  return execScheduledStreamSingle(client, command, timeoutMs, onOutput, onPid, sessionKey, cwd)
}

export async function execScheduledStream(
  client: Client,
  command: string,
  timeoutMs: number,
  onOutput?: (stdout: string, stderr: string) => void,
  onPid?: (pid: number) => void,
  cwd?: string,
  sessionKey?: string,
): Promise<{ code: number; stdout: string; stderr: string; signal?: string }> {
  return execScheduledStreamHandle(client, command, timeoutMs, onOutput, onPid, cwd, sessionKey).promise
}

export class SSHDaemon {
  private gateway: SSHGateway
  private server: Server | null = null
  private pipePath: string
  private idleTimeoutMs: number
  private idleSweeper: ReturnType<typeof setInterval> | null = null
  private sockets = new Set<Socket>()
  private sessionMap = new Map<string, DaemonSession>() // configHash -> session
  private configCache = new Map<string, CachedConfig>() // path -> cached hash
  /**
   * In-flight connect promises keyed by config hash. Concurrent connect
   * requests for the same config share one underlying SSH connection instead
   * of racing to create duplicate sessions.
   */
  private pendingConnects = new Map<string, Promise<{ sessionId: string; configHash: string; reused: boolean }>>()
  private startedAt = Date.now()
  private forwardManagers = new Map<string, PortForwardManager>()
  private directTasks?: ExecTaskManager
  private coordinatorScopes = new Map<string, CoordinatorTaskScope>()
  private coordinatorClientId = randomUUID()
  private coordinatorInstallationId = randomUUID()
  private coordinatorRegisteredClients = new Set<string>()
  private readonly coordinatorEnabled: boolean
  private schedulerInstance: SchedulerService | undefined
  private schedulerCreatedByDaemon = false
  private readonly explicitPipePath: string | undefined
  private readonly instanceId = randomUUID()
  private ownership: DaemonOwnershipPaths | null = null
  private dataLockPath: string | null = null
  private pidWritten = false
  private stopping = false
  private resourceLimits: DaemonResourceLimits
  private socketRequestStates = new WeakMap<Socket, SocketRequestState>()
  private inflightByLane: Record<RequestLane, number> = {
    control: 0,
    light: 0,
    exec: 0,
    transfer: 0,
    wait: 0,
  }
  private readonly signalShutdownHandler = () => { this.shutdown().catch((err) => log("daemon", `signal shutdown failed: ${err.message}`)) }

  constructor(opts?: { pipePath?: string; idleTimeoutMs?: number; scheduler?: SchedulerService; resourceLimits?: Partial<DaemonResourceLimits>; enableCoordinator?: boolean }) {
    this.pipePath = opts?.pipePath ?? getPipePath()
    this.idleTimeoutMs = opts?.idleTimeoutMs ?? 10 * 60 * 1000 // 10 min default
    // Remote coordination is an opt-in feature. A missing helper should not
    // add an SSH exec attempt to normal command execution, and deployments
    // that do not use the coordinator remain on the original fast path.
    this.coordinatorEnabled = opts?.enableCoordinator ?? process.env.SSH_TOOL_ENABLE_COORDINATOR === "1"
    this.resourceLimits = { ...DEFAULT_DAEMON_RESOURCE_LIMITS, ...opts?.resourceLimits }
    for (const key of ["maxInflightPerSocket", "maxInflightExec", "maxInflightTransfers", "maxInflightWaits"] as const) {
      const value = this.resourceLimits[key]
      if (!Number.isInteger(value) || value < 1) {
        throw new Error(`Invalid daemon resource limit: ${key} must be a positive integer`)
      }
    }
    this.gateway = new SSHGateway({
      connectionTimeout: 15000,
      maxSessions: 50,
    })
    this.explicitPipePath = opts?.pipePath
    if (opts?.scheduler) {
      this.schedulerInstance = opts.scheduler
    }
  }

  private ensureScheduler(): SchedulerService {
    if (this.schedulerInstance) return this.schedulerInstance
    this.schedulerCreatedByDaemon = true
    this.schedulerInstance = new SchedulerService({
      hooks: {
        onTaskStarted: (task) => { this.beginCoordinatorTask(task) },
        onTaskFinished: (task) => { this.finishCoordinatorTask(task) },
      },
      // Only rebuildable metadata may use the batch; admission, dispatch,
      // and terminal task records are written through synchronously.
      persistence: new BatchedPersistenceStore(new PersistenceStore()),
      runner: {
        start: (task, onOutput) => {
          const conn = this.resolveTaskConnection(task)
          if (!conn) return Promise.reject(new Error(`Session ${task.sessionId} not found for scheduled task`))
          const release = this.acquireSessionActivity(task.sessionId)
          try {
            const handle = execScheduledStreamHandle(
              conn.getFinalClient(),
              task.command,
              task.timeoutMs ?? 120_000,
              onOutput,
              (pid) => { task.pid = pid },
              task.effectiveCwd,
              conn.getHostId?.() ?? task.hostId,
            )
            return Object.assign(handle.promise.finally(release), { stop: handle.stop })
          } catch (err) {
            release()
            throw err
          }
        },
        cancel: (task) => {
          // Backstop cancel: if the scheduler's own background-task
          // controller couldn't stop the stream (shouldn't happen, but
          // guards against partial setups), try killing by PID.
          if (!task.pid) return false
          // Only kill on the ORIGINAL session. If the task was rebound to a
          // different session (resolveTaskConnection mutates task.sessionId),
          // the recorded PID belongs to a process on the old (dead) session
          // and killing that PID on the new session risks killing an unrelated
          // process that reused the number.
          const direct = this.gateway.sessions.getConnection(task.sessionId)
          if (!direct || !direct.isConnected()) return false
          const client = direct.getFinalClient()
          const killCmd = getDialect(direct.getHostId()).buildKill(task.pid, { group: true })
          client.exec(killCmd, () => {})
          return true
        },
        startBackground: (
          task: any,
          onOutput: (stdout: string, stderr: string) => void,
          onClose: (code: number, signal?: string, timedOut?: boolean) => void
        ) => {
          const conn = this.resolveTaskConnection(task)
          if (!conn) throw new Error(`Session ${task.sessionId} not found for background task`)
          const client = conn.getFinalClient()
          const hostId = conn.getHostId()

          const wrappedCommand = getDialect(hostId).buildBackground(task.command, task.effectiveCwd ? { cwd: task.effectiveCwd } : undefined)
          const release = this.acquireSessionActivity(task.sessionId)

          let currentPid: number | null = null
          let pidCaptured = false
          let closed = false
          let stream: ClientChannel | null = null
          let timeoutId: ReturnType<typeof setTimeout> | null = null
          let execStartTimeout: ReturnType<typeof setTimeout> | null = null
          const handleTimeoutMs = typeof task.timeoutMs === "number" && Number.isFinite(task.timeoutMs) && task.timeoutMs > 0
            ? task.timeoutMs
            : BACKGROUND_HANDLE_TIMEOUT_MS

          const clearTimers = (): void => {
            if (timeoutId) { clearTimeout(timeoutId); timeoutId = null }
            if (execStartTimeout) { clearTimeout(execStartTimeout); execStartTimeout = null }
          }

          const finalize = (code: number, signal?: string, timedOut?: boolean) => {
            if (closed) return
            closed = true
            clearTimers()
            if (stream) { try { stream.close() } catch { /* best-effort */ } }
            release()
            onClose(code, signal, timedOut)
          }

          const killPid = (): void => {
            if (!currentPid) return
            try {
              const killCmd = getDialect(hostId).buildKill(currentPid, { group: true })
              client.exec(killCmd, () => {})
            } catch { /* best-effort */ }
          }

          const capturePid = (value: number): boolean => {
            if (pidCaptured) return false
            pidCaptured = true
            currentPid = value
            task.pid = value
            return true
          }
          const stdoutFilter = new IncrementalOutputFilter((text) => {
            if (!closed) onOutput(text, "")
          }, capturePid)
          const stderrFilter = new IncrementalOutputFilter((text) => {
            if (!closed) onOutput("", text)
          }, capturePid)

          // Overall task deadline starts immediately so the total budget
          // covers exec-channel startup, not just the stream lifetime.
          timeoutId = setTimeout(() => {
            if (closed) return
            log("daemon", `Background task ${task.id} timed out after ${handleTimeoutMs}ms, force-stopping`)
            killPid()
            finalize(124, "SIGKILL", true)
          }, handleTimeoutMs)

          // On dead clients client.exec may never invoke its callback. Keep a
          // shorter start guard when the task budget is longer than 30s; the
          // overall deadline above handles shorter budgets.
          if (handleTimeoutMs > 30_000) {
            execStartTimeout = setTimeout(() => {
              if (closed) return
              if (!stream) {
                log("daemon", `Background task ${task.id} exec did not start within 30s, force-stopping (likely dead session)`)
                onOutput("", "exec did not start within 30s (session may be disconnected)")
                finalize(124, "SIGKILL", true)
              }
            }, 30_000)
          }

          try {
            client.exec(wrappedCommand, (err, s) => {
            if (execStartTimeout) { clearTimeout(execStartTimeout); execStartTimeout = null }
            if (closed) {
              // The task was stopped/timed out before the channel arrived.
              // Close the late channel immediately without publishing output.
              if (s) { try { s.close() } catch { /* best-effort */ } }
              return
            }
            if (err) {
              logError("daemon", `Failed to start background task ${task.id}`, err)
              onOutput("", err.message)
              finalize(1)
              return
            }
            stream = s

            stream.on("data", (data: Buffer) => {
              if (closed) return
              stdoutFilter.write(data)
            })

            stream.stderr.on("data", (data: Buffer) => {
              if (closed) return
              stderrFilter.write(data)
            })

            stream.on("close", (code?: number, signal?: string) => {
              if (closed) return
              stdoutFilter.end()
              stderrFilter.end()
              finalize(code ?? 1, signal)
            })

            stream.on("error", (streamErr) => {
              if (closed) return
              onOutput("", streamErr.message)
              finalize(1)
            })
            })
          } catch (err: any) {
            if (!closed) {
              logError("daemon", `Failed to start background task ${task.id}`, err)
              onOutput("", err instanceof Error ? err.message : String(err))
              finalize(1)
            }
          }

          return {
            get pid() { return currentPid },
            stop: () => {
              if (closed) return
              killPid()
              finalize(128 + 15, "SIGTERM")
            }
          }
        }
      },
    })
    return this.schedulerInstance
  }

  private get scheduler(): SchedulerService {
    return this.ensureScheduler()
  }

  async start(): Promise<void> {
    this.ensureSocketParent()
    // Ownership must be acquired before any scheduler recovery/cleanup runs
    // (the default scheduler is constructed lazily below, only after this).
    await this.acquireOwnership()
    try {
      const schedulerDir = getSchedulerDir()
      mkdirSync(schedulerDir, { recursive: true, mode: 0o700 })
      const dataLockPath = join(schedulerDir, "daemon.lock")
      await this.acquireLockFile(dataLockPath)
      this.dataLockPath = dataLockPath
      if (process.platform !== "win32" && existsSync(this.pipePath)) {
        const prior = lstatSync(this.pipePath, { throwIfNoEntry: false })
        const probe = await probeDaemonIpc(this.pipePath, 500)
        if (probe !== "stale") {
          throw new Error("Daemon already running. Use the existing daemon instead of starting a new one.")
        }
        // Only remove a refused socket. Preserve files of other types.
        const current = lstatSync(this.pipePath, { throwIfNoEntry: false })
        if (current && (!prior || !current.isSocket() || current.dev !== prior.dev || current.ino !== prior.ino)) {
          throw new Error("Daemon socket path is occupied or changed during probe.")
        }
        if (current) unlinkSync(this.pipePath)
      }

      this.writePid()

      // Scheduler construction performs restore/cleanup; it must happen only
      // after exclusive daemon ownership has been established.
      this.ensureScheduler()

      this.server = createServer((socket) => this.handleConnection(socket))
      await new Promise<void>((resolve, reject) => {
        this.server!.once("error", reject)
        this.server!.listen(this.pipePath, () => {
          this.server!.off("error", reject)
          resolve()
        })
      })
      // Restrict socket access on Unix (owner only)
      if (process.platform !== "win32") {
        try { chmodSync(this.pipePath, 0o600) } catch { /* non-fatal */ }
      }

      // One-shot migration of legacy exec-tasks → scheduler layout. Idempotent;
      // counts are logged so operators can see the first-boot migration size.
      try {
        const migration = migrateExecTasks({
          srcDir: getLegacyExecTasksDir(),
          destTaskDir: getSchedulerTasksDir(),
          destOutputDir: getSchedulerOutputsDir(),
        })
        if (migration.migrated > 0 || migration.failed > 0) {
          log("daemon", `migrated ${migration.migrated} legacy tasks (skipped=${migration.skipped}, failed=${migration.failed})`)
        }
      } catch (err) {
        // Migration failure must not block daemon startup; legacy data is
        // preserved on disk and will be retried on next boot.
        log("daemon", `migrator threw: ${(err as Error).message}`)
      }

      // Start idle sweeper
      this.idleSweeper = setInterval(() => this.sweepIdle(), 30_000)

      // Graceful shutdown (cross-platform)
      process.on("SIGTERM", this.signalShutdownHandler)
      process.on("SIGINT", this.signalShutdownHandler)
      if (process.platform === "win32") {
        // Windows: handle Ctrl+C and process exit
        process.on("SIGHUP", this.signalShutdownHandler)
      }

      console.log(`[daemon] listening on ${this.pipePath}`)
      console.log(`[daemon] idle timeout: ${this.idleTimeoutMs / 1000}s`)
      console.log(`[daemon] build: ${buildInfo.version} ${buildInfo.commit} ${buildInfo.builtAt}`)
    } catch (err) {
      await this.cleanupFailedStart()
      throw err
    }
  }

  async shutdown(): Promise<void> {
    await this.stop()
  }

  async stop(): Promise<void> {
    if (this.stopping) return
    this.stopping = true
    console.log("[daemon] shutting down...")
    process.off("SIGTERM", this.signalShutdownHandler)
    process.off("SIGINT", this.signalShutdownHandler)
    if (process.platform === "win32") {
      process.off("SIGHUP", this.signalShutdownHandler)
    }
    if (this.idleSweeper) clearInterval(this.idleSweeper)
    this.idleSweeper = null
    // Reject new connects and wait for in-flight ones to settle. A connect
    // that completes after this point would register a session that
    // disconnectAll below never sees; allSettled closes that window so no
    // SSH connection leaks past shutdown.
    const pendingConnects = Array.from(this.pendingConnects.values())
    this.pendingConnects.clear()
    if (pendingConnects.length > 0) {
      await Promise.allSettled(pendingConnects)
    }
    // scheduler.dispose() stops any running background-task streams and
    // clears associated timers, so we don't need a separate handle map here.
    try {
      this.schedulerInstance?.dispose?.()
    } catch {
      // best-effort shutdown
    }
    await Promise.allSettled(Array.from(this.coordinatorScopes.values()).map((scope) => scope.dispose()))
    this.coordinatorScopes.clear()
    try {
      await this.gateway.disconnectAll()
    } catch (err) {
      logError("daemon", "Could not disconnect every SSH session during shutdown", err instanceof Error ? err : new Error(String(err)))
    }
    this.forwardManagers.clear()
    for (const socket of this.sockets) {
      try { socket.end() } catch {}
      try { socket.destroy() } catch {}
    }
    this.sockets.clear()
    if (this.server) {
      await new Promise<void>((resolve) => {
        this.server!.close(() => resolve())
      })
      this.server = null
    }
    this.cleanupOwnership()
  }

  async handleFatal(err: Error, opts?: { restart?: boolean; exit?: boolean }): Promise<void> {
    const reason = `Daemon fatal error: ${err.message}`
    console.error(`[daemon] fatal: ${err.message}`)
    logError("daemon", "fatal error", err)

    try {
      const result = this.scheduler.abortActiveTasks(reason)
      log("daemon", "Aborted active scheduler tasks before fatal shutdown", result)
    } catch (abortErr: any) {
      log("daemon", "Failed to abort active scheduler tasks: " + abortErr.message)
    }

    try {
      await this.stop()
    } catch (stopErr: any) {
      log("daemon", "Failed to stop daemon cleanly: " + stopErr.message)
    }

    if (opts?.restart) {
      this.restartReplacement()
    }

    if (opts?.exit !== false) {
      process.exit(1)
    }
  }

  private requestLane(req: IPCRequest): RequestLane {
    if (req.action === "exec") return "exec"
    if (req.action === "transfer") return "transfer"
    if (req.action === "waitTask" || req.action === "schedule" && !req.params.background) return "wait"
    if (req.action === "ping" || req.action === "list" || req.action === "queueStatus" ||
        req.action === "getTaskStatus" || req.action === "getCwd" ||
        req.action === "cancelTask" || req.action === "dequeueTask" ||
        req.action === "bgExec" && ["status", "cancel", "list"].includes(req.params.subcommand)) {
      return "control"
    }
    return "light"
  }

  private laneLimit(lane: RequestLane): number {
    switch (lane) {
      case "exec": return this.resourceLimits.maxInflightExec
      case "transfer": return this.resourceLimits.maxInflightTransfers
      case "wait": return this.resourceLimits.maxInflightWaits
      case "control":
      case "light": return Number.MAX_SAFE_INTEGER
    }
  }

  /** Attempt to reserve capacity for one request. On success returns a
   *  once-only release handle; on overload returns the client-visible error. */
  private tryAcquireRequest(socket: Socket, req: IPCRequest): { release: () => void } | { error: string } {
    const state = this.socketRequestStates.get(socket)
    if (!state || state.closed) return { error: "RESOURCE_LIMIT_EXCEEDED: socket is closed" }
    const lane = this.requestLane(req)
    const counter = lane === "control" ? "controlInflight" : "inflight"
    if (state[counter] >= this.resourceLimits.maxInflightPerSocket) {
      return { error: "RESOURCE_LIMIT_EXCEEDED: too many concurrent socket requests; retry shortly" }
    }
    if (this.inflightByLane[lane] >= this.laneLimit(lane)) {
      return { error: `RESOURCE_LIMIT_EXCEEDED: too many concurrent ${lane} requests; retry shortly` }
    }
    state[counter]++
    this.inflightByLane[lane]++
    let released = false
    return {
      release: () => {
        if (released) return
        released = true
        state[counter]--
        this.inflightByLane[lane]--
      },
    }
  }

  /** Write a response only when the socket is still open. Completed requests
   *  for a socket the client already dropped are silently discarded; the
   *  request's release() in its finally block still frees lane capacity. */
  private writeResponse(socket: Socket, resp: IPCResponse): void {
    const state = this.socketRequestStates.get(socket)
    if (!state || state.closed || socket.destroyed) return
    socket.write(encodeMessage(resp))
  }

  private handleConnection(socket: Socket): void {
    this.sockets.add(socket)
    this.socketRequestStates.set(socket, { inflight: 0, controlInflight: 0, closed: false })
    const parser = new IPCMessageParser()

    socket.on("data", (data) => {
      try {
        parser.push(data, (msg) => {
          const req = msg as IPCRequest
          const acquired = this.tryAcquireRequest(socket, req)
          if ("error" in acquired) {
            this.writeResponse(socket, { id: req.id, ok: false, error: acquired.error })
            return
          }
          void this.handleRequest(socket, req)
            .catch((err) => {
              this.writeResponse(socket, { id: req.id, ok: false, error: err.message })
            })
            .finally(acquired.release)
        })
      } catch (err: any) {
        // maxRemainderBytes limit exceeded or other parse error.
        // Send an error response so the client knows why the socket is closing,
        // then destroy the socket to prevent further malformed input.
        const errorResp: IPCResponse = {
          id: "max-remainder",
          ok: false,
          error: err.message,
        }
        this.writeResponse(socket, errorResp)
        socket.destroy()
      }
    })

    socket.on("error", () => {
      // client disconnected
    })

    socket.on("close", () => {
      const state = this.socketRequestStates.get(socket)
      if (state) state.closed = true
      this.sockets.delete(socket)
      parser.reset()
    })
  }

  private async handleRequest(socket: Socket, req: IPCRequest): Promise<void> {
    log("daemon", `IPC request: ${req.action}`, { id: req.id.slice(0, 8) })
    let resp: IPCResponse

    switch (req.action) {
      case "ping":
        resp = {
          id: req.id,
          ok: true,
          data: {
            uptime: Math.floor((Date.now() - this.startedAt) / 1000),
            sessionCount: this.gateway.listSessions().length,
            build: buildInfo,
            instanceId: this.instanceId,
          },
        }
        break

      case "connect":
        resp = await this.handleConnect(req)
        break

      case "connectJson":
        resp = await this.handleConnectJson(req)
        break

      case "exec":
        resp = await this.handleExec(req)
        break

      case "disconnect":
        resp = await this.handleDisconnect(req)
        break

      case "list":
        resp = {
          id: req.id,
          ok: true,
          data: this.gateway.listSessions().map((s) => ({
            id: s.id,
            name: s.name,
            status: s.status,
            hops: s.hops,
            chainSummary: s.chainSummary,
            lastActivity: s.lastActivity,
          })),
        }
        break

      case "shutdown":
        resp = { id: req.id, ok: true, data: { message: "shutting down" } }
        this.writeResponse(socket, resp)
        await this.shutdown()
        return

      case "transfer":
        resp = await this.handleTransfer(req)
        break

      case "bgExec":
        resp = await this.handleBgExec(req)
        break

      case "portForward":
        resp = await this.handlePortForward(req)
        break

      case "submitSchedule":
        resp = await this.handleSchedule(req, true)
        break

      case "schedule":
        resp = await this.handleSchedule(req as any)
        break

      case "queueStatus":
        resp = this.handleQueueStatus(req as any)
        break

      case "waitTask":
        resp = await this.handleWaitTask(req as any)
        break

      case "dequeueTask":
        resp = this.handleDequeueTask(req as any)
        break

      case "setCwd":
        resp = await this.handleSetCwd(req as any)
        break

      case "getCwd":
        resp = this.handleGetCwd(req as any)
        break

      case "cancelTask":
        resp = this.handleCancelTask(req as any)
        break

      case "getTaskOutput":
        resp = this.handleGetTaskOutput(req as any)
        break

      case "getTaskStatus":
        resp = this.handleGetTaskStatus(req as any)
        break

      case "cleanupOutputs":
        resp = this.handleCleanupOutputs(req as any)
        break

      default:
        resp = { id: (req as any).id ?? "", ok: false, error: `Unknown action: ${(req as any).action}` }
    }

    this.writeResponse(socket, resp)
  }

  private async handleConnect(req: IPCRequest & { action: "connect" }): Promise<IPCResponse> {
    const { configPath } = req.params

    if (this.stopping) {
      return { id: req.id, ok: false, error: "Daemon is shutting down" }
    }

    // Read config with mtime-based cache. The cache stores both the raw
    // content (for cache hits, to skip the readFileSync) and the parsed
    // object (for the second `JSON.parse` in the hit path, so we go from
    // 2-3 parses per connect to 1 only on the cold path).
    const stat = (await import("fs/promises")).stat
    const statResult = await stat(configPath)
    const cached = this.configCache.get(configPath)
    let configHash: string
    let config: any

    if (cached && cached.mtime === statResult.mtimeMs) {
      // Hot path: zero reads, zero parses.
      configHash = cached.hash
      config = cached.parsed
    } else {
      const configContent = readFileSync(configPath, "utf-8")
      // Parse exactly once, then feed the object to normalizeConfig.
      const parsed = JSON.parse(configContent)
      const normalized = normalizeConfig(parsed)
      configHash = createHash("md5").update(normalized).digest("hex")
      config = parsed
      this.configCache.set(configPath, { hash: configHash, mtime: statResult.mtimeMs, content: configContent, parsed })
    }

    const existing = this.sessionMap.get(configHash)
    if (existing) {
      const session = this.gateway.sessions.getSession(existing.sessionId)
      const connection = this.gateway.sessions.getConnection(existing.sessionId)
      if (session?.status === "connected" && connection?.isConnected()) {
        this.gateway.sessions.acquireActivity(existing.sessionId)?.()
        return { id: req.id, ok: true, data: { sessionId: existing.sessionId, reused: true, configHash } }
      }
      this.sessionMap.delete(configHash)
      if (session) {
        this.gateway.disconnect(existing.sessionId).catch((err) => log("daemon", `disconnect stale session ${existing.sessionId.slice(0, 8)} failed: ${err.message}`))
        void this.cleanupSession(existing.sessionId)
      }
    }

    if (!config.target?.host || !config.target?.username) {
      return { id: req.id, ok: false, error: "Config must have target.host and target.username" }
    }

    try {
      const data = await this.withPendingConnect(configHash, async () => {
        const session = await this.gateway.connectSimple(
          buildLegacyConnectConfig(config, `daemon-${config.target.host}`),
        )
        this.sessionMap.set(configHash, {
          sessionId: session.id,
          configHash,
          targetHash: targetIdentityHash({ host: config.target.host, port: config.target.port ?? 22, username: config.target.username }),
        })
        return { sessionId: session.id, configHash, reused: false }
      })
      return { id: req.id, ok: true, data }
    } catch (err: any) {
      // Clean up any error sessions created during the failed connection
      for (const [sid, entry] of this.sessionMap) {
        const s = this.gateway.sessions.getSession(entry.sessionId)
        if (s && s.status === "error") {
          this.gateway.disconnect(entry.sessionId).catch((e) => log("daemon", `disconnect error session ${entry.sessionId.slice(0, 8)} failed: ${e.message}`))
          void this.cleanupSession(entry.sessionId)
        }
      }
      // Also clean up error sessions not in sessionMap (freshly created ones)
      for (const s of this.gateway.sessions.getSessionsByStatus("error")) {
        this.gateway.disconnect(s.id).catch((e) => log("daemon", `disconnect error session ${s.id.slice(0, 8)} failed: ${e.message}`))
        void this.cleanupSession(s.id)
      }
      return { id: req.id, ok: false, error: err.message }
    }
  }

  /**
   * Resolve the connection for a scheduled task. If the task's pinned session
   * is gone or dead (session dropped, or daemon restarted while the task was
   * queued), rebind to the current healthy session for the same host before
   * the command starts. The task has not executed yet at this point, so
   * rebinding cannot duplicate side effects.
   */
  private beginCoordinatorTask(task: ScheduledTask): void {
    if (!this.coordinatorEnabled) return
    if (task.classification.intent === "inspect" || task.classification.intent === "search") return
    const connection = this.resolveTaskConnection(task)
    if (!connection) return
    const client = connection.getFinalClient()
    const coordinator = new RemoteCoordinatorClient(new SshExecCoordinatorTransport(client))
    if (!this.coordinatorRegisteredClients.has(task.hostId)) {
      this.coordinatorRegisteredClients.add(task.hostId)
      void coordinator.registerClient({ clientId: this.coordinatorClientId, installationId: this.coordinatorInstallationId, operatorLabel: task.agentName ?? task.agentId, sshUser: "unknown", toolVersion: "ssh-tool" }).catch(() => {})
    }
    const scope = new CoordinatorTaskScope(
      coordinator,
      {
        clientId: this.coordinatorClientId,
        workspace: task.effectiveCwd ?? "/",
        kind: task.classification.intent === "build" ? "build" : task.classification.intent === "deploy" || task.classification.intent === "server" ? "service" : "write",
        summary: task.reason ?? task.classification.reason,
        ttlMs: Math.min(Math.max(task.timeoutMs ?? 120_000, 30_000), 24 * 60 * 60 * 1000),
        pid: task.pid ?? undefined,
        source: "ssh-tool",
      },
      false,
    )
    this.coordinatorScopes.set(task.id, scope)
    void scope.begin().catch(() => {})
  }

  private finishCoordinatorTask(task: ScheduledTask): void {
    const scope = this.coordinatorScopes.get(task.id)
    if (!scope) return
    this.coordinatorScopes.delete(task.id)
    const outcome = task.status === "completed" ? "success" : task.status === "cancelled" ? "cancelled" : "failed"
    void scope.finish(outcome).catch(() => {})
  }

  private acquireSessionActivity(sessionId: string): () => void {
    const release = this.gateway.sessions.acquireActivity(sessionId)
    if (!release) throw new Error(`Session ${sessionId} is not connected`)
    return release
  }

  private sessionEntry(sessionId: string): DaemonSession | undefined {
    return Array.from(this.sessionMap.values()).find(entry => entry.sessionId === sessionId)
  }

  private resolveTaskConnection(task: { sessionId: string; hostId: string; connectionKey?: string }) {
    const direct = this.gateway.sessions.getConnection(task.sessionId)
    const pinned = task.connectionKey ? this.sessionMap.get(task.connectionKey) : undefined
    if (direct?.isConnected() && (!task.connectionKey || pinned?.sessionId === task.sessionId)) return direct
    // Older records lack a configuration binding. Only an unambiguous
    // target match can be used for those records.
    const legacyEntries = task.connectionKey ? [] : Array.from(this.sessionMap.values())
      .filter(entry => entry.targetHash === task.hostId || entry.configHash === task.hostId)
    const entry = task.connectionKey ? pinned : legacyEntries.length === 1 ? legacyEntries[0] : undefined
    if (entry) {
      const rebound = this.gateway.sessions.getConnection(entry.sessionId)
      if (rebound && rebound.isConnected()) {
        task.sessionId = entry.sessionId
        return rebound
      }
    }
    return undefined
  }

  /**
   * Deduplicate concurrent connects for the same config hash: the first
   * caller runs the connection, every concurrent caller awaits the same
   * in-flight promise (sharing both its success and its failure).
   */
  private withPendingConnect(
    configHash: string,
    connect: () => Promise<{ sessionId: string; configHash: string; reused: boolean }>,
  ): Promise<{ sessionId: string; configHash: string; reused: boolean }> {
    if (this.stopping) {
      return Promise.reject(new Error("Daemon is shutting down"))
    }
    const inflight = this.pendingConnects.get(configHash)
    if (inflight) return inflight
    const p = connect().finally(() => {
      if (this.pendingConnects.get(configHash) === p) {
        this.pendingConnects.delete(configHash)
      }
    })
    this.pendingConnects.set(configHash, p)
    return p
  }

  private async handleConnectJson(req: IPCRequest & { action: "connectJson" }): Promise<IPCResponse> {
    const { configJson } = req.params

    if (this.stopping) {
      return { id: req.id, ok: false, error: "Daemon is shutting down" }
    }

    const normalized = normalizeConfig(configJson)
    const configHash = createHash("md5").update(normalized).digest("hex")

    const existing = this.sessionMap.get(configHash)
    if (existing) {
      const session = this.gateway.sessions.getSession(existing.sessionId)
      const connection = this.gateway.sessions.getConnection(existing.sessionId)
      if (session?.status === "connected" && connection?.isConnected()) {
        this.gateway.sessions.acquireActivity(existing.sessionId)?.()
        return { id: req.id, ok: true, data: { sessionId: existing.sessionId, reused: true, configHash } }
      }
      this.sessionMap.delete(configHash)
      if (session) {
        this.gateway.disconnect(existing.sessionId).catch((err) => log("daemon", `disconnect stale session ${existing.sessionId.slice(0, 8)} failed: ${err.message}`))
        void this.cleanupSession(existing.sessionId)
      }
    }

    // Parse config and connect
    const config = JSON.parse(configJson)
    if (!config.target?.host || !config.target?.username) {
      return { id: req.id, ok: false, error: "Config must have target.host and target.username" }
    }

    try {
      const data = await this.withPendingConnect(configHash, async () => {
        const session = await this.gateway.connectSimple(
          buildLegacyConnectConfig(config, `daemon-${config.target.host}`),
        )
        this.sessionMap.set(configHash, {
          sessionId: session.id,
          configHash,
          targetHash: targetIdentityHash({ host: config.target.host, port: config.target.port ?? 22, username: config.target.username }),
        })
        return { sessionId: session.id, configHash, reused: false }
      })
      return { id: req.id, ok: true, data }
    } catch (err: any) {
      for (const [sid, entry] of this.sessionMap) {
        const s = this.gateway.sessions.getSession(entry.sessionId)
        if (s && s.status === "error") {
          this.gateway.disconnect(entry.sessionId).catch((e) => log("daemon", `disconnect error session ${entry.sessionId.slice(0, 8)} failed: ${e.message}`))
          void this.cleanupSession(entry.sessionId)
        }
      }
      for (const s of this.gateway.sessions.getSessionsByStatus("error")) {
        this.gateway.disconnect(s.id).catch((e) => log("daemon", `disconnect error session ${s.id.slice(0, 8)} failed: ${e.message}`))
        void this.cleanupSession(s.id)
      }
      return { id: req.id, ok: false, error: err.message }
    }
  }

  private async handleExec(req: IPCRequest & { action: "exec" }): Promise<IPCResponse> {
    const { sessionId, command, timeout } = req.params

    const connection = this.gateway.sessions.getConnection(sessionId)
    if (!connection) {
      return { id: req.id, ok: false, error: `Session ${sessionId} not found` }
    }

    let release: (() => void) | undefined
    try {
      release = this.acquireSessionActivity(sessionId)
      const client = connection.getFinalClient()
      const hostId = this.sessionEntry(sessionId)?.targetHash ?? connection.getHostId()
      this.directTasks ??= new ExecTaskManager({ scheduler: this.scheduler })
      const { promise } = this.directTasks.start(client, command, {
        host: hostId,
        profileKey: hostId,
        sessionId,
        sessionKey: connection.getHostId(),
        timeout: timeout ?? 30000,
        ifBusy: "fail",
      })
      const result = await promise
      return { id: req.id, ok: true, data: result }
    } catch (err: any) {
      if (!connection.isConnected()) await this.cleanupDisconnectedSession(sessionId)
      return { id: req.id, ok: false, error: err.message }
    } finally {
      release?.()
    }
  }

  private async handleSchedule(req: { id: string; params: ScheduleRequest }, submitOnly = false): Promise<IPCResponse> {
    try {
      const entry = this.sessionEntry(req.params.sessionId)
      const prior = !entry && req.params.id ? this.scheduler.getTask(req.params.id) : undefined
      if (!entry && !prior && this.schedulerCreatedByDaemon) {
        return { id: req.id, ok: false, error: `Session ${req.params.sessionId} not found` }
      }
      const hostId = entry?.targetHash ?? prior?.hostId
      const params = hostId ? { ...req.params, host: { ...req.params.host, id: hostId, profileKey: hostId } } : req.params
      const decision = this.scheduler.schedule(params, entry?.configHash ?? prior?.connectionKey)
      if (!submitOnly && decision.action === "run_now" && decision.taskId && !req.params.background) {
        const outcome = await this.waitForScheduleResult(decision.taskId, req.params.timeoutMs ?? 120_000)
        return { id: req.id, ok: true, data: { ...decision, ...outcome, reason: outcome.reason ?? decision.reason } }
      }
      return { id: req.id, ok: true, data: decision }
    } catch (err: any) {
      return { id: req.id, ok: false, error: err.message }
    }
  }

  private async waitForScheduleResult(taskId: string, timeoutMs?: number): Promise<Record<string, unknown>> {
    try {
      const task = await this.scheduler.waitTask(taskId, timeoutMs)
      if (task.status === "running" || task.status === "queued") {
        return {
          ...(task.status === "queued" && { action: "queued" }),
          status: task.status,
          reason: `Command is still ${task.status}; use ssh_exec_status with task_id=${taskId}.`,
          waitTimedOut: true,
        }
      }
      const output = this.scheduler.getTaskOutput(taskId, "tail")
      return {
        status: task.status,
        reason: task.decisionReason,
        persistenceError: task.persistenceError,
        result: {
          ...output,
          code: scheduleResultExitCode(task),
          status: task.status,
          signal: task.signal ?? undefined,
        },
      }
    } catch (err: any) {
      return {
        status: "unknown",
        waitTimedOut: false,
        waitError: err.message,
        reason: `Could not confirm result for task_id=${taskId}: ${err.message}`,
      }
    }
  }

  private handleQueueStatus(req: { id: string; params: { agent?: AgentIdentity; hostId?: string; limit?: number } }): IPCResponse {
    try {
      const status = this.scheduler.queueStatus(req.params.hostId, req.params.limit, req.params.agent?.id)
      return { id: req.id, ok: true, data: status }
    } catch (err: any) {
      return { id: req.id, ok: false, error: err.message }
    }
  }

  private async handleWaitTask(req: { id: string; params: { taskId: string; timeoutMs?: number; scheduleResult?: boolean } }): Promise<IPCResponse> {
    try {
      if (req.params.scheduleResult) {
        const outcome = await this.waitForScheduleResult(req.params.taskId, req.params.timeoutMs)
        return { id: req.id, ok: true, data: outcome }
      }
      const task = await this.scheduler.waitTask(req.params.taskId, req.params.timeoutMs)
      return { id: req.id, ok: true, data: publicTask(task) }
    } catch (err: any) {
      return { id: req.id, ok: false, error: err.message }
    }
  }

  private handleDequeueTask(req: { id: string; params: { taskId: string; agent?: AgentIdentity } }): IPCResponse {
    try {
      this.assertTaskOwner(req.params.taskId, req.params.agent)
      const success = this.scheduler.dequeueTask(req.params.taskId)
      const persistenceError = success ? undefined : this.scheduler.getTask(req.params.taskId)?.persistenceError
      return { id: req.id, ok: true, data: { dequeued: success, persistenceError } }
    } catch (err: any) {
      return { id: req.id, ok: false, error: err.message }
    }
  }

  private async handleSetCwd(req: { id: string; params: { agent: AgentIdentity; host: HostIdentity; cwd: string; sessionId: string } }): Promise<IPCResponse> {
    let release: (() => void) | undefined
    try {
      const connection = this.gateway.sessions.getConnection(req.params.sessionId)
      if (!connection) {
        return { id: req.id, ok: false, error: `Session ${req.params.sessionId} not found` }
      }
      // Half-open sessions can leave client.exec callbacks pending forever.
      // Pre-check like handleTransfer/handleBgExec and clean up so the next
      // connectHostJson recreates the session instead of hanging the request.
      if (!connection.isConnected()) {
        try {
          await this.gateway.disconnect(req.params.sessionId)
          await this.cleanupSession(req.params.sessionId)
        } catch {
          // ignore cleanup errors
        }
        return { id: req.id, ok: false, error: `Session ${req.params.sessionId} is not connected` }
      }
      release = this.acquireSessionActivity(req.params.sessionId)
      const hostId = this.sessionEntry(req.params.sessionId)?.targetHash ?? req.params.host.id
      const previousCwd = this.scheduler.resolveCwd(req.params.agent.id, hostId)
      const cwd = await resolveRemoteCwd(connection.getFinalClient(), req.params.cwd, previousCwd, connection.getHostId())
      this.scheduler.setCwd(req.params.agent.id, hostId, cwd)
      return { id: req.id, ok: true, data: { success: true, cwd, message: "已设置当前 AI 会话在该 host 上的默认 cwd；不会影响其他 AI。" } }
    } catch (err: any) {
      return { id: req.id, ok: false, error: err.message }
    } finally {
      release?.()
    }
  }

  private handleGetCwd(req: { id: string; params: { agent: AgentIdentity; host: HostIdentity } }): IPCResponse {
    try {
      const state = this.scheduler.getCwdState(req.params.agent.id, req.params.host.id)
      return {
        id: req.id,
        ok: true,
        data: {
          hostId: req.params.host.id,
          profileName: req.params.host.displayName,
          targetHost: req.params.host.targetHost,
          targetUser: req.params.host.targetUser,
          virtualCwd: state?.cwd ?? null,
          updatedAt: state?.updatedAt ?? null,
        },
      }
    } catch (err: any) {
      return { id: req.id, ok: false, error: err.message }
    }
  }

  // Unix IPC is private to the same uid. Agent IDs scope cooperative MCP
  // callers; an agent ID supplied over IPC is not OS authentication.
  private assertTaskOwner(taskId: string, agent?: AgentIdentity): void {
    if (agent === undefined) return // Existing same-uid CLI administration.
    if (!agent?.id || this.scheduler.getTask(taskId)?.agentId !== agent.id) {
      throw new Error("Task does not belong to the requesting agent.")
    }
  }

  private handleCancelTask(req: { id: string; params: { taskId: string; agent?: AgentIdentity } }): IPCResponse {
    try {
      this.assertTaskOwner(req.params.taskId, req.params.agent)
      const cancelled = this.scheduler.cancelTask(req.params.taskId)
      const persistenceError = cancelled ? undefined : this.scheduler.getTask(req.params.taskId)?.persistenceError
      return { id: req.id, ok: true, data: { cancelled, persistenceError } }
    } catch (err: any) {
      return { id: req.id, ok: false, error: err.message }
    }
  }

  private getIpcSafeTaskOutput(
    taskId: string,
    mode: string | undefined,
  ): TaskOutputResult & { fullTruncated?: boolean; fullOutputUnavailableOverIpc?: boolean; message?: string } {
    const requestedMode = mode ?? "tail"
    if (requestedMode !== "full") {
      return this.scheduler.getTaskOutput(taskId, requestedMode as "tail" | "full")
    }
    // IPC frames are capped at 16MB (IPCMessageParser). A "full" read of
    // a large output would blow that cap AND allocate several copies of
    // the payload (file Buffer → string → JSON → socket → parse). Probe
    // the real byte counts first and fall back to a bounded tail when the
    // output is too large, pointing the caller at the on-disk paths.
    const preview = this.scheduler.getTaskOutput(taskId, "tail")
    const totalBytes = (preview.stdoutBytes ?? 0) + (preview.stderrBytes ?? 0)
    if (totalBytes <= FULL_IPC_SAFE_LIMIT) {
      return this.scheduler.getTaskOutput(taskId, "full")
    }
    return {
      ...preview,
      truncated: true,
      fullTruncated: true,
      fullOutputUnavailableOverIpc: true,
      message: `Output (${totalBytes} bytes) exceeds the IPC-safe limit (${FULL_IPC_SAFE_LIMIT} bytes). Use the on-disk stdoutPath/stderrPath files to read the full output.`,
    }
  }

  private handleGetTaskOutput(req: { id: string; params: { taskId: string; mode?: string } }): IPCResponse {
    try {
      const result = this.getIpcSafeTaskOutput(req.params.taskId, req.params.mode)
      return { id: req.id, ok: true, data: result }
    } catch (err: any) {
      return { id: req.id, ok: false, error: err.message }
    }
  }

  private handleGetTaskStatus(req: { id: string; params: { taskId: string } }): IPCResponse {
    try {
      const task = this.scheduler.getTask(req.params.taskId)
      if (!task) return { id: req.id, ok: false, error: `Task ${req.params.taskId} not found` }
      return { id: req.id, ok: true, data: publicTask(task) }
    } catch (err: any) {
      return { id: req.id, ok: false, error: err.message }
    }
  }

  private handleCleanupOutputs(req: { id: string; params: Record<string, never> }): IPCResponse {
    try {
      const result = this.scheduler.cleanupOutputs()
      return { id: req.id, ok: true, data: result }
    } catch (err: any) {
      return { id: req.id, ok: false, error: err.message }
    }
  }

  private async handleDisconnect(req: IPCRequest & { action: "disconnect" }): Promise<IPCResponse> {
    const { sessionId } = req.params
    try {
      await this.gateway.disconnect(sessionId)
      for (const [hash, entry] of this.sessionMap) {
        if (entry.sessionId === sessionId) {
          this.sessionMap.delete(hash)
          break
        }
      }
      return { id: req.id, ok: true, data: { disconnected: sessionId } }
    } catch (err: any) {
      return { id: req.id, ok: false, error: err.message }
    }
  }

  private async handleTransfer(req: IPCRequest & { action: "transfer" }): Promise<IPCResponse> {
    const { sessionId, action, localPath, remotePath, options } = req.params
    const connection = this.gateway.sessions.getConnection(sessionId)
    if (!connection) {
      return { id: req.id, ok: false, error: `Session ${sessionId} not found` }
    }
    // Guard against half-open sessions the same way handleExec does: if the
    // SSHConnection already knows it's disconnected, don't even try the
    // transfer — just clean up so the next connectHostJson recreates the
    // session.
    if (!connection.isConnected()) {
      try {
        await this.gateway.disconnect(sessionId)
        await this.cleanupSession(sessionId)
      } catch {
        // ignore cleanup errors
      }
      return { id: req.id, ok: false, error: `Session ${sessionId} is not connected` }
    }
    let release: (() => void) | undefined
    try {
      release = this.acquireSessionActivity(sessionId)
      const client = connection.getFinalClient()
      const transferOptions = { ...(options ?? {}), sessionKey: options?.sessionKey ?? connection.getHostId() }
      let result
      switch (action) {
        case "upload":
          result = await upload(client, localPath, remotePath, transferOptions)
          break
        case "download":
          result = await download(client, remotePath, localPath, transferOptions)
          break
        default:
          return { id: req.id, ok: false, error: `Unknown transfer action: ${action}` }
      }
      return { id: req.id, ok: true, data: result }
    } catch (err: any) {
      if (!connection.isConnected()) await this.cleanupDisconnectedSession(sessionId)
      return { id: req.id, ok: false, error: err.message }
    } finally {
      release?.()
    }
  }

  private async handleBgExec(req: IPCRequest & { action: "bgExec" }): Promise<IPCResponse> {
    const { sessionId, subcommand, command, taskId } = req.params
    try {
      switch (subcommand) {
        case "start": {
          if (!command) return { id: req.id, ok: false, error: "command is required" }
          // 预检 session 是否还连着。死 session 上启动的 background task 会在
          // scheduler 的 startBackground runner 里 client.exec 失败，但回调可能
          // 不触发导致 task 卡 5 分钟才超时。这里提前拦截并清理，让 CLI 端
          // 触发重连。
          const bgConn = this.gateway.sessions.getConnection(sessionId)
          if (!bgConn || !bgConn.isConnected()) {
            try {
              await this.gateway.disconnect(sessionId)
              await this.cleanupSession(sessionId)
            } catch {
              // ignore cleanup errors
            }
            return { id: req.id, ok: false, error: `Session ${sessionId} is not connected` }
          }
          // Use scheduler's background task mechanism. The host id must be the
          // target identity hash (not the config hash / sessionId prefix) so
          // that queueStatus filtering and task rebinding share one namespace
          // with MCP/CLI scheduled tasks.
          const entry = this.sessionEntry(sessionId)
          const hId = entry?.targetHash ?? entry?.configHash ?? sessionId.slice(0, 16)
          const decision = this.scheduler.schedule({
            agent: { id: "daemon-bgexec", clientType: "cli" },
            host: { id: hId, profileKey: hId, targetHost: "unknown", targetUser: "unknown", displayName: "bgexec" },
            sessionId,
            command,
            background: true,
            scheduler: "auto",
          }, entry?.configHash)
          return { id: req.id, ok: true, data: { taskId: decision.taskId, status: decision.action, command } }
        }
        case "status": {
          if (!taskId) return { id: req.id, ok: false, error: "taskId is required" }
          const task = this.scheduler.getTask(taskId)
          if (!task) return { id: req.id, ok: false, error: `Task ${taskId} not found` }
          return { id: req.id, ok: true, data: publicTask(task) }
        }
        case "output": {
          if (!taskId) return { id: req.id, ok: false, error: "taskId is required" }
          const output = this.getIpcSafeTaskOutput(taskId, "full")
          return { id: req.id, ok: true, data: output }
        }
        case "cancel": {
          if (!taskId) return { id: req.id, ok: false, error: "taskId is required" }
          const result = this.scheduler.cancelTask(taskId)
          return { id: req.id, ok: true, data: result }
        }
        case "list": {
          const listEntry = Array.from(this.sessionMap.values()).find(e => e.sessionId === sessionId)
          const listHostId = listEntry?.targetHash ?? listEntry?.configHash ?? sessionId.slice(0, 16)
          const statusResp = this.scheduler.queueStatus(listHostId)
          const tasks = [
            ...(statusResp.running || []).filter(t => t.status),
            ...(statusResp.queued || []).filter(t => t.status),
            ...(statusResp.recent || []).filter(t => t.status),
          ]
          return { id: req.id, ok: true, data: tasks }
        }
        default:
          return { id: req.id, ok: false, error: `Unknown bgExec subcommand: ${subcommand}` }
      }
    } catch (err: any) {
      return { id: req.id, ok: false, error: err.message }
    }
  }

  private async handlePortForward(req: IPCRequest & { action: "portForward" }): Promise<IPCResponse> {
    const { sessionId, subcommand, type, bindAddr, bindPort, dstAddr, dstPort, forwardId } = req.params
    const connection = this.gateway.sessions.getConnection(sessionId)
    if (!connection) {
      return { id: req.id, ok: false, error: `Session ${sessionId} not found` }
    }
    // 预检 session 是否还连着，避免在死 client 上 localForward 静默"成功"
    // （server.listen 是本地操作，必然成功，但每个进来的连接都会失败）。
    if (!connection.isConnected()) {
      try {
        await this.gateway.disconnect(sessionId)
        await this.cleanupSession(sessionId)
      } catch {
        // ignore cleanup errors
      }
      return { id: req.id, ok: false, error: `Session ${sessionId} is not connected` }
    }
    let release: (() => void) | undefined
    try {
      release = this.acquireSessionActivity(sessionId)
      const client = connection.getFinalClient()
      let manager = this.forwardManagers.get(sessionId)
      if (!manager) {
        manager = new PortForwardManager(client, () => this.gateway.sessions.acquireActivity(sessionId))
        this.forwardManagers.set(sessionId, manager)
      }
      switch (subcommand) {
        case "start": {
          if (!bindAddr || !bindPort || !dstAddr || !dstPort) {
            return { id: req.id, ok: false, error: "bindAddr, bindPort, dstAddr, dstPort are required" }
          }
          if (type === "local") {
            const forward = await manager.localForward(bindAddr, bindPort, dstAddr, dstPort)
            return { id: req.id, ok: true, data: forward }
          } else if (type === "remote") {
            const forward = await manager.remoteForward(bindAddr, bindPort, dstAddr, dstPort)
            return { id: req.id, ok: true, data: forward }
          }
          return { id: req.id, ok: false, error: `Unknown forward type: ${type}` }
        }
        case "stop": {
          if (!forwardId) return { id: req.id, ok: false, error: "forwardId is required" }
          const stopped = await manager.stop(forwardId)
          return { id: req.id, ok: true, data: { stopped } }
        }
        case "list": {
          const forwards = manager.list()
          return { id: req.id, ok: true, data: forwards }
        }
        default:
          return { id: req.id, ok: false, error: `Unknown portForward subcommand: ${subcommand}` }
      }
    } catch (err: any) {
      // 连接类错误时清理死 session（含 forwardManager.stopAll 释放本地端口），
      // 让下一次 connectHostJson 重建 session 而不是复用僵尸。
      if (!connection.isConnected()) await this.cleanupDisconnectedSession(sessionId)
      return { id: req.id, ok: false, error: err.message }
    } finally {
      release?.()
    }
  }

  private sweepIdle(): void {
    const now = Date.now()
    for (const session of this.gateway.listSessions()) {
      if (this.gateway.sessions.claimIdle(session.id, now, this.idleTimeoutMs)) {
        console.log(`[daemon] idle timeout: disconnecting ${session.name} (${session.id})`)
        this.gateway.disconnect(session.id).catch((err) => log("daemon", `idle disconnect ${session.id.slice(0, 8)} failed: ${err.message}`))
        this.cleanupSession(session.id)
      }
    }
  }

  private async cleanupDisconnectedSession(sessionId: string): Promise<void> {
    try { await this.gateway.disconnect(sessionId) } catch { /* already disconnected */ }
    await this.cleanupSession(sessionId)
  }

  /**
   * Remove per-session bookkeeping (sessionMap entry + forwardManager). Called
   * on every path that disconnects a session so the maps don't grow unbounded
   * over the daemon's lifetime.
   */
  private async cleanupSession(sessionId: string): Promise<void> {
    // 必须先停 forwardManager 持有的本地 net.Server，否则端口会被孤儿
    // server 占住，重建同端口的 forward 会失败，用户只能重启 daemon 才能恢复。
    const manager = this.forwardManagers.get(sessionId)
    if (manager) {
      try {
        await manager.stopAll()
      } catch (err: any) {
        log("daemon", `stopAll forwards for session ${sessionId.slice(0, 8)} failed: ${err.message}`)
      }
      this.forwardManagers.delete(sessionId)
    }
    for (const [hash, entry] of this.sessionMap) {
      if (entry.sessionId === sessionId) {
        this.sessionMap.delete(hash)
      }
    }
  }

  private getOwnershipPaths(): DaemonOwnershipPaths {
    const defaultPipe = resolve(getPipePath())
    const actualPipe = resolve(this.pipePath)
    if (this.explicitPipePath && actualPipe !== defaultPipe) {
      // Explicit --pipe gets isolated sibling ownership files so tests and
      // independent custom sockets never contend with the default daemon or
      // with legacy ~/.ssh-exec-daemon.* paths.
      if (process.platform === "win32") {
        const suffix = createHash("sha1").update(actualPipe).digest("hex").slice(0, 12)
        const dir = dirname(getPidPath())
        const pidPath = join(dir, `daemon-${suffix}.pid`)
        return { pidPath, lockPath: `${pidPath}.lock`, legacyPidPaths: [], legacySocketPaths: [], isolated: true }
      }
      return {
        pidPath: `${actualPipe}.pid`,
        lockPath: `${actualPipe}.lock`,
        legacyPidPaths: [],
        legacySocketPaths: [],
        isolated: true,
      }
    }
    return {
      pidPath: getPidPath(),
      lockPath: `${getPidPath()}.lock`,
      legacyPidPaths: [getLegacyDaemonPidPath()],
      legacySocketPaths: [getLegacyDaemonSocketPath()],
      isolated: false,
    }
  }

  private ensureSocketParent(): void {
    const paths = this.getOwnershipPaths()
    const dirs = new Set<string>()
    if (process.platform !== "win32") dirs.add(dirname(resolve(this.pipePath)))
    else dirs.add(dirname(resolve(paths.pidPath)))
    dirs.add(dirname(resolve(paths.pidPath)))
    dirs.add(dirname(resolve(paths.lockPath)))
    for (const dir of dirs) {
      const existed = existsSync(dir)
      if (!existed) {
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        try { chmodSync(dir, 0o700) } catch { /* best-effort */ }
      }
    }
  }

  private readLivePidFile(pidPath: string): string | null {
    try {
      if (!existsSync(pidPath)) return null
      const raw = readFileSync(pidPath, "utf-8").trim()
      const pid = parseInt(raw, 10)
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && isPidAlive(pid)) {
        return `PID ${pid} (${pidPath})`
      }
    } catch {
      // ignore unreadable/stale pid file
    }
    return null
  }

  private async findLiveLegacyDaemon(pidPaths: string[], socketPaths: string[]): Promise<string | null> {
    for (const pidPath of pidPaths) {
      const live = this.readLivePidFile(pidPath)
      if (live) return live
    }
    for (const socketPath of socketPaths) {
      if (!existsSync(socketPath)) continue
      const probe = await probeDaemonIpc(socketPath, 300)
      if (probe !== "stale") return `IPC socket ${socketPath}`
    }
    return null
  }

  private async reclaimStaleLock(lockPath: string, expected: Record<string, any> | null): Promise<void> {
    const reclaimPath = `${lockPath}.reclaim`
    const gotReclaim = createLockAtomically(reclaimPath, {
      pid: process.pid,
      instanceId: this.instanceId,
      targetInstanceId: expected?.instanceId ?? null,
      startedAt: Date.now(),
    })
    if (!gotReclaim) {
      const rec = readLockRecord(reclaimPath)
      const recPid = typeof rec?.pid === "number" ? rec.pid : NaN
      if (Number.isInteger(recPid) && recPid > 0 && !isPidAlive(recPid)) {
        try { unlinkSync(reclaimPath) } catch {}
      }
      await delay(15)
      return
    }
    try {
      const again = readLockRecord(lockPath)
      const sameOwner =
        (again?.instanceId ?? null) === (expected?.instanceId ?? null) &&
        (again?.pid ?? null) === (expected?.pid ?? null)
      if (sameOwner) {
        try { unlinkSync(lockPath) } catch {}
      }
    } finally {
      const rec = readLockRecord(reclaimPath)
      if (rec?.instanceId === this.instanceId) {
        try { unlinkSync(reclaimPath) } catch {}
      }
    }
  }

  private async acquireOwnership(): Promise<void> {
    const paths = this.getOwnershipPaths()
    if (!paths.isolated) {
      const legacyLive = await this.findLiveLegacyDaemon(paths.legacyPidPaths, paths.legacySocketPaths)
      if (legacyLive) {
        throw new Error(`Daemon already running (${legacyLive}). Use the existing daemon instead of starting a new one.`)
      }
    }
    const existingPidFile = this.readLivePidFile(paths.pidPath)
    if (existingPidFile) {
      throw new Error(`Daemon already running (${existingPidFile}). Use the existing daemon instead of starting a new one.`)
    }

    await this.acquireLockFile(paths.lockPath, async existing => {
      // Before replacing an endpoint lock, preserve a live/uncertain socket
      // or legacy owner. Data locks are tied to PID liveness: a different
      // instance may have since taken over the previous owner's endpoint.
      const socketToProbe = typeof existing?.socketPath === "string" && existing.socketPath
        ? existing.socketPath
        : this.pipePath
      const probe = await probeDaemonIpc(socketToProbe, 400)
      if (probe !== "stale") {
        throw new Error("Daemon already running. Use the existing daemon instead of starting a new one.")
      }
      const livePid = this.readLivePidFile(paths.pidPath) ||
        (!paths.isolated ? this.readLivePidFile(getLegacyDaemonPidPath()) : null)
      if (livePid) {
        throw new Error(`Daemon already running (${livePid}). Use the existing daemon instead of starting a new one.`)
      }
    })
    this.ownership = paths
  }

  private async acquireLockFile(
    lockPath: string,
    checkEndpoint?: (existing: Record<string, any> | null) => Promise<void>,
  ): Promise<void> {
    const deadline = Date.now() + DAEMON_OWNERSHIP_WAIT_MS
    while (Date.now() < deadline) {
      const record = {
        pid: process.pid,
        instanceId: this.instanceId,
        socketPath: this.pipePath,
        startedAt: Date.now(),
      }
      if (createLockAtomically(lockPath, record)) return
      const existing = readLockRecord(lockPath)
      const pid = existing?.pid
      if (!Number.isInteger(pid) || pid <= 0) {
        // The exclusive-create fallback may still be writing its record.
        await delay(15)
        continue
      }
      if (isPidAlive(pid)) {
        const resource = checkEndpoint ? "IPC endpoint" : "scheduler data directory"
        throw new Error(`Daemon already running (${resource} is owned).`)
      }
      await checkEndpoint?.(existing)
      await this.reclaimStaleLock(lockPath, existing)
    }
    throw new Error("Timed out waiting for daemon startup ownership lock")
  }

  private writePid(): void {
    const own = this.ownership
    if (!own) throw new Error("Cannot write PID before acquiring daemon ownership")
    const tmpPath = `${own.pidPath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`
    try {
      writeFileSync(tmpPath, String(process.pid), { mode: 0o600 })
      renameSync(tmpPath, own.pidPath)
      this.pidWritten = true
    } catch (err) {
      try { unlinkSync(tmpPath) } catch {}
      throw err
    }
  }

  private cleanupOwnership(): void {
    const own = this.ownership
    if (!own) return
    if (this.pidWritten) {
      try {
        if (parseInt(readFileSync(own.pidPath, "utf-8").trim(), 10) === process.pid) {
          unlinkSync(own.pidPath)
        }
      } catch { /* best-effort */ }
    }
    for (const lockPath of [this.dataLockPath, own.lockPath]) {
      if (lockPath && readLockRecord(lockPath)?.instanceId === this.instanceId) {
        try { unlinkSync(lockPath) } catch {}
      }
    }
    this.dataLockPath = null
    this.ownership = null
    this.pidWritten = false
  }

  private async cleanupFailedStart(): Promise<void> {
    if (this.idleSweeper) {
      clearInterval(this.idleSweeper)
      this.idleSweeper = null
    }
    process.off("SIGTERM", this.signalShutdownHandler)
    process.off("SIGINT", this.signalShutdownHandler)
    if (process.platform === "win32") process.off("SIGHUP", this.signalShutdownHandler)
    if (this.server) {
      try {
        await new Promise<void>((resolveClose) => this.server!.close(() => resolveClose()))
      } catch { /* ignore */ }
      this.server = null
    }
    if (this.schedulerCreatedByDaemon && this.schedulerInstance) {
      try { this.schedulerInstance.dispose() } catch { /* best-effort */ }
      this.schedulerInstance = undefined
      this.schedulerCreatedByDaemon = false
    }
    this.cleanupOwnership()
  }

  private restartReplacement(): void {
    const env = {
      ...process.env,
      SSH_TOOL_DAEMON_RESTART_COUNT: String(Number(process.env.SSH_TOOL_DAEMON_RESTART_COUNT ?? "0") + 1),
    }
    const restartCount = Number(env.SSH_TOOL_DAEMON_RESTART_COUNT)
    if (restartCount > 3) {
      log("daemon", "Not restarting daemon after fatal error: restart limit reached")
      return
    }

    const child = spawn(process.execPath, replacementDaemonArgs(process.argv.slice(1)), {
      detached: true,
      stdio: "ignore",
      env,
    })
    child.unref()
    // P2-7: without an 'error' handler, a failed spawn (e.g. ENOENT on
    // process.execPath) would emit an unhandled 'error' event and Node
    // would crash the daemon — exactly the failure mode the restart
    // is supposed to recover from.
    child.once("error", (err) => {
      log("daemon", `Replacement daemon spawn failed: ${err.message}`)
    })
    log("daemon", `Spawned replacement daemon pid=${child.pid ?? "unknown"}`)
  }
}

// --- Main ---

import { checkDeps } from "./check-deps.js"

function replacementDaemonArgs(args: string[]): string[] {
  const filtered: string[] = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--test-fatal-after-start") {
      i++
      continue
    }
    filtered.push(args[i])
  }
  return filtered
}

async function main() {
  checkDeps()
  const args = process.argv.slice(2)

  if (args.includes("--help") || args.includes("-h")) {
    console.log(`SSH Daemon - persistent SSH connection manager

Usage:
  node daemon.js [options]

Options:
  --debug                   Enable debug logging (logs to <skill>/logs/debug-daemon-<time>.log)
  --idle-timeout <seconds>  Idle timeout in seconds (default: 600)
  --pipe <path>             IPC pipe/socket path (default: auto)
  SSH_TOOL_ENABLE_COORDINATOR=1  Opt in to remote coordination (default: disabled)
  --help, -h                Show this help
`)
    process.exit(0)
  }

  if (args.includes("--debug")) {
    let label = "daemon"
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "--label" && i + 1 < args.length) {
        label = `daemon-${args[++i]}`
        break
      }
    }
    enableDebug({ label })
  }

  let idleTimeout = 10 * 60 * 1000
  let pipePath: string | undefined
  let testFatalAfterStartMs: number | undefined

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--idle-timeout" && i + 1 < args.length) {
      idleTimeout = parseInt(args[++i]) * 1000
    } else if (args[i] === "--pipe" && i + 1 < args.length) {
      pipePath = args[++i]
    } else if (args[i] === "--test-fatal-after-start" && i + 1 < args.length) {
      testFatalAfterStartMs = parseInt(args[++i], 10)
    }
  }

  const daemon = new SSHDaemon({ pipePath, idleTimeoutMs: idleTimeout })
  let handlingFatal = false
  const handleFatal = (err: Error) => {
    if (handlingFatal) {
      console.error(`[daemon] fatal during fatal handling: ${err.message}`)
      process.exit(1)
    }
    handlingFatal = true
    daemon.handleFatal(err, { restart: true, exit: true }).catch((fatalErr) => {
      console.error(`[daemon] fatal handler failed: ${fatalErr.message}`)
      process.exit(1)
    })
  }
  process.on("uncaughtException", handleFatal)
  process.on("unhandledRejection", (err) => {
    handleFatal(err instanceof Error ? err : new Error(String(err)))
  })

  await daemon.start()
  if (testFatalAfterStartMs !== undefined) {
    if (process.env.SSH_TOOL_ENABLE_TEST_HOOKS !== "1") {
      throw new Error("--test-fatal-after-start requires SSH_TOOL_ENABLE_TEST_HOOKS=1")
    }
    setTimeout(() => {
      handleFatal(new Error("test fatal"))
    }, testFatalAfterStartMs)
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch((err) => {
    console.error(`[daemon] fatal: ${err.message}`)
    process.exit(1)
  })
}
