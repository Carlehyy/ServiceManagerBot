import { useEffect, useState } from 'react'
import { BellRing, ChevronLeft, ChevronRight, CheckCheck } from 'lucide-react'
import { toast } from 'sonner'
import { Spinner } from '@/components/spinner'
import { Badge } from '@/components/reui/badge'
import { FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { Field, FieldLabel } from '@/components/ui/field'
import { answerRoutingAttention, listSmartRoutingAttention, smartRoutingErrorMessage, updateSmartRoutingAttention, type SmartRoutingAttention } from './smartRoutingApi'
import { formatRoutingTime } from './smartRoutingFlow'
import { QueryState, useLiveQuery } from './LiveList'

function Decision({ item, onChanged, onOpen, reply, setReply }: {
  item: SmartRoutingAttention; onChanged: () => void; onOpen?: (id: string) => void
  reply: string | null; setReply: (text: string | null) => void
}) {
  const [pending, setPending] = useState(false)
  const act = async (action: 'answer' | 'handled' | 'ignored', answer = '') => {
    if (pending) return
    setPending(true)
    try {
      if (action === 'answer') await answerRoutingAttention(item.id, answer.trim())
      else await updateSmartRoutingAttention(item.id, action)
      toast.success(action === 'answer' ? '已交给助手继续处理' : '已关闭待办')
      setReply(null)
      onChanged()
    } catch (caught) {
      toast.error(smartRoutingErrorMessage(caught, '未能提交，请核对进展后重试'))
      setPending(false)
    }
  }
  return <FramePanel className="flex min-w-0 flex-col gap-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="font-medium break-all">{item.title}</span>
      <span className="text-xs text-muted-foreground tabular-nums">{formatRoutingTime(item.createdAt)}</span>
    </div>
    <p className="break-all whitespace-pre-wrap">{item.summary}</p>
    {item.options.length > 0 && <ol aria-label="可选方案" className="flex flex-col gap-2">
      {item.options.map((option, index) => <li key={index} className="flex items-center gap-2">
        <Badge variant="outline" radius="full" aria-hidden>{index + 1}</Badge>
        <span className="min-w-0 flex-1 break-all">{option}</span>
        {item.itemId && <Button type="button" variant="outline" size="sm" aria-label={`采用方案 ${index + 1}`} disabled={pending || !!reply}
          onClick={() => void act('answer', option)}>采用</Button>}
      </li>)}
    </ol>}
    {reply !== null && <Field>
      <FieldLabel htmlFor={item.id}>回复助手</FieldLabel>
      <Textarea id={item.id} value={reply} onChange={event => setReply(event.target.value)} maxLength={1000} disabled={pending}
        placeholder="告诉助手你的决定，以及接下来要做什么" />
    </Field>}
    <div className="flex flex-wrap items-center gap-2">
      {pending && <Spinner />}
      {item.itemId && (reply === null ?
        <Button type="button" variant="outline" size="sm" disabled={pending} onClick={() => setReply('')}>补充要求</Button> :
        <>
          <Button type="button" size="sm" disabled={pending || !reply.trim()} onClick={() => void act('answer', reply)}>继续处理</Button>
          <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={() => setReply(null)}>取消</Button>
        </>)}
      {item.itemId && <Button type="button" variant="ghost" size="sm" onClick={() => onOpen?.(item.itemId!)}>进展</Button>}
      {!item.itemId && <>
        <Button type="button" variant="outline" size="sm" disabled={pending} onClick={() => void act('handled')}>已处理</Button>
        <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={() => void act('ignored')}>忽略</Button>
      </>}
    </div>
  </FramePanel>
}

export function AttentionPanel({ onChanged, onOpen, epoch = 0, onCount, idle }: {
  onChanged: () => void; onOpen?: (id: string) => void; epoch?: number; onCount?: (n: number) => void
  idle?: React.ReactNode
}) {
  const [page, setPage] = useState(1)
  const [selected, setSelected] = useState('')
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  function updateDraft(id: string, value: string | null) {
    setDrafts(old => {
      const next = { ...old }
      if (value === null) delete next[id]
      else next[id] = value
      return next
    })
  }
  const { data, error, retry } = useLiveQuery(listSmartRoutingAttention, page, epoch)
  useEffect(() => { if (data) onCount?.(data.total) }, [data, onCount])
  // 锁定正在查看的待办，轮询插入新消息时保留原来的回复与决定对象。
  const index = selected === 'last' && data ? data.items.length - 1 :
    Math.max(0, data?.items.findIndex(item => item.id === selected) ?? 0)
  const current = data?.items[index]
  const position = data ? (page - 1) * data.pageSize + index + 1 : 0
  useEffect(() => {
    if (current) setSelected(current.id)
    else if (data && page > 1) setPage(Math.max(1, Math.ceil(data.total / data.pageSize)))
  }, [current, data, page])
  function step(delta: -1 | 1) {
    const target = data?.items[index + delta]
    if (target) setSelected(target.id)
    else {
      setSelected(delta === -1 ? 'last' : '')
      setPage(page + delta)
    }
  }
  if (data?.total === 0 && !error) return <section className="flex min-w-0 flex-col" aria-label="工作台概况">
    <FrameHeader className="flex-row flex-wrap items-center justify-between gap-2">
      <div className="flex min-h-7 items-center"><FrameTitle role="heading" aria-level={2}>事项来源</FrameTitle></div>
      <span className="flex items-center gap-1 text-xs text-muted-foreground" role="status">
        <CheckCheck aria-hidden className="size-4" />暂时没有需要你处理的事项
      </span>
    </FrameHeader>
    <FramePanel className="flex min-w-0 flex-col justify-center">{idle}</FramePanel>
  </section>
  return <section className="flex min-w-0 flex-col" aria-label="需要你处理">
    <FrameHeader className="flex-row flex-wrap items-center justify-between gap-2">
      <div className="flex min-h-7 items-center gap-2">
        <BellRing aria-hidden className="size-4" />
        <FrameTitle role="heading" aria-level={2}>需要你处理</FrameTitle>
        {data && <Badge variant="warning-light" radius="full">{data.total}</Badge>}
      </div>
      {data && current && data.total > 1 && <div className="flex items-center gap-1">
        <span className="text-xs text-muted-foreground tabular-nums" aria-live="polite">{position} / {data.total}</span>
        <Button type="button" size="icon-sm" variant="outline" aria-label="上一条待办" disabled={position <= 1}
          onClick={() => step(-1)}><ChevronLeft aria-hidden /></Button>
        <Button type="button" size="icon-sm" variant="outline" aria-label="下一条待办" disabled={position >= data.total}
          onClick={() => step(1)}><ChevronRight aria-hidden /></Button>
      </div>}
    </FrameHeader>
    {!current || error ? <FramePanel><QueryState label="待办" error={error} retry={retry} /></FramePanel> :
      <Decision key={current.id} item={current} onChanged={onChanged} onOpen={onOpen}
        reply={drafts[current.id] ?? null} setReply={value => updateDraft(current.id, value)} />}
  </section>
}
