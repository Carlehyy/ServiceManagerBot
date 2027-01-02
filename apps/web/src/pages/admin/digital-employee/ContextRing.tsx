import { useEffect, useRef, useState } from 'react'
import { Shrink } from 'lucide-react'
import { Spinner } from '@/components/spinner'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverDescription, PopoverTitle, PopoverTrigger } from '@/components/ui/popover'
import { Progress } from '@/components/ui/progress'
import type { DigitalEmployeeConversation } from './digitalEmployeeApi'

type ContextProps = {
  phone?: boolean
  usage: DigitalEmployeeConversation['usage']
  empty: boolean
  unsupported: boolean
  compacting: boolean
  compactDisabled: boolean
  onCompact?: () => void
}

export function ContextRing({ phone, usage, empty, unsupported, compacting, compactDisabled, onCompact }: ContextProps) {
  const [open, setOpen] = useState(false)
  const preview = useRef(false)
  const closeTimer = useRef<number | undefined>(undefined)
  const content = useRef<HTMLDivElement>(null)
  const keepOpen = () => window.clearTimeout(closeTimer.current)
  useEffect(() => keepOpen, [])
  // Allow crossing the gap between the trigger and the portal without stealing draft focus.
  const leave = () => {
    keepOpen()
    if (preview.current) closeTimer.current = window.setTimeout(() => setOpen(false), 200)
  }
  const pct = usage ? Math.round(usage.used / usage.size * 100) : undefined
  const size = pct === undefined || compacting ? (phone ? 'icon' : 'icon-sm') : (phone ? 'default' : 'sm')
  const hint = compacting ? '正在压缩上下文…'
    : unsupported ? '当前助手不支持上报上下文用量'
    : empty ? '首次对话后可查看助手上报的用量' : '暂未收到上下文用量'
  const label = usage && !compacting
    ? '上下文已用 ' + pct + '% · ' + usage.used.toLocaleString() + ' / ' + usage.size.toLocaleString() + ' tokens'
    : '上下文窗口，' + hint
  return <Popover open={open} onOpenChange={next => {
    keepOpen()
    if (next) preview.current = false
    setOpen(next)
  }}>
    <PopoverTrigger asChild>
      <Button type="button" size={size} variant="ghost" aria-label={label}
        onPointerEnter={event => {
          if (event.pointerType !== 'mouse') return
          keepOpen()
          if (!open) { preview.current = true; setOpen(true) }
        }} onPointerLeave={leave}
        onClick={event => {
          if (!open || !preview.current) return
          event.preventDefault()
          keepOpen()
          preview.current = false
          content.current?.focus()
        }}>
        {compacting ? <Spinner aria-label={hint} /> : <>
          <svg aria-hidden viewBox="0 0 24 24" className={phone ? '-rotate-90' : 'size-5 -rotate-90'} fill="none" strokeWidth="3">
            <circle cx="12" cy="12" r="9" stroke={usage && !phone ? 'var(--border)' : 'currentColor'} strokeOpacity={phone && usage ? 0.4 : undefined} />
            {pct !== undefined && <circle cx="12" cy="12" r="9" pathLength="100" strokeDasharray={Math.min(100, pct) + ' 100'} stroke="currentColor" />}
          </svg>
          {pct !== undefined && <span className="hidden tabular-nums sm:inline">{pct}%</span>}
        </>}
      </Button>
    </PopoverTrigger>
    <PopoverContent ref={content} side="top" align="end" collisionPadding={12} aria-label="上下文窗口" className="max-w-[calc(100vw-2rem)]"
      onPointerEnter={keepOpen} onPointerLeave={leave}
      onOpenAutoFocus={event => { if (preview.current) event.preventDefault() }}
      onCloseAutoFocus={event => { if (preview.current) event.preventDefault() }}>
      <PopoverTitle className="flex items-center justify-between gap-2">
        上下文窗口
        {pct !== undefined && !compacting && <span className="tabular-nums">{pct}%</span>}
      </PopoverTitle>
      {usage && pct !== undefined && !compacting ? <>
        <Progress aria-label="上下文已用比例" value={Math.min(pct, 100)} aria-valuenow={Math.min(pct, 100)} />
        <dl className="grid grid-cols-[1fr_auto] gap-1 tabular-nums">
          <dt className="text-muted-foreground">已用</dt><dd className="text-right">{usage.used.toLocaleString()} tokens</dd>
          <dt className="text-muted-foreground">剩余</dt><dd className="text-right">{Math.max(0, usage.size - usage.used).toLocaleString()} tokens</dd>
          <dt className="text-muted-foreground">总容量</dt><dd className="text-right">{usage.size.toLocaleString()} tokens</dd>
        </dl>
      </> : <PopoverDescription role="status">{hint}</PopoverDescription>}
      {onCompact && !compacting && <Button type="button" size="sm" variant="outline" disabled={compactDisabled}
        onClick={() => { setOpen(false); onCompact() }}><Shrink aria-hidden />压缩上下文</Button>}
    </PopoverContent>
  </Popover>
}
