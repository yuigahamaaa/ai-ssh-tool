#!/usr/bin/env node

import { mkdirSync } from "fs"
import { dirname } from "path"
import { CoordinatorServer } from "./server.js"
import { CoordinatorStore } from "./store.js"
import { resolveCoordinatorSocketPath, resolveObserverSocketPath } from "./client.js"

const socketPath = resolveCoordinatorSocketPath()
const observerSocketPath = resolveObserverSocketPath()
const dbPath = process.env.SSH_TOOL_COORDINATOR_DB ?? "/opt/ssh-tool-coordinator/data/state.db"
mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 })
const server = new CoordinatorServer({ socketPath, observerSocketPath, store: new CoordinatorStore(dbPath), version: process.env.SSH_TOOL_COORDINATOR_VERSION ?? "dev" })

try {
  await server.start()
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
}
const shutdown = async (): Promise<void> => {
  await server.stop()
  process.exit(0)
}
process.once("SIGTERM", () => { void shutdown() })
process.once("SIGINT", () => { void shutdown() })
