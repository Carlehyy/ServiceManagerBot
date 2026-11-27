/** 并发闸：每会话键串行 + 全局 slot 上限（先 chat 锁、后 slot，避免死锁）。 */

export class QueueTimeoutError extends Error {
  constructor(msg: string) {
    super(msg)
    this.name = "QueueTimeoutError"
  }
}

export class ConcurrencyGate {
  private chains = new Map<string, Promise<unknown>>()
  private active = 0
  private waiters: Array<() => void> = []

  constructor(readonly slots = 3) {}

  get running(): number {
    return this.active
  }

  private async acquireSlot(deadline: number): Promise<void> {
    if (this.active < this.slots) {
      this.active += 1
      return
    }
    await new Promise<void>((resolve, reject) => {
      const wake = () => {
        clearTimeout(timer)
        this.active += 1
        resolve()
      }
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== wake)
        reject(new QueueTimeoutError("等待全局 slot 超时"))
      }, Math.max(0, deadline - Date.now()))
      this.waiters.push(wake)
    })
  }

  private releaseSlot(): void {
    this.active -= 1
    this.waiters.shift()?.()
  }

  /** 同 key 串行执行 fn；排队超过 timeoutSec 抛 QueueTimeoutError。 */
  run<T>(key: string, fn: () => Promise<T>, timeoutSec: number): Promise<T> {
    const deadline = Date.now() + timeoutSec * 1000
    const prev = this.chains.get(key) ?? Promise.resolve()
    const task = prev.catch(() => undefined).then(async () => {
      if (Date.now() > deadline) throw new QueueTimeoutError(`会话 ${key} 排队超时`)
      await this.acquireSlot(deadline)
      try {
        return await fn()
      } finally {
        this.releaseSlot()
      }
    })
    const tail = task.catch(() => undefined)
    this.chains.set(key, tail)
    void tail.then(() => {
      if (this.chains.get(key) === tail) this.chains.delete(key)
    })
    return task
  }
}
