import { useLayoutEffect, useRef, useState } from 'react'
import type { DigitalEmployeeMessage } from './digitalEmployeeApi'

const segmenter = typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null

/** 只分割还没显示的尾部。按经过的时间分配字符，保留小数以适配高刷新率。 */
export function createReplyFrames(text: string) {
  const segments = (segmenter?.segment(text) ?? text)[Symbol.iterator]()
  // 小块逐字显示，大块适度加速。超长的单次返回也不应让用户等几分钟。
  const speed = Math.max(Math.min(240, 60 + text.length * 0.55), text.length / 5)
  let budget = 0
  let end = 0
  return (elapsed: number) => {
    budget += Math.min(32, Math.max(0, elapsed)) * speed / 1000
    while (budget >= 1 && end < text.length) {
      const next = segments.next()
      if (next.done) return text
      end += typeof next.value === 'string' ? next.value.length : next.value.segment.length
      budget--
    }
    return text.slice(0, end)
  }
}

/** 状态仅属于当前消息行。服务端完成时继续显示剩余正文，不重播已加载的历史。 */
export function useReplyText(message: DigitalEmployeeMessage, live: boolean, fresh: boolean) {
  const { text, status } = message
  const animate = live && message.role === 'assistant' && (status === 'running' || status === 'complete')
  const [shown, setShown] = useState(() => animate && fresh ? '' : text)
  const cursor = useRef(shown)
  useLayoutEffect(() => {
    const prefix = cursor.current
    if (prefix === text) return
    const display = (value: string) => {
      cursor.current = value
      setShown(value)
    }
    // 停止、失败或服务端改写前文时，以最新快照为准。
    if (!animate || !text.startsWith(prefix) || document.hidden) {
      display(text)
      return
    }
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')
    if (reduced.matches) {
      display(text)
      return
    }
    const advance = createReplyFrames(text.slice(prefix.length))
    let last = performance.now()
    let frame = 0
    const tick = (now: number) => {
      const next = prefix + advance(now - last)
      last = now
      if (next !== cursor.current) display(next)
      if (next.length < text.length) frame = requestAnimationFrame(tick)
    }
    const finish = () => {
      cancelAnimationFrame(frame)
      display(text)
    }
    frame = requestAnimationFrame(tick)
    document.addEventListener('visibilitychange', finish)
    reduced.addEventListener('change', finish)
    return () => {
      cancelAnimationFrame(frame)
      document.removeEventListener('visibilitychange', finish)
      reduced.removeEventListener('change', finish)
    }
  }, [animate, text])
  return animate && text.startsWith(shown) ? shown : text
}
