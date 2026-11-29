/**
 * Pi 会话事件观察者（只读旁路）：runtime 每收到一条 AgentSession 事件就转发给观察者，
 * 由轨迹记录器（features/trajectory）决定是否落 steps。
 *
 * 刻意保持极简且「绝不失败」：
 * - 未安装观察者时不做事（零开销）；
 * - 观察者抛错只吞掉，绝不影响 Pi 会话本身。
 */

export type PiSessionObserver = (sessionId: string, event: unknown) => void

let observer: PiSessionObserver | null = null

/** 安装/卸载观察者（传 null 卸载）。 */
export function setPiSessionObserver(fn: PiSessionObserver | null): void {
  observer = fn
}

/** 转发一条 Pi 会话事件；没有观察者或观察者异常都静默跳过。 */
export function emitPiSessionEvent(sessionId: string, event: unknown): void {
  const fn = observer
  if (!fn) return
  try {
    fn(sessionId, event)
  } catch {
    // 观察者只旁路，不允许影响 Pi 会话
  }
}
