import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { ContextMeter } from '@/components/uistacks/context-meter'
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@/components/ui/popover'
import { Separator } from '@/components/ui/separator'
import { breakdown } from '../../../../smbot/src/personal-assistant/context'

import type { AssistantMessage, ContextBase } from '../assistant-context'

const percent = (n: number) => n > 0 && n < 0.05 ? '<0.1%' : Number(n.toFixed(1)) + '%'

export function AssistantContext({ summary, summarized = 0, base, memory, messages, draft, file, model, pictures }: {
  summary?: string
  summarized?: number
  base?: ContextBase
  memory: string
  messages: AssistantMessage[]
  draft: string
  file?: { name: string; text: string }
  pictures?: number
  model?: { contextWindow?: number; output?: number; defaultWindow?: boolean }
}) {
  const [open, setOpen] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  function stay() { clearTimeout(timer.current) }
  function leave() {
    stay()
    timer.current = setTimeout(() => setOpen(false), 160)
  }
  useEffect(() => () => clearTimeout(timer.current), [])
  const parts = base ? Object.entries(breakdown(base, memory, messages.slice(summarized), draft, file, model?.contextWindow, summary, model?.output, pictures)) : []
  const used = parts.reduce((sum, [, count]) => sum + count, 0)
  const capacity = model?.contextWindow
  const ratio = capacity && used ? used / capacity * 100 : 0
  const input = messages.reduce((sum, m) => sum + (m.usage?.input ?? 0), 0)
  const hits = messages.reduce((sum, m) => sum + (m.usage?.cached ?? 0), 0)
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverTrigger asChild>
      <Button type="button" variant="ghost" size="icon-sm" aria-label="上下文容量" className="text-muted-foreground"
        onPointerEnter={e => { if (e.pointerType === 'mouse') { stay(); setOpen(true) } }}
        onPointerLeave={e => { if (e.pointerType === 'mouse') leave() }}
        onFocus={e => { if (e.currentTarget.matches(':focus-visible')) { stay(); setOpen(true) } }}
        onBlur={leave}>
        <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="3">
          <circle cx="10" cy="10" r="8" opacity=".3" />
          {ratio > 0 && <circle cx="10" cy="10" r="8" pathLength="100" strokeLinecap="round"
            transform="rotate(-90 10 10)" strokeDasharray={Math.min(ratio, 100) + ' 100'} />}
        </svg>
      </Button>
    </PopoverTrigger>
    <PopoverContent side="top" align="end" collisionPadding={12} aria-label="上下文详情"
      className="max-h-[var(--radix-popover-content-available-height)] max-w-[calc(100vw-2rem)] overflow-y-auto tabular-nums"
      onOpenAutoFocus={e => e.preventDefault()} onCloseAutoFocus={e => e.preventDefault()}
      onPointerEnter={stay} onPointerLeave={e => { if (e.pointerType === 'mouse') leave() }}>
      {capacity && used ? <ContextMeter parts={parts.map(([label, value]) => ({ label, value }))} total={capacity} />
        : <><PopoverTitle>上下文容量</PopoverTitle><span>{model ? '暂无数据' : '未选择模型'}</span></>}
      <Separator />
      <div className="flex justify-between gap-2">
        <span className="text-muted-foreground">平均缓存命中率</span>
        <span>{input ? percent(hits / input * 100) : '暂无数据'}</span>
      </div>
      {base && <p className="text-xs text-muted-foreground">按下一轮输入估算{model?.defaultWindow ? '，容量使用默认值' : ''}。</p>}
    </PopoverContent>
  </Popover>
}
