import { useEffect, useRef, useState } from 'react'
import { InputGroupButton } from '@/components/ui/input-group'
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@/components/ui/popover'
import { Separator } from '@/components/ui/separator'
import { breakdown } from '../../../smbot/src/personal-assistant/context'

export type AssistantMessage = {
  role: 'user' | 'assistant'
  content?: { version: number; blocks: { type: string; id?: string }[] }
  references?: import('../../../smbot/src/personal-assistant/references').ReplyReferences
  computerJobs?:string[]
  computerNext?:string
  qrCode?:string
  requestId?:string
  outcome?: {
    goal: string; effect: string; evidence: string; completed?: number; total?: number
    followUpId?: string; followUpError?: string; skill?: string; skillVersion?: number; retrieval?: string; learnable?: boolean
    natural?: boolean; corrected?: boolean; experience?: string[]
    reflection?: 'pending' | 'observed' | 'failed' | 'skipped'
    draftReview?: 'aligned' | 'reordered'
    canConfirm?: boolean; direct?: boolean
    feedback?: 'adopted' | 'rejected'; learning?: 'pending' | 'saved' | 'failed' | 'skipped' | 'candidate' | 'evaluated'
  }
  text: string
  fallbackLabel?: string
  drill?: { simulated: boolean; primary: string }
  executor?: { name: string; shared: boolean }
  usage?: { input: number; cached: number }
}
export type ContextBase = { system: number; tools: number; mcp?: number; skills?: number }

const amount = (n: number) => n >= 10000 ? Number((n / 10000).toFixed(2)) + '万' : n.toLocaleString('zh-CN')
const percent = (n: number) => n > 0 && n < 0.05 ? '<0.1%' : Number(n.toFixed(1)) + '%'

export function AssistantContext({ summary, summarized = 0, base, memory, messages, draft, file, model }: {
  summary?: string
  summarized?: number
  base?: ContextBase
  memory: string
  messages: AssistantMessage[]
  draft: string
  file?: { name: string; text: string }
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
  const parts = base ? Object.entries(breakdown(base, memory, messages.slice(summarized), draft, file, model?.contextWindow, summary, model?.output)) : []
  const used = parts.reduce((sum, [, count]) => sum + count, 0)
  const capacity = model?.contextWindow
  const ratio = capacity && used ? used / capacity * 100 : 0
  const input = messages.reduce((sum, m) => sum + (m.usage?.input ?? 0), 0)
  const hits = messages.reduce((sum, m) => sum + (m.usage?.cached ?? 0), 0)
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverTrigger asChild>
      <InputGroupButton size="icon-sm" aria-label="上下文容量" className="ml-auto text-muted-foreground"
        onPointerEnter={e => { if (e.pointerType === 'mouse') { stay(); setOpen(true) } }}
        onPointerLeave={e => { if (e.pointerType === 'mouse') leave() }}
        onFocus={e => { if (e.currentTarget.matches(':focus-visible')) { stay(); setOpen(true) } }}
        onBlur={leave}>
        <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="3">
          <circle cx="10" cy="10" r="8" opacity=".3" />
          {ratio > 0 && <circle cx="10" cy="10" r="8" pathLength="100" strokeLinecap="round"
            transform="rotate(-90 10 10)" strokeDasharray={Math.min(ratio, 100) + ' 100'} />}
        </svg>
      </InputGroupButton>
    </PopoverTrigger>
    <PopoverContent side="top" align="end" collisionPadding={12} aria-label="上下文详情"
      className="max-w-[calc(100vw-2rem)] tabular-nums"
      onOpenAutoFocus={e => e.preventDefault()} onCloseAutoFocus={e => e.preventDefault()}
      onPointerEnter={stay} onPointerLeave={e => { if (e.pointerType === 'mouse') leave() }}>
      <div className="flex items-center justify-between gap-2">
        <PopoverTitle>上下文容量</PopoverTitle>
        <span className="text-xs text-muted-foreground">{capacity && used ? '约 ' + amount(used) + ' / ' + amount(capacity) + ' (' + percent(ratio) + ')' : model ? '暂无数据' : '未选择模型'}</span>
      </div>
      <div className="flex h-2 overflow-hidden rounded-full bg-muted" aria-hidden="true">
        {parts.map(([label, count], i) => <span key={label} className="bg-primary"
          style={{ width: count / used * Math.min(100, ratio) + '%', opacity: 1 - i * 0.14 }} />)}
      </div>
      {parts.map(([label, count], i) => <div key={label} className="flex items-center gap-2">
        <span className="size-2 rounded-full bg-primary" style={{ opacity: 1 - i * 0.14 }} />
        <span className="mr-auto text-muted-foreground">{label}</span>
        <span>{percent(count / used * 100)}</span>
      </div>)}
      <Separator />
      <div className="flex justify-between gap-2">
        <span className="text-muted-foreground">平均缓存命中率</span>
        <span>{input ? percent(hits / input * 100) : '暂无数据'}</span>
      </div>
      {base && <p className="text-xs text-muted-foreground">按下一轮输入估算{model?.defaultWindow ? '，容量使用默认值' : ''}。</p>}
    </PopoverContent>
  </Popover>
}
