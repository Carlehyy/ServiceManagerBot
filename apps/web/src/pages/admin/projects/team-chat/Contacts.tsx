import { useEffect, useState } from 'react'
import { Search, X } from 'lucide-react'
import { format, isToday, isYesterday } from 'date-fns'
import { AccountAvatar } from '@/components/account-avatar'
import { Badge } from '@/components/reui/badge'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Button } from '@/components/ui/button'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'
import { Skeleton } from '@/components/ui/skeleton'
import { chatRequest, type Contact, type RecentChat } from '@/lib/team-chat'

type Matches = { members: Contact[]; more: boolean }

export function ChatError({ title, retry }: { title: string; retry: () => void }) {
  return <Alert variant="destructive">
    <AlertTitle>{title}</AlertTitle>
    <AlertDescription>请稍后重试</AlertDescription>
    <AlertAction><Button type="button" variant="outline" size="sm" onClick={retry}>重试</Button></AlertAction>
  </Alert>
}

function timeLabel(time: number) {
  return isToday(time) ? format(time, 'HH:mm') : isYesterday(time) ? '昨天' : format(time, 'M月d日')
}

export function Contacts({ input, viewer, peer, recent, select, failed, refresh }: {
  input: React.RefObject<HTMLInputElement | null>
  viewer: string
  peer?: string
  recent?: RecentChat[]
  select: (peer: string) => void
  failed: boolean
  refresh: () => void
}) {
  const [query, setQuery] = useState('')
  const [matches, setMatches] = useState<Matches>()
  const [error, setError] = useState(false)
  const [retry, setRetry] = useState(0)
  const term = query.trim()
  useEffect(() => {
    if (!term) return
    const controller = new AbortController()
    const timer = window.setTimeout(async () => {
      try {
        const result = await chatRequest<Matches>('search', viewer, { q: term }, controller.signal)
        if (!controller.signal.aborted) setMatches(result)
      } catch {
        if (!controller.signal.aborted) setError(true)
      }
    }, 200)
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [viewer, term, retry])

  const change = (value: string) => {
    if (term !== value.trim()) {
      setError(false)
      setMatches(undefined)
    }
    setQuery(value)
  }
  const rows: (Contact | RecentChat)[] | undefined = term ? matches?.members : recent
  return <aside aria-label="会话列表" className={`min-h-0 min-w-0 flex-col gap-3 md:flex md:border-r md:pr-4 ${peer ? 'hidden' : 'flex'}`}>
    <InputGroup>
      <InputGroupInput ref={input} value={query} maxLength={80} placeholder="搜索姓名或工号" aria-label="搜索姓名或工号"
        onChange={event => change(event.target.value)} onKeyDown={event => {
          if (event.key === 'Escape' && !event.nativeEvent.isComposing) change('')
        }} />
      <InputGroupAddon><Search aria-hidden /></InputGroupAddon>
      {query && <InputGroupAddon align="inline-end">
        <InputGroupButton size="icon-xs" aria-label="清空搜索" onClick={() => { change(''); input.current?.focus() }}><X /></InputGroupButton>
      </InputGroupAddon>}
    </InputGroup>
    <h2 className="text-xs font-medium text-muted-foreground">{term ? '搜索结果' : '最近会话'}</h2>
    <div className="-mx-1 flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto overscroll-contain p-1">
      {failed && !term && <ChatError title="会话更新失败" retry={refresh} />}
      {term && error ? <ChatError title="搜索失败" retry={() => { setError(false); setRetry(n => n + 1) }} />
        : !rows ? !(failed && !term) && <div role="status" aria-label="正在加载成员" className="flex flex-col gap-3">
          {[0, 1, 2].map(n => <div key={n} className="flex items-center gap-2">
            <Skeleton className="size-10 shrink-0 rounded-full" /><Skeleton className="h-10 flex-1" />
          </div>)}
        </div> : rows.length === 0 ? (
          <p role="status" className="py-3 text-sm text-muted-foreground">
            {term ? '没有找到成员，试试完整工号' : '暂无会话'}
          </p>
        ) : rows.map(item => {
          const chat = 'latest' in item ? item : undefined
          const status = item.online ? '在线' : '离线'
          return <Button key={item.username} type="button" variant={peer === item.username ? 'secondary' : 'ghost'}
            className="h-auto min-h-16 w-full justify-start gap-3 text-left whitespace-normal"
            aria-current={peer === item.username ? 'true' : undefined}
            onClick={() => { change(''); select(item.username) }}>
            <AccountAvatar name={item.name} avatarRef={item.avatarRef} size="lg" online={item.online} title={status} />
            <span className="flex min-w-0 flex-1 flex-col gap-1">
              <span className="flex min-w-0 items-center justify-between gap-2">
                <span className="truncate">{item.name}</span>
                <span className="sr-only">{status}</span>
                {chat && <time dateTime={new Date(chat.time).toISOString()} className="shrink-0 text-xs font-normal text-muted-foreground tabular-nums">
                  {timeLabel(chat.time)}
                </time>}
              </span>
              <span className="flex min-w-0 items-center justify-between gap-2">
                <span className="truncate text-xs font-normal text-muted-foreground">{chat?.preview ?? item.username}</span>
                {chat && chat.unread > 0 && <Badge variant="primary-light" radius="full">
                  <span className="sr-only">未读消息 {chat.unread} 条</span>
                  <span aria-hidden>{chat.unread > 99 ? '99+' : chat.unread}</span>
                </Badge>}
              </span>
            </span>
          </Button>
        })}
      {term && matches?.more && <p className="text-xs text-muted-foreground">仅显示前 30 位，请输入更完整的姓名或工号</p>}
    </div>
  </aside>
}
