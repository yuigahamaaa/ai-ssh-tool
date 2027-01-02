/**
 * File Transfer - upload/download files and folders via SSH
 *
 * Supports:
 * - Single file streaming (large files, no full memory load)
 * - Folder: compress → transfer → decompress (tar + gzip)
 * - Progress callbacks
 * - Multiple files in one batch
 */

import type { Client, SFTPWrapper, Stats } from "ssh2"
import { spawn } from "child_process"
import { createReadStream, createWriteStream, statSync, lstatSync, readdirSync, existsSync, mkdirSync, mkdtempSync, realpathSync, readlinkSync, symlinkSync, writeFileSync } from "fs"
import { readFile } from "fs/promises"
import { basename, dirname, join, posix as pathPosix } from "path"
import { tmpdir } from "os"
import { createHash, randomUUID } from "crypto"
import { Readable, Writable, Transform } from "stream"
import { pipeline } from "stream/promises"
import iconv from "iconv-lite"
import { shellQuote } from "./shell-quote.js"
import { getDialect } from "./remote-dialect/index.js"
import {
  TransferDeadline, TransferOutcomeUnknownError, bestEffort, checkOverwrite, confirmedSftpFailure,
  publishLocal, publishRemote, removeLocal, removeLocalTree, stagingPath, type PathState, type Target,
} from "./transfer-publication.js"
import type { CoordinationMetadata } from "./coordinator/task-scope.js"

const DEFAULT_FILE_TRANSFER_TIMEOUT_MS = 2 * 60 * 1000
const DEFAULT_FOLDER_TRANSFER_TIMEOUT_MS = 5 * 60 * 1000

export interface TransferProgress {
  filename: string
  transferred: number
  total: number
  percent: number
}

export interface TransferResult {
  success: boolean
  /** Back-compatible final destination path. Prefer finalPath in new callers. */
  path: string
  /** The actual file/folder path that was written, skipped, renamed, or backed up. */
  finalPath?: string
  /** The caller-requested destination before directory basename resolution or rename. */
  requestedPath?: string
  /** Local or remote source path, depending on transfer direction. */
  sourcePath?: string
  /** What happened to the transfer. */
  action?: "uploaded" | "downloaded" | "skipped" | "failed"
  targetType?: "file" | "directory"
  overwriteStrategy?: OverwriteStrategy
  skipped?: boolean
  overwritten?: boolean
  renamed?: boolean
  backupPath?: string
  sourceBytes?: number
  bytesTransferred?: number
  checksum?: {
    algorithm: "sha256"
    source?: string
    destination?: string
  }
  verification?: {
    sizeMatched: boolean
    checksumMatched?: boolean
  }
  size: number
  duration: number
  error?: string
  outcome?: "unknown"
  /** Optional remote coordination outcome attached when coordination is enabled. */
  coordination?: CoordinationMetadata
}

export interface FolderTransferOptions {
  onProgress?: (progress: TransferProgress) => void
  /** Compression level 1-9, default 6 */
  compressionLevel?: number
  /** Timeout for the entire operation in ms, default 5 minutes */
  timeout?: number
  /** Overwrite existing files on destination */
  overwrite?: OverwriteStrategy
  /** File size threshold for streaming vs direct read/write (default: 10MB) */
  fileSizeThreshold?: number
  /** Skip symbolic links */
  skipSymlinks?: boolean
  /** Follow symbolic links (resolve target) */
  followSymlinks?: boolean
  /** Line ending for text files: auto|lf|crlf|binary */
  lineEnding?: "auto" | "lf" | "crlf" | "binary"
  /** File encoding for text files: auto|utf8|gbk|latin1 */
  encoding?: "auto" | "utf8" | "gbk" | "latin1"
  /** Source file encoding (download: remote encoding; upload: local encoding). auto=utf-8 */
  sourceEncoding?: "auto" | "utf8" | "gbk" | "latin1"
  /** 远端方言缓存键（user@host:port），用于选择远端 shell 方言与推断换行符。 */
  sessionKey?: string
  /** Confirmation override for remote coordination conflicts. */
  force?: boolean
}

export type OverwriteStrategy = boolean | "ask" | "skip" | "overwrite" | "rename" | "backup"

export interface FileTransferOptions {
  onProgress?: (progress: TransferProgress) => void
  /** File permissions (octal), default: preserve source or 0o644 */
  mode?: number
  /** Timeout in ms, default 2 minutes */
  timeout?: number
  /** Overwrite strategy */
  overwrite?: OverwriteStrategy
  /** File size threshold for streaming vs direct read/write (default: 10MB) */
  fileSizeThreshold?: number
  /** Skip symbolic links */
  skipSymlinks?: boolean
  /** Line ending for text files: auto|lf|crlf|binary */
  lineEnding?: "auto" | "lf" | "crlf" | "binary"
  /** File encoding for text files: auto|utf8|gbk|latin1 */
  encoding?: "auto" | "utf8" | "gbk" | "latin1"
  /** Source file encoding (download: remote encoding; upload: local encoding). auto=utf-8 */
  sourceEncoding?: "auto" | "utf8" | "gbk" | "latin1"
  /** 远端方言缓存键（user@host:port），用于选择远端 shell 方言与推断换行符。 */
  sessionKey?: string
}

class LineEndingTransform extends Transform {
  private leftover = ""

  constructor(private readonly target: "lf" | "crlf" | "binary") {
    super({ decodeStrings: false, readableObjectMode: true })
  }

  private normalize(text: string): string {
    return text.replace(/\r\n|\r|\n/g, this.target === "crlf" ? "\r\n" : "\n")
  }

  _transform(chunk: string, _encoding: BufferEncoding, callback: (error?: Error | null, data?: string) => void): void {
    const text = this.leftover + chunk
    this.leftover = text.endsWith("\r") ? "\r" : ""
    callback(null, this.normalize(this.leftover ? text.slice(0, -1) : text))
  }

  _flush(callback: (error?: Error | null, data?: string) => void): void {
    callback(null, this.normalize(this.leftover))
  }
}

