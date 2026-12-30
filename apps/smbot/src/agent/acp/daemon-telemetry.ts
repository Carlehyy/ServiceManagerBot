import { z } from "zod"
import { DAEMON_MAX_STREAMS, type DaemonRpcMethod } from "./daemon-protocol.js"

export const MAX_COMMAND_MS = 600_000
export const SAMPLE_TTL_MS = 60_000
export const CLOCK_TOLERANCE_MS = 5000
export const sessionKey = z.uuid()
const counter = z.int().nonnegative()
const slots = counter.max(DAEMON_MAX_STREAMS)
export const receipt = z.strictObject({ session: sessionKey, seq: z.int().positive().max(2147483647) })
export const command = receipt.extend({ issuedAt: counter, expiresAt: counter })
  .refine(c => c.expiresAt > c.issuedAt && c.expiresAt - c.issuedAt <= MAX_COMMAND_MS)
export type Command = z.infer<typeof command>
export type Receipt = z.infer<typeof receipt>

// Each sample is self-contained. Only the fixed numeric/boolean fields cross into the admin view.
export const telemetry = receipt.extend({
  t: z.literal("telemetry"), sampledAt: counter,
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

  issue(now: number, timeout: number): Command {
    return { session: this.session, seq: ++this.serial, issuedAt: now, expiresAt: now + timeout }
  }

  ingest(input: unknown, now: number): Reading | undefined {
    const parsed = telemetry.safeParse(input)
    if (!parsed.success) return
    const { session, t: _, ...sample } = parsed.data
    const prev = this.latest
    if (session !== this.session || sample.sampledAt > now + CLOCK_TOLERANCE_MS ||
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

// Short-lived troubleshooting metadata survives transport replacement, never
// pairing replacement. The hub owns the active entry, including after eviction.
export class CommandHistory {
  private readonly nodes = new Map<string, { generation: number; entries: CommandSummary[]; nextSample: number }>()
  cooling(nodeId: string, generation: number, now: number) {
    const node = this.nodes.get(nodeId)
    return node?.generation === generation && now < node.nextSample
  }
  sweep(now: number) {
    for (const [nodeId, node] of this.nodes) {
      node.entries = this.list(nodeId, node.generation, now)
      if (!node.entries.length) this.nodes.delete(nodeId)
    }
  }
  list(nodeId: string, generation: number, now: number) {
    const node = this.nodes.get(nodeId)
    if (!node || node.generation !== generation) return []
    return node.entries.filter(row => now - row.sentAt < 30 * 60_000)
  }
  begin(nodeId: string, generation: number, method: DaemonRpcMethod, now: number, backgroundRead = false) {
    const row: CommandSummary = { method, sentAt: now, state: "sent" }
    if (backgroundRead) row.backgroundRead = true
    const previousRows = this.list(nodeId, generation, now)
    const entries = [row, ...previousRows.filter(item =>
      !(backgroundRead && item.backgroundRead && item.state === "succeeded"))].slice(0, 8)
    const previous = this.nodes.get(nodeId)
    const nextSample = method === "refreshTelemetry" ? now + 3000
      : previous?.generation === generation ? previous.nextSample : 0
    this.nodes.delete(nodeId)
    this.nodes.set(nodeId, { generation, entries, nextSample })
    if (this.nodes.size > 512) this.nodes.delete(this.nodes.keys().next().value!)
    return row
  }
  forget(nodeId: string) { this.nodes.delete(nodeId) }
}

export function finishCommand(row: CommandSummary, state: Exclude<CommandSummary["state"], "sent" | "accepted">, now: number) {
  row.state = state
  row.elapsedMs = Math.max(0, now - row.sentAt)
}
