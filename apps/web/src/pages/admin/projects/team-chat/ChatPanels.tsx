import { useEffect, useState } from 'react'
import { ClipboardList, FileSearch, Search } from 'lucide-react'
import { format } from 'date-fns'
import { AccountAvatar } from '@/components/account-avatar'
import { EmptyState } from '@/components/layout'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { Skeleton } from '@/components/ui/skeleton'
import { chatRequest, type Contact, type MessagePage } from '@/lib/team-chat'
import { projectAddress } from '../coordination'
import { status, taskDate, type Row } from '../model'
import type { SharedWork } from './conversation'
import { ChatError } from './Contacts'

export type Panel = 'profile' | 'tasks' | 'search' | 'files'

export function ChatPanel({ panel, close, viewer, contact, work, pick, jump, loading, retry }: {
  panel: Panel
  close: () => void
  viewer: string
  contact: Contact
  work: SharedWork
  pick: (task: Row) => void
  jump: (id: number) => void
  loading: boolean
  retry?: () => void
}) {
  const [query, setQuery] = useState('')
  const profile = panel === 'profile'
  const search = panel === 'search' || panel === 'files'
  const term = query.trim().toLowerCase()
  const rows = [...work.tasks.values()].filter(row => profile ?
    !row.group && row.assignee.username === contact.username && row.progress < 100 :
    (row.project.name + ' ' + row.title).toLowerCase().includes(term))
    .sort((a,b) => Number(a.progress === 100) - Number(b.progress === 100) || (a.due || '9999').localeCompare(b.due || '9999'))
  return <Sheet open onOpenChange={open => { if (!open) close() }}>
    <SheetContent className="data-[side=right]:w-full gap-0 data-[side=right]:sm:max-w-md">
      <SheetHeader className="min-w-0 shrink-0 border-b">
        <SheetTitle>{{ profile: '成员资料', tasks: '关联任务', search: '搜索聊天记录', files: '查找文件' }[panel]}</SheetTitle>
        <SheetDescription className="truncate">
          {profile ? '仅展示双方可见的项目和该成员在其中的待办' : search ? '与 ' + contact.name + ' 的私聊' : '选择双方都能查看的任务，确认后再发送'}
        </SheetDescription>
      </SheetHeader>
      <div className="no-scrollbar! flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain p-4">
        {search ? <HistorySearch viewer={viewer} peer={contact.username} initialFiles={panel === 'files'} jump={jump} /> :
          <>
            {profile ? <div className="flex min-w-0 items-center gap-3">
              <AccountAvatar name={contact.name} avatarRef={contact.avatarRef} size="lg" />
              <div className="flex min-w-0 flex-1 flex-col">
                <strong className="truncate">{contact.name}</strong>
                <span className="truncate text-sm text-muted-foreground">{contact.username}</span>
              </div>
              <Badge variant={contact.online ? 'success-light' : 'outline'}>{contact.online ? '在线' : '离线'}</Badge>
            </div> : <InputGroup>
              <InputGroupInput placeholder="搜索项目或任务名称" aria-label="搜索项目或任务名称"
                value={query} onChange={e => setQuery(e.target.value)} />
              <InputGroupAddon><Search /></InputGroupAddon>
            </InputGroup>}
            {retry ? <ChatError title="共同项目加载失败" retry={retry} /> : loading ? <Skeleton className="h-12" /> :
              !work.shared.length ? <EmptyState title="暂无共同项目" /> : <>
                {profile && <section className="flex flex-col gap-2 border-t pt-4">
                  <h3 className="text-sm font-medium">共同项目 · {work.shared.length}</h3>
                  {work.shared.map(p => <Button type="button" variant="ghost" key={p.id} asChild>
                    <a href={projectAddress(p.id, 'list')}><span className="min-w-0 flex-1 truncate">{p.name}</span>
                      <span className="text-xs text-muted-foreground">{p.owner.username === contact.username ? '项目负责人' : '任务负责人'}</span>
                    </a>
                  </Button>)}
                </section>}
                <section className="flex min-w-0 flex-col gap-3 border-t pt-4">
                  {profile && <h3 className="text-sm font-medium">负责的待办 · {rows.length}</h3>}
                  {!rows.length && <EmptyState title={profile ? '暂无待办' : term ? '未找到匹配任务' : '暂无可关联任务'} />}
                  {rows.map(task => <div className="flex min-w-0 flex-col gap-1" key={task.id}>
                    <Button type="button" variant="ghost" className="justify-start" onClick={() => pick(task)}>
                      <ClipboardList /><span className="min-w-0 flex-1 truncate text-start">{task.title}</span>
                      <span className="text-xs text-muted-foreground">{status(task)}</span>
                    </Button>
                    <span className="truncate ps-8 text-xs text-muted-foreground">{taskDate(task)} · {task.project.name}</span>
                  </div>)}
                </section>
              </>}
          </>}
      </div>
    </SheetContent>
  </Sheet>
}

