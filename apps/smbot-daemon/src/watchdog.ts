import { reapNestedGroups } from "./task-groups.js"
import { spawn, type ChildProcess } from "node:child_process"
import { daemonArgs, hostInput, type HostInput } from "./turn-host.js"

// Probe only the private child channel. A quiet model is not a missed
// heartbeat. Count complete observation intervals, not elapsed wall time.
export class Heartbeats {
  private next = 0
  private ack = 0
  private last?: number
  constructor(
    private interval: number,
    private misses: number,
  ) {}
  receive(value: unknown) {
    if (value === -this.next) this.ack = this.next
  }
  tick(now: number) {
    if (this.last !== undefined && (now < this.last || now - this.last > this.interval * 2)) this.ack = this.next
    this.last = now
    if (this.next - this.ack >= this.misses) return
    return ++this.next
  }
}

export function replyProbe(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) return false
  if (process.connected) process.send?.(-value, () => {})
  return true
}

export function watchChild(child: ChildProcess, timeout: () => void, interval = 3000, misses = 10) {
  const beats = new Heartbeats(interval, misses)
  const receive = (v: unknown) => beats.receive(v)
  child.on("message", receive)
  const clear = () => {
    clearInterval(timer)
    child.off("message", receive)
  }
  const timer = setInterval(() => {
    if (child.exitCode !== null || child.signalCode !== null) return clear()
    const seq = beats.tick(performance.now())
    if (!seq) {
      clear()
      timeout()
    } else if (child.connected) child.send(seq, () => {})
  }, interval).unref()
  child.once("exit", clear)
  child.once("close", clear)
  return clear
}

// A small independent parent retains the original child handle across
// connector restarts. A blocked child may even hold the journal write lock.
export function supervisedHost(input: HostInput, args: string[], interval?: number, misses?: number) {
  const child = spawn(process.execPath, args, {
    windowsHide: true,
    stdio: ["pipe", "ignore", "ignore", "ipc"],
  })
  const terminate = () => {
    if (child.exitCode === null && child.signalCode === null) {
      if (child.pid) reapNestedGroups(child.pid)
      child.kill("SIGKILL")
    }
  }
  watchChild(child, terminate, interval, misses)
  child.once("error", () => {})
  child.stdin!.on("error", () => {})
  child.stdin!.end(JSON.stringify(input))
  return child
}

export async function watchTask() {
  const child = supervisedHost(await hostInput(), [...daemonArgs(), "task-host"])
  child.once("exit", (code) => {
    process.exitCode = code ?? 1
  })
}
