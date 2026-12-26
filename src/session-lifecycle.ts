import type { SSHSession } from "./types.js"

/** One generation of a real SSH session. Release handles only touch their generation. */
export class SessionLifecycle {
  private activity = 0
  private closing = false

  constructor(private readonly session: SSHSession) {}

  touch(): void {
    this.session.lastActivity = Date.now()
  }

  acquire(): (() => void) | undefined {
    if (this.closing || this.session.status !== "connected") return undefined
    this.activity++
    this.touch()
    let released = false
    return () => {
      if (released) return
      released = true
      this.activity--
      this.touch()
    }
  }

  claimIdle(now: number, timeoutMs: number): boolean {
    if (this.closing || this.session.status !== "connected" ||
        this.activity !== 0 || now - this.session.lastActivity <= timeoutMs) return false
    this.beginClose()
    return true
  }

  beginClose(): void {
    this.closing = true
    this.session.status = "closed"
  }
}
