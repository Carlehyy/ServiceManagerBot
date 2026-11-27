/** 空闲超时与「新任务」/「/会话重置」。停机时间不计入空闲。 */

export const DEFAULT_IDLE_SEC = 1800

export interface IdlePersist {
  getLastActive(convKey: string): number
  markActive(convKey: string, ts: number): void
  clearActive(convKey: string): void
}

export function isResetCommand(question: string): boolean {
  const q = (question || "").trim()
  return q === "新任务" || q === "/新任务" || q.startsWith("/新任务") || q.startsWith("/会话重置")
}

export function isCancelCommand(question: string): boolean {
  const q = (question || "").trim()
  return q === "取消任务" || q === "/取消" || q === "/cancel" || q.startsWith("/取消") || q.startsWith("/cancel")
}

export class SessionIdleTracker {
  private lastActive = new Map<string, number>()

  constructor(private readonly persist?: IdlePersist) {}

  private last(convKey: string): number {
    if (this.persist) return this.persist.getLastActive(convKey)
    return this.lastActive.get(convKey) ?? 0
  }

  private write(convKey: string, ts: number): void {
    if (this.persist) this.persist.markActive(convKey, ts)
    else this.lastActive.set(convKey, ts)
  }

  /**
   * 若距离上次活动超过 idleSec（默认 1800），返回 true（调用方应丢掉该会话上下文），
   * 然后更新最后活动时间。
   */
  maybeIdleReset(convKey: string, nowTs: number, idleSec = DEFAULT_IDLE_SEC): boolean {
    const last = this.last(convKey)
    const expired = Boolean(last) && idleSec > 0 && nowTs - last > idleSec
    this.write(convKey, nowTs)
    return expired
  }

  peekIdle(convKey: string, nowTs: number, idleSec = DEFAULT_IDLE_SEC): boolean {
    const last = this.last(convKey)
    return Boolean(last) && idleSec > 0 && nowTs - last > idleSec
  }

  mark(convKey: string, nowTs: number): void {
    this.write(convKey, nowTs)
  }

  clear(convKey: string): void {
    if (this.persist) this.persist.clearActive(convKey)
    else this.lastActive.delete(convKey)
  }
}

export function resetAck(botDisplayName: string): string {
  return `🤖【${botDisplayName}】已开启新任务，本会话上下文已重置。`
}
