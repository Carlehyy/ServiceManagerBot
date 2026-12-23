import { useEffect, useRef, useState, type RefObject } from 'react'
import { useMessageScroller } from '@/components/ui/message-scroller'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import type { DigitalEmployeeMessage } from './digitalEmployeeApi'
import { splitAttachments } from './employeeAttachments'

export function QuestionRail({ messages, viewportRef }: {
  messages: DigitalEmployeeMessage[]
  viewportRef: RefObject<HTMLDivElement | null>
}) {
  const { scrollToMessage } = useMessageScroller()
  const questions: { message: DigitalEmployeeMessage; answer?: string }[] = []
  for (const message of messages) {
    if (message.role === 'user') questions.push({ message })
    else if (message.role === 'assistant' && questions.length) questions[questions.length - 1].answer = message.text
  }
  const rail = useRef<HTMLElement>(null)
  const [active, setActive] = useState(0)
  useEffect(() => {
    const viewport = viewportRef.current
    if (!viewport) return
    const items = viewport.querySelectorAll<HTMLElement>('[data-question]')
    if (!items.length) return
    let current = -1
    const update = () => {
      const edge = viewport.getBoundingClientRect().top + 80
      let start = 0
      let end = items.length
      if (viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop <= 2) start = end - 1
      while (start + 1 < end) {
        const mid = Math.floor((start + end) / 2)
        if (items[mid].getBoundingClientRect().top <= edge) start = mid
        else end = mid
      }
      if (current !== start) {
        current = start
        setActive(start)
      }
    }
    const observer = new ResizeObserver(update)
    observer.observe(viewport)
    if (viewport.firstElementChild) observer.observe(viewport.firstElementChild)
    viewport.addEventListener('scroll', update, { passive: true })
    update()
    return () => {
      viewport.removeEventListener('scroll', update)
      observer.disconnect()
    }
  }, [viewportRef, questions.length, questions[0]?.message.id])
  useEffect(() => {
    const nav = rail.current
    const tick = nav?.querySelector<HTMLElement>('[aria-current="location"]')
    if (nav && tick && !nav.matches(':hover,:focus-within'))
      nav.scrollTop = tick.offsetTop - (nav.clientHeight - tick.offsetHeight) / 2
  }, [active])

  return <nav ref={rail} className="employee-outline" aria-label="本次会话目录">
    <TooltipProvider delayDuration={100} skipDelayDuration={200}>
      {questions.map(({ message: question, answer }, index) => {
        const title = splitAttachments(question.text).text || '附件'
        return <Tooltip key={question.id}>
          <TooltipTrigger asChild>
            <Button type="button" variant="ghost" size="icon-xs" aria-label={'定位第 ' + (index + 1) + ' 轮 ' + title.slice(0, 60)}
              aria-current={active === index ? 'location' : undefined}
              onClick={() => {
                const viewport = viewportRef.current
                if (!viewport) return
                // 首次跨屏跳转先测量真实高度，交给滚动组件退出自动跟底并按消息 ID 定位。
                viewport.dataset.positioning = 'true'
                const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
                scrollToMessage(question.id, { align: 'start', behavior: reduced ? 'auto' : 'smooth', scrollMargin: 0 })
              }}>
              <span className="employee-tick" />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="right" sideOffset={8} collisionPadding={12} className="employee-question-preview">
            <span className="grid min-w-0 gap-1.5 wrap-anywhere">
              <span className="line-clamp-2 font-medium">{title.slice(0, 120)}</span>
              {answer && <span className="line-clamp-3 text-muted-foreground">{answer.slice(0, 180)}</span>}
            </span>
          </TooltipContent>
        </Tooltip>
      })}
    </TooltipProvider>
  </nav>
}