/**
 * 根据转码选项构建 streaming transform 链。
 * 链路：[iconv.decodeStream(src)] → [LineEndingTransform] → [iconv.encodeStream(dst)]
 * 不需要的阶段跳过。返回 Transform 数组（可能为空，表示 passthrough）。
 */
function buildTransformChain(options?: FileTransferOptions): Transform[] {
  const chain: Transform[] = []
  if (!options?.lineEnding && !options?.encoding) {
    return chain
  }

  let lineEnding = options.lineEnding ?? "auto"
  const encoding = options.encoding ?? "auto"
  const sourceEncoding = options.sourceEncoding ?? "auto"

  if (lineEnding === "auto") {
    // 按远端方言推断换行符：Windows 系远端（PowerShell/cmd）文件为 CRLF
    lineEnding = getDialect(options?.sessionKey).kind !== "posix" ? "crlf" : "lf"
  }

  const srcEnc = sourceEncoding === "auto" ? "utf-8" : sourceEncoding
  const dstEnc = encoding === "auto" ? srcEnc : encoding
  const needEncodingConvert = srcEnc !== dstEnc
  const needLineEnding = lineEnding !== "binary"

  // 编码转换：如果需要把源编码 decode 成 string（用于换行符转换或目标编码不同）
  // 用 iconv.decodeStream。注意：即使只是换行符转换且源=目标=utf-8，我们也
  // 可以不 decode 直接在 Buffer 上做——但为统一走 string 路径，这里在
  // needLineEnding 或 needEncodingConvert 时都 decode。
  const needDecode = needEncodingConvert || needLineEnding
  if (needDecode) {
    // iconv 流的 TS 类型是 NodeJS.ReadWriteStream，运行时是 Transform 子类，需 cast。
    chain.push(iconv.decodeStream(srcEnc as any) as unknown as Transform)
  }
  if (needLineEnding) {
    chain.push(new LineEndingTransform(lineEnding as "lf" | "crlf" | "binary"))
  }
  if (needEncodingConvert) {
    chain.push(iconv.encodeStream(dstEnc as any) as unknown as Transform)
  } else if (needDecode && !needEncodingConvert) {
    // decode 了但不需要编码转换（源=目标），需要 encode 回原编码
    chain.push(iconv.encodeStream(srcEnc as any) as unknown as Transform)
  }
  return chain
}

function typeOf(mode: number): PathState["type"] {
  switch (mode & 0o170000) {
    case 0o100000: return "file"
    case 0o040000: return "directory"
    case 0o120000: return "symlink"
    default: return "other"
  }
}

function localState(path: string): PathState | undefined {
  try {
    const stat = lstatSync(path)
    return {
      type: typeOf(stat.mode),
      version: [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeMs, stat.ctimeMs].join(":"),
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return
    throw err
  }
}

function endSftp(sftp?: SFTPWrapper): void {
  try { sftp?.end() } catch { /* closing the channel cannot mask a transfer result */ }
}

async function withSftp<T>(
  client: Client, deadline: TransferDeadline, use: (sftp: SFTPWrapper) => Promise<T>,
): Promise<T> {
  const sftp = await deadline.run("SFTP open", (signal) => new Promise<SFTPWrapper>((resolve, reject) => {
    client.sftp((err, channel) => {
      if (signal.aborted || err) {
        endSftp(channel)
        if (err) reject(new Error(`Failed to open SFTP: ${err.message}`, { cause: err }))
      } else {
        resolve(channel)
      }
    })
  }))
  try {
    return await use(sftp)
  } finally {
    endSftp(sftp)
  }
}

type SftpCallback<T> = (error: Error | undefined, value: T) => void
function sftpRequest<T>(deadline: TransferDeadline, stage: string, send: (callback: SftpCallback<T>) => void): Promise<T> {
  return deadline.run(stage, () => new Promise<T>((resolve, reject) => {
    send((err, value) => err ? reject(err) : resolve(value))
  }))
}

function sftpCode(err: unknown): unknown {
  return (err as { code?: unknown })?.code
}

async function remoteStat(sftp: SFTPWrapper, path: string, deadline: TransferDeadline, follow = true): Promise<Stats | undefined> {
  // ssh2 implements LSTAT. STAT is sufficient for legacy SFTP adapters exposing only that method.
  const lstat = (sftp as SFTPWrapper & { lstat?: SFTPWrapper["stat"] }).lstat
  const inspect = follow ? sftp.stat : lstat ?? sftp.stat
  try {
    return await sftpRequest<Stats>(deadline, `SFTP stat ${path}`, (cb) => inspect.call(sftp, path, cb))
  } catch (error) {
    if (sftpCode(error) === 2 || sftpCode(error) === "ENOENT") return
    throw error
  }
}

async function remoteState(sftp: SFTPWrapper, path: string, deadline: TransferDeadline): Promise<PathState | undefined> {
  const stats = await remoteStat(sftp, path, deadline, false)
  return stats && {
    type: typeOf(stats.mode),
    version: [stats.mode, stats.size, stats.mtime, stats.uid, stats.gid].join(":"),
  }
}

function checkLocalOverwrite(
  path: string, strategy: OverwriteStrategy, type: "file" | "directory", deadline: TransferDeadline,
): Promise<Target> {
  return checkOverwrite(path, strategy, type, async (candidate) => {
    deadline.remaining("Local destination preflight")
    return localState(candidate)
  })
}

async function publishRemoteTarget(
  sftp: SFTPWrapper, stage: string, target: Target, deadline: TransferDeadline,
  cleanup: (path: string) => Promise<void>,
): Promise<void> {
  return publishRemote(stage, target, deadline, (path) => remoteState(sftp, path, deadline),
    (from, to, phase) => sftpRequest<void>(deadline, phase, (cb) => sftp.rename(from, to, cb)), cleanup)
}

function remotePath(path: string, sessionKey?: string): string {
  return getDialect(sessionKey).kind === "posix" ? path : path.replace(/\\/g, "/")
}

function remoteBasename(path: string, sessionKey?: string): string {
  return pathPosix.basename(remotePath(path, sessionKey))
}

function folderTarget(path: string): string {
  const trimmed = path.replace(/\/+$/, "")
  const name = pathPosix.basename(trimmed)
  if (!name || name === "." || name === ".." || /^[A-Za-z]:$/.test(name)) {
    throw new Error(`Cannot publish a directory at ${path}`)
  }
  return trimmed
}

type TransferBytes = {
  sourceBytes: number
  bytesTransferred: number
  checksum: NonNullable<TransferResult["checksum"]>
  verification: NonNullable<TransferResult["verification"]>
  size: number
}

function byteMeter(progress?: (count: number) => void) {
  let bytes = 0
  const hash = createHash("sha256")
  return {
    stream: new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        try {
          bytes += chunk.length
          hash.update(chunk)
          progress?.(bytes)
          callback(null, chunk)
        } catch (error) {
          callback(error as Error)
        }
      },
    }),
    result: () => ({ bytes, digest: hash.digest("hex") }),
  }
}

