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
import { readFileSync, writeFileSync, unlinkSync, existsSync, mkdirSync, chmodSync, lstatSync, realpathSync, linkSync, renameSync, openSync, writeSync, fsyncSync, closeSync } from "fs"
import { createHash, randomUUID } from "crypto"
import { spawn } from "child_process"
import { pathToFileURL } from "url"
import { dirname, resolve, join } from "path"
import { SSHGateway } from "./gateway.js"
import { resolveRemoteCwd } from "./remote-shell.js"
import { ExecTaskManager } from "./exec-task-manager.js"
import { targetIdentityHash } from "./scheduler/connection-contract.js"
import { upload, download } from "./file-transfer.js"
import { TransferDeadline } from "./transfer-publication.js"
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
import {
  getLegacyExecTasksDir,
  getSchedulerDir,
  getSchedulerTasksDir,
  getSchedulerOutputsDir,
  getLegacyDaemonPidPath,
  getLegacyDaemonSocketPath,
} from "./paths.js"
import { DaemonCoordination } from "./daemon/coordination.js"
import { createDaemonTaskRunner } from "./daemon/ssh-execution.js"
import { DaemonConnectionRegistry, type DaemonSession } from "./daemon/connection-registry.js"
import { DaemonIpcRouter, DEFAULT_DAEMON_RESOURCE_LIMITS } from "./daemon/ipc-router.js"
export { execScheduledStream, execScheduledStreamHandle } from "./daemon/ssh-execution.js"
export type { ScheduledStreamHandle } from "./daemon/ssh-execution.js"
import { buildInfo } from "./build-info.js"

/**
 * Safest "full" output size to ship over IPC. IPCMessageParser rejects frames
 * over 16MB; JSON serialization adds ~1.5-2x, so staying well under the frame
 * cap avoids both transfer failures and multi-copy memory spikes on the daemon.
 */
const FULL_IPC_SAFE_LIMIT = 8 * 1024 * 1024
const DAEMON_OWNERSHIP_WAIT_MS = 5000
type DaemonResourceLimits = import("./daemon/ipc-router.js").DaemonResourceLimits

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

interface DaemonOwnershipPaths {
  pidPath: string
  lockPath: string
  legacyPidPaths: string[]
  legacySocketPaths: string[]
  isolated: boolean
}

