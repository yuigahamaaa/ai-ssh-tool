import { readFileSync } from "fs"
import { resolve } from "path"
import { enableDebug } from "../logger.js"
import type { SSHHostKeyOptions, SecurityPolicy } from "../types.js"

export interface HostConfig extends SSHHostKeyOptions {
  host: string
  port?: number
  username: string
  password?: string
  privateKey?: string
}

export interface SshConfig {
  gateways?: HostConfig[]
  target: HostConfig
  timeout?: number
}

export function loadSshConfig(args: string[] = process.argv.slice(2)): SshConfig | null {
  let configPath: string | undefined
  let configJson: string | undefined

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--config" && i + 1 < args.length) {
      configPath = args[++i]
    } else if (args[i] === "--config-json" && i + 1 < args.length) {
      configJson = args[++i]
    } else if (args[i] === "--debug") {
      enableDebug({ label: "mcp-server" })
    }
  }

  if (configJson) {
    const config = JSON.parse(configJson) as SshConfig
    if (!config.target?.host || !config.target?.username) {
      throw new Error("Config must have target.host and target.username")
    }
    return config
  }

  if (configPath) {
    const raw = readFileSync(resolve(configPath), "utf-8")
    const config = JSON.parse(raw) as SshConfig
    if (!config.target?.host || !config.target?.username) {
      throw new Error("Config file must have target.host and target.username")
    }
    return config
  }

  return null
}

export function loadSecurityPolicy(args: string[] = process.argv.slice(2)): SecurityPolicy | null {
  let policyJson: string | undefined
  let policyFile: string | undefined
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--policy" && i + 1 < args.length) policyJson = args[++i]
    else if (args[i] === "--policy-file" && i + 1 < args.length) policyFile = args[++i]
  }
  const raw = policyFile ? readFileSync(resolve(policyFile), "utf-8") : policyJson
  if (!raw) return null
  const parsed = JSON.parse(raw) as SecurityPolicy
  if (
    parsed.readOnly !== undefined && typeof parsed.readOnly !== "boolean"
    || parsed.commandWhitelist !== undefined && !Array.isArray(parsed.commandWhitelist)
    || parsed.commandBlacklist !== undefined && !Array.isArray(parsed.commandBlacklist)
    || parsed.maxCommandLength !== undefined && typeof parsed.maxCommandLength !== "number"
    || parsed.blockedPaths !== undefined && !Array.isArray(parsed.blockedPaths)
  ) {
    throw new Error("Invalid security policy: expected { readOnly?: boolean; commandWhitelist?: string[]; commandBlacklist?: string[]; maxCommandLength?: number; blockedPaths?: string[] }")
  }
  if (
    parsed.readOnly === undefined
    && parsed.commandWhitelist === undefined
    && parsed.commandBlacklist === undefined
    && parsed.maxCommandLength === undefined
    && parsed.blockedPaths === undefined
  ) {
    throw new Error("Invalid security policy: no recognized fields (readOnly / commandWhitelist / commandBlacklist / maxCommandLength / blockedPaths)")
  }
  return parsed
}
