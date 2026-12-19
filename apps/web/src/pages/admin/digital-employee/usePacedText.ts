import { useEffect, useRef, useState } from 'react'

/** 积压超过这个长度时直接追平，不再逐段放出，避免长时间等待。 */
const CATCH_UP_CHARS = 240
/** 每一批新到的文字大约用这么长时间匀速放出。 */
const REVEAL_MS = 450

/**
 * 让回复正文逐步出现：新到的内容按匀速放出，积压很多时直接追平；
 * 回复结束后立即显示全文。历史消息（不在生成中）不做动画，直接显示。
 */
export function usePacedText(target: string, streaming: boolean): string {
  const [shown, setShown] = useState(target)
  const shownRef = useRef(target)

  useEffect(() => {
    if (!streaming) {
      shownRef.current = target
      setShown(target)
      return
    }
    let frame = 0
    let last = performance.now()
    const step = (now: number) => {
      const current = shownRef.current
      const backlog = target.length - current.length
      if (backlog <= 0) return
      const add = backlog > CATCH_UP_CHARS ? backlog : Math.max(1, Math.round(backlog * Math.min(1, (now - last) / REVEAL_MS)))
      last = now
      shownRef.current = target.slice(0, current.length + add)
      setShown(shownRef.current)
      if (shownRef.current.length < target.length) frame = requestAnimationFrame(step)
    }
    frame = requestAnimationFrame(step)
    return () => cancelAnimationFrame(frame)
  }, [target, streaming])

  return shown
}