function progressReporter(options: FileTransferOptions | undefined, filename: string, total: number) {
  if (options?.onProgress && total > 0) {
    return (transferred: number) => options.onProgress!({
      filename, transferred, total, percent: Math.min(100, Math.round((transferred / total) * 100)),
    })
  }
}

async function copyAndVerify(
  readSource: (signal: AbortSignal) => Promise<Readable> | Readable,
  writeStage: () => Writable, readStage: () => Readable,
  expected: number, filename: string, direction: "upload" | "download",
  options: FileTransferOptions | undefined, deadline: TransferDeadline,
): Promise<TransferBytes> {
  const input = byteMeter(progressReporter(options, filename, expected))
  const output = byteMeter()
  await deadline.run(`${direction} data`, async (signal) => {
    const source = await readSource(signal)
    try {
      signal.throwIfAborted()
      const transformations = buildTransformChain(options)
      await pipeline([source, input.stream, ...transformations, output.stream, writeStage()], { signal })
    } finally {
      source.destroy()
    }
  })
  const received = input.result()
  const written = output.result()
  if (received.bytes !== expected) throw new Error(`Source size changed for ${filename}: expected ${expected}, read ${received.bytes}`)

  const verified = byteMeter()
  await deadline.run(`${direction} checksum verification`, (signal) =>
    pipeline(readStage(), verified.stream, new Writable({ write(_data, _encoding, cb) { cb() } }), { signal }))
  const readBack = verified.result()
  if (written.bytes !== readBack.bytes || written.digest !== readBack.digest) {
    throw new Error(`Staged data failed size or checksum verification for ${filename}`)
  }
  return {
    size: received.bytes, sourceBytes: received.bytes, bytesTransferred: written.bytes,
    checksum: { algorithm: "sha256", source: received.digest, destination: readBack.digest },
    verification: { sizeMatched: true, checksumMatched: true },
  }
}

function uploadData(
  sftp: SFTPWrapper, source: string, stage: string, deadline: TransferDeadline, options?: FileTransferOptions,
  onStageOpened?: () => void,
): Promise<TransferBytes> {
  const stats = statSync(source)
  if (!stats.isFile()) throw new Error(`Local path is not a regular file: ${source}`)
  const size = stats.size
  const threshold = options?.fileSizeThreshold ?? 10 * 1024 * 1024
  // For small inputs one read preserves the direct path, with the same conversion and verification as streaming.
  return copyAndVerify(
    async (signal) => size <= threshold ? Readable.from([await readFile(source, { signal })]) : createReadStream(source),
    () => {
      const stream = sftp.createWriteStream(stage, { flags: "wx", mode: options?.mode ?? stats.mode })
      if (onStageOpened) stream.once("open", onStageOpened)
      return stream
    },
    () => sftp.createReadStream(stage), size, basename(source), "upload", options, deadline,
  )
}

async function downloadData(
  sftp: SFTPWrapper, source: string, stage: string, deadline: TransferDeadline,
  options?: FileTransferOptions, sourceStat?: Stats, onStageOpened?: () => void,
): Promise<TransferBytes> {
  const stats = sourceStat ?? await remoteStat(sftp, source, deadline)
  if (!stats) throw new Error(`Remote file not found: ${source}`)
  if (typeOf(stats.mode) !== "file") throw new Error(`Remote path is not a regular file: ${source}`)
  return copyAndVerify(
    () => sftp.createReadStream(source),
    () => {
      const stream = createWriteStream(stage, { flags: "wx", mode: options?.mode ?? (stats.mode & 0o777) })
      if (onStageOpened) stream.once("open", onStageOpened)
      return stream
    },
    () => createReadStream(stage), Number(stats.size), remoteBasename(source, options?.sessionKey), "download", options, deadline,
  )
}

function result(
  source: string, requested: string, target: Target, path: string, type: "directory" | "file",
  start: number, action: "uploaded" | "downloaded", bytes?: TransferBytes,
): TransferResult {
  return {
    success: true, path, finalPath: target.path, requestedPath: requested, sourcePath: source, targetType: type,
    action: target.skip ? "skipped" : action, skipped: target.skip, overwriteStrategy: target.strategy,
    renamed: target.renamed, overwritten: Boolean(target.prior && !target.backupPath && !target.skip),
    backupPath: target.backupPath, duration: Date.now() - start, size: 0, ...bytes,
  }
}

function unlinkRemote(sftp: SFTPWrapper, path: string, deadline: TransferDeadline): Promise<void> {
  return sftpRequest<void>(deadline, `SFTP unlink ${path}`, (cb) => sftp.unlink(path, cb))
}

