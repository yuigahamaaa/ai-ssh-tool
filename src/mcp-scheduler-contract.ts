import { createHostIdentity, createScheduleRequest } from "./scheduler/connection-contract.js"
export { profileToLegacyConfigJson, targetIdentityHash } from "./scheduler/connection-contract.js"
export type { TargetIdentity } from "./scheduler/connection-contract.js"
import type { SSHProfile } from "./types.js"
import type {
  AgentIdentity,
  ScheduleRequest,
  TaskCost,
  TaskIntent,
  TaskUrgency,
} from "./scheduler/types.js"

export interface McpScheduleRequestInput {
  profile: SSHProfile
  sessionId: string
  configHash?: string
  agentId: string
  command: string
  cwd?: string
  scheduler?: "auto" | "bypass"
  reason?: string
  intent?: TaskIntent
  cost?: TaskCost
  urgency?: TaskUrgency
  if_busy?: "run_anyway" | "wait" | "queue" | "fail"
  force?: boolean
  timeout?: number
  background?: boolean
}

export function createMcpScheduleRequest(input: McpScheduleRequestInput): ScheduleRequest {
  const target = input.profile.chain[input.profile.chain.length - 1]
  const hostKey = input.configHash ?? input.sessionId.slice(0, 16)
  const agent: AgentIdentity = {
    id: input.agentId,
    name: "mcp-server",
    clientType: "mcp",
  }

  const host = createHostIdentity({ host: target.host, port: target.port, username: target.auth.username }, input.profile.name, hostKey)
  return createScheduleRequest(agent, host, input.sessionId, {
    command: input.command,
    cwd: input.cwd,
    reason: input.reason,
    intent: input.intent,
    cost: input.cost,
    urgency: input.urgency,
    ifBusy: input.if_busy,
    scheduler: input.scheduler ?? "auto",
    timeoutMs: input.timeout,
    force: input.force,
    background: input.background,
  })
}
