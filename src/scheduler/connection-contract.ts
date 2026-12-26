import { createHash } from "crypto"
import { ProfileManager } from "../profile-manager.js"
import type { SSHProfile } from "../types.js"
import type { AgentIdentity, HostIdentity, ScheduleRequest } from "./types.js"

export function profileToLegacyConfigJson(profile: SSHProfile): string {
  const chain = ProfileManager.chainFromProfile(profile)
  const target = chain[chain.length - 1]
  const gateways = chain.slice(0, -1)

  return JSON.stringify({
    gateways: gateways.map(g => ({
      host: g.host,
      port: g.port,
      username: g.auth.username,
      password: g.auth.password,
      privateKey: g.auth.privateKey,
      ...(g.strictHostKeyChecking !== undefined ? { strictHostKeyChecking: g.strictHostKeyChecking } : {}),
      ...(g.knownHostsPath !== undefined ? { knownHostsPath: g.knownHostsPath } : {}),
    })),
    target: {
      host: target.host,
      port: target.port,
      username: target.auth.username,
      password: target.auth.password,
      privateKey: target.auth.privateKey,
      ...(target.strictHostKeyChecking !== undefined ? { strictHostKeyChecking: target.strictHostKeyChecking } : {}),
      ...(target.knownHostsPath !== undefined ? { knownHostsPath: target.knownHostsPath } : {}),
    },
  })
}

export interface TargetIdentity {
  host: string
  port?: number
  username: string
}

/**
 * Hash of the remote target identity (host/port/user) only — deliberately
 * excluding credentials. Virtual cwd is keyed by this so rotating a password
 * or private key for the same target does not lose the stored cwd.
 */
export function targetIdentityHash(target: TargetIdentity): string {
  return createHash("md5").update(JSON.stringify({
    host: target.host,
    port: target.port ?? 22,
    username: target.username,
  })).digest("hex")
}

export function createHostIdentity(target: TargetIdentity, displayName: string, identity = targetIdentityHash(target)): HostIdentity {
  return { id: identity, profileKey: identity, targetHost: target.host, targetUser: target.username, displayName }
}

export function createScheduleRequest(
  agent: AgentIdentity,
  host: HostIdentity,
  sessionId: string,
  options: Omit<ScheduleRequest, "agent" | "host" | "sessionId">,
): ScheduleRequest {
  return { ...options, agent, host, sessionId, scheduler: options.scheduler ?? "auto" }
}