async function uploadFileWithSftp(
  sftp: SFTPWrapper, localPath: string, requested: string, options: FileTransferOptions | undefined,
  deadline: TransferDeadline, start: number,
): Promise<TransferResult> {
  const remote = remotePath(requested, options?.sessionKey)
  const strategy = options?.overwrite ?? "overwrite"
  const inspect = (path: string) => remoteState(sftp, path, deadline)
  const dest = remote.endsWith("/") || (await inspect(remote))?.type === "directory"
    ? pathPosix.join(remote, basename(localPath))
    : remote
  const target = await checkOverwrite(dest, strategy, "file", inspect)
  if (target.skip) return result(localPath, requested, target, target.path, "file", start, "uploaded")
  if (typeof sftp.rename !== "function") throw new Error("SFTP server does not support safe rename")

  const stage = stagingPath(target.path)
  let owned = false
  let retainStage = false
  try {
    const bytes = await uploadData(sftp, localPath, stage, deadline, options, () => { owned = true })
    owned = true
    await publishRemoteTarget(sftp, stage, target, deadline, (path) => unlinkRemote(sftp, path, deadline))
    retainStage = true // renamed to the destination
    return result(localPath, requested, target, target.path, "file", start, "uploaded", bytes)
  } catch (error) {
    retainStage = error instanceof TransferOutcomeUnknownError
    throw error
  } finally {
    if (owned && !retainStage) await bestEffort(() => unlinkRemote(sftp, stage, deadline))
  }
}

export async function uploadFile(
  client: Client, localPath: string, remotePath: string, options?: FileTransferOptions,
): Promise<TransferResult> {
  const start = Date.now()
  const deadline = new TransferDeadline(options?.timeout ?? DEFAULT_FILE_TRANSFER_TIMEOUT_MS)
  if (options?.skipSymlinks && lstatSync(localPath).isSymbolicLink()) {
    const target = { path: remotePath, strategy: options.overwrite ?? "overwrite", skip: true }
    return result(localPath, remotePath, target, remotePath, "file", start, "uploaded")
  }
  statSync(localPath)
  return withSftp(client, deadline, (sftp) => uploadFileWithSftp(sftp, localPath, remotePath, options, deadline, start))
}

function resolveLocalFileTarget(source: string, localPath: string, sessionKey?: string): string {
  if (localPath.endsWith("/") || localPath.endsWith("\\") || (existsSync(localPath) && statSync(localPath).isDirectory())) {
    return join(localPath, remoteBasename(source, sessionKey))
  }
  return localPath
}

async function downloadFileWithSftp(
  sftp: SFTPWrapper, remote: string, requested: string, target: Target,
  options: FileTransferOptions | undefined, deadline: TransferDeadline, start: number,
): Promise<TransferResult> {
  if (options?.skipSymlinks && (await remoteState(sftp, remote, deadline))?.type === "symlink") {
    return result(remote, requested, { ...target, skip: true }, target.path, "file", start, "downloaded")
  }
  const stage = stagingPath(target.path, true)
  mkdirSync(dirname(target.path), { recursive: true })
  let owned = false
  let retainStage = false
  try {
    const bytes = await downloadData(sftp, remote, stage, deadline, options, undefined, () => { owned = true })
    await publishLocal(stage, target, "file", deadline, localState)
    retainStage = true
    return result(remote, requested, target, target.path, "file", start, "downloaded", bytes)
  } catch (error) {
    retainStage = error instanceof TransferOutcomeUnknownError
    throw error
  } finally {
    if (owned && !retainStage) removeLocal(stage)
  }
}

async function localFileTarget(source: string, requested: string, deadline: TransferDeadline, options?: FileTransferOptions) {
  const path = resolveLocalFileTarget(source, requested, options?.sessionKey)
  return checkLocalOverwrite(path, options?.overwrite ?? "overwrite", "file", deadline)
}

export async function downloadFile(
  client: Client, remote: string, localPath: string, options?: FileTransferOptions,
): Promise<TransferResult> {
  const start = Date.now()
  const deadline = new TransferDeadline(options?.timeout ?? DEFAULT_FILE_TRANSFER_TIMEOUT_MS)
  const source = remotePath(remote, options?.sessionKey)
  const target = await localFileTarget(source, localPath, deadline, options)
  if (target.skip) return result(remote, localPath, target, target.path, "file", start, "downloaded")
  return withSftp(client, deadline, (sftp) => downloadFileWithSftp(sftp, source, localPath, target, options, deadline, start))
}

/** Validate archive paths before invoking the native extractor in a fresh directory. */
export function assertTarMembersWithin(members: string[], extractDir: string): void {
  const root = pathPosix.resolve(extractDir)
  for (const raw of members) {
    const member = raw.replace(/\r$/, "")
    if (member.includes("\\") || member.startsWith("/") || /^[A-Za-z]:/.test(member) || member.split("/").includes("..")) {
      throw new Error(`Archive member escapes target directory: ${member}`)
    }
    const joined = pathPosix.resolve(root, member)
    if (joined !== root && !joined.startsWith(root === "/" ? root : root + "/")) {
      throw new Error(`Archive member escapes target directory: ${member}`)
    }
  }
}

let tarSpawn: typeof spawn = spawn

/** Local tar subprocess seam for resource and timeout tests. */
export function setTarSpawn(spawnFn: typeof spawn | null): void {
  tarSpawn = spawnFn ?? spawn
}

type CommandResult = { code: number; stdout: string; stderr: string }

function runTar(args: string[], deadline: TransferDeadline): Promise<CommandResult> {
  return deadline.run("Local tar", (signal) => new Promise((resolve, reject) => {
    const useProcessGroup = tarSpawn === spawn && process.platform !== "win32"
    const child = tarSpawn("tar", args, { stdio: ["ignore", "pipe", "pipe"], detached: useProcessGroup })
    const kill = (signal: NodeJS.Signals) => {
      try {
        if (useProcessGroup && child.pid) process.kill(-child.pid, signal)
        else child.kill(signal)
      } catch { /* child may have exited */ }
    }
    let stdout = ""
    let stderr = ""
    let backstop: ReturnType<typeof setTimeout> | undefined
    const stop = () => {
      if (backstop) return
      kill("SIGTERM")
      backstop = setTimeout(() => kill("SIGKILL"), 500)
      backstop.unref()
    }
    signal.addEventListener("abort", stop, { once: true })
    const finish = () => {
      clearTimeout(backstop)
      signal.removeEventListener("abort", stop)
    }
    child.stdout?.setEncoding?.("utf8")
    child.stdout?.on("data", (data: Buffer | string) => {
      if (backstop) return
      stdout += data.toString()
      if (stdout.length > 10 * 1024 * 1024) {
        stop()
        reject(new Error("Tar listing exceeded the output limit"))
      }
    })
    child.stderr?.on("data", (data: Buffer) => { if (stderr.length < 65536) stderr += data.toString() })
    child.once("error", (error) => { finish(); reject(error) })
    child.once("close", (code) => { finish(); resolve({ code: code ?? 1, stdout, stderr }) })
  }))
}

