import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import type { DaemonClient } from "../daemon-client.js"
import type { CommandRegistryStore } from "../command-registry.js"
import type { SSHProfile } from "../types.js"
import type {
  CwdSource,
  ScheduleDecision,
  ScheduleRequest,
  TaskCost,
  TaskIntent,
  TaskUrgency,
} from "../scheduler/types.js"

export interface McpScheduleCommandParams {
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
  submitOnly?: boolean
  profile_name?: string
  profile_json?: string
  profile_file?: string
}

export interface McpCwdStateParams {
  effectiveCwd?: string
  virtualCwd?: string
  source?: CwdSource
}

export interface McpToolResponse {
  content: Array<{ type: "text"; text: string }>
  isError?: boolean
  [key: string]: unknown
}

export type McpWrapTool = <Args, Ret extends McpToolResponse>(
  name: string,
  fn: (args: Args) => Promise<Ret>,
) => (args: Args) => Promise<McpToolResponse>

export interface McpToolContext {
  server: McpServer
  wrapTool: McpWrapTool
  daemonClient: DaemonClient
  commandRegistry: CommandRegistryStore
  scheduleCommand: (params: McpScheduleCommandParams) => Promise<ScheduleDecision>
  formatScheduleDecisionForAgent: (decision: ScheduleDecision) => string
  withDecisionCwdState: (decision: ScheduleDecision) => ScheduleDecision
  buildCwdState: (params: McpCwdStateParams) => ReturnType<typeof import("../mcp-response.js").makeCwdState>
  withReconnect: <T>(
    profileName: string | undefined,
    profileJson: string | undefined,
    profileFile: string | undefined,
    fn: (client: any, sessionKey?: string) => Promise<T>,
    replay?: "read" | "never",
  ) => Promise<T>
  getProfileForScheduler: (
    profileName?: string,
    profileJson?: string,
    profileFile?: string,
  ) => Promise<SSHProfile>
  commandRegistryResponse: (data: unknown, extraGuidance?: string[]) => McpToolResponse
  MCP_AGENT_ID: string
}

export type { ScheduleRequest }
