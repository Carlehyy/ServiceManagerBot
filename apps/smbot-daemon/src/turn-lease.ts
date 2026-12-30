import { TURN_GRACE_MS, TURN_LEASE_MS } from "../../smbot/src/agent/acp/turn-protocol.js"

// A grant is server time, not time of receipt. Neither a delayed grant nor a
// clock rollback nor activity from the model can extend the deadline.
export class TurnLease {
  private grant = 0
  private until = 0
  private monotonic = 0
  private disconnected = false

  renew(at: number | undefined, now: number) {
    if (!at || at <= this.grant || at > now + 5000 || at + TURN_LEASE_MS <= now ||
        (this.grant && this.expired(now))) return false
    this.grant = at
    this.until = Math.min(now, at) + TURN_LEASE_MS
    this.monotonic = performance.now() + (this.until - now)
    this.disconnected = false
    return true
  }

  get lastGrant() { return this.grant }

  offline() { this.disconnected = true }

  // Grace covers work already submitted. Never launch a new prompt on grace.
  expired(now: number, starting = false) {
    const grace = this.disconnected && !starting ? TURN_GRACE_MS : 0
    return !this.grant || now >= this.until + grace || performance.now() >= this.monotonic + grace
  }
}
