import { randomUUID } from "crypto"

export const COORDINATOR_PROTOCOL_VERSION = 1
export const MAX_WORKSPACE_BYTES = 4096
export const MAX_SUMMARY_BYTES = 512
export const MAX_LABEL_BYTES = 128
export const MIN_TTL_MS = 30_000
export const MAX_TTL_MS = 24 * 60 * 60 * 1000
export const MAX_FRAME_BYTES = 64 * 1024
export const MAX_RESPONSE_BYTES = 192 * 1024
export const MAX_OBSERVED_SUMMARY_COMMAND_BYTES = 512
export const MAX_OBSERVED_COMMAND_BYTES = 16 * 1024
export const MAX_OBSERVED_PROCESSES = 2000
export const MAX_OBSERVED_SESSIONS = 2000
export const MAX_OBSERVED_CWD_BYTES = 4096
export const MAX_OBSERVATION_SCAN_ID_BYTES = 128
export const MAX_BATCH_SEQUENCE = 100_000

export type CoordinatorSource = "ssh-tool" | "session-observer" | "process-observer" | "manual" | "ci"
export type ActivityConfidence = "high" | "medium" | "low"
export type TaskKind = "read" | "write" | "build" | "service" | "transfer"
export type TaskOutcome = "success" | "failed" | "cancelled"

export interface ClientIdentity {
  clientId: string
  installationId: string
  operatorLabel: string
  sshUser: string
  toolVersion: string
}

export interface TaskIntent {
  clientId: string
  workspace: string
  kind: TaskKind
  summary: string
  ttlMs: number
  pid?: number
  source?: CoordinatorSource
}

export interface CoordinationConflict {
  taskId: string
  workspace: string
  kind: Exclude<TaskKind, "read">
  operatorLabel: string
  startedAt: number
  expiresAt: number
  identityTrust: "peer-uid" | "self-asserted"
  source: CoordinatorSource
  confidence: ActivityConfidence
  command?: string
}

export interface ObserverStatus {
  lastCompleteScanAt: number | null
  stale: boolean
  staleAfterMs: number
}

export interface ObservedActivitySummary {
  source: "session-observer" | "process-observer"
  confidence: "low"
  uid: number
  username: string
  workspace?: string
  command?: string
  riskKind?: string
  pid?: number
  tty?: string
  sourceAddress?: string
  firstSeenAt: number
  lastSeenAt: number
  commandTruncated?: boolean
}

export interface CoordinatorBeginTaskData {
  taskId: string
  leaseToken: string
  startedAt: number
  expiresAt: number
  conflicts: CoordinationConflict[]
  totalConflicts: number
  conflictsOmitted: number
  totalObserved: number
  observedOmitted: number
  observer: ObserverStatus
  observed: ObservedActivitySummary[]
}

export type BeginTaskData = CoordinatorBeginTaskData

export interface CoordinatorListActiveData {
  conflicts: CoordinationConflict[]
  totalConflicts: number
  conflictsOmitted: number
  totalObserved: number
  observedOmitted: number
  observer: ObserverStatus
  observed: ObservedActivitySummary[]
}

export type ListActiveData = CoordinatorListActiveData

export interface ObservedSession {
  sessionId: string
  uid: number
  username: string
  tty?: string
  sourceAddress?: string
  loginAt?: number
  firstSeenAt: number
  lastSeenAt: number
}

export interface ObservedProcess {
  observationId: string
  pid: number
  parentPid: number
  uid: number
  username: string
  tty?: string
  sourceAddress?: string
  cwd?: string
  command: string
  commandTruncated: boolean
  riskKind: Exclude<TaskKind, "read"> | "read"
  firstSeenAt: number
  lastSeenAt: number
  source: "process-observer"
  confidence: "low"
}

