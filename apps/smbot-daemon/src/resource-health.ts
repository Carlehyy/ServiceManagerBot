import { availableParallelism, freemem, totalmem } from "node:os"
import { statfs } from "node:fs/promises"
import { setTimeout as delay } from "node:timers/promises"
import { cpuTime, pressure, macStreamLimit, macLoadLimit } from "./mac-load.js"
import { DAEMON_MAX_STREAMS } from "../../smbot/src/agent/acp/daemon-protocol.js"
import type { Telemetry } from "../../smbot/src/agent/acp/daemon-telemetry.js"

type Health = NonNullable<Telemetry["health"]>
export type Resources = Pick<Health, "pressure" | "effectiveSlots" | "availableMiB" | "diskMiB" | "cpuPct">
type Sample = { diskMiB?: number; availableMiB?: number; cpuPct?: number; macPressure?: number }
const MiB = 1024 ** 2
function bounded(n: number | undefined, max = 16777216) {
  return n !== undefined && Number.isFinite(n) && n >= 0 ? Math.min(Math.floor(n), max) : undefined
}

// Reduce immediately. Require two independent healthy samples before
// increasing capacity. Never evict a running task to enforce a lower limit.
export class ResourceGate {
  private previous?: Resources
  private recovery = 0
  constructor(private max: number) {}
  read(s: Sample): Resources {
    const cpuPct = bounded(s.cpuPct, 100),
      availableMiB = bounded(s.availableMiB),
      diskMiB = bounded(s.diskMiB, 2147483647)
    let effectiveSlots = this.max
    let reason: Resources["pressure"] = "ok"
    const reduce = (to: number, why: Resources["pressure"]) => {
      if (to < effectiveSlots || (to === effectiveSlots && reason === "ok")) {
        effectiveSlots = to
        reason = why
      }
    }
    if (diskMiB === undefined) reduce(1, "unknown")
    else if (diskMiB < 1024) reduce(diskMiB < 256 ? 0 : 1, "disk")
    if (s.macPressure !== undefined) {
      if (s.macPressure !== 1) reduce(macLoadLimit(s.macPressure, 0), s.macPressure > 1 ? "memory" : "unknown")
    } else if (availableMiB === undefined) reduce(1, "unknown")
    else if (availableMiB < 1024) reduce(availableMiB < 256 ? 0 : 1, "memory")
    if (cpuPct === undefined) reduce(1, "unknown")
    else if (cpuPct >= 65) reduce(macLoadLimit(1, cpuPct / 100), "cpu")
    if (this.previous && effectiveSlots > this.previous.effectiveSlots) {
      if (++this.recovery < 2) {
        effectiveSlots = this.previous.effectiveSlots
        reason = this.previous.pressure
      } else this.recovery = 0
    } else this.recovery = 0
    return (this.previous = { cpuPct, availableMiB, diskMiB, effectiveSlots, pressure: reason })
  }
}

async function measure(home: string, mac: boolean): Promise<Sample> {
  const start = cpuTime()
  const [diskMiB, macPressure] = await Promise.all([
    Promise.race([
      statfs(home)
        .then((s) => (s.bavail * s.bsize) / MiB)
        .catch(() => undefined),
      delay(1500, undefined, { ref: false }),
    ]),
    mac ? pressure() : undefined,
    delay(200),
  ])
  const end = cpuTime()
  const available = typeof process.availableMemory === "function" ? process.availableMemory() : freemem()
  return {
    diskMiB,
    macPressure,
    availableMiB: available / MiB,
    cpuPct: 100 * (1 - (end.idle - start.idle) / (end.total - start.total)),
  }
}

export function monitorResources(home: string, mac: boolean) {
  const maxStreams = mac
    ? macStreamLimit()
    : Math.max(
        1,
        Math.min(
          DAEMON_MAX_STREAMS,
          Math.floor(availableParallelism() / 2),
          Math.floor(totalmem() / (2 * 1024 * MiB)),
        ),
      )
  const gate = new ResourceGate(maxStreams)
  let latest: Resources = { effectiveSlots: 0, pressure: "unknown" }
  let active: Promise<number> | undefined,
    expires = 0
  const loadLimit = () => {
    if (active) return active
    if (performance.now() < expires) return Promise.resolve(latest.effectiveSlots)
    active = measure(home, mac)
      .catch(() => ({}))
      .then((sample) => {
        latest = gate.read(sample)
        expires = performance.now() + 1000
        return latest.effectiveSlots
      })
      .finally(() => {
        active = undefined
      })
    return active
  }
  void loadLimit()
  const timer = setInterval(loadLimit, 10000).unref()
  return { maxStreams, loadLimit, resources: () => latest, close: () => clearInterval(timer) }
}
