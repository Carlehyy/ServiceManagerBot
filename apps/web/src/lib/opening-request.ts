/**
 * 选择会话时就发请求，挂载消息区后交给原来的加载流程。只保留尚未接管的一次请求，
 * 不缓存已读消息。键必须覆盖当前用户、目标会话以及影响快照有效性的版本。
 */
export function createOpeningRequest<T>() {
  let pending: { key: string; controller: AbortController; result: Promise<T> } | undefined
  function cancel() {
    pending?.controller.abort()
    pending = undefined
  }
  function start(key: string, load: (signal: AbortSignal) => Promise<T>) {
    cancel()
    const controller = new AbortController()
    const result = load(controller.signal)
    // 若分包还没下载好时请求就失败，仍由接管方展示原错误。
    void result.catch(() => {})
    pending = { key, controller, result }
  }
  function take(key: string, signal: AbortSignal) {
    if (!pending || pending.key !== key || signal.aborted) {
      cancel()
      return
    }
    const { controller, result } = pending
    pending = undefined
    const abort = () => controller.abort()
    signal.addEventListener('abort', abort, { once: true })
    return result.finally(() => signal.removeEventListener('abort', abort))
  }
  return { start, take, cancel }
}
