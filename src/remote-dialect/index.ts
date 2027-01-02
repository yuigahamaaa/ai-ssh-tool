import type { Client } from "ssh2"
import { log } from "../logger.js"
import { posixDialect } from "./posix.js"
import { powershellDialect } from "./powershell.js"
import { cmdDialect } from "./cmd.js"
import { probeAndDetect, type DetectedDialect } from "./detect.js"
import {
  getCachedDialect,
  putCachedDialect,
  hostIdOf,
  getSessionDialect,
  getSessionDialectForHost,
  getDialectCacheGeneration,
} from "./cache.js"
import type { DialectKind, DialectSpec } from "./types.js"

export type { DialectKind, DialectSpec } from "./types.js"
export { posixDialect } from "./posix.js"
export { powershellDialect } from "./powershell.js"
export { cmdDialect } from "./cmd.js"
export { classifyProbeOutput, probeAndDetect, type DetectedDialect } from "./detect.js"
export {
  clearDialectCache,
  getCachedDialect,
  bindSessionDialect,
  releaseSessionDialect,
  getSessionDialect,
  getSessionDialectForHost,
  createSessionDialectToken,
  disposeSessionDialectToken,
  isSessionDialectTokenActive,
  tryBindSessionDialect,
  getDialectCacheGeneration,
  type SessionDialectToken,
} from "./cache.js"

/** P4：三方言全部落地，按探测/hint 结果选择。 */
function dialectForKind(kind: DialectKind): DialectSpec {
  switch (kind) {
    case "powershell":
      return powershellDialect
    case "cmd":
      return cmdDialect
    default:
      return posixDialect
  }
}

function resolveCachedKind(sessionKey?: string): DialectKind | undefined {
  if (!sessionKey) return undefined
  const exact = getSessionDialect(sessionKey)
  if (exact) return exact.kind
  // External callers pass the preserved connection.getHostId() key; resolve
  // any healthy live session bound to that host before falling back to the
  // unreferenced host cache (which keeps its original TTL expiry/reprobe).
  const live = getSessionDialectForHost(sessionKey)
  if (live) return live.kind
  return getCachedDialect(sessionKey)?.kind
}

/** 返回远端方言：hint > 会话绑定 > 活主机缓存 > posix 兜底。 */
export function getDialect(
  sessionKey?: string,
  hint?: "posix" | "powershell" | "cmd",
): DialectSpec {
  const kind = hint ?? resolveCachedKind(sessionKey) ?? "posix"
  return dialectForKind(kind)
}

export interface DetectAndCacheOptions {
  /** Returns false when the originating SSH session is no longer healthy. */
  isActive?: () => boolean
}

/** 探测并缓存（幂等：新鲜/被会话引用的缓存直接返回）。 */
export async function detectAndCache(
  client: Client,
  host: string,
  port: number,
  username: string,
  options?: DetectAndCacheOptions,
): Promise<DetectedDialect> {
  const id = hostIdOf(host, port, username)
  const generation = getDialectCacheGeneration()
  if (options?.isActive && !options.isActive()) {
    return { kind: "posix", detectedAt: Date.now() }
  }
  const fresh = getCachedDialect(id)
  if (fresh) return fresh
  const detected = await probeAndDetect(client, 2000, options?.isActive)
  if (options?.isActive && !options.isActive()) {
    // Session disappeared while probing: do not publish a cache entry or
    // leave a session hold that could outlive the disconnected connection.
    log("dialect", `probe result discarded for ${id}: session is no longer active`)
    return detected
  }
  if (getDialectCacheGeneration() !== generation) {
    log("dialect", `probe result discarded for ${id}: dialect cache was cleared while probing`)
    return detected
  }
  putCachedDialect(id, detected)
  log("dialect", `detected ${detected.kind}${detected.sub ? `/${detected.sub}` : ""} for ${id}`)
  return detected
}