export type CoordinatorRequest =
  | { action: "health"; protocolVersion: number }
  | { action: "registerClient"; protocolVersion: number; client: ClientIdentity }
  | { action: "beginTask"; protocolVersion: number; task: TaskIntent; force?: boolean }
  | { action: "heartbeat"; protocolVersion: number; taskId: string; leaseToken: string }
  | { action: "finishTask"; protocolVersion: number; taskId: string; leaseToken: string; outcome: TaskOutcome }
  | { action: "listActive"; protocolVersion: number; workspace?: string }
  | {
      action: "submitObservation"
      protocolVersion: number
      sessions: ObservedSession[]
      processes: ObservedProcess[]
      scanId?: string
      sequence?: number
      final?: boolean
    }
  | { action: "announceTask"; protocolVersion: number; task: TaskIntent; source: "manual" | "ci" }

export interface CoordinatorSuccess<T = unknown> {
  ok: true
  data: T
}

export interface CoordinatorFailure {
  ok: false
  errorCode: string
  message: string
}

export type CoordinatorResponse<T = unknown> = CoordinatorSuccess<T> | CoordinatorFailure

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const TASK_KINDS = new Set<TaskKind>(["read", "write", "build", "service", "transfer"])

const CoordinatorRequestActionValues = [
  "health",
  "registerClient",
  "beginTask",
  "heartbeat",
  "finishTask",
  "listActive",
  "submitObservation",
  "announceTask",
] as const

const ACTIONS = new Set(CoordinatorRequestActionValues)
type Action = typeof CoordinatorRequestActionValues[number]

function stringField(value: unknown, name: string, maxBytes: number, required = true): string | undefined {
  if (value === undefined && !required) return undefined
  if (typeof value !== "string" || value.length === 0 || Buffer.byteLength(value) > maxBytes) {
    throw new Error(`INVALID_REQUEST: invalid ${name}`)
  }
  return value
}

function uuidField(value: unknown, name: string): string {
  const result = stringField(value, name, 128)
  if (!result || !UUID_RE.test(result)) throw new Error(`INVALID_REQUEST: invalid ${name}`)
  return result
}

function integerField(value: unknown, name: string, min: number, max: number, required = true): number | undefined {
  if (value === undefined && !required) return undefined
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`INVALID_REQUEST: invalid ${name}`)
  }
  return value
}

function booleanField(value: unknown, name: string, required = true): boolean | undefined {
  if (value === undefined && !required) return undefined
  if (typeof value !== "boolean") throw new Error(`INVALID_REQUEST: invalid ${name}`)
  return value
}

function validateObservedSession(value: unknown, index: number): ObservedSession {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`INVALID_REQUEST: invalid session at ${index}`)
  const session = value as Record<string, unknown>
  const tty = stringField(session.tty, "session tty", 128, false)
  const sourceAddress = stringField(session.sourceAddress, "session sourceAddress", 256, false)
  const loginAt = integerField(session.loginAt, "session loginAt", 0, Number.MAX_SAFE_INTEGER, false)
  return {
    sessionId: stringField(session.sessionId, "session sessionId", 256)!,
    uid: integerField(session.uid, "session uid", 0, Number.MAX_SAFE_INTEGER)!,
    username: stringField(session.username, "session username", 128)!,
    ...(tty === undefined ? {} : { tty }),
    ...(sourceAddress === undefined ? {} : { sourceAddress }),
    ...(loginAt === undefined ? {} : { loginAt }),
    firstSeenAt: integerField(session.firstSeenAt, "session firstSeenAt", 0, Number.MAX_SAFE_INTEGER)!,
    lastSeenAt: integerField(session.lastSeenAt, "session lastSeenAt", 0, Number.MAX_SAFE_INTEGER)!,
  }
}

