import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { toast } from 'sonner'
import {
  listDigitalEmployeeMessages, MESSAGE_PAGE_SIZE,
  type DigitalEmployeeAsk, type DigitalEmployeeMessage,
} from './digitalEmployeeApi'

type Page = {
  messages: DigitalEmployeeMessage[]
  askHistory: DigitalEmployeeAsk[]
  hasOlder: boolean
  hasNewer: boolean
}

const capacity = MESSAGE_PAGE_SIZE * 2

/** 向哪边翻就从另一端淘汰。翻回实时页时，以实时流的正文和问答为准。 */
export function joinMessagePages(left: Page, right: Page, direction: 'before' | 'after'): Page {
  const rightIds = new Set(right.messages.map(m => m.id))
  const combined = [...left.messages.filter(m => !rightIds.has(m.id)), ...right.messages]
  const trimmed = combined.length > capacity
  const messages = direction === 'before' ? combined.slice(0, capacity) : combined.slice(-capacity)
  const ids = new Set(messages.map(m => m.id))
  const answers = new Map([...left.askHistory, ...right.askHistory].map(ask => [ask.id, ask]))
  return {
    messages,
    askHistory: [...answers.values()].filter(ask => ask.messageId && ids.has(ask.messageId)),
    hasOlder: left.hasOlder || (trimmed && direction === 'after'),
    hasNewer: right.hasNewer || (trimmed && direction === 'before'),
  }
}

/** ConversationView 按会话 ID 挂载。实时页继续处理增量事件，历史页只负责阅读。 */
export function useMessageWindow(id: string | undefined, live: Page, viewportRef: RefObject<HTMLDivElement | null>, jump?: { id: string }) {
  const [history, setHistory] = useState<Page>()
  const [loading, setLoading] = useState<'before' | 'after'>()
  const pending = useRef<AbortController | null>(null)
  const anchor = useRef<{ element: HTMLElement; top: number } | null>(null)
  const page = !history ? live : history.hasNewer ? history : joinMessagePages(history, live, 'after')
  const current = useRef(page)
  current.current = page
  const touchY = useRef(0)
  const intent = useRef(0)
  const lastInput = useRef(0)

  useEffect(() => () => pending.current?.abort(), [])
  useLayoutEffect(() => {
    const saved = anchor.current
    const viewport = viewportRef.current
    if (saved && viewport && saved.element.isConnected)
      viewport.scrollTop += saved.element.getBoundingClientRect().top - saved.top
    anchor.current = null
  }, [history, viewportRef])

  const [hit, setHit] = useState<{ id: string }>()
  useEffect(() => {
    if (!jump || !id) return
    pending.current?.abort()
    const controller = new AbortController()
    pending.current = controller
    intent.current = 0
    setLoading('before')
    void listDigitalEmployeeMessages(id, controller.signal, { around: jump.id }).then(result => {
      if (controller.signal.aborted) return
      setHistory({ messages: result.messages, askHistory: result.askHistory ?? [],
        hasOlder: !!result.hasOlder, hasNewer: !!result.hasNewer })
      setHit(jump)
    }).catch(() => {
      if (!controller.signal.aborted) toast.error('原消息不可用，请刷新会话后重试')
    }).finally(() => {
      if (pending.current === controller) {
        pending.current = null
        setLoading(undefined)
      }
    })
    return () => controller.abort()
  }, [jump, id])

  useLayoutEffect(() => {
    if (!hit) return
    const frame = requestAnimationFrame(() => {
      const viewport = viewportRef.current
      if (!viewport) return
      const item = Array.from(viewport.querySelectorAll<HTMLElement>('[data-history-id]')).find(node => node.dataset.historyId === hit.id)
      if (!item) return
      viewport.scrollTop += item.getBoundingClientRect().top - viewport.getBoundingClientRect().top - 16
    })
    const timer = window.setTimeout(() => setHit(undefined), 4000)
    return () => { cancelAnimationFrame(frame); clearTimeout(timer) }
  }, [hit, viewportRef])

  const latest = () => {
    setHit(undefined)
    pending.current?.abort()
    pending.current = null
    setLoading(undefined)
    setHistory(undefined)
    intent.current = 0
    requestAnimationFrame(() => {
      const viewport = viewportRef.current
      if (viewport) viewport.scrollTop = viewport.scrollHeight
    })
  }

  const load = async (direction: 'before' | 'after') => {
    const older = direction === 'before'
    const edge = current.current.messages.at(older ? 0 : -1)?.id
    if (!id || !edge || pending.current || !(older ? current.current.hasOlder : current.current.hasNewer)) return
    const controller = new AbortController()
    pending.current = controller
    intent.current = 0
    setLoading(direction)
    try {
      const result = await listDigitalEmployeeMessages(id, controller.signal, { [direction]: edge })
      const viewport = viewportRef.current
      const source = current.current
      if (controller.signal.aborted || !viewport || edge !== source.messages.at(older ? 0 : -1)?.id) return
      const next: Page = {
        messages: result.messages, askHistory: result.askHistory ?? [],
        hasOlder: !!result.hasOlder, hasNewer: !!result.hasNewer,
      }
      const joined = older ? joinMessagePages(next, source, direction) : joinMessagePages(source, next, direction)
      const top = viewport.getBoundingClientRect().top
      const element = Array.from(viewport.querySelectorAll<HTMLElement>('[data-history-id]'))
        .find(item => item.getBoundingClientRect().bottom > top)
      // 请求期间已滚回另一端时，不能淘汰正在阅读的那一页。
      if (!element || !joined.messages.some(m => m.id === element.dataset.historyId)) return
      anchor.current = { element, top: element.getBoundingClientRect().top }
      setHistory(joined)
    } catch {
      if (!controller.signal.aborted) toast.error('聊天记录加载失败，请再次滚动重试')
    } finally {
      if (pending.current === controller) {
        pending.current = null
        setLoading(undefined)
      }
    }
  }

  const checkEdge = () => {
    const viewport = viewportRef.current
    // 刻度跳转或内容重排也会触发 scroll，只响应近期的主动翻阅。
    if (!viewport || performance.now() - lastInput.current > 700) return
    if (intent.current < 0 && viewport.scrollTop < 160) void load('before')
    const remaining = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight
    if (intent.current > 0 && history && !page.hasNewer && remaining <= 2 && !pending.current) latest()
    else if (intent.current > 0 && remaining < 160) void load('after')
  }
  const move = (delta: number) => {
    lastInput.current = performance.now()
    intent.current = delta
    checkEdge()
  }
  return {
    ...page, hit: hit?.id, loading, latest, browsing: !!history,
    events: {
      onWheel: (event: React.WheelEvent) => move(event.deltaY),
      onTouchStart: (event: React.TouchEvent) => { touchY.current = event.touches[0].clientY },
      onTouchMove: (event: React.TouchEvent) => {
        const y = event.touches[0].clientY
        move(touchY.current - y)
        touchY.current = y
      },
      onKeyDown: (event: React.KeyboardEvent) => {
        if (['PageUp', 'ArrowUp', 'Home'].includes(event.key)) move(-1)
        if (['PageDown', 'ArrowDown', 'End'].includes(event.key)) move(1)
      },
      onScroll: checkEdge,
    },
  }
}
