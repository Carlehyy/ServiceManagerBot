import { TurnError } from "./registry.js"

// One active or queued task per member. Reads never take a slot.
export class Scheduler {
  private active = 0
  private queue: (() => void)[] = []
  // A request can be held at a cooperative boundary. The original deadline still applies.
  private holds = new Map<number, { id: string; state: "available" | "requested" | "paused"; release?: () => void }>()
  private tasks = new Map<number, { id: string; state: "queued" | "running"; cancel: AbortController }>()
  constructor(private capacity = 4) {}
  status(member: number) {
    const task = this.tasks.get(member)
    return task && { id: task.id, state: task.state, pause: this.holds.get(member)?.state }
  }
  enablePause(member: number, id: string) {
    if (this.tasks.get(member)?.id === id) this.holds.set(member, { id, state: "available" })
  }
  hold(member: number, id: string, pause: boolean) {
    const gate = this.holds.get(member)
    if (gate?.id !== id || this.tasks.get(member)?.cancel.signal.aborted) return false
    if (!pause) {
      gate.state = "available"
      gate.release?.()
    } else if (gate.state === "available") gate.state = "requested"
    return true
  }
  async checkpoint(member: number, id: string, signal: AbortSignal) {
    signal.throwIfAborted()
    const gate = this.holds.get(member)
    if (gate?.id !== id || gate.state !== "requested") return
    gate.state = "paused"
    await new Promise<void>((resolve, reject) => {
      const abort = () => { gate.release = undefined; reject(signal.reason) }
      gate.release = () => {
        gate.release = undefined
        signal.removeEventListener("abort", abort)
        resolve()
      }
      signal.addEventListener("abort", abort, { once: true })
    })
    signal.throwIfAborted()
  }
  finishSteps(member: number) {
    this.holds.delete(member)
  }
  stop(member: number, id: string) {
    const task = this.tasks.get(member)
    if (task?.id === id) task.cancel.abort()
  }
  shutdown() {
    for (const task of this.tasks.values()) task.cancel.abort()
  }
  async run<T>(member: number, id: string, work: (signal: AbortSignal) => Promise<T>) {
    if (this.tasks.has(member) || this.queue.length >= 64) throw new TurnError("队列已满，请稍后重试。")
    const task: { id: string; state: "queued" | "running"; cancel: AbortController } = {
      id,
      state: "queued",
      cancel: new AbortController(),
    }
    this.tasks.set(member, task)
    const signal = AbortSignal.any([task.cancel.signal, AbortSignal.timeout(120000)])
    try {
      if (this.active >= this.capacity)
        await new Promise<void>((resolve, reject) => {
          const start = () => {
            signal.removeEventListener("abort", cancel)
            this.active++
            task.state = "running"
            resolve()
          }
          const cancel = () => {
            this.queue.splice(this.queue.indexOf(start), 1)
            reject(new TurnError("排队已取消或超时。"))
          }
          signal.addEventListener("abort", cancel, { once: true })
          this.queue.push(start)
        })
      else {
        this.active++
        task.state = "running"
      }
      signal.throwIfAborted()
      return await work(signal)
    } finally {
      this.holds.delete(member)
      this.tasks.delete(member)
      if (task.state === "running") {
        this.active--
        this.queue.shift()?.()
      }
    }
  }
}
