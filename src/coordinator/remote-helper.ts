#!/usr/bin/env node

import { createInterface } from "readline"
import { UnixSocketCoordinatorTransport, resolveCoordinatorSocketPath } from "./client.js"
import { MAX_FRAME_BYTES, parseCoordinatorRequest } from "./protocol.js"

const socketPath = resolveCoordinatorSocketPath()
const transport = new UnixSocketCoordinatorTransport(socketPath)
const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
let handled = false

input.on("line", async (line) => {
  if (handled) return
  if (Buffer.byteLength(line, "utf8") > MAX_FRAME_BYTES) {
    handled = true
    process.stdout.write(`${JSON.stringify({ ok: false, errorCode: "REQUEST_TOO_LARGE", message: "request exceeds limit" })}\n`)
    input.close()
    return
  }
  handled = true
  try {
    const request = parseCoordinatorRequest(line)
    const response = await transport.request(request)
    process.stdout.write(`${JSON.stringify(response)}\n`)
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ ok: false, errorCode: "COORDINATION_UNAVAILABLE", message: (error as Error).message })}\n`)
  } finally {
    input.close()
  }
})
