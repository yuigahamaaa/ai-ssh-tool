#!/usr/bin/env node

import { randomUUID } from "crypto"
import { UnixSocketCoordinatorTransport, resolveObserverSocketPath } from "./client.js"
import { SshToolObserver, createSystemObserverReaders } from "./observer.js"
import { createObservationFrames } from "./observer-protocol.js"
import type { ObservedProcess, ObservedSession } from "./protocol.js"

const transport = new UnixSocketCoordinatorTransport(resolveObserverSocketPath())
const observer = new SshToolObserver(createSystemObserverReaders(), {
  async submit(sessions: ObservedSession[], processes: ObservedProcess[], meta): Promise<void> {
    const frames = createObservationFrames(meta?.scanId ?? randomUUID(), sessions, processes)
    for (const frame of frames) {
      const response = await transport.request(frame)
      if (!response.ok) throw new Error(`${response.errorCode}: ${response.message}`)
    }
  },
})

observer.start()
const shutdown = (): void => { observer.stop(); process.exit(0) }
process.once("SIGTERM", shutdown)
process.once("SIGINT", shutdown)
