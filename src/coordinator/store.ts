import { createHash, randomUUID } from "crypto"
import { createRequire, isBuiltin } from "node:module"
import type { DatabaseSync } from "node:sqlite"
import { normalizeWorkspace, workspacesOverlap } from "./workspace.js"
import type {
  ClientIdentity,
  CoordinationConflict,
  CoordinatorSource,
  ObservedProcess,
  ObservedSession,
  TaskIntent,
  TaskOutcome,
} from "./protocol.js"

export interface BeginTaskResult {
  taskId: string
  leaseToken: string
  conflicts: CoordinationConflict[]
  observed: ActiveObservedActivity[]
  observer: ObserverStatus
  startedAt: number
  expiresAt: number
}

export interface StoreIdentity {
  peerUid?: number
  peerUsername?: string
  identityTrust: "peer-uid" | "self-asserted"
}

export interface ActiveObservedActivity {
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

export interface ObserverStatus {
  lastCompleteScanAt: number | null
  stale: boolean
  staleAfterMs: number
}

export interface ObservationBatchRequest {
  scanId?: string
  sequence?: number
  final?: boolean
  sessions: ObservedSession[]
  processes: ObservedProcess[]
}

export interface ObservationBatchResult {
  accepted: true
  committed: boolean
  duplicate: boolean
}

export interface ObservationStagingStats {
  scans: number
  batches: number
  bytes: number
  completedScans: number
}

interface StagedObservationBatch {
  sessions: ObservedSession[]
  processes: ObservedProcess[]
  bytes: number
  items: number
}

interface PendingObservationScan {
  batches: Map<number, StagedObservationBatch>
  finalSequence?: number
  updatedAt: number
  bytes: number
  items: number
}

export const SCHEMA_VERSION = 4
export const OBSERVED_RETENTION_MS = 24 * 60 * 60 * 1000
export const OBSERVER_STALE_TTL_MS = 90_000
export const OBSERVATION_BATCH_TTL_MS = 60_000
export const COMPLETED_OBSERVATION_SCAN_TTL_MS = 5 * 60 * 1000
export const MAX_PENDING_OBSERVATION_SCANS = 8
export const MAX_PENDING_OBSERVATION_BATCHES_PER_SCAN = 1024
export const MAX_PENDING_OBSERVATION_BYTES = 64 * 1024 * 1024
export const MAX_COMPLETED_OBSERVATION_SCANS = 64

function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex")
}

function json(value: unknown): string {
  return JSON.stringify(value)
}

// The coordinator uses only the synchronous prepare/exec/close API shared
// by the built-in driver and better-sqlite3. Load neither in the SSH client.
function openDatabase(path: string): DatabaseSync {
  const require = createRequire(import.meta.url)
  if (isBuiltin("node:sqlite")) {
    const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite")
    return new DatabaseSync(path)
  }
  let Driver: new (name: string) => DatabaseSync
  try {
    Driver = require("better-sqlite3")
  } catch (cause) {
    throw new Error("Coordinator requires node:sqlite or the optional better-sqlite3 dependency.", { cause })
  }
  return new Driver(path)
}

export class CoordinatorStore {
  private db: DatabaseSync
  private pendingObservationScans = new Map<string, PendingObservationScan>()

  constructor(dbPath = ":memory:") {
    this.db = openDatabase(dbPath)
    this.db.exec("PRAGMA busy_timeout = 5000")
    this.db.exec("PRAGMA journal_mode = WAL")
    this.db.exec("PRAGMA foreign_keys = ON")
    this.migrate()
  }