function execTarCommand(client: Client, command: string, deadline: TransferDeadline, stage: string): Promise<CommandResult> {
  // Only POSIX tar uses exec. Keep timeout cancellation and late-channel cleanup local to the transfer.
  return deadline.run(stage, (signal) => new Promise((resolve, reject) => {
    client.exec(command, (err, channel) => {
      if (err) { reject(err); return }
      const close = () => { try { channel.close() } catch { /* already closed */ } }
      channel.on("error", reject)
      if (signal.aborted) { close(); return }
      signal.addEventListener("abort", close, { once: true })
      let stdout = ""
      let stderr = ""
      channel.on("data", (data) => { if (stdout.length < 65536) stdout += data.toString() })
      channel.stderr.on("data", (data) => { if (stderr.length < 65536) stderr += data.toString() })
      channel.on("close", (code) => {
        signal.removeEventListener("abort", close)
        if (code === undefined) reject(new Error(`${stage}: SSH channel closed without confirmation`))
        else resolve({ code, stdout, stderr })
      })
    })
  }))
}

function commandOK(result: CommandResult, stage: string): void {
  if (result.code !== 0) throw new Error(`${stage}: ${result.stderr.trim() || `exit code ${result.code}`}`)
}

function validateCompressionLevel(level = 6): number {
  if (!Number.isInteger(level) || level < 1 || level > 9) {
    throw new Error(`compressionLevel must be an integer from 1 to 9 (got: ${level})`)
  }
  return level
}

function stageDirectory(sftp: SFTPWrapper, stage: string, deadline: TransferDeadline): Promise<void> {
  return sftpRequest<void>(deadline, `SFTP mkdir ${stage}`, (cb) => sftp.mkdir(stage, { mode: 0o700 }, cb))
}

async function makeRemoteParents(sftp: SFTPWrapper, path: string, deadline: TransferDeadline): Promise<void> {
  if (path === "." || path === "/" || /^[A-Za-z]:\/?$/.test(path)) return
  const isDirectory = async (entry: PathState | undefined) => {
    if (entry?.type === "directory") return true
    if (entry?.type !== "symlink") return false
    // An existing parent link (for example macOS /tmp) may resolve to
    // a directory. Publication still uses no-follow checks for the final path.
    const target = await remoteStat(sftp, path, deadline)
    return target !== undefined && typeOf(target.mode) === "directory"
  }
  const existing = await remoteState(sftp, path, deadline)
  if (await isDirectory(existing)) return
  if (existing) throw new Error(`Remote parent is not a directory: ${path}`)
  await makeRemoteParents(sftp, pathPosix.dirname(path), deadline)
  try {
    await stageDirectory(sftp, path, deadline)
  } catch (error) {
    if (!confirmedSftpFailure(error) || !await isDirectory(await remoteState(sftp, path, deadline))) throw error
  }
}

function isSafeName(name: string, windows: boolean): boolean {
  return Boolean(name && name !== "." && name !== ".." && !name.includes("/") &&
    !name.includes("\0") && (!windows || (!name.includes("\\") && !name.includes(":") &&
      !/[. ]$/.test(name) && !/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(name))))
}

async function readRemoteDirectory(sftp: SFTPWrapper, path: string, deadline: TransferDeadline) {
  const list = await sftpRequest<import("ssh2").DirEntry[]>(deadline, `SFTP readdir ${path}`, (cb) => sftp.readdir(path, cb))
  return list.filter(({ filename }) => filename !== "." && filename !== "..")
}

async function removeRemoteTree(sftp: SFTPWrapper, path: string, deadline: TransferDeadline, windows = false): Promise<void> {
  for (const entry of await readRemoteDirectory(sftp, path, deadline)) {
    if (!isSafeName(entry.filename, windows)) throw new Error(`Unsafe SFTP cleanup entry: ${entry.filename}`)
    const child = pathPosix.join(path, entry.filename)
    // Recheck with LSTAT before recursing. Symlinks are unlinked, never followed.
    if ((await remoteState(sftp, child, deadline))?.type === "directory") {
      await removeRemoteTree(sftp, child, deadline, windows)
    } else {
      await unlinkRemote(sftp, child, deadline)
    }
  }
  await sftpRequest<void>(deadline, `SFTP rmdir ${path}`, (cb) => sftp.rmdir(path, cb))
}

/**
 * Overlay the new tree on the old one without opening the active destination
 * for write. Descend only through directories, never through a symlink in
 * either tree. A conflicting incoming node wins, as it did during overwrite.
 */
async function mergeMissingEntries(
  original: string, staged: string, deadline: TransferDeadline,
  ops: {
    inspect: (path: string) => Promise<PathState | undefined>
    list: (path: string) => Promise<string[]>
    join: (root: string, name: string) => string
    mkdir: (path: string) => Promise<void>
    copy: (source: string, destination: string, type: PathState["type"]) => Promise<void>
    windows: boolean
  },
): Promise<void> {
  const snapshot: Array<{ path: string; state: PathState }> = []
  const walk = async (oldDir: string, newDir: string): Promise<void> => {
    deadline.remaining("Directory merge")
    const state = await ops.inspect(oldDir)
    if (state?.type !== "directory") throw new Error(`Directory changed during transfer: ${oldDir}`)
    snapshot.push({ path: oldDir, state })
    for (const name of await ops.list(oldDir)) {
      if (!isSafeName(name, ops.windows)) throw new Error(`Unsafe directory entry: ${name}`)
      const source = ops.join(oldDir, name)
      const destination = ops.join(newDir, name)
      const prior = await ops.inspect(source)
      if (!prior) throw new Error(`Directory entry disappeared during transfer: ${source}`)
      const incoming = await ops.inspect(destination)
      if (prior.type === "directory" && (!incoming || incoming.type === "directory")) {
        if (!incoming) await ops.mkdir(destination)
        await walk(source, destination)
      } else if (!incoming) {
        snapshot.push({ path: source, state: prior })
        await ops.copy(source, destination, prior.type)
      }
    }
  }
  await walk(original, staged)
  for (const { path, state } of snapshot) {
    const current = await ops.inspect(path)
    if (state.type !== current?.type || state.version !== current.version) {
      throw new Error(`Directory changed during transfer: ${path}`)
    }
  }
}

