/** 待确认队列（定时/监听共用语义）：TTL 过期即失效；只有发起人能取走。 */

export interface PendingItem<T> {
  plan: T
  sender: string
  ts: number
  [extra: string]: unknown
}

export class PendingQueue<T> {
  private items = new Map<string, PendingItem<T>>()
  constructor(private readonly ttlSec: () => number, private readonly now = () => Date.now() / 1000) {}

  stash(chatKey: string, item: Omit<PendingItem<T>, "ts">): void {
    this.items.set(chatKey, { ...item, ts: this.now() } as PendingItem<T>)
  }

  private alive(chatKey: string): PendingItem<T> | undefined {
    const it = this.items.get(chatKey)
    if (!it) return undefined
    if (this.now() - it.ts > this.ttlSec()) {
      this.items.delete(chatKey)
      return undefined
    }
    return it
  }

  has(chatKey: string): boolean {
    return Boolean(this.alive(chatKey))
  }

  owner(chatKey: string): string {
    return this.alive(chatKey)?.sender ?? ""
  }

  /** sender 非空时必须与发起人一致；别人回「是」不作数（也不清掉）。 */
  pop(chatKey: string, sender = ""): PendingItem<T> | null {
    const it = this.alive(chatKey)
    if (!it) return null
    if (sender && it.sender && it.sender !== sender) return null
    this.items.delete(chatKey)
    return it
  }
}
