import { execFile } from "node:child_process"
import { availableParallelism, cpus, totalmem } from "node:os"

// Leave room for the owner's applications. The protocol ceiling is not a
// suitable default for a laptop running a complete CLI per stream.
export function macStreamLimit(cores = availableParallelism(), bytes = totalmem()) {
  return Math.max(1, Math.min(3, Math.floor(cores / 2), Math.floor(bytes / (4 * 1024 ** 3))))
}

export function cpuTime() {
  let idle = 0, total = 0
  for (const { times } of cpus()) {
    idle += times.idle
    total += times.idle + times.user + times.nice + times.sys + times.irq
  }
  return { idle, total }
}

export function pressure() {
  return new Promise<number>(resolve => {
    execFile("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"],
      { timeout: 1000, maxBuffer: 1024 }, (error, output) => resolve(error ? 0 : Number(output.trim())))
  })
}

export function macLoadLimit(level: number, cpu: number) {
  if (level >= 4 || cpu >= 0.85) return 0
  if (level !== 1 || cpu >= 0.65 || !Number.isFinite(cpu)) return 1
  return 3
}