function mergeLocalTree(original: string, staged: string, deadline: TransferDeadline): Promise<void> {
  return mergeMissingEntries(original, staged, deadline, {
    inspect: async (path) => { deadline.remaining("Local directory merge"); return localState(path) },
    list: async (path) => readdirSync(path),
    join, mkdir: async (path) => { mkdirSync(path) },
    windows: process.platform === "win32",
    copy: async (from, to, type) => {
      if (type === "symlink") {
        symlinkSync(readlinkSync(from), to)
      } else if (type === "file") {
        const stat = lstatSync(from)
        if (!stat.isFile()) throw new Error(`Old local file changed type: ${from}`)
        await copyAndVerify(() => createReadStream(from), () => createWriteStream(to, { flags: "wx", mode: stat.mode }),
          () => createReadStream(to), stat.size, basename(from), "download", undefined, deadline)
      } else {
        throw new Error(`Cannot safely preserve special file: ${from}`)
      }
    },
  })
}

function mergeRemoteTree(sftp: SFTPWrapper, original: string, staged: string, deadline: TransferDeadline, windows: boolean): Promise<void> {
  const links = sftp as SFTPWrapper & {
    readlink?(path: string, cb: SftpCallback<string>): void
    symlink?(target: string, path: string, cb: SftpCallback<void>): void
  }
  return mergeMissingEntries(original, staged, deadline, {
    inspect: (path) => remoteState(sftp, path, deadline),
    list: async (path) => (await readRemoteDirectory(sftp, path, deadline)).map((entry) => entry.filename),
    join: pathPosix.join, mkdir: (path) => stageDirectory(sftp, path, deadline), windows,
    copy: async (from, to, type) => {
      if (type === "symlink" && links.readlink && links.symlink) {
        const target = await sftpRequest<string>(deadline, `SFTP readlink ${from}`, (cb) => links.readlink!(from, cb))
        await sftpRequest<void>(deadline, `SFTP symlink ${to}`, (cb) => links.symlink!(target, to, cb))
      } else if (type === "file") {
        const stats = await remoteStat(sftp, from, deadline, false)
        if (!stats || typeOf(stats.mode) !== "file") throw new Error(`Old remote file changed type: ${from}`)
        await copyAndVerify(() => sftp.createReadStream(from),
          () => sftp.createWriteStream(to, { flags: "wx", mode: stats.mode & 0o777 }),
          () => sftp.createReadStream(to), stats.size, pathPosix.basename(from), "upload", undefined, deadline)
      } else {
        throw new Error(`Cannot safely preserve old remote entry: ${from}`)
      }
    },
  })
}

function folderProgress(options: FolderTransferOptions | undefined, label: string) {
  return options?.onProgress && ((p: TransferProgress) => options.onProgress!({ ...p, filename: label }))
}

function directoryBytes() {
  let sourceBytes = 0
  let bytesTransferred = 0
  return {
    add(file: TransferBytes) { sourceBytes += file.sourceBytes; bytesTransferred += file.bytesTransferred },
    result(): TransferBytes {
      return { sourceBytes, bytesTransferred, size: sourceBytes, checksum: { algorithm: "sha256" },
        verification: { sizeMatched: true, checksumMatched: true } }
    },
  }
}

async function uploadFolderTree(
  sftp: SFTPWrapper, local: string, stage: string, deadline: TransferDeadline, options?: FolderTransferOptions,
): Promise<TransferBytes> {
  const totals = directoryBytes()
  const ancestors = new Set<string>()
  const walk = async (dir: string, target: string, prefix: string): Promise<void> => {
    deadline.remaining("Local directory traversal")
    const real = realpathSync(dir)
    if (ancestors.has(real)) throw new Error(`Symbolic link cycle: ${dir}`)
    ancestors.add(real)
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        deadline.remaining("Local directory traversal")
        if (!isSafeName(entry.name, true)) throw new Error(`Unsafe Windows destination name: ${entry.name}`)
        if (entry.isSymbolicLink() && (options?.skipSymlinks || !options?.followSymlinks)) continue
        const source = join(dir, entry.name)
        const destination = pathPosix.join(target, entry.name)
        const rel = prefix + entry.name
        if (statSync(source).isDirectory()) {
          await stageDirectory(sftp, destination, deadline)
          await walk(source, destination, rel + "/")
        } else {
          totals.add(await uploadData(sftp, source, destination, deadline, {
            ...options, onProgress: folderProgress(options, rel),
          }))
        }
      }
    } finally {
      ancestors.delete(real)
    }
  }
  await walk(local, stage, "")
  return totals.result()
}

async function downloadFolderTree(
  sftp: SFTPWrapper, remote: string, stage: string, deadline: TransferDeadline, options?: FolderTransferOptions,
): Promise<TransferBytes> {
  const totals = directoryBytes()
  const walk = async (dir: string, local: string, prefix: string): Promise<void> => {
    for (const entry of await readRemoteDirectory(sftp, dir, deadline)) {
      deadline.remaining("Remote directory traversal")
      if (!isSafeName(entry.filename, true)) throw new Error(`Unsafe SFTP entry: ${entry.filename}`)
      const source = pathPosix.join(dir, entry.filename)
      const destination = join(local, entry.filename)
      const rel = prefix + entry.filename
      const stats = await remoteStat(sftp, source, deadline, false)
      if (!stats) throw new Error(`SFTP entry disappeared: ${source}`)
      if (typeOf(stats.mode) === "symlink") {
        if (options?.skipSymlinks) continue
        if (options?.followSymlinks) throw new Error(`Following remote directory symlinks over SFTP is unsupported: ${source}`)
        continue
      }
      if (typeOf(stats.mode) === "directory") {
        mkdirSync(destination)
        await walk(source, destination, rel + "/")
      } else {
        totals.add(await downloadData(sftp, source, destination, deadline, {
          ...options, onProgress: folderProgress(options, rel),
        }, stats))
      }
    }
  }
  await walk(remote, stage, "")
  return totals.result()
}