  private migrate(): void {
    this.db.exec("BEGIN IMMEDIATE")
    try {
      this.db.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)")
      const current = Number(this.db.prepare("SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations").get()?.version ?? 0)
      if (current < 1) {
        this.db.exec(`
        CREATE TABLE IF NOT EXISTS clients (
          client_id TEXT PRIMARY KEY,
          installation_id TEXT NOT NULL,
          operator_label TEXT NOT NULL,
          ssh_user TEXT NOT NULL,
          tool_version TEXT NOT NULL,
          last_seen_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS leases (
          task_id TEXT PRIMARY KEY,
          client_id TEXT NOT NULL,
          workspace TEXT NOT NULL,
          kind TEXT NOT NULL,
          summary TEXT NOT NULL,
          ttl_ms INTEGER NOT NULL,
          lease_token_hash TEXT NOT NULL,
          started_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          outcome TEXT,
          source TEXT NOT NULL,
          peer_uid INTEGER,
          peer_username TEXT,
          identity_trust TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS leases_expiry_idx ON leases(expires_at);
        CREATE INDEX IF NOT EXISTS leases_workspace_idx ON leases(workspace);
        CREATE INDEX IF NOT EXISTS leases_client_idx ON leases(client_id);
        CREATE TABLE IF NOT EXISTS audit_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          event_type TEXT NOT NULL,
          task_id TEXT,
          client_id TEXT,
          peer_uid INTEGER,
          peer_username TEXT,
          payload_json TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS audit_events_created_idx ON audit_events(created_at);
      `)
        this.db.prepare("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(1, Date.now())
      }
      if (current < 2) {
        this.db.exec(`
        CREATE TABLE IF NOT EXISTS observed_sessions (
          session_id TEXT PRIMARY KEY,
          uid INTEGER NOT NULL,
          username TEXT NOT NULL,
          tty TEXT,
          source_address TEXT,
          login_at INTEGER,
          first_seen_at INTEGER NOT NULL,
          last_seen_at INTEGER NOT NULL,
          absent_scans INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS observed_processes (
          observation_id TEXT PRIMARY KEY,
          pid INTEGER NOT NULL,
          parent_pid INTEGER NOT NULL,
          uid INTEGER NOT NULL,
          username TEXT NOT NULL,
          tty TEXT,
          source_address TEXT,
          cwd TEXT,
          command TEXT NOT NULL,
          command_truncated INTEGER NOT NULL,
          risk_kind TEXT NOT NULL,
          first_seen_at INTEGER NOT NULL,
          last_seen_at INTEGER NOT NULL,
          absent_scans INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS observed_process_history (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          observation_id TEXT NOT NULL,
          pid INTEGER NOT NULL,
          uid INTEGER NOT NULL,
          username TEXT NOT NULL,
          cwd TEXT,
          command TEXT NOT NULL,
          command_truncated INTEGER NOT NULL,
          risk_kind TEXT NOT NULL,
          observed_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS observed_process_history_time_idx ON observed_process_history(observed_at);
        CREATE INDEX IF NOT EXISTS observed_processes_pid_idx ON observed_processes(pid);
      `)
        this.db.prepare("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(2, Date.now())
      }
      if (current < 3) {
        this.db.exec(`
        CREATE TABLE IF NOT EXISTS observer_status (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          last_complete_scan_at INTEGER,
          last_scan_id TEXT
        );
      `)
        this.db.prepare("INSERT OR IGNORE INTO observer_status(id, last_complete_scan_at, last_scan_id) VALUES (1, NULL, NULL)").run()
        this.db.prepare("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(3, Date.now())
      }
      if (current < 4) {
        this.db.exec(`
        CREATE TABLE IF NOT EXISTS observed_completed_scans (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          scan_id TEXT NOT NULL UNIQUE,
          committed_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS observed_completed_scans_time_idx ON observed_completed_scans(committed_at);
      `)
        this.db.prepare("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(4, Date.now())
      }
      this.db.exec("COMMIT")
    } catch (error) {
      try { this.db.exec("ROLLBACK") } catch {}
      throw error
    }
  }

  registerClient(client: ClientIdentity, now = Date.now()): void {
    this.db.prepare(`
      INSERT INTO clients(client_id, installation_id, operator_label, ssh_user, tool_version, last_seen_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(client_id) DO UPDATE SET
        installation_id=excluded.installation_id,
        operator_label=excluded.operator_label,
        ssh_user=excluded.ssh_user,
        tool_version=excluded.tool_version,
        last_seen_at=excluded.last_seen_at
    `).run(client.clientId, client.installationId, client.operatorLabel, client.sshUser, client.toolVersion, now)
  }

  beginTask(task: TaskIntent, identity: StoreIdentity, now = Date.now()): BeginTaskResult {
    const workspace = normalizeWorkspace(task.workspace)
    this.cleanupExpired(now)
    const rows = this.db.prepare(`
      SELECT l.*, c.operator_label
      FROM leases l LEFT JOIN clients c ON c.client_id = l.client_id
      WHERE l.outcome IS NULL AND l.expires_at > ?
    `).all(now) as Array<Record<string, unknown>>
    const conflicts: CoordinationConflict[] = rows
      .filter((row) => task.kind !== "read" && row.kind !== "read" && workspacesOverlap(workspace, String(row.workspace)))
      .map((row) => ({
        taskId: String(row.task_id),
        workspace: String(row.workspace),
        kind: String(row.kind) as CoordinationConflict["kind"],
        operatorLabel: String(row.operator_label ?? row.client_id),
        startedAt: Number(row.started_at),
        expiresAt: Number(row.expires_at),
        identityTrust: String(row.identity_trust) as CoordinationConflict["identityTrust"],
        source: String(row.source) as CoordinatorSource,
        confidence: "high",
      }))
    const taskId = randomUUID()
    const leaseToken = randomUUID() + randomUUID()
    const expiresAt = now + task.ttlMs
    this.db.prepare(`
      INSERT INTO leases(task_id, client_id, workspace, kind, summary, ttl_ms, lease_token_hash, started_at, expires_at, source, peer_uid, peer_username, identity_trust)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(taskId, task.clientId, workspace, task.kind, task.summary, task.ttlMs, tokenHash(leaseToken), now, expiresAt, task.source ?? "ssh-tool", identity.peerUid ?? null, identity.peerUsername ?? null, identity.identityTrust)
    const observed = task.kind === "read" ? [] : this.listObserved(workspace, now)
    const observer = this.getObserverStatus(now)
    this.recordAudit("begin", taskId, task.clientId, identity, { workspace, kind: task.kind, source: task.source ?? "ssh-tool", conflictCount: conflicts.length, observedCount: observed.length }, now)
    return { taskId, leaseToken, conflicts, observed, observer, startedAt: now, expiresAt }
  }

  heartbeat(taskId: string, leaseToken: string, now = Date.now()): void {
    const row = this.db.prepare("SELECT expires_at, lease_token_hash, outcome FROM leases WHERE task_id = ?").get(taskId) as Record<string, unknown> | undefined
    if (!row || row.outcome !== null || Number(row.expires_at) <= now) throw new Error("LEASE_EXPIRED: lease is no longer active")
    if (row.lease_token_hash !== tokenHash(leaseToken)) throw new Error("LEASE_TOKEN_MISMATCH: invalid lease token")
    const ttl = Number(this.db.prepare("SELECT ttl_ms FROM leases WHERE task_id = ?").get(taskId)?.ttl_ms ?? 120_000)
    this.db.prepare("UPDATE leases SET expires_at = ? WHERE task_id = ?").run(now + ttl, taskId)
  }

  finishTask(taskId: string, leaseToken: string, outcome: TaskOutcome, now = Date.now()): void {
    const row = this.db.prepare("SELECT lease_token_hash, outcome, expires_at, client_id, peer_uid, peer_username, identity_trust FROM leases WHERE task_id = ?").get(taskId) as Record<string, unknown> | undefined
    if (!row || row.outcome !== null || Number(row.expires_at) <= now) throw new Error("LEASE_EXPIRED: lease is no longer active")
    if (row.lease_token_hash !== tokenHash(leaseToken)) throw new Error("LEASE_TOKEN_MISMATCH: invalid lease token")
    this.db.prepare("UPDATE leases SET outcome = ?, expires_at = ? WHERE task_id = ?").run(outcome, now, taskId)
    this.recordAudit("finish", taskId, String(row.client_id), { peerUid: row.peer_uid === null ? undefined : Number(row.peer_uid), peerUsername: row.peer_username === null ? undefined : String(row.peer_username), identityTrust: String(row.identity_trust) as StoreIdentity["identityTrust"] }, { outcome }, now)
  }

  listActive(workspace?: string, now = Date.now()): CoordinationConflict[] {
    this.cleanupExpired(now)
    const normalized = workspace === undefined ? undefined : normalizeWorkspace(workspace)
    const rows = this.db.prepare(`
      SELECT l.*, c.operator_label FROM leases l LEFT JOIN clients c ON c.client_id = l.client_id
      WHERE l.outcome IS NULL AND l.expires_at > ?
    `).all(now) as Array<Record<string, unknown>>
    return rows.filter((row) => normalized === undefined || workspacesOverlap(normalized, String(row.workspace))).map((row) => ({
      taskId: String(row.task_id), workspace: String(row.workspace), kind: String(row.kind) as CoordinationConflict["kind"], operatorLabel: String(row.operator_label ?? row.client_id), startedAt: Number(row.started_at), expiresAt: Number(row.expires_at), identityTrust: String(row.identity_trust) as CoordinationConflict["identityTrust"], source: String(row.source) as CoordinatorSource, confidence: "high",
    }))
  }

  getObserverStatus(now = Date.now()): ObserverStatus {
    const row = this.db.prepare("SELECT last_complete_scan_at FROM observer_status WHERE id = 1").get() as Record<string, unknown> | undefined
    const raw = row?.last_complete_scan_at
    const lastCompleteScanAt = raw === null || raw === undefined ? null : Number(raw)
    const stale = lastCompleteScanAt === null || now - lastCompleteScanAt > OBSERVER_STALE_TTL_MS
    return { lastCompleteScanAt, stale, staleAfterMs: OBSERVER_STALE_TTL_MS }
  }

  getObservationStagingStats(): ObservationStagingStats {
    let batches = 0
    let bytes = 0
    for (const pending of this.pendingObservationScans.values()) {
      batches += pending.batches.size
      bytes += pending.bytes
    }
    const completed = Number(this.db.prepare("SELECT COUNT(*) AS count FROM observed_completed_scans").get()?.count ?? 0)
    return { scans: this.pendingObservationScans.size, batches, bytes, completedScans: completed }
  }

  // Legacy complete snapshot frame. Kept for existing clients and tests.
  submitObservations(sessions: ObservedSession[], processes: ObservedProcess[], now = Date.now()): void {
    this.commitObservationSnapshot(undefined, sessions, processes, now)
  }

  submitObservationBatch(batch: ObservationBatchRequest, now = Date.now()): ObservationBatchResult {
    this.cleanupObservationBatches(now)
    const hasBatchFields = batch.scanId !== undefined || batch.sequence !== undefined || batch.final !== undefined
    if (!hasBatchFields) {
      this.submitObservations(batch.sessions, batch.processes, now)
      return { accepted: true, committed: true, duplicate: false }
    }
    if (typeof batch.scanId !== "string" || batch.scanId.length === 0 || batch.sequence === undefined || typeof batch.final !== "boolean") {
      throw new Error("INVALID_REQUEST: incomplete observation batch metadata")
    }
    const scanId = batch.scanId
    const sequence = batch.sequence
    const final = batch.final
    if (!Number.isInteger(sequence) || sequence < 0 || sequence >= MAX_PENDING_OBSERVATION_BATCHES_PER_SCAN) {
      throw new Error("INVALID_REQUEST: invalid observation batch sequence")
    }
    if (this.hasCompletedObservationScan(scanId)) {
      return { accepted: true, committed: false, duplicate: true }
    }
    let pending = this.pendingObservationScans.get(scanId)
    const existingPart = pending?.batches.get(sequence)
    if (pending && existingPart) {
      const stagedFinal = pending.finalSequence === sequence
      if (stagedFinal === final) {
        return { accepted: true, committed: false, duplicate: true }
      }
      throw new Error("INVALID_REQUEST: contradictory duplicate observation batch")
    }
    // Validate every coherence rule before mutating staged state. A rejected
    // frame must leave both the pending scan and the previous snapshot intact.
    if (pending?.finalSequence !== undefined) {
      if (sequence > pending.finalSequence) throw new Error("INVALID_REQUEST: observation batch sequence beyond final")
      if (final) {
        if (sequence === pending.finalSequence) {
          return { accepted: true, committed: false, duplicate: true }
        }
        throw new Error("INVALID_REQUEST: conflicting final observation batch")
      }
    }
    if (pending && final) {
      for (const stagedSequence of pending.batches.keys()) {
        if (stagedSequence > sequence) {
          throw new Error("INVALID_REQUEST: final observation batch precedes staged sequence")
        }
      }
    }
    if (pending && pending.batches.size >= MAX_PENDING_OBSERVATION_BATCHES_PER_SCAN) {
      throw new Error("OBSERVATION_BUFFER_FULL: too many batches for one observation scan")
    }
    const batchBytes = Buffer.byteLength(json({ sessions: batch.sessions, processes: batch.processes }), "utf8")
    let evicted: { scanId: string; pending: PendingObservationScan } | undefined
    if (!pending && this.pendingObservationScans.size >= MAX_PENDING_OBSERVATION_SCANS) {
      evicted = this.findOldestPendingScan()
    }
    const bytesAfterEviction = this.totalPendingObservationBytes() - (evicted?.pending.bytes ?? 0)
    if (bytesAfterEviction + batchBytes > MAX_PENDING_OBSERVATION_BYTES) {
      throw new Error("OBSERVATION_BUFFER_FULL: pending observation data exceeds buffer limit")
    }
    if (!pending) {
      if (evicted) this.pendingObservationScans.delete(evicted.scanId)
      pending = { batches: new Map(), updatedAt: now, bytes: 0, items: 0 }
      this.pendingObservationScans.set(scanId, pending)
    }
    if (final) pending.finalSequence = sequence
    const items = batch.sessions.length + batch.processes.length
    pending.batches.set(sequence, { sessions: batch.sessions, processes: batch.processes, bytes: batchBytes, items })
    pending.bytes += batchBytes
    pending.items += items
    pending.updatedAt = now

    if (pending.finalSequence !== undefined && pending.batches.size === pending.finalSequence + 1) {
      const allPresent = Array.from({ length: pending.finalSequence + 1 }, (_, index) => pending!.batches.has(index)).every(Boolean)
      if (allPresent) {
        const sessions: ObservedSession[] = []
        const processes: ObservedProcess[] = []
        for (let index = 0; index <= pending.finalSequence; index++) {
          const part = pending.batches.get(index)!
          sessions.push(...part.sessions)
          processes.push(...part.processes)
        }
        this.pendingObservationScans.delete(scanId)
        const outcome = this.commitObservationSnapshot(scanId, sessions, processes, now)
        if (outcome === "duplicate") return { accepted: true, committed: false, duplicate: true }
        return { accepted: true, committed: true, duplicate: false }
      }
    }
    return { accepted: true, committed: false, duplicate: false }
  }

  cleanupObservationBatches(now = Date.now()): void {
    for (const [scanId, pending] of this.pendingObservationScans) {
      if (now - pending.updatedAt > OBSERVATION_BATCH_TTL_MS) this.pendingObservationScans.delete(scanId)
    }
    this.pruneCompletedScans(now)
  }

  private pruneCompletedScans(now: number): void {
    this.db.prepare("DELETE FROM observed_completed_scans WHERE committed_at < ?").run(now - COMPLETED_OBSERVATION_SCAN_TTL_MS)
    this.db.prepare(`DELETE FROM observed_completed_scans WHERE id NOT IN (
      SELECT id FROM observed_completed_scans ORDER BY id DESC LIMIT ?
    )`).run(MAX_COMPLETED_OBSERVATION_SCANS)
  }

  private hasCompletedObservationScan(scanId: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 AS present FROM observed_completed_scans WHERE scan_id = ?").get(scanId))
  }

  private findOldestPendingScan(): { scanId: string; pending: PendingObservationScan } | undefined {
    let oldestId: string | undefined
    let oldestPending: PendingObservationScan | undefined
    let oldestTime = Number.POSITIVE_INFINITY
    for (const [scanId, pending] of this.pendingObservationScans) {
      if (pending.updatedAt < oldestTime) {
        oldestTime = pending.updatedAt
        oldestId = scanId
        oldestPending = pending
      }
    }
    return oldestId !== undefined && oldestPending !== undefined ? { scanId: oldestId, pending: oldestPending } : undefined
  }

  private totalPendingObservationBytes(): number {
    let total = 0
    for (const pending of this.pendingObservationScans.values()) total += pending.bytes
    return total
  }

  private commitObservationSnapshot(scanId: string | undefined, sessions: ObservedSession[], processes: ObservedProcess[], now: number): "committed" | "duplicate" {
    const uniqueSessions = Array.from(new Map(sessions.map((session) => [session.sessionId, session])).values())
    const uniqueProcesses = Array.from(new Map(processes.map((process) => [process.observationId, process])).values())
    const wasStale = this.getObserverStatus(now).stale
    this.db.exec("BEGIN")
    try {
      if (scanId !== undefined) {
        this.pruneCompletedScans(now)
        if (this.hasCompletedObservationScan(scanId)) {
          this.db.exec("ROLLBACK")
          return "duplicate"
        }
      }
      if (wasStale) {
        this.db.exec("DELETE FROM observed_sessions; DELETE FROM observed_processes;")
      } else {
        this.db.prepare("UPDATE observed_sessions SET absent_scans = absent_scans + 1").run()
        this.db.prepare("UPDATE observed_processes SET absent_scans = absent_scans + 1").run()
      }
      for (const session of uniqueSessions) {
        const old = this.db.prepare("SELECT first_seen_at FROM observed_sessions WHERE session_id = ?").get(session.sessionId) as Record<string, unknown> | undefined
        const firstSeenAt = old?.first_seen_at === undefined ? session.firstSeenAt : Number(old.first_seen_at)
        this.db.prepare(`INSERT INTO observed_sessions(session_id, uid, username, tty, source_address, login_at, first_seen_at, last_seen_at, absent_scans) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0) ON CONFLICT(session_id) DO UPDATE SET uid=excluded.uid, username=excluded.username, tty=excluded.tty, source_address=excluded.source_address, login_at=excluded.login_at, last_seen_at=excluded.last_seen_at, absent_scans=0`).run(session.sessionId, session.uid, session.username, session.tty ?? null, session.sourceAddress ?? null, session.loginAt ?? null, firstSeenAt, now)
      }
      for (const process of uniqueProcesses) {
        const old = this.db.prepare("SELECT first_seen_at FROM observed_processes WHERE observation_id = ?").get(process.observationId) as Record<string, unknown> | undefined
        const firstSeenAt = old?.first_seen_at === undefined ? process.firstSeenAt : Number(old.first_seen_at)
        this.db.prepare(`INSERT INTO observed_processes(observation_id, pid, parent_pid, uid, username, tty, source_address, cwd, command, command_truncated, risk_kind, first_seen_at, last_seen_at, absent_scans) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0) ON CONFLICT(observation_id) DO UPDATE SET pid=excluded.pid, parent_pid=excluded.parent_pid, uid=excluded.uid, username=excluded.username, tty=excluded.tty, source_address=excluded.source_address, cwd=excluded.cwd, command=excluded.command, command_truncated=excluded.command_truncated, risk_kind=excluded.risk_kind, last_seen_at=excluded.last_seen_at, absent_scans=0`).run(process.observationId, process.pid, process.parentPid, process.uid, process.username, process.tty ?? null, process.sourceAddress ?? null, process.cwd ?? null, process.command, process.commandTruncated ? 1 : 0, process.riskKind, firstSeenAt, now)
        this.db.prepare("INSERT INTO observed_process_history(observation_id, pid, uid, username, cwd, command, command_truncated, risk_kind, observed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(process.observationId, process.pid, process.uid, process.username, process.cwd ?? null, process.command, process.commandTruncated ? 1 : 0, process.riskKind, now)
      }
      if (!wasStale) {
        this.db.prepare("DELETE FROM observed_sessions WHERE absent_scans >= 2").run()
        this.db.prepare("DELETE FROM observed_processes WHERE absent_scans >= 2").run()
      }
      this.db.prepare("DELETE FROM observed_process_history WHERE observed_at < ?").run(now - OBSERVED_RETENTION_MS)
      if (scanId !== undefined) {
        this.db.prepare("INSERT INTO observed_completed_scans(scan_id, committed_at) VALUES (?, ?)").run(scanId, now)
        this.pruneCompletedScans(now)
      }
      this.db.prepare("INSERT INTO observer_status(id, last_complete_scan_at, last_scan_id) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET last_complete_scan_at=excluded.last_complete_scan_at, last_scan_id=excluded.last_scan_id").run(now, scanId ?? null)
      this.db.exec("COMMIT")
      return "committed"
    } catch (error) {
      this.db.exec("ROLLBACK")
      throw error
    }
  }

  listObserved(workspace?: string, now = Date.now()): ActiveObservedActivity[] {
    this.db.prepare("DELETE FROM observed_process_history WHERE observed_at < ?").run(now - OBSERVED_RETENTION_MS)
    this.cleanupObservationBatches(now)
    if (this.getObserverStatus(now).stale) {
      this.db.exec("DELETE FROM observed_sessions; DELETE FROM observed_processes;")
      return []
    }
    const rows = this.db.prepare("SELECT * FROM observed_processes WHERE absent_scans < 2").all() as Array<Record<string, unknown>>
    return rows.filter((row) => workspace === undefined || row.cwd === null || workspacesOverlap(normalizeWorkspace(workspace), String(row.cwd))).map((row) => ({ source: "process-observer", confidence: "low", uid: Number(row.uid), username: String(row.username), workspace: row.cwd === null ? undefined : String(row.cwd), command: String(row.command), riskKind: String(row.risk_kind), pid: Number(row.pid), tty: row.tty === null ? undefined : String(row.tty), sourceAddress: row.source_address === null ? undefined : String(row.source_address), firstSeenAt: Number(row.first_seen_at), lastSeenAt: Number(row.last_seen_at), commandTruncated: Boolean(row.command_truncated) }))
  }

  cleanupExpired(now = Date.now()): void {
    this.db.prepare("UPDATE leases SET outcome = 'expired', expires_at = ? WHERE outcome IS NULL AND expires_at <= ?").run(now, now)
    this.db.prepare("DELETE FROM observed_process_history WHERE observed_at < ?").run(now - OBSERVED_RETENTION_MS)
    this.cleanupObservationBatches(now)
    if (this.getObserverStatus(now).stale) {
      this.db.exec("DELETE FROM observed_sessions; DELETE FROM observed_processes;")
    }
  }

  recordAudit(eventType: string, taskId: string | undefined, clientId: string | undefined, identity: StoreIdentity, payload: Record<string, unknown>, now = Date.now()): void {
    this.db.prepare("INSERT INTO audit_events(event_type, task_id, client_id, peer_uid, peer_username, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(eventType, taskId ?? null, clientId ?? null, identity.peerUid ?? null, identity.peerUsername ?? null, json(payload), now)
  }

  close(): void {
    this.pendingObservationScans.clear()
    this.db.close()
  }
}
