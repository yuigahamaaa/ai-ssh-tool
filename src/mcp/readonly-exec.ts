import type { Client } from "ssh2"
import { execRemote, type ExecResult } from "../remote-shell.js"

export interface TrustedReadOnlyExecOptions {
  timeout?: number
  sessionKey?: string
}

/**
 * Trusted internal read-only execution path for MCP file helpers.
 *
 * Commands reaching this function are constructed exclusively by MCP's own
 * read-only file builders (quoted path metadata/content/exists probes), not
 * accepted from raw user shell input. It intentionally bypasses the raw
 * command scheduler classifier without adding a force flag or weakening the
 * classifier for ssh_exec or other user-supplied commands. The low-level
 * execRemote path still applies the per-session dialect wrapper, timeout and
 * channel teardown.
 */
export function executeTrustedReadOnlyCommand(
  client: Client,
  command: string,
  options: TrustedReadOnlyExecOptions = {},
): Promise<ExecResult> {
  return execRemote(client, command, {
    timeout: options.timeout,
    sessionKey: options.sessionKey,
  })
}
