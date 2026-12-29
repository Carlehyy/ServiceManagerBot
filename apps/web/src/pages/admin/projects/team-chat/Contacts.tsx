import type { Draft } from '@/lib/team-chat-drafts'
import { participants } from './conversation'
import type { Project, ProjectMember } from '../model'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { EmptyState } from '@/components/layout'
import { useEffect, useMemo, useState } from 'react'
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { ListFilter, MessagesSquare, Pin, Search, UsersRound, X } from 'lucide-react'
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

export function Contacts({ input, viewer, peer, recent, select, failed, refresh, projects, drafts, current, retryProjects }: {
  input: React.RefObject<HTMLInputElement | null>
  viewer: string
  peer: string
  recent?: RecentChat[]
  select: (peer: string) => void
  failed: boolean
  refresh: () => void
  projects: Project[]
  drafts: Map<string, Draft>
  current?: Contact
  retryProjects?: () => void
}) {
  const [mode, setMode] = useState('recent')
  const [unread, setUnread] = useState(false)
  const [query, setQuery] = useState('')
  const [matches, setMatches] = useState<Matches>()
  const [offset, setOffset] = useState(0)
  const [error, setError] = useState(false)
  const [retry, setRetry] = useState(0)
  const term = query.trim()
  const directory = !term && mode === 'all'
  const teams = useMemo(() => projects.map(project => ({
    project, people: [...participants(project).values()].filter(m => m.username !== viewer),
  })).filter(team => team.people.length), [projects, viewer])

  useEffect(() => {
    if (!term && !directory) return
    const controller = new AbortController()
    const timer = window.setTimeout(async () => {
      try {
        const result = await chatRequest<Matches>(term ? 'search' : 'directory', viewer,
          term ? { q: term } : { offset }, controller.signal)
        if (controller.signal.aborted) return
        setMatches(previous => offset && previous ? { members: [...previous.members, ...result.members], more: result.more } : result)
      } catch {
        if (!controller.signal.aborted) setError(true)
      }
    }, term ? 200 : 0)
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [viewer, term, directory, offset, retry])

  function change(value: string, tab = mode) {
    if (term !== value.trim() || tab !== mode) {
      setError(false)
      setOffset(0)
      setMatches(undefined)
    }
    setQuery(value)
    setMode(tab)
  }
  const conversations = new Map(recent?.map(r => [r.username, r]))
  const extra = new Map<string, ProjectMember>()
  if (current && !conversations.has(peer)) extra.set(peer, current)
  for (const [username, draft] of drafts) {
    if (!conversations.has(username) && !extra.has(username)) {
      extra.set(username, teams.flatMap(t => t.people).find(m => m.username === username) ?? { username, name: draft.name || username })
    }
  }

  function person(item: ProjectMember, detail?: string) {
    const chat = conversations.get(item.username)
    const online = item.username === current?.username ? current.online : chat?.online ?? ('online' in item ? !!item.online : undefined)
    const draft = drafts.get(item.username)
    const selected = peer === item.username
    const preview = term || mode !== 'recent' ? detail ?? item.username
      : draft ? '草稿 · ' + (draft.text || (draft.task ? '[任务]' : draft.files?.length ? '[文件]' : '[引用]'))
      : chat?.preview || item.username
    return <Button key={item.username} type="button" variant={selected ? 'secondary' : 'ghost'}
      className="h-auto min-h-16 w-full justify-start gap-3 text-left whitespace-normal"
      aria-current={selected ? 'true' : undefined} onClick={() => select(item.username)}>
      <AccountAvatar name={item.name} avatarRef={item.avatarRef} size="lg" online={online} />
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex min-w-0 items-center gap-2">
          <span className={selected || chat?.unread ? 'truncate font-semibold' : 'truncate'}>{item.name}</span>
          {online !== undefined && <span className="sr-only">{online ? '在线' : '离线'}</span>}
          {chat?.pinned && <Pin aria-label="已置顶" className="text-muted-foreground" />}
          {chat && mode === 'recent' && !term && <time dateTime={new Date(chat.time).toISOString()}
            className="ms-auto shrink-0 text-xs font-normal text-muted-foreground tabular-nums">
            {timeLabel(chat.time)}
          </time>}
        </span>
        <span className="flex min-w-0 items-center justify-between gap-2">
          <span className={'truncate text-xs font-normal ' + (draft && mode === 'recent' && !term ? 'text-primary' : 'text-muted-foreground')}>{preview}</span>
          {chat && chat.unread > 0 && <Badge variant="primary-light" radius="full">
            <span className="sr-only">未读消息 {chat.unread} 条</span>
            <span aria-hidden>{chat.unread > 99 ? '99+' : chat.unread}</span>
          </Badge>}
        </span>
      </span>
    </Button>
  }
  const list = unread ? recent?.filter(r => r.unread > 0) : recent
  const loading = <div role="status" aria-label="正在加载成员" className="flex flex-col gap-3">
    {[0, 1, 2].map(n => <div key={n} className="flex items-center gap-2">
      <Skeleton className="size-10 shrink-0 rounded-full" /><Skeleton className="h-10 flex-1" />
    </div>)}
  </div>
  const directoryAction = <Button type="button" size="sm" variant="outline" onClick={() => change('', 'all')}>
    <UsersRound />查找同事
  </Button>
  return <Frame spacing="sm" dense role="complementary" aria-label="会话列表"
    className={'min-w-0 overflow-hidden @min-[42rem]/chat:flex ' + (peer ? 'hidden' : 'flex')}>
    <FrameHeader className="shrink-0 flex-row items-center justify-between gap-2">
      <div className="flex min-h-10 items-center gap-2">
        <MessagesSquare aria-hidden className="size-4 text-muted-foreground" />
        <FrameTitle>会话与联系人</FrameTitle>
      </div>
      {!term && mode === 'recent' && !!recent?.length && (
        <Button type="button" size="sm" aria-pressed={unread} variant={unread ? 'secondary' : 'ghost'}
          onClick={() => setUnread(v => !v)}><ListFilter data-icon="inline-start" />只看未读</Button>
      )}
    </FrameHeader>
    <FramePanel className="flex min-w-0 flex-1 flex-col gap-3">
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
      <Tabs className="shrink-0" value={term ? 'all' : mode} onValueChange={next => change('', next)}>
        <TabsList aria-label="联系人范围" className="w-full">
          <TabsTrigger value="recent">最近会话</TabsTrigger>
          <TabsTrigger value="projects">项目联系人</TabsTrigger>
          <TabsTrigger value="all" onClick={() => { if (term) change('', 'all') }}>全部成员</TabsTrigger>
        </TabsList>
      </Tabs>
      <div tabIndex={0} role="region" aria-label="联系人列表"
        className="no-scrollbar! -mx-1 flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto overscroll-contain p-1">
        {term || directory ? <>
          {term && <h2 className="text-xs text-muted-foreground">全平台搜索结果</h2>}
          {error ? <ChatError title="成员加载失败" retry={() => { setError(false); setRetry(n => n + 1) }} />
            : !matches ? loading : !matches.members.length ?
              <EmptyState title={term ? '未找到这位同事' : '暂无其他成员'}
                action={term && <Button type="button" size="sm" variant="outline" onClick={() => change('')}>清空搜索</Button>} /> :
            <>
              {matches.members.map(m => person(m))}
              {matches.more && (term ? <p className="text-xs text-muted-foreground">仅显示前 30 位，可输入完整工号查找</p>
                : <Button type="button" variant="outline" size="sm" disabled={offset >= matches.members.length}
                  onClick={() => setOffset(matches.members.length)}>更多成员</Button>)}
            </>}
        </> : mode === 'projects' ? retryProjects ? <ChatError title="项目联系人加载失败" retry={retryProjects} /> : teams.length ? teams.map(({ project, people }) => (
          <section key={project.id} className="flex min-w-0 shrink-0 flex-col gap-1">
            <h3 className="flex items-center justify-between gap-2 rounded-lg bg-muted px-2 py-1.5 text-xs font-medium">
              <span className="truncate" title={project.name}>{project.name}</span>
              <span className="shrink-0 text-muted-foreground">{people.length} 人</span>
            </h3>
            {people.map(m => person(m, (project.owner.username === m.username ? '项目负责人' : '任务负责人') + ' · ' + m.username))}
          </section>
        )) : <EmptyState title="暂无共同项目" action={directoryAction} /> : <>
          {failed && <ChatError title="会话更新失败" retry={refresh} />}
          {!list ? !failed && loading : <>
            {!unread && [...extra.values()].map(m => person(m))}
            {list.map(m => person(m))}
            {!list.length && (unread || !extra.size) && (unread ?
              <EmptyState title="暂无未读消息" action={<Button type="button" size="sm" variant="outline"
                onClick={() => setUnread(false)}>查看全部会话</Button>} /> :
              <EmptyState title="暂无最近会话" action={teams.length ?
                <Button type="button" size="sm" variant="outline" onClick={() => change('', 'projects')}>从项目中找人</Button>
                : directoryAction} />)}
          </>}
        </>}
      </div>
    </FramePanel>
  </Frame>
}
