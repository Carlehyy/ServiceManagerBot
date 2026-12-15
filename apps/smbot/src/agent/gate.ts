/** 并发闸：每会话键串行 + 全局 slot 上限（先 chat 锁、后 slot，避免死锁）。 */

export class QueueTimeoutError extends Error {
  constructor(msg: string) {
    super(msg)
    this.name = "QueueTimeoutError"
  }
}

function waitForTurn(previous: Promise<unknown>, deadline: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const clean = () => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", abort)
    }
    const abort = () => {
      clean()
      reject(signal?.reason)
    }
    const timer = setTimeout(() => {
      clean()
      reject(new QueueTimeoutError("等待同会话的任务超时"))
    }, Math.max(0, deadline - Date.now()))
    if (signal?.aborted) abort()
    else signal?.addEventListener("abort", abort, { once: true })
    void previous.then(() => { clean(); resolve() })
  })
}

export class ConcurrencyGate {
  private chains = new Map<string, Promise<unknown>>()
  private active = 0
  private waiters: Array<() => void> = []

  constructor(readonly slots = 3) {}

  get running(): number {
    return this.active
  }

  private async acquireSlot(deadline: number, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    if (this.active < this.slots) {
      this.active += 1
      return
    }
    await new Promise<void>((resolve, reject) => {
      const clean = () => {
        clearTimeout(timer)
        signal?.removeEventListener("abort", abort)
      }
      const wake = () => {
        clean()
        this.active += 1
        resolve()
      }
      const remove = (error: unknown) => {
        clean()
        this.waiters = this.waiters.filter((w) => w !== wake)
        reject(error)
      }
      const abort = () => remove(signal?.reason)
      const timer = setTimeout(() => remove(new QueueTimeoutError("等待全局 slot 超时")), Math.max(0, deadline - Date.now()))
      this.waiters.push(wake)
      signal?.addEventListener("abort", abort, { once: true })
    })
  }

  private releaseSlot(): void {
    this.active -= 1
    this.waiters.shift()?.()
  }

  /** 同 key 串行执行 fn。取消或超时可以退出等待，但不能越过仍在运行的前驱。 */
  run<T>(key: string, fn: () => Promise<T>, timeoutSec: number, signal?: AbortSignal): Promise<T> {
    const deadline = Date.now() + timeoutSec * 1000
    const prev = this.chains.get(key)
    const turn = prev ? waitForTurn(prev, deadline, signal) : Promise.resolve()
    const task = turn.then(async () => {
      if (Date.now() > deadline) throw new QueueTimeoutError(`会话 ${key} 排队超时`)
      await this.acquireSlot(deadline, signal)
      try {
        signal?.throwIfAborted()
        if (Date.now() > deadline) throw new QueueTimeoutError("等待全局 slot 超时")
        return await fn()
      } finally {
        this.releaseSlot()
      }
    })
    const tail = Promise.all([prev, task.catch(() => undefined)])
    this.chains.set(key, tail)
    void tail.then(() => {
      if (this.chains.get(key) === tail) this.chains.delete(key)
    })
    return task
  }
}