function HistorySearch({ viewer, peer, initialFiles, jump }: {
  viewer: string
  peer: string
  initialFiles: boolean
  jump: (id: number) => void
}) {
  const [files, setFiles] = useState(initialFiles)
  const [query, setQuery] = useState('')
  const [result, setResult] = useState<MessagePage>()
  const [before, setBefore] = useState<number>()
  const [retry, setRetry] = useState(0)
  const [error, setError] = useState(false)
  const q = query.trim()
  useEffect(() => {
    if (!files && !q) return
    const controller = new AbortController()
    const timer = window.setTimeout(async () => {
      try {
        const page = await chatRequest<MessagePage>('find', viewer, { peer, q, files, before }, controller.signal)
        if (!controller.signal.aborted) setResult(old => before && old ?
          { messages: [...old.messages, ...page.messages], more: page.more } : page)
      } catch {
        if (!controller.signal.aborted) setError(true)
      }
    }, 200)
    return () => { window.clearTimeout(timer); controller.abort() }
  }, [q, files, viewer, peer, before, retry])
  function reset() {
    setBefore(undefined)
    setResult(undefined)
    setError(false)
  }
  return <>
    <InputGroup>
      <InputGroupInput placeholder={files ? '搜索文件名' : '搜索消息或文件名'} aria-label="搜索消息或文件名" value={query}
        maxLength={100} onChange={e => { if (e.target.value.trim() !== q) reset(); setQuery(e.target.value) }} />
      <InputGroupAddon><Search /></InputGroupAddon>
    </InputGroup>
    <Button type="button" className="self-start" size="sm" variant={files ? 'secondary' : 'outline'}
      aria-pressed={files} onClick={() => { reset(); setFiles(!files) }}><FileSearch />只看文件</Button>
    {error ? <ChatError title="聊天记录加载失败" retry={() => { setError(false); setRetry(n => n + 1) }} /> :
      !files && !q ? <EmptyState title="输入关键词，或查看全部文件" /> :
      !result ? <Skeleton className="h-12" /> : !result.messages.length ? <EmptyState title="没有匹配的记录" /> :
        <>
          {result.messages.map(m => {
            const index = Math.max(0, m.text.toLowerCase().indexOf(q.toLowerCase()) - 15)
            const labels = m.files?.map(f => f.name).join('、')
            return <div key={m.id} className="flex min-w-0 flex-col gap-1">
              <span className="truncate text-xs text-muted-foreground">{m.mine ? '我' : peer} · {format(m.time, 'yyyy-MM-dd HH:mm')}</span>
              <Button type="button" variant="outline" className="justify-start" title="定位原消息" onClick={() => jump(m.id)}>
                <span className="truncate">{files ? labels : [m.text.slice(index), labels].filter(Boolean).join(' · ')}</span>
              </Button>
            </div>
          })}
          {result.more && <Button type="button" variant="ghost" disabled={before === result.messages.at(-1)?.id}
            onClick={() => setBefore(result.messages.at(-1)?.id)}>查看更多记录</Button>}
        </>}
  </>
}
