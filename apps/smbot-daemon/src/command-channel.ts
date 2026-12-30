import { CLOCK_TOLERANCE_MS, command, sessionKey, type Telemetry } from "../../smbot/src/agent/acp/daemon-telemetry.js"

type Load = Pick<Telemetry, "running" | "queued" | "streams" | "maxStreams" | "rpcBusy" | "health">

// Sequence numbers belong to one connection. Counters are cumulative for the
// lifetime of the daemon client and may reset after a process replacement.
export class CommandChannel {
  private sent = 0
  private received = 0
  private readonly start = performance.now()
  private readonly wall = Date.now()

  constructor(readonly session: string, private readonly serverTime: number, readonly generation?: number) {}

  now() {
    return this.serverTime + Math.floor(performance.now() - this.start)
  }

  admit(id: string, input: unknown) {
    const parsed = command.safeParse(input)
    if (!parsed.success || !sessionKey.safeParse(id).success) return
    const { session, seq, expiresAt, issuedAt, generation } = parsed.data
    if (session !== this.session || generation !== this.generation || seq <= this.received) return
    this.received = seq
    const now = this.now()
    // A suspended host may wake up with a still-buffered command. If its clocks
    // disagree, get a fresh handshake before permitting any side effects.
    if (Math.abs((Date.now() - this.wall) - (now - this.serverTime)) > CLOCK_TOLERANCE_MS) return "resync"
    return { receipt: { session, seq, generation }, now, expiresAt, expired: expiresAt <= now || issuedAt > now + CLOCK_TOLERANCE_MS }
  }

  sample(load: Load, counters: Pick<Telemetry, "completed" | "failed" | "rejected" | "reconnects" | "suppressed">): Telemetry {
    return { t: "telemetry", session: this.session, seq: ++this.sent, sampledAt: this.now(),
      uptimeSec: Math.floor(process.uptime()), rssMiB: Math.ceil(process.memoryUsage.rss() / 1048576), ...load, ...counters }
  }
}
