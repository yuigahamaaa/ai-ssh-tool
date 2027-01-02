import type { DetectedDialect } from "./detect.js"

const CACHE_TTL_MS = 10 * 60 * 1000
const cache = new Map<string, DetectedDialect>()
/** Live SSH session/connection holds keyed by distinct session identity. */
const sessionHolds = new Map<string, { hostId: string; dialect: DetectedDialect }>()
/** Session keys that currently reference a host cache entry. */
const cacheRefs = new Map<string, Set<string>>()
let cacheGeneration = 0
const pendingSessionTokens = new Map<string, Set<SessionDialectToken>>()

export interface SessionDialectToken {
  readonly sessionKey: string
  readonly cacheGeneration: number
  invalidated: boolean
}

/** Capture invalidation state before an async dialect probe. */
export function createSessionDialectToken(sessionKey: string): SessionDialectToken {
  const token: SessionDialectToken = { sessionKey, cacheGeneration, invalidated: false }
  let tokens = pendingSessionTokens.get(sessionKey)
  if (!tokens) {
    tokens = new Set()
    pendingSessionTokens.set(sessionKey, tokens)
  }
  tokens.add(token)
  return token
}

export function disposeSessionDialectToken(token: SessionDialectToken): void {
  const tokens = pendingSessionTokens.get(token.sessionKey)
  if (!tokens) return
  tokens.delete(token)
  if (tokens.size === 0) pendingSessionTokens.delete(token.sessionKey)
}

export function isSessionDialectTokenActive(token: SessionDialectToken): boolean {
  return !token.invalidated && token.cacheGeneration === cacheGeneration
}

export function getDialectCacheGeneration(): number {
  return cacheGeneration
}

export function hostIdOf(host: string, port: number, username: string): string {
  return `${username}@${host}:${port}`
}

export function getCachedDialect(id: string): DetectedDialect | undefined {
  const entry = cache.get(id)
  if (!entry) return undefined
  const refs = cacheRefs.get(id)
  // A cache entry referenced by a healthy live session binds to that session's
  // lifetime. Unreferenced entries keep the original 10 minute TTL and are
  // reprobed once expired.
  if (refs && refs.size > 0) return entry
  if (Date.now() - entry.detectedAt > CACHE_TTL_MS) {
    cache.delete(id)
    cacheRefs.delete(id)
    return undefined
  }
  return entry
}

export function putCachedDialect(id: string, detected: DetectedDialect): void {
  cache.set(id, detected)
}

/**
 * Bind a successful warm or fresh detection to one distinct connection/session.
 * Calling this again for the same session is idempotent (no extra hold and no
 * TTL refresh). The host cache key remains the external user@host:port id.
 */
export function bindSessionDialect(
  sessionKey: string,
  hostId: string,
  detected: DetectedDialect,
): DetectedDialect {
  const existing = sessionHolds.get(sessionKey)
  if (existing) {
    if (existing.hostId === hostId) return existing.dialect
    releaseSessionDialect(sessionKey)
  }
  const refsBefore = cacheRefs.get(hostId)?.size ?? 0
  if (!cache.has(hostId) || refsBefore === 0) {
    putCachedDialect(hostId, detected)
  }
  sessionHolds.set(sessionKey, { hostId, dialect: detected })
  let refs = cacheRefs.get(hostId)
  if (!refs) {
    refs = new Set()
    cacheRefs.set(hostId, refs)
  }
  refs.add(sessionKey)
  return detected
}

/** Bind only when the probe token is still current (not released/cleared). */
export function tryBindSessionDialect(
  sessionKey: string,
  hostId: string,
  detected: DetectedDialect,
  token: SessionDialectToken,
): DetectedDialect | undefined {
  if (token.sessionKey !== sessionKey || !isSessionDialectTokenActive(token)) return undefined
  return bindSessionDialect(sessionKey, hostId, detected)
}

/** Exact session binding lookup (ignores host cache TTL while the session lives). */
export function getSessionDialect(sessionKey: string): DetectedDialect | undefined {
  return sessionHolds.get(sessionKey)?.dialect
}

/** Most recently bound live session dialect for an external host id. */
export function getSessionDialectForHost(hostId: string): DetectedDialect | undefined {
  let found: DetectedDialect | undefined
  for (const hold of sessionHolds.values()) {
    if (hold.hostId === hostId) found = hold.dialect
  }
  return found
}

/** Explicitly release one session's hold. Idempotent; never touches other sessions. */
export function releaseSessionDialect(sessionKey: string): boolean {
  // Invalidate any in-flight probe for this session even when no hold exists yet.
  const tokens = pendingSessionTokens.get(sessionKey)
  if (tokens) {
    for (const token of tokens) token.invalidated = true
  }
  const hold = sessionHolds.get(sessionKey)
  if (!hold) return false
  sessionHolds.delete(sessionKey)
  const refs = cacheRefs.get(hold.hostId)
  if (refs) {
    refs.delete(sessionKey)
    if (refs.size === 0) cacheRefs.delete(hold.hostId)
  }
  // Keep the host cache entry so an unreferenced entry still obeys its
  // original detectedAt expiry instead of being silently extended.
  return true
}

/** Clear both layers: the host cache and all live session holds. */
export function clearDialectCache(): void {
  cacheGeneration++
  for (const tokens of pendingSessionTokens.values()) {
    for (const token of tokens) token.invalidated = true
  }
  cache.clear()
  cacheRefs.clear()
  sessionHolds.clear()
}
