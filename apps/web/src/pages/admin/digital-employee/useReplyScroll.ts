import { useLayoutEffect, useRef, useState, type RefObject } from 'react'

/** 以时间而非帧数计算跟随速度。限制单帧距离，避免积压正文或切回前台时瞬移。 */
export function replyScrollStep(distance: number, elapsed: number) {
  if (distance <= 1) return Math.max(0, distance)
  const dt = Math.min(24, Math.max(1, elapsed))
  return Math.min(distance, Math.max(1, Math.min(dt * 0.9, distance * (1 - Math.exp(-dt / 85)))))
}

/** 首次定位和主动跳转由 MessageScroller 负责，流式追加只由这里跟随。 */
export function useReplyScroll(ref: RefObject<HTMLDivElement | null>, enabled: boolean, firstId?: string, lastId?: string, phone = false) {
  const [reading, setReading] = useState(false)
  const [showJump, setShowJump] = useState(false)
  const pauseForPrompt = useRef<(() => void) | null>(null)
  const returning = useRef<(() => void) | null>(null)
  const sync = useRef<(() => void) | null>(null)
  useLayoutEffect(() => {
    const viewport = ref.current
    const content = viewport?.querySelector<HTMLElement>('[data-slot="message-scroller-content"]')
    if (!enabled || !viewport || !content) return
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')
    const gap = () => viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop
    let following = gap() <= 2
    let top = viewport.scrollTop
    let returnTimer = 0
    let frame = 0
    let lastTime = 0
    const pause = () => {
      clearTimeout(returnTimer)
      returnTimer = 0
      following = false
      if (!phone || gap() > 2) setShowJump(true)
      cancelAnimationFrame(frame)
      frame = 0
    }
    const advance = (now: number) => {
      frame = 0
      if (!following || !viewport.clientHeight) return
      const distance = gap()
      if (distance <= 0.5) return
      viewport.scrollTop += reduced.matches ? distance : replyScrollStep(distance, now - lastTime)
      top = viewport.scrollTop
      lastTime = now
      if (gap() > 0.5) frame = requestAnimationFrame(advance)
    }
    const follow = () => {
      if (!following || returnTimer) return
      setShowJump(gap() > viewport.clientHeight)
      if (frame || gap() <= 0.5) return
      lastTime = performance.now()
      frame = requestAnimationFrame(advance)
    }
    // 主动回到底部的原生滚动先完成，再追上这期间新到达的正文。
    const resumeAfterScroll = () => {
      clearTimeout(returnTimer)
      returnTimer = window.setTimeout(() => {
        returnTimer = 0
        following = true
        follow()
      }, 100)
    }
    returning.current = () => {
      pause()
      resumeAfterScroll()
    }
    const onScroll = () => {
      if (returnTimer) resumeAfterScroll()
      if (gap() <= 2) {
        following = true
        setShowJump(false)
        setReading(false)
      } else {
        if (viewport.scrollTop < top - 0.5) pause()
        if (phone && !following) {
          setShowJump(true)
          // 先滚过工具行的高度再折叠，避免视口增高碰到底部后反复伸缩。
          if (gap() > 64) setReading(true)
        }
      }
      top = viewport.scrollTop
    }
    // 手动展开时即使本来贴底，也要保留正在看的提问。
    let readingFrame = 0
    pauseForPrompt.current = () => {
      pause()
      cancelAnimationFrame(readingFrame)
      readingFrame = requestAnimationFrame(onScroll)
    }
    const wheel = (event: WheelEvent) => { if (event.deltaY < 0) pause() }
    const key = (event: KeyboardEvent) => {
      if (['PageUp', 'Home', 'ArrowUp'].includes(event.key)) pause()
    }
    // 实时窗口满时，顶部移除和底部追加可以抵消高度变化，ResizeObserver 不一定触发。
    // 以前一条末尾消息的内容坐标抵消移除量，避免把滚动条被浏览器截断后的值当成原位置。
    let previous: { first: Element | null; tail: HTMLElement; offset: number } | undefined
    sync.current = () => {
      const items = content.querySelectorAll<HTMLElement>('[data-history-id]')
      const first = items.item(0)
      const tail = items[items.length - 1]
      if (previous && previous.first !== first && content.contains(previous.tail)) {
        const removed = previous.offset - previous.tail.offsetTop
        if (removed > 0) {
          viewport.scrollTop = top - removed
          top = viewport.scrollTop
        }
      }
      previous = tail ? { first, tail, offset: tail.offsetTop } : undefined
      follow()
    }
    setShowJump(!following)
    setReading(phone && gap() > 64)
    const resize = new ResizeObserver(follow)
    resize.observe(content)
    resize.observe(viewport)
    viewport.addEventListener('scroll', onScroll)
    viewport.addEventListener('wheel', wheel, { passive: true })
    viewport.addEventListener('keydown', key)
    viewport.addEventListener('touchmove', pause, { passive: true })
    viewport.addEventListener('touchend', onScroll)
    return () => {
      pauseForPrompt.current = null
      cancelAnimationFrame(readingFrame)
      sync.current = null
      returning.current = null
      clearTimeout(returnTimer)
      cancelAnimationFrame(frame)
      resize.disconnect()
      viewport.removeEventListener('scroll', onScroll)
      viewport.removeEventListener('wheel', wheel)
      viewport.removeEventListener('keydown', key)
      viewport.removeEventListener('touchmove', pause)
      viewport.removeEventListener('touchend', onScroll)
    }
  }, [enabled, ref, phone])
  useLayoutEffect(() => { sync.current?.() }, [enabled, firstId, lastId])
  const readPrompt = (prompt: HTMLElement) => {
    pauseForPrompt.current?.()
    // 历史页不跟随实时回复，收起跨屏原文时同样需要把开头留在视口内。
    const viewport = ref.current
    if (!viewport) return
    const offset = prompt.getBoundingClientRect().top - viewport.getBoundingClientRect().top
    if (offset < 0) viewport.scrollTop += offset - 16
  }
  return { showJump, reading, readPrompt, resume: () => returning.current?.() }
}