export class SSHDaemon {
  private gateway: SSHGateway
  private server: Server | null = null
  private pipePath: string
  private idleTimeoutMs: number
  private idleSweeper: ReturnType<typeof setInterval> | null = null
  private sockets = new Set<Socket>()
  private sessionMap = new Map<string, DaemonSession>() // configHash -> session
  private readonly connections: DaemonConnectionRegistry
  private readonly ipcRouter: DaemonIpcRouter
  private startedAt = Date.now()
  private forwardManagers = new Map<string, PortForwardManager>()
  private directTasks?: ExecTaskManager
  private coordinatorClientId = randomUUID()
  private coordinatorInstallationId = randomUUID()
  private coordinationInstance: DaemonCoordination | undefined
  private readonly coordinatorEnabled: boolean
  private schedulerInstance: SchedulerService | undefined
  private schedulerCreatedByDaemon = false
  private readonly explicitPipePath: string | undefined
  private readonly instanceId = randomUUID()
  private ownership: DaemonOwnershipPaths | null = null
  private dataLockPath: string | null = null
  private pidWritten = false
  private stopping = false
  private stopPromise: Promise<void> | null = null
  private resourceLimits: DaemonResourceLimits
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
    this.connections = new DaemonConnectionRegistry({
      gateway: this.gateway,
      sessionMap: this.sessionMap,
      cleanupSession: (sessionId) => this.cleanupSession(sessionId),
      onConnectionReady: (configHash) => {
        try {
          this.scheduler.notifyConnectionReady(configHash)
        } catch (err) {
          log("daemon", `scheduler wake failed: ${(err as Error).message}`)
        }
      },
      isStopping: () => this.stopping,
    })
    this.ipcRouter = new DaemonIpcRouter({
      handleConnect: (req) => this.handleConnect(req),
      handleConnectJson: (req) => this.handleConnectJson(req),
      handleExec: (req) => this.handleExec(req),
      handleDisconnect: (req) => this.handleDisconnect(req),
      handleTransfer: (req) => this.handleTransfer(req),
      handleBgExec: (req) => this.handleBgExec(req),
      handlePortForward: (req) => this.handlePortForward(req),
      handleSchedule: (req, submitOnly) => this.handleSchedule(req, submitOnly),
      handleQueueStatus: (req) => this.handleQueueStatus(req),
      handleWaitTask: (req) => this.handleWaitTask(req),
      handleDequeueTask: (req) => this.handleDequeueTask(req),
      handleSetCwd: (req) => this.handleSetCwd(req),
      handleGetCwd: (req) => this.handleGetCwd(req),
      handleCancelTask: (req) => this.handleCancelTask(req),
      handleGetTaskOutput: (req) => this.handleGetTaskOutput(req),
      handleGetTaskStatus: (req) => this.handleGetTaskStatus(req),
      handleCleanupOutputs: (req) => this.handleCleanupOutputs(req),
      handlePing: (req) => this.handlePing(req),
      handleList: (req) => this.handleList(req),
      handleShutdown: (socket, req) => this.handleShutdown(socket, req),
    }, this.resourceLimits)
  }

  private ensureScheduler(): SchedulerService {
    if (this.schedulerInstance) return this.schedulerInstance
    this.schedulerCreatedByDaemon = true
    const coordination = this.ensureCoordination()
    this.schedulerInstance = new SchedulerService({
      executionGate: this.coordinatorEnabled ? coordination : undefined,
      isConnectionReady: (task) => this.isTaskConnectionReady(task),
      // Only rebuildable metadata may use the batch; admission, dispatch,
      // and terminal task records are written through synchronously.
      persistence: new BatchedPersistenceStore(new PersistenceStore()),
      runner: createDaemonTaskRunner({
        resolveConnection: (task) => this.resolveTaskConnection(task),
        acquireSessionActivity: (sessionId) => this.acquireSessionActivity(sessionId),
        getConnection: (sessionId) => this.gateway.sessions.getConnection(sessionId),
      }),
    })
    return this.schedulerInstance
  }

  private ensureCoordination(): DaemonCoordination {
    if (!this.coordinationInstance) {
      this.coordinationInstance = new DaemonCoordination({
        enabled: this.coordinatorEnabled,
        resolveConnection: (task) => this.resolveTaskConnection(task),
        identity: {
          clientId: this.coordinatorClientId,
          installationId: this.coordinatorInstallationId,
          operatorLabel: "ssh-tool",
          sshUser: "unknown",
          toolVersion: buildInfo.version || "ssh-tool",
        },
      })
    }
    return this.coordinationInstance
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

      this.server = createServer((socket) => this.ipcRouter.handleConnection(socket))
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
    if (this.stopPromise) return this.stopPromise
    this.stopping = true
    this.stopPromise = this.performStop()
    return this.stopPromise
  }

  private async performStop(): Promise<void> {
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
    await this.connections.settlePendingConnects()
    // scheduler.dispose() stops any running background-task streams and
    // clears associated timers, so we don't need a separate handle map here.
    try {
      this.schedulerInstance?.dispose?.()
    } catch {
      // best-effort shutdown
    }
    try {
      await this.coordinationInstance?.dispose()
    } catch {
      // coordination cleanup is best-effort during shutdown
    }
    try {
      await this.gateway.disconnectAll()
    } catch (err) {
      logError("daemon", "Could not disconnect every SSH session during shutdown", err instanceof Error ? err : new Error(String(err)))
    }
    this.forwardManagers.clear()
    this.ipcRouter.closeAllSockets()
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

  private handlePing(req: IPCRequest & { action: "ping" }): IPCResponse {
    return {
      id: req.id,
      ok: true,
      data: {
        uptime: Math.floor((Date.now() - this.startedAt) / 1000),
        sessionCount: this.gateway.listSessions().length,
        build: buildInfo,
        instanceId: this.instanceId,
      },
    }
  }

  private handleList(req: IPCRequest & { action: "list" }): IPCResponse {
    return {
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
  }

  private async handleShutdown(socket: Socket, req: IPCRequest & { action: "shutdown" }): Promise<void> {
    const expectedInstanceId = req.params?.expectedInstanceId
    if (typeof expectedInstanceId === "string" && expectedInstanceId.length > 0 && expectedInstanceId !== this.instanceId) {
      await this.ipcRouter.writeResponseAndFlush(socket, {
        id: req.id,
        ok: false,
        error: `DAEMON_INSTANCE_MISMATCH: shutdown was bound to ${expectedInstanceId}, but this daemon is ${this.instanceId}`,
      })
      return
    }
    await this.ipcRouter.writeResponseAndFlush(socket, {
      id: req.id,
      ok: true,
      data: {
        accepted: true,
        instanceId: this.instanceId,
        message: "shutdown accepted",
      },
    })
    await this.shutdown()
  }

  private async handleConnect(req: IPCRequest & { action: "connect" }): Promise<IPCResponse> {
    try {
      const scheduler = this.scheduler
      const data = await this.connections.connectFromConfigFile(req.params.configPath)
      void scheduler
      return { id: req.id, ok: true, data }
    } catch (err: any) {
      return { id: req.id, ok: false, error: err?.message ?? String(err) }
    }
  }

  private async handleConnectJson(req: IPCRequest & { action: "connectJson" }): Promise<IPCResponse> {
    try {
      const scheduler = this.scheduler
      const data = await this.connections.connectFromConfigJson(req.params.configJson)
      void scheduler
      return { id: req.id, ok: true, data }
    } catch (err: any) {
      return { id: req.id, ok: false, error: err?.message ?? String(err) }
    }
  }

  private resolveTaskConnection(task: { sessionId: string; hostId: string; connectionKey?: string }) {
    return this.connections.resolveTaskConnection(task)
  }

  private isTaskConnectionReady(task: ScheduledTask): boolean {
    return this.connections.isTaskConnectionReady(task)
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
        hostname: this.sessionEntry(sessionId)?.hostname ?? connection.getHostId?.(),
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

  private async handleSchedule(req: IPCRequest & { action: "schedule" | "submitSchedule" }, submitOnly = false): Promise<IPCResponse> {
    try {
      const entry = this.sessionEntry(req.params.sessionId)
      const prior = !entry && req.params.id ? this.scheduler.getTask(req.params.id) : undefined
      if (!entry && !prior && this.schedulerCreatedByDaemon) {
        return { id: req.id, ok: false, error: `Session ${req.params.sessionId} not found` }
      }
      const hostId = entry?.targetHash ?? prior?.hostId
      const boundHostname = entry?.hostname ?? (entry ? req.params.host.targetHost : undefined)
      const params = (hostId || boundHostname)
        ? {
          ...req.params,
          host: {
            ...req.params.host,
            ...(hostId ? { id: hostId, profileKey: hostId } : {}),
            ...(boundHostname ? { targetHost: boundHostname } : {}),
          },
        }
        : req.params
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
          ...(task.coordination ? {
            coordination: task.coordination,
            preExecution: { state: "pending", coordination: task.coordination },
          } : {}),
        }
      }
      const output = this.scheduler.getTaskOutput(taskId, "tail")
      const coordination = task.coordination
      if (coordination?.state === "needs_confirmation") {
        const reason = coordination.summary ?? task.decisionReason ?? "Coordination conflict requires confirmation."
        return {
          action: "needs_confirmation",
          status: task.status,
          reason,
          recommendedNextStep: "Review the conflict summary with the user, then retry with force=true. The command was not executed.",
          coordination,
          conflicts: coordination.conflicts ?? [],
          preExecution: { state: "needs_confirmation", coordination, summary: reason },
          result: {
            ...output,
            code: scheduleResultExitCode(task),
            status: task.status,
            signal: task.signal ?? undefined,
            coordination,
          },
        }
      }
      const preExecution = coordination
        ? {
          state: coordination.coordinationUnavailable ? "degraded" as const : "allowed" as const,
          coordination,
          ...(coordination.warning ? { summary: coordination.warning } : {}),
        }
        : undefined
      return {
        status: task.status,
        reason: task.decisionReason,
        persistenceError: task.persistenceError,
        ...(coordination ? { coordination, preExecution } : {}),
        result: {
          ...output,
          code: scheduleResultExitCode(task),
          status: task.status,
          signal: task.signal ?? undefined,
          ...(coordination ? { coordination } : {}),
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

  private handleQueueStatus(req: IPCRequest & { action: "queueStatus" }): IPCResponse {
    try {
      const status = this.scheduler.queueStatus(req.params.hostId, req.params.limit, req.params.agent?.id, req.params.hostname)
      return { id: req.id, ok: true, data: status }
    } catch (err: any) {
      return { id: req.id, ok: false, error: err.message }
    }
  }

  private async handleWaitTask(req: IPCRequest & { action: "waitTask" }): Promise<IPCResponse> {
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

  private handleDequeueTask(req: IPCRequest & { action: "dequeueTask" }): IPCResponse {
    try {
      this.assertTaskOwner(req.params.taskId, req.params.agent)
      const success = this.scheduler.dequeueTask(req.params.taskId)
      const persistenceError = success ? undefined : this.scheduler.getTask(req.params.taskId)?.persistenceError
      return { id: req.id, ok: true, data: { dequeued: success, persistenceError } }
    } catch (err: any) {
      return { id: req.id, ok: false, error: err.message }
    }
  }

  private async handleSetCwd(req: IPCRequest & { action: "setCwd" }): Promise<IPCResponse> {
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

  private handleGetCwd(req: IPCRequest & { action: "getCwd" }): IPCResponse {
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
  private assertTaskOwner(taskId: string, agent?: { id?: string }): void {
    if (agent === undefined) return // Existing same-uid CLI administration.
    if (!agent?.id || this.scheduler.getTask(taskId)?.agentId !== agent.id) {
      throw new Error("Task does not belong to the requesting agent.")
    }
  }

  private handleCancelTask(req: IPCRequest & { action: "cancelTask" }): IPCResponse {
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

  private handleGetTaskOutput(req: IPCRequest & { action: "getTaskOutput" }): IPCResponse {
    try {
      const result = this.getIpcSafeTaskOutput(req.params.taskId, req.params.mode)
      return { id: req.id, ok: true, data: result }
    } catch (err: any) {
      return { id: req.id, ok: false, error: err.message }
    }
  }

  private handleGetTaskStatus(req: IPCRequest & { action: "getTaskStatus" }): IPCResponse {
    try {
      const task = this.scheduler.getTask(req.params.taskId)
      if (!task) return { id: req.id, ok: false, error: `Task ${req.params.taskId} not found` }
      return { id: req.id, ok: true, data: publicTask(task) }
    } catch (err: any) {
      return { id: req.id, ok: false, error: err.message }
    }
  }

  private handleCleanupOutputs(req: IPCRequest & { action: "cleanupOutputs" }): IPCResponse {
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
    const deadline = options?.timeout !== undefined ? new TransferDeadline(options.timeout) : undefined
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
      if (action !== "upload" && action !== "download") {
        return { id: req.id, ok: false, error: `Unknown transfer action: ${action}` }
      }
      const entry = this.sessionEntry(sessionId)
      const governance = await this.ensureCoordination().coordinateTransfer({
        client,
        sessionKey: transferOptions.sessionKey,
        registrationKey: entry?.targetHash ?? connection.getHostId?.() ?? sessionId,
        direction: action,
        remotePath,
        force: options?.force === true,
        timeoutMs: options?.timeout,
        budget: deadline,
        execute: (remainingMs) => {
          const effectiveOptions = remainingMs !== undefined
            ? { ...transferOptions, timeout: remainingMs }
            : transferOptions
          return action === "upload"
            ? upload(client, localPath, remotePath, effectiveOptions)
            : download(client, remotePath, localPath, effectiveOptions)
        },
      })
      if (governance.status === "needs_confirmation") {
        return {
          id: req.id,
          ok: true,
          data: {
            success: false,
            action: "needs_confirmation",
            path: remotePath,
            requestedPath: remotePath,
            size: 0,
            duration: 0,
            error: governance.reason,
            reason: governance.reason,
            summary: governance.summary,
            coordination: governance.coordination,
            conflicts: governance.conflicts ?? governance.coordination.conflicts ?? [],
          },
        }
      }
      return { id: req.id, ok: true, data: governance.result }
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
            host: { id: hId, profileKey: hId, targetHost: entry?.hostname ?? "unknown", targetUser: "unknown", displayName: "bgexec" },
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

  private acquireSessionActivity(sessionId: string): () => void {
    const release = this.gateway.sessions.acquireActivity(sessionId)
    if (!release) throw new Error(`Session ${sessionId} is not connected`)
    return release
  }

  private sessionEntry(sessionId: string): DaemonSession | undefined {
    return Array.from(this.sessionMap.values()).find(entry => entry.sessionId === sessionId)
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
  SSH_TOOL_COORDINATION_TIMEOUT_MS  Bounded pre-execution coordination wait (default: 3000)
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