async function inspectArchive(archive: string, stage: string, deadline: TransferDeadline): Promise<void> {
  // Tar's own traversal/link protections remain active. Validation also rejects absolute
  // member names before extraction and prevents Windows path separators being reinterpreted.
  const list = await runTar(["-tzf", archive], deadline)
  commandOK(list, "Failed to inspect archive members")
  assertTarMembersWithin(list.stdout.split("\n"), stage.replace(/\\/g, "/"))
}

async function compressLocal(local: string, archive: string, options: FolderTransferOptions | undefined, deadline: TransferDeadline) {
  let args = [...(options?.followSymlinks ? ["-h"] : []), "-C", local, "."]
  if (options?.skipSymlinks) {
    const names = ["."]
    const walk = (parent: string) => {
      deadline.remaining("Local tar traversal")
      for (const entry of readdirSync(join(local, parent), { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue
        const child = parent + "/" + entry.name
        names.push(child)
        if (entry.isDirectory()) walk(child)
      }
    }
    walk(".")
    const list = join(dirname(archive), "members")
    writeFileSync(list, names.join("\0") + "\0")
    args = ["-C", local, "--null", "--no-recursion", "-T", list]
  }
  const level = validateCompressionLevel(options?.compressionLevel)
  const preferred = await runTar(["-I", `gzip -${level}`, "-cf", archive, ...args], deadline)
  if (preferred.code !== 0) commandOK(await runTar(["-czf", archive, ...args], deadline), "Failed to compress")
}

async function uploadFolderTar(
  client: Client, sftp: SFTPWrapper, local: string, stage: string, deadline: TransferDeadline, options?: FolderTransferOptions,
): Promise<TransferBytes> {
  const work = mkdtempSync(join(tmpdir(), "ssh-upload-"))
  const archive = join(work, "archive.tar.gz")
  const remoteArchive = stagingPath(stage)
  let remoteWorkStarted = false
  try {
    await compressLocal(local, archive, options, deadline)
    await inspectArchive(archive, stage, deadline)
    const bytes = await uploadData(sftp, archive, remoteArchive, deadline, {
      onProgress: folderProgress(options, `${basename(local)}/ (uploading archive)`),
    }, () => { remoteWorkStarted = true })
    remoteWorkStarted = true
    const extract = await execTarCommand(client,
      `tar -xzf ${shellQuote(remoteArchive)} -C ${shellQuote(stage)}`, deadline, "Remote extraction")
    commandOK(extract, `Failed to extract ${remoteArchive}`)
    return bytes
  } finally {
    removeLocal(work)
    if (remoteWorkStarted) await bestEffort(() => unlinkRemote(sftp, remoteArchive, deadline))
  }
}

async function downloadFolderTar(
  client: Client, sftp: SFTPWrapper, remote: string, stage: string, deadline: TransferDeadline, options?: FolderTransferOptions,
): Promise<TransferBytes> {
  const work = mkdtempSync(join(tmpdir(), "ssh-down-"))
  const remoteWork = `/tmp/.ssh-tool-${randomUUID()}`
  const remoteArchive = remoteWork + "/archive.tar.gz"
  const archive = join(work, "archive.tar.gz")
  let owned = false
  try {
    await stageDirectory(sftp, remoteWork, deadline)
    owned = true
    const level = validateCompressionLevel(options?.compressionLevel)
    const flags = options?.followSymlinks && !options.skipSymlinks ? "-h " : ""
    const root = shellQuote(remote.startsWith("-") ? "./" + remote : remote)
    let sourceArgs = `${flags}-C ${root} .`
    if (options?.skipSymlinks) {
      const list = shellQuote(remoteWork + "/members")
      const discover = await execTarCommand(client,
        `cd ${root} && find . ! -type l -print0 > ${list}`, deadline, "Remote tar traversal")
      commandOK(discover, "Failed to list members for remote archive")
      sourceArgs = `-C ${root} --null --no-recursion -T ${list}`
    }
    const compressed = await execTarCommand(client,
      `tar -I ${shellQuote(`gzip -${level}`)} -cf ${shellQuote(remoteArchive)} ${sourceArgs}`, deadline, "Remote compression")
    if (compressed.code !== 0) commandOK(await execTarCommand(client,
      `tar -czf ${shellQuote(remoteArchive)} ${sourceArgs}`, deadline, "Remote compression"), "Failed to compress remote folder")
    const bytes = await downloadData(sftp, remoteArchive, archive, deadline, {
      onProgress: folderProgress(options, `${pathPosix.basename(remote)}/ (downloading archive)`),
    })
    if (bytes.size === 0) throw new Error(`Remote archive is empty: ${remoteArchive}`)
    await inspectArchive(archive, stage, deadline)
    commandOK(await runTar(["-xzf", archive, "-C", stage], deadline), "Failed to extract archive")
    return bytes
  } finally {
    removeLocal(work)
    if (owned) await bestEffort(() => removeRemoteTree(sftp, remoteWork, deadline))
  }
}

function folderFailure(
  source: string, requested: string, target: Target | undefined, path: string,
  start: number, error: unknown, options?: FolderTransferOptions,
): TransferResult {
  return {
    success: false, path, finalPath: target?.path ?? path, requestedPath: requested, sourcePath: source,
    action: "failed", targetType: "directory", overwriteStrategy: target?.strategy ?? options?.overwrite,
    duration: Date.now() - start, size: 0, error: (error as Error).message,
    renamed: target?.renamed,
    ...(error instanceof TransferOutcomeUnknownError ? { outcome: "unknown", backupPath: target?.backupPath } : {}),
  }
}

export async function uploadFolder(
  client: Client, local: string, remote: string, options?: FolderTransferOptions,
): Promise<TransferResult> {
  const start = Date.now()
  const deadline = new TransferDeadline(options?.timeout ?? DEFAULT_FOLDER_TRANSFER_TIMEOUT_MS)
  validateCompressionLevel(options?.compressionLevel)
  let target: Target | undefined
  try {
    const path = folderTarget(remotePath(remote, options?.sessionKey))
    if (!statSync(local).isDirectory()) throw new Error(`Local path is not a directory: ${local}`)
    return await withSftp(client, deadline, async (sftp) => {
      const posix = getDialect(options?.sessionKey).kind === "posix"
      const inspect = (candidate: string) => remoteState(sftp, candidate, deadline)
      target = await checkOverwrite(path, options?.overwrite ?? "overwrite", "directory", inspect)
      if (target.skip) return result(local, remote, target, target.path, "directory", start, "uploaded")
      if (typeof sftp.rename !== "function") throw new Error("SFTP server does not support safe rename")
      const stage = stagingPath(target.path)
      const cleanup = (candidate: string) => removeRemoteTree(sftp, candidate, deadline, !posix)
      await makeRemoteParents(sftp, pathPosix.dirname(stage), deadline)
      await stageDirectory(sftp, stage, deadline)
      let retainStage = false
      try {
        const bytes = posix
          ? await uploadFolderTar(client, sftp, local, stage, deadline, options)
          : await uploadFolderTree(sftp, local, stage, deadline, options)
        if (target.prior && !target.backupPath) await mergeRemoteTree(sftp, target.path, stage, deadline, !posix)
        await publishRemoteTarget(sftp, stage, target, deadline, cleanup)
        retainStage = true
        return result(local, remote, target, target.path, "directory", start, "uploaded", bytes)
      } catch (error) {
        retainStage = error instanceof TransferOutcomeUnknownError
        throw error
      } finally {
        if (!retainStage) await bestEffort(() => cleanup(stage))
      }
    })
  } catch (error) {
    return folderFailure(local, remote, target, target?.path ?? remote, start, error, options)
  }
}

async function downloadFolderWithSftp(
  client: Client, sftp: SFTPWrapper, remote: string, local: string, deadline: TransferDeadline,
  start: number, options?: FolderTransferOptions,
): Promise<TransferResult> {
  const posix = getDialect(options?.sessionKey).kind === "posix"
  let target: Target | undefined
  try {
    const source = folderTarget(remotePath(remote, options?.sessionKey))
    const stats = await remoteStat(sftp, source, deadline)
    if (!stats || typeOf(stats.mode) !== "directory") throw new Error(`Remote path is not a directory: ${remote}`)
    const requested = join(local, pathPosix.basename(source))
    target = await checkLocalOverwrite(requested, options?.overwrite ?? "overwrite", "directory", deadline)
    const path = posix ? local : target.path
    if (target.skip) return result(remote, local, target, path, "directory", start, "downloaded")

    const stage = stagingPath(target.path, true)
    mkdirSync(dirname(stage), { recursive: true })
    mkdirSync(stage, { mode: 0o700 })
    let retainStage = false
    try {
      const bytes = posix
        ? await downloadFolderTar(client, sftp, source, stage, deadline, options)
        : await downloadFolderTree(sftp, source, stage, deadline, options)
      if (target.prior && !target.backupPath) await mergeLocalTree(target.path, stage, deadline)
      await publishLocal(stage, target, "directory", deadline, localState)
      retainStage = true
      return result(remote, local, target, path, "directory", start, "downloaded", bytes)
    } catch (error) {
      retainStage = error instanceof TransferOutcomeUnknownError
      throw error
    } finally {
      if (!retainStage) await removeLocalTree(stage, deadline)
    }
  } catch (error) {
    return folderFailure(remote, local, target, posix ? local : target?.path ?? local, start, error, options)
  }
}

export async function downloadFolder(
  client: Client, remote: string, local: string, options?: FolderTransferOptions,
): Promise<TransferResult> {
  const start = Date.now()
  const deadline = new TransferDeadline(options?.timeout ?? DEFAULT_FOLDER_TRANSFER_TIMEOUT_MS)
  validateCompressionLevel(options?.compressionLevel)
  try {
    return await withSftp(client, deadline, (sftp) => downloadFolderWithSftp(client, sftp, remote, local, deadline, start, options))
  } catch (error) {
    return folderFailure(remote, local, undefined, local, start, error, options)
  }
}

export async function upload(
  client: Client, local: string, remote: string, options?: FolderTransferOptions,
): Promise<TransferResult> {
  if (!existsSync(local)) throw new Error(`Local path does not exist: ${local}`)
  return statSync(local).isDirectory()
    ? uploadFolder(client, local, remote, options)
    : uploadFile(client, local, remote, options)
}

export async function download(
  client: Client, remote: string, local: string, options?: FolderTransferOptions,
): Promise<TransferResult> {
  const start = Date.now()
  // Classification uses the same budget as the selected transfer. Without an
  // explicit timeout retain the 5-minute folder and 2-minute file defaults.
  const classification = new TransferDeadline(options?.timeout ?? DEFAULT_FILE_TRANSFER_TIMEOUT_MS)
  const source = remotePath(remote, options?.sessionKey)
  return withSftp(client, classification, async (sftp) => {
    const stat = await remoteStat(sftp, source, classification)
    if (stat && typeOf(stat.mode) === "directory") {
      validateCompressionLevel(options?.compressionLevel)
      const deadline = options?.timeout === undefined
        ? new TransferDeadline(DEFAULT_FOLDER_TRANSFER_TIMEOUT_MS - (Date.now() - start))
        : classification
      return downloadFolderWithSftp(client, sftp, remote, local, deadline, start, options)
    }
    const target = await localFileTarget(source, local, classification, options)
    if (target.skip) return result(remote, local, target, target.path, "file", start, "downloaded")
    return downloadFileWithSftp(sftp, source, local, target, options, classification, start)
  })
}

export function transfer(
  client: Client, source: string, destination: string, direction: "up" | "down", options?: FolderTransferOptions,
): Promise<TransferResult> {
  return direction === "up" ? upload(client, source, destination, options) : download(client, source, destination, options)
}