function validateObservedProcess(value: unknown, index: number): ObservedProcess {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`INVALID_REQUEST: invalid process at ${index}`)
  const process = value as Record<string, unknown>
  const tty = stringField(process.tty, "process tty", 128, false)
  const sourceAddress = stringField(process.sourceAddress, "process sourceAddress", 256, false)
  const cwd = stringField(process.cwd, "process cwd", MAX_OBSERVED_CWD_BYTES, false)
  if (typeof process.commandTruncated !== "boolean") throw new Error("INVALID_REQUEST: invalid process commandTruncated")
  if (process.source !== "process-observer") throw new Error("INVALID_REQUEST: invalid process source")
  if (process.confidence !== "low") throw new Error("INVALID_REQUEST: invalid process confidence")
  const riskKind = stringField(process.riskKind, "process riskKind", 16)!
  if (!["read", "write", "build", "service", "transfer"].includes(riskKind)) throw new Error("INVALID_REQUEST: invalid process riskKind")
  return {
    observationId: stringField(process.observationId, "process observationId", 256)!,
    pid: integerField(process.pid, "process pid", 1, Number.MAX_SAFE_INTEGER)!,
    parentPid: integerField(process.parentPid, "process parentPid", 0, Number.MAX_SAFE_INTEGER)!,
    uid: integerField(process.uid, "process uid", 0, Number.MAX_SAFE_INTEGER)!,
    username: stringField(process.username, "process username", 128)!,
    ...(tty === undefined ? {} : { tty }),
    ...(sourceAddress === undefined ? {} : { sourceAddress }),
    ...(cwd === undefined ? {} : { cwd }),
    command: stringField(process.command, "process command", MAX_OBSERVED_COMMAND_BYTES)!,
    commandTruncated: process.commandTruncated,
    riskKind: riskKind as ObservedProcess["riskKind"],
    firstSeenAt: integerField(process.firstSeenAt, "process firstSeenAt", 0, Number.MAX_SAFE_INTEGER)!,
    lastSeenAt: integerField(process.lastSeenAt, "process lastSeenAt", 0, Number.MAX_SAFE_INTEGER)!,
    source: "process-observer",
    confidence: "low",
  }
}

function validateObservation(request: Record<string, unknown>): Extract<CoordinatorRequest, { action: "submitObservation" }> {
  if (!Array.isArray(request.sessions) || !Array.isArray(request.processes)) throw new Error("INVALID_REQUEST: invalid observations")
  if (request.sessions.length > MAX_OBSERVED_SESSIONS) throw new Error("INVALID_REQUEST: too many observed sessions")
  if (request.processes.length > MAX_OBSERVED_PROCESSES) throw new Error("INVALID_REQUEST: too many observed processes")
  const sessions = request.sessions.map((session, index) => validateObservedSession(session, index))
  const processes = request.processes.map((process, index) => validateObservedProcess(process, index))
  const hasBatchFields = request.scanId !== undefined || request.sequence !== undefined || request.final !== undefined
  if (!hasBatchFields) {
    return { action: "submitObservation", protocolVersion: COORDINATOR_PROTOCOL_VERSION, sessions, processes }
  }
  return {
    action: "submitObservation",
    protocolVersion: COORDINATOR_PROTOCOL_VERSION,
    sessions,
    processes,
    scanId: stringField(request.scanId, "scanId", MAX_OBSERVATION_SCAN_ID_BYTES)!,
    sequence: integerField(request.sequence, "sequence", 0, MAX_BATCH_SEQUENCE)!,
    final: booleanField(request.final, "final")!,
  }
}

function validateClient(value: unknown): ClientIdentity {
  if (!value || typeof value !== "object") throw new Error("INVALID_REQUEST: invalid client")
  const client = value as Record<string, unknown>
  return {
    clientId: uuidField(client.clientId, "clientId"),
    installationId: uuidField(client.installationId, "installationId"),
    operatorLabel: stringField(client.operatorLabel, "operatorLabel", MAX_LABEL_BYTES)!,
    sshUser: stringField(client.sshUser, "sshUser", MAX_LABEL_BYTES)!,
    toolVersion: stringField(client.toolVersion, "toolVersion", MAX_LABEL_BYTES)!,
  }
}

