/**
 * 会话页少量 DOM 定位逻辑：App 壳层把滚动收在内容区（window 不滚动），
 * 进入详情与返回列表时都需要找到这个滚动容器来复位 / 还原 scrollTop。
 */
export function scrollParentOf(element: HTMLElement | null): HTMLElement | null {
  let node = element?.parentElement ?? null
  while (node) {
    const { overflowY } = getComputedStyle(node)
    if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight) return node
    node = node.parentElement
  }
  return null
}
