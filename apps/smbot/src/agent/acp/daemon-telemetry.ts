import { z } from "zod"
import { DAEMON_MAX_STREAMS, type DaemonRpcMethod } from "./daemon-protocol.js"

export const MAX_COMMAND_MS = 600_000
export const SAMPLE_TTL_MS = 60_000
export const CLOCK_TOLERANCE_MS = 5000
export const sessionKey = z.uuid()
const counter = z.int().nonnegative()
const slots = counter.max(DAEMON_MAX_STREAMS)
export const receipt = z.strictObject({ session: sessionKey, seq: z.int().positive().max(2147483647) })
export const proof = receipt.extend({ generation: z.int().positive().optional() })
export const command = proof.extend({ issuedAt: counter, expiresAt: counter })
  .refine(c => c.expiresAt > c.issuedAt && c.expiresAt - c.issuedAt <= MAX_COMMAND_MS)
export type Command = z.infer<typeof command>
export type Receipt = z.infer<typeof proof>

// Snapshot only. No process identifiers, user text, paths or diagnostic logs.
const memory = counter.max(16_777_216)
export const executionHealth = z.strictObject({
  effectiveSlots: slots, pressure: z.enum(["ok","cpu","memory","disk","storage","unknown"]),
  cpuPct: counter.max(100).optional(), diskMiB: counter.max(2147483647).optional(), availableMiB: memory.optional(),
  peakTaskMiB: memory.optional(), suspect: slots, isolated: slots, recovering: counter.max(256),
  open: counter, faults: counter.max(2111), rejoined: counter.max(2111),
})
export const telemetry = receipt.extend({
  t: z.literal("telemetry"), sampledAt: counter, health: executionHealth.optional(),
  running: slots, queued: slots, streams: slots, maxStreams: slots.positive(), rpcBusy: z.boolean(),
  rssMiB: counter.max(16_777_216), uptimeSec: counter,
  completed: counter, failed: counter, rejected: counter, reconnects: counter, suppressed: counter,
})
export type Telemetry = z.infer<typeof telemetry>
export type Reading = Omit<Telemetry, "session" | "t">
export interface CommandSummary {
  method: DaemonRpcMethod
  backgroundRead?: true
  state: "sent" | "accepted" | "succeeded" | "failed" | "rejected" | "expired" | "unknown"
  sentAt: number
  reconciledAt?: number
  checking?: boolean
  acceptedMs?: number
  elapsedMs?: number
}
export interface DeviceOverview {
  state: "offline" | "unsupported" | "waiting" | "fresh" | "stale"
  connection?: { transport: "websocket" | "http"; lastSeenAt: number }
  sample?: Reading
  commands: CommandSummary[]
  gaps: number
}

export class DeviceSession {
  private latest?: Reading
  private gaps = 0
  private serial = 0
  constructor(readonly session: string) {}

  issue(now: number, timeout: number, generation?: number): Command {
    return { generation, session: this.session, seq: ++this.serial, issuedAt: now, expiresAt: now + timeout }
  }

  ingest(input: unknown, now: number): Reading | undefined {
    const parsed = telemetry.safeParse(input)
    if (!parsed.success) return
    const { session, t: _, ...sample } = parsed.data
    const prev = this.latest
    if ((sample.health && sample.health.effectiveSlots>sample.maxStreams) || session !== this.session || sample.sampledAt > now + CLOCK_TOLERANCE_MS ||
        sample.sampledAt < now - SAMPLE_TTL_MS || (prev && (sample.seq <= prev.seq ||
        sample.sampledAt < prev.sampledAt || sample.uptimeSec < prev.uptimeSec || sample.completed < prev.completed ||
        sample.failed < prev.failed || sample.rejected < prev.rejected || sample.reconnects < prev.reconnects ||
        sample.suppressed < prev.suppressed))) return
    this.gaps += sample.seq - (prev?.seq ?? 0) - 1
    return this.latest = sample
  }

  view(now: number, commands: CommandSummary[]): DeviceOverview {
    const sample = this.latest
    const state = !sample ? "waiting" : now - sample.sampledAt > SAMPLE_TTL_MS ||
      sample.sampledAt > now + CLOCK_TOLERANCE_MS ? "stale" : "fresh"
    return { state, sample, gaps: this.gaps, commands }
  }
}