function validateTask(value: unknown): TaskIntent {
  if (!value || typeof value !== "object") throw new Error("INVALID_REQUEST: invalid task")
  const task = value as Record<string, unknown>
  const kind = task.kind
  if (typeof kind !== "string" || !TASK_KINDS.has(kind as TaskKind)) throw new Error("INVALID_REQUEST: invalid task kind")
  const ttlMs = task.ttlMs
  if (typeof ttlMs !== "number" || !Number.isInteger(ttlMs) || ttlMs < MIN_TTL_MS || ttlMs > MAX_TTL_MS) {
    throw new Error("INVALID_REQUEST: invalid ttlMs")
  }
  const pid = task.pid
  if (pid !== undefined && (typeof pid !== "number" || !Number.isInteger(pid) || pid < 1)) {
    throw new Error("INVALID_REQUEST: invalid pid")
  }
  const source = task.source
  if (source !== undefined && !["ssh-tool", "session-observer", "process-observer", "manual", "ci"].includes(String(source))) {
    throw new Error("INVALID_REQUEST: invalid source")
  }
  return {
    clientId: uuidField(task.clientId, "clientId"),
    workspace: stringField(task.workspace, "workspace", MAX_WORKSPACE_BYTES)!,
    kind: kind as TaskKind,
    summary: stringField(task.summary, "summary", MAX_SUMMARY_BYTES)!,
    ttlMs,
    ...(pid === undefined ? {} : { pid }),
    ...(source === undefined ? {} : { source: source as CoordinatorSource }),
  }
}

export function parseCoordinatorRequest(line: string): CoordinatorRequest {
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    throw new Error("INVALID_REQUEST: malformed JSON")
  }
  if (!value || typeof value !== "object") throw new Error("INVALID_REQUEST: request must be an object")
  const request = value as Record<string, unknown>
  const actionValue = request.action
  if (typeof actionValue !== "string" || !ACTIONS.has(actionValue as Action)) throw new Error("INVALID_REQUEST: unknown action")
  const action = actionValue as Action
  if (request.protocolVersion !== COORDINATOR_PROTOCOL_VERSION) throw new Error("PROTOCOL_VERSION_UNSUPPORTED: unsupported protocol version")

  switch (action) {
    case "health":
      return { action, protocolVersion: COORDINATOR_PROTOCOL_VERSION }
    case "registerClient":
      return { action, protocolVersion: COORDINATOR_PROTOCOL_VERSION, client: validateClient(request.client) }
    case "beginTask":
    case "announceTask": {
      const task = validateTask(request.task)
      const force = request.force
      if (force !== undefined && typeof force !== "boolean") throw new Error("INVALID_REQUEST: invalid force")
      if (action === "announceTask" && request.source !== "manual" && request.source !== "ci") {
        throw new Error("INVALID_REQUEST: invalid announcement source")
      }
      return action === "beginTask"
        ? { action, protocolVersion: COORDINATOR_PROTOCOL_VERSION, task, ...(force === undefined ? {} : { force }) }
        : { action, protocolVersion: COORDINATOR_PROTOCOL_VERSION, task, source: request.source as "manual" | "ci" }
    }
    case "heartbeat":
      return {
        action,
        protocolVersion: COORDINATOR_PROTOCOL_VERSION,
        taskId: uuidField(request.taskId, "taskId"),
        leaseToken: stringField(request.leaseToken, "leaseToken", 256)!,
      }
    case "finishTask":
      if (!["success", "failed", "cancelled"].includes(String(request.outcome))) throw new Error("INVALID_REQUEST: invalid outcome")
      return {
        action,
        protocolVersion: COORDINATOR_PROTOCOL_VERSION,
        taskId: uuidField(request.taskId, "taskId"),
        leaseToken: stringField(request.leaseToken, "leaseToken", 256)!,
        outcome: request.outcome as TaskOutcome,
      }
    case "listActive":
      return {
        action,
        protocolVersion: COORDINATOR_PROTOCOL_VERSION,
        ...(request.workspace === undefined ? {} : { workspace: stringField(request.workspace, "workspace", MAX_WORKSPACE_BYTES)! }),
      }
    case "submitObservation":
      return validateObservation(request)
  }
}

export function createClientIdentity(operatorLabel: string, sshUser: string, toolVersion: string): ClientIdentity {
  return { clientId: randomUUID(), installationId: randomUUID(), operatorLabel, sshUser, toolVersion }
}
