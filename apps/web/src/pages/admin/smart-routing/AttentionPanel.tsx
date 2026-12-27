import { useEffect, useRef, useState } from 'react'
import { ChevronRight, ClipboardCheck } from 'lucide-react'
import { Badge } from '@/components/reui/badge'
import { IconTile } from '@/components/reui/icon-tile'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { DecisionDialog } from './DecisionReview'
import { listSmartRoutingAttention, type SmartRoutingAttention } from './smartRoutingApi'
import { formatRoutingTime } from './smartRoutingFlow'
import { QueryState, useLiveQuery } from './LiveList'

const grid = 'grid min-w-0 grid-cols-1 gap-3 @min-[38rem]:grid-cols-2 @min-[57rem]:grid-cols-3'

function DecisionCard({ item, open }: { item: SmartRoutingAttention; open: () => void }) {
  const question = item.brief?.question ?? item.title
  const count = item.brief?.options.length ?? item.options.length
  return <Card size="sm" className="relative min-w-0 flex-1 focus-within:ring-2 focus-within:ring-ring">
    <CardHeader className="flex min-w-0 flex-row items-start gap-3">
      <IconTile variant="soft" size="sm" aria-hidden><ClipboardCheck /></IconTile>
      <div className="flex min-w-0 flex-1 flex-col items-start gap-1">
        <CardTitle className="line-clamp-2 wrap-anywhere" title={question}>{question}</CardTitle>
        {item.brief && <span className="w-full truncate text-xs text-muted-foreground" title={item.title}>{item.title}</span>}
      </div>
      <Badge variant={count ? 'warning-light' : 'outline'}>{count ? '待决策' : '待处理'}</Badge>
    </CardHeader>
    {item.summary !== question && <CardContent className="min-w-0 flex-1">
      <CardDescription className="line-clamp-2 wrap-anywhere">{item.summary}</CardDescription>
    </CardContent>}
    <CardFooter className="justify-between gap-2">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums">
        {count > 0 && <span>{count} 个方案</span>}
        {item.brief && <span>{item.brief.evidence.length} 条依据</span>}
        <span>{formatRoutingTime(item.createdAt)}</span>
      </div>
      <Button type="button" variant="ghost" size="icon-sm" aria-haspopup="dialog" aria-label={`打开待办：${question}`}
        className="after:absolute after:inset-0 after:z-10" onClick={open}><ChevronRight aria-hidden /></Button>
    </CardFooter>
  </Card>
}

export function AttentionPanel({ onChanged, onOpen, epoch = 0, onCount }: {
  onChanged: () => void; onOpen?: (id: string) => void; epoch?: number; onCount?: (n: number) => void
}) {
  const [page, setPage] = useState(1)
  const [selected, setSelected] = useState<SmartRoutingAttention | null>(null)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const heading = useRef<HTMLHeadingElement>(null)
  const { data, error, retry } = useLiveQuery(listSmartRoutingAttention, page, epoch)
  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1
  useEffect(() => {
    if (data) onCount?.(data.total)
  }, [data, onCount])
  useEffect(() => {
    if (data && page > pages) setPage(pages)
  }, [data, page, pages])
  function updateDraft(id: string, value: string | null) {
    setDrafts(old => {
      const next = { ...old }
      if (value === null) delete next[id]
      else next[id] = value
      return next
    })
  }
  const close = (id: string) => setSelected(current => current?.id === id ? null : current)
  if (data?.total === 0 && !error && !selected) return null
  return <section className="@container flex min-w-0 flex-col gap-3" aria-label="需要你处理">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex items-center gap-2">
        <h2 ref={heading} tabIndex={-1} className="font-semibold">需要你处理</h2>
        {!!data?.total && <Badge variant="warning-light" radius="full">{data.total}</Badge>}
      </div>
      {data && pages > 1 && <div className="flex items-center gap-2">
        <span className="text-xs text-muted-foreground tabular-nums" aria-live="polite">{page} / {pages}</span>
        <Button type="button" size="sm" variant="outline" disabled={page <= 1} onClick={() => setPage(page - 1)}>上一页</Button>
        <Button type="button" size="sm" variant="outline" disabled={page >= pages} onClick={() => setPage(page + 1)}>下一页</Button>
      </div>}
    </div>
    {error ? <QueryState label="待办" error={error} retry={retry} /> :
      !data ? <div className={grid} role="status" aria-label="正在加载待办">
        {['first', 'second', 'third'].map(placeholder => <Skeleton key={placeholder} className="h-36" />)}
      </div> : data.items.length > 0 ? <ul className={grid}>
        {data.items.map(item => <li key={item.id} className="flex min-w-0"><DecisionCard item={item} open={() => setSelected(item)} /></li>)}
      </ul> : <p className="text-sm text-muted-foreground">暂无需要你处理的事项</p>}
    {selected && <DecisionDialog key={selected.id} item={selected} close={() => close(selected.id)} onAnswered={() => close(selected.id)}
      returnFocusTo={() => heading.current}
      onChanged={() => { retry(); onChanged() }}
      onOpen={onOpen && (id => { close(selected.id); onOpen(id) })}
      reply={drafts[selected.id] ?? null} setReply={value => updateDraft(selected.id, value)} />}
  </section>
}
