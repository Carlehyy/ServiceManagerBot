import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { Bell, Check, ChevronDown, ChevronLeft, ChevronRight, List, Minus, TriangleAlert } from 'lucide-react'
import { Badge } from '@/components/reui/badge'
import { DialogContent } from '@/components/dialog-content'
import { Button } from '@/components/ui/button'
import { Card, CardHeader, CardContent } from '@/components/ui/card'
import { Dialog, DialogDescription, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { cn } from '@/lib/utils'
import { noticeSummary, waitLabel, type noticeOrder } from './noticeOrder'

type DeckProps = {
  rows: ReturnType<typeof noticeOrder>
  now: number
  current: string
  additions: Set<string>
  floating: boolean
  mobileEmployee?: boolean
  compact: boolean
  listing: boolean
  saving: boolean
  minimize: (value: boolean) => void
  expand: (value: boolean) => void
  choose: (key: string) => void
  children: ReactNode
}

export function NoticeDeck({ rows, now, current, additions, floating, mobileEmployee, compact, listing, saving, minimize, expand, choose, children }: DeckProps) {
  const position = rows.findIndex(row => row.key === current)
  const previous = rows[position - 1]
  const next = rows[position + 1]
  const multi = rows.length > 1
  const { label, breakdown } = noticeSummary(rows)
  const urgent = rows.filter(row => row.kind === '紧急' && row.unread).length
  const compactLabel = (urgent ? '紧急 ' + urgent + ' · ' : '') + label + (additions.size > 0 ? ' · 新增 ' + additions.size : '')
  const list = useRef<HTMLDivElement>(null)
  const card = useRef<HTMLDivElement>(null)
  const toggle = useRef<HTMLButtonElement>(null)
  const minimized = useRef<HTMLButtonElement>(null)
  const restore = useRef(false)

  useLayoutEffect(() => {
    if (card.current) card.current.scrollTop = 0
    if (listing) {
      const selected = list.current?.querySelector<HTMLElement>('[aria-current="true"]')
      selected?.scrollIntoView({ block: 'nearest' })
    }
    if (restore.current) {
      const target = compact ? minimized.current : toggle.current ?? card.current
      target?.focus({ preventScroll: true })
      restore.current = false
    }
  }, [current, listing, compact])

  function fold(value: boolean) {
    restore.current = true
    minimize(value)
  }

  const deck = <aside aria-label="工作提醒" data-notice-deck="" className={cn('ms-auto flex w-full max-w-96 min-w-0 flex-col items-end',
    floating && !compact && 'md:fixed md:end-6 md:bottom-6 md:z-40',
    !compact && (rows.length > 2 ? 'pt-4' : multi ? 'pt-2' : 'pt-1'))}>
    {compact ? <Button type="button" ref={minimized} aria-label={compactLabel} onMouseDown={event => event.preventDefault()} onClick={() => fold(false)}>
      <Bell data-icon="inline-start" aria-hidden />
      <span aria-live="polite">{compactLabel}</span>
    </Button> : <div className="relative isolate w-full min-w-0">
      {rows.length > 2 && <div aria-hidden className="absolute inset-x-6 -top-3 -z-20 h-6 rounded-t-xl border bg-muted" />}
      {multi && <div aria-hidden className="absolute inset-x-3 -top-1.5 -z-10 h-6 rounded-t-xl border bg-card" />}
      <Card ref={card} size="sm" tabIndex={-1} aria-label={label}
        className={cn('min-w-0', mobileEmployee ? 'max-h-[max(15rem,70dvh)]' : 'max-h-[clamp(14rem,42dvh,25rem)] md:max-h-[clamp(14rem,65dvh,32rem)]')}
        onKeyDown={event => {
          if (event.key !== 'Escape' || event.defaultPrevented || !event.currentTarget.contains(event.target as Node)) return
          if (listing) { restore.current = true; expand(false) }
          else fold(true)
          event.stopPropagation()
        }}>
        <CardHeader className="flex min-w-0 shrink-0 flex-row items-center justify-between gap-1">
          {multi ? <Button type="button" ref={toggle} variant="ghost" aria-expanded={listing} disabled={saving}
            className="min-w-0 shrink" onClick={() => expand(!listing)}>
            {listing ? <ChevronLeft aria-hidden /> : <List aria-hidden className="hidden min-[360px]:block" />}
            <span className="truncate">{listing ? '返回当前' : label}</span>
            {!listing && <ChevronDown aria-hidden />}
          </Button> : <span className="flex items-center gap-2 ps-1 font-medium"><Bell className="size-4" aria-hidden />{label}</span>}
          <div className="flex min-w-0 items-center gap-1">
            {multi && !listing && <>
              <Button type="button" size="icon" variant="ghost" aria-label="上一条" disabled={!previous || saving}
                onClick={() => previous && choose(previous.key)}><ChevronLeft aria-hidden /></Button>
              <span className="text-xs whitespace-nowrap text-muted-foreground tabular-nums" aria-live="polite">{position + 1} / {rows.length}</span>
              <Button type="button" size="icon" variant="ghost" aria-label="下一条" disabled={!next || saving}
                onClick={() => next && choose(next.key)}><ChevronRight aria-hidden /></Button>
            </>}
            {listing && <span className="text-xs text-muted-foreground">{breakdown}</span>}
            <Button type="button" size="icon" variant="ghost" aria-label="最小化提醒" title="最小化提醒"
              onClick={() => fold(true)}><Minus aria-hidden /></Button>
          </div>
        </CardHeader>
        {listing ? <CardContent ref={list} className="flex max-h-[min(32dvh,16.75rem)] flex-col gap-1 overflow-y-auto overscroll-contain md:max-h-[min(47dvh,19rem)]">
          {rows.map(row => <Button type="button" key={row.key} variant={row.key === current ? 'secondary' : 'ghost'}
            className="min-w-0 justify-start" aria-current={row.key === current} title={row.title}
            onClick={() => { restore.current = true; choose(row.key) }}>
            <Badge variant={row.kind === '成果' ? 'success-light' : row.kind === '紧急' ? 'destructive-light' : 'outline'}>
              {row.kind}
            </Badge>
            <span className="min-w-0 flex-1 truncate text-start">{row.title}</span>
            {additions.has(row.key) && <span className="text-xs text-primary">新</span>}
            <span className="text-xs text-muted-foreground">{waitLabel(now - row.at)}</span>
            {row.key === current ? <Check aria-label="当前" /> : <ChevronRight aria-hidden />}
          </Button>)}
        </CardContent> : children}
      </Card>
    </div>}
  </aside>
  if (!mobileEmployee) return deck

  // 标题与点开后的首项保持一致，紧急事项优先。弹层不改变消息视口的高度。
  const urgentRows = rows.filter(row => row.kind === '紧急')
  const alert = urgentRows.find(row => row.unread) ?? urgentRows[0]
  const preview = alert ?? rows[position] ?? rows[0]!
  const summary = alert ? '紧急 ' + urgentRows.length + (multi ? ' · 共 ' + rows.length : '') : label
  return <Dialog open={!compact} onOpenChange={open => {
    if (open && (preview.key !== current || listing)) choose(preview.key)
    fold(!open)
  }}>
    <aside aria-label="工作提醒" data-notice-deck="" className="flex min-w-0 justify-center">
      <DialogTrigger asChild>
        <Button ref={minimized} type="button" variant={alert ? 'destructive' : 'secondary'} className="min-w-0 max-w-full rounded-full"
          onMouseDown={event => event.preventDefault()}>
          {alert ? <TriangleAlert aria-hidden /> : <Bell aria-hidden />}
          <span aria-live="polite">{summary}</span>
          <span className="min-w-0 truncate border-s border-input ps-2 font-normal text-foreground" title={preview.title}>{preview.title}</span>
          <ChevronRight aria-hidden />
        </Button>
      </DialogTrigger>
    </aside>
    <DialogContent showCloseButton={false} returnFocusTo={() => minimized.current}>
      <DialogTitle className="sr-only">工作提醒</DialogTitle>
      <DialogDescription className="sr-only">{breakdown}</DialogDescription>
      {!compact && deck}
    </DialogContent>
  </Dialog>
}
