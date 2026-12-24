import { useEffect, useState } from 'react'
import { SearchHitRow } from './EmployeeContacts'
import { Dialog, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { api } from '@/lib/api'
import { DIGITAL_EMPLOYEE_PATH, type DigitalEmployeeAgent } from './digitalEmployeeApi'

export type SearchTarget = { id: string; conversationId: string }
type Hit = SearchTarget & { agentId: string; title: string; archived: boolean; snippet: string; role: string; createdAt: number }
type Page = { hits: Hit[]; more: boolean }

function Excerpt({ text, query }: { text: string; query: string }) {
  const index = text.toLowerCase().indexOf(query.toLowerCase())
  if (index < 0) return <>{text}</>
  const end = index + query.length
  return <>{text.slice(0, index)}<mark className="bg-accent font-semibold text-accent-foreground">{text.slice(index, end)}</mark>{text.slice(end)}</>
}

export function EmployeeSearch({ agents, initial, conversationId, close, jump }: {
  agents: DigitalEmployeeAgent[]; initial: string; conversationId?: string; close: () => void; jump: (hit: SearchTarget) => void
}) {
  const [input, setInput] = useState(initial)
  const [page, setPage] = useState<Page>()
  const [offset, setOffset] = useState(0)
  const [error, setError] = useState(false)
  const [retry, setRetry] = useState(0)
  const query = input.trim()
  useEffect(() => {
    if (!query) return
    const controller = new AbortController()
    const timer = window.setTimeout(async () => {
      try {
        const data = await api<Page>('POST', DIGITAL_EMPLOYEE_PATH + '/search', { query, conversationId, offset }, { signal: controller.signal })
        if (!controller.signal.aborted) setPage(data)
      } catch { if (!controller.signal.aborted) setError(true) }
    }, 220)
    return () => { clearTimeout(timer); controller.abort() }
  }, [query, conversationId, offset, retry])
  const turn = (value: number) => { setPage(undefined); setError(false); setOffset(value) }
  return <Dialog open onOpenChange={open => { if (!open) close() }}>
    <DialogContent aria-describedby={undefined} className="flex max-h-[80dvh] flex-col overflow-hidden sm:max-w-xl">
      <DialogHeader><DialogTitle>{conversationId ? '搜索当前会话' : '搜索全部聊天记录'}</DialogTitle></DialogHeader>
      <Input type="search" value={input} maxLength={100} onChange={e => {
        if (query !== e.target.value.trim()) turn(0)
        setInput(e.target.value)
      }} aria-label="搜索消息内容" placeholder="输入消息关键词" />
      <div className="flex min-h-0 flex-col gap-2 overflow-auto" aria-live="polite">
        {!query ? <p className="text-sm text-muted-foreground">{conversationId ? '查找本会话中的提问和回复' : '查找所有助手的提问和回复，包含已归档会话'}</p>
          : error ? <Button variant="outline" size="sm" onClick={() => { setError(false); setRetry(n => n + 1) }}>搜索失败，重试</Button>
          : !page ? <Skeleton className="h-16 w-full shrink-0" aria-label="搜索中" />
          : !page.hits.length ? <p className="text-sm text-muted-foreground">未找到消息，请换个关键词</p>
          : page.hits.map(hit => {
            const name = agents.find(a => a.id === hit.agentId)?.name ?? '助手'
            return <SearchHitRow key={hit.id} title={name + ' · ' + hit.title + (hit.archived ? ' · 已归档' : '')}
              time={hit.createdAt} onClick={() => jump(hit)}
              snippet={<>{hit.role === 'user' ? '我' : name} · <Excerpt text={hit.snippet} query={query} /></>} />
          })}
      </div>
      {page && (!!offset || page.more) && <div className="flex items-center justify-end gap-2">
        <Button variant="outline" size="sm" disabled={!offset} onClick={() => turn(offset - 30)}>上一页</Button>
        <span className="text-xs text-muted-foreground">第 {offset / 30 + 1} 页</span>
        <Button variant="outline" size="sm" disabled={!page.more} onClick={() => turn(offset + 30)}>下一页</Button>
      </div>}
    </DialogContent>
  </Dialog>
}
