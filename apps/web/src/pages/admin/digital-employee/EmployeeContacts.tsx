import { useMemo, useState } from 'react'
import { Bot, History, MessagesSquare, RefreshCw, Search, X } from 'lucide-react'
import { EmptyState } from '@/components/layout'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { Spinner } from '@/components/spinner'
import { Button } from '@/components/ui/button'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { Popover, PopoverContent, PopoverHeader, PopoverTitle, PopoverTrigger } from '@/components/ui/popover'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import type { DigitalEmployeeAgent, DigitalEmployeeConversation } from './digitalEmployeeApi'
import { contactPreviewText, contactTime, employeeContacts, hasUnread, matchEmployeeContact, matchesEmployeeConversation, type EmployeeContact, type ReadPositions } from './employeeInbox'

const AVATAR_TONES = ['bg-identity-ocean', 'bg-identity-iris', 'bg-identity-leaf', 'bg-identity-rose', 'bg-identity-amber']
const AVATAR_SIZES = {
  sm: 'size-8 text-xs',
  default: 'size-10 text-sm',
  lg: 'size-12 text-base',
}
const CONTENT_BUTTON = 'h-auto min-h-16 w-full items-center justify-start gap-2.5 whitespace-normal text-left'

/** 身份色只由稳定的助手 ID 决定，姓名修改或列表重排不会换色。 */
function avatarTone(agent: DigitalEmployeeAgent) {
  const identity = agent.id || agent.name
  let hash = 0
  for (const character of identity) hash = (hash * 31 + (character.codePointAt(0) ?? 0)) >>> 0
  return AVATAR_TONES[hash % AVATAR_TONES.length]
}

function avatarText(name: string) {
  const characters = Array.from(name.trim())
  return characters.slice(0, 2).join('') || '?'
}

export function EmployeeAvatar({ agent, size = 'default' }: { agent: DigitalEmployeeAgent; size?: 'sm' | 'default' | 'lg' }) {
  return <span
    aria-hidden="true"
    className={cn('flex shrink-0 items-center justify-center rounded-full font-medium text-identity-foreground', AVATAR_SIZES[size], avatarTone(agent))}
  >
    {avatarText(agent.name)}
  </span>
}

function TimeText({ seconds, withClock = false }: { seconds?: number; withClock?: boolean }) {
  const label = seconds === undefined ? '' : contactTime(seconds, undefined, withClock)
  if (!label || seconds === undefined) return null
  return <time className="shrink-0 text-xs font-normal text-muted-foreground tabular-nums" dateTime={new Date(seconds * 1000).toISOString()}>{label}</time>
}

function RetryAlert({ error, busy, onRetry }: { error: string; busy: boolean; onRetry: () => void }) {
  return <Alert variant="destructive">
    <AlertTitle>联系人加载失败</AlertTitle>
    <AlertDescription>{error}</AlertDescription>
    <AlertAction><Button type="button" variant="outline" size="sm" disabled={busy} onClick={onRetry}>
      {busy && <Spinner data-icon="inline-start" />}重试
    </Button></AlertAction>
  </Alert>
}

function ContactSkeleton() {
  return <ul className="flex flex-col gap-2" role="status" aria-label="正在加载联系人">
    {[0, 1, 2, 3].map(item => <li key={item} className="flex min-h-16 items-center gap-2.5">
      <Skeleton className="size-10 shrink-0 rounded-full" />
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="flex items-center justify-between gap-2"><Skeleton className="h-4 w-24" /><Skeleton className="h-4 w-10" /></div>
        <Skeleton className="h-4 w-full" />
      </div>
    </li>)}
  </ul>
}

/** 一行最多一个彩色徽章；运行中按列表约定使用中性徽章，未读数独立留在头像旁。 */
function ContactStatus({ contact }: { contact: EmployeeContact }) {
  const labels: string[] = []
  if (contact.agent.offline) labels.push('离线')
  if (contact.waiting) labels.push('待答')
  if (!labels.length && !contact.running) return null
  const variant = contact.agent.offline ? 'destructive-light' : 'warning-light'
  return <>
    {labels.length > 0 && <Badge variant={variant}>{labels.join('、')}</Badge>}
    {contact.running && <Badge variant="outline">运行中</Badge>}
  </>
}

function contactSummary(contact: EmployeeContact, target?: DigitalEmployeeConversation) {
  if (target) return contactPreviewText(target.preview) || '暂无消息摘要'
  return '尚未开始会话'
}

export function DigitalEmployeeSidebar({
  agents,
  conversations,
  selectedAgentId,
  selectedConversationId,
  loading,
  error,
  onRetry,
  onSelectAgent,
  onSelectConversation,
  positions = {},
  refreshError,
}: {
  agents: DigitalEmployeeAgent[]
  conversations: DigitalEmployeeConversation[]
  selectedAgentId: string
  selectedConversationId: string
  loading: boolean
  error: string | null
  onRetry: () => void
  onSelectAgent: (id: string) => void
  onSelectConversation: (id: string) => void
  positions?: ReadPositions
  refreshError?: string | null
}) {
  const [query, setQuery] = useState('')
  const [unreadOnly, setUnreadOnly] = useState(false)
  const contacts = useMemo(() => employeeContacts(agents, conversations, positions), [agents, conversations, positions])
  const unreadCount = contacts.reduce((total, contact) => total + contact.unread.length, 0)
  const visible = contacts.flatMap(contact => {
    const match = matchEmployeeContact(contact, query, unreadOnly)
    return match ? [{ contact, ...match }] : []
  })
  const initialLoading = loading && agents.length === 0

  const clearFilters = () => {
    setQuery('')
    setUnreadOnly(false)
  }

  return <aside className="flex h-full min-h-0 w-full min-w-0 flex-col gap-3 lg:min-w-[248px] lg:max-w-[340px]" aria-label="数字员工联系人">
    <div className="flex shrink-0 flex-col gap-2">
      <div className="flex min-w-0 items-center gap-2">
        <InputGroup className="min-w-0 flex-1">
          <InputGroupAddon align="inline-start"><Search aria-hidden="true" /></InputGroupAddon>
          <InputGroupInput
            type="search"
            value={query}
            autoComplete="off"
            aria-label="搜索联系人或会话"
            placeholder="搜索联系人或会话"
            onChange={event => setQuery(event.target.value)}
          />
        </InputGroup>
        <Button type="button" variant="outline" size="icon" aria-label="刷新列表" title="刷新列表" disabled={loading} onClick={onRetry}>
          {loading ? <Spinner /> : <RefreshCw aria-hidden="true" />}
        </Button>
      </div>
      <div className="flex min-h-7 items-center justify-between gap-2">
        <Button type="button" variant={unreadOnly ? 'secondary' : 'ghost'} size="sm" aria-pressed={unreadOnly} onClick={() => setUnreadOnly(value => !value)}>
          仅看未读
        </Button>
        {!initialLoading && !error && <span className="text-xs text-muted-foreground tabular-nums" role="status">
          {unreadCount > 0 ? `${unreadCount} 个会话未读` : '无未读会话'}
        </span>}
      </div>
    </div>

    {error && agents.length > 0 && <RetryAlert error={error} busy={loading} onRetry={onRetry} />}
    {refreshError && <Alert variant="destructive">
      <AlertTitle>刷新失败</AlertTitle>
      <AlertDescription>{refreshError}</AlertDescription>
    </Alert>}

    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
      {error && agents.length === 0 ? <RetryAlert error={error} busy={loading} onRetry={onRetry} /> : initialLoading ? <ContactSkeleton /> : agents.length === 0 ? (
        <EmptyState
          title="暂无可用助手"
          desc="请先在助手管理中启用自己的助手"
          icon={<Bot aria-hidden="true" />}
          action={<Button asChild variant="outline" size="sm"><a href="/assistants">管理助手</a></Button>}
        />
      ) : visible.length === 0 ? (
        <EmptyState
          title={unreadOnly && !query.trim() ? '没有未读会话' : '没有匹配的联系人'}
          desc={unreadOnly && !query.trim() ? '有新回复时会显示在这里' : '试试姓名、会话标题或消息摘要'}
          icon={<Search aria-hidden="true" />}
          action={<Button type="button" variant="outline" size="sm" onClick={clearFilters}>{unreadOnly && !query.trim() ? '查看全部' : '清除筛选'}</Button>}
        />
      ) : <ul className="flex flex-col gap-1" aria-label="联系人列表">
        {visible.map(({ contact, target }) => {
          const { agent } = contact
          const selected = agent.id === selectedAgentId
          const summary = contactSummary(contact, target)
          return <li key={agent.id}>
            <Button
              type="button"
              variant={selected ? 'secondary' : 'ghost'}
              className={cn(CONTENT_BUTTON, 'relative')}
              aria-current={selected ? 'true' : undefined}
              title={target ? `${agent.name}：${target.title || '新会话'}` : agent.name}
              onClick={() => {
                if (target) onSelectConversation(target.id)
                else onSelectAgent(agent.id)
              }}
            >
              {selected && <span aria-hidden="true" className="absolute inset-y-2 left-0 w-0.5 rounded-full bg-primary" />}
              <span className="relative shrink-0">
                <EmployeeAvatar agent={agent} />
                {contact.unread.length > 0 && <Badge
                  variant="invert"
                  radius="full"
                  className="absolute -right-1 -top-1"
                  aria-label={`${contact.unread.length} 个会话未读`}
                >{contact.unread.length > 99 ? '99+' : contact.unread.length}</Badge>}
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="flex min-w-0 items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-sm">{agent.name}</span>
                  <TimeText seconds={target?.updatedAt} />
                </span>
                <span className="flex min-w-0 items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-sm font-normal text-muted-foreground">{summary}</span>
                  <ContactStatus contact={contact} />
                </span>
              </span>
            </Button>
          </li>
        })}
      </ul>}
    </div>
  </aside>
}

function HistoryStatuses({ conversation, current, positions }: { conversation: DigitalEmployeeConversation; current: boolean; positions: ReadPositions }) {
  return <>
    {current && <Badge variant="outline">当前</Badge>}
    {hasUnread(conversation, positions) && <Badge variant="outline">未读</Badge>}
    {conversation.status === 'waiting_input' && <Badge variant="warning-light">待答</Badge>}
    {conversation.status === 'running' && <Badge variant="outline">运行中</Badge>}
  </>
}

export function EmployeeHistoryHeader({ onClose }: { onClose: () => void }) {
  return <PopoverHeader className="shrink-0 flex-row items-center justify-between gap-2">
    <PopoverTitle>历史会话</PopoverTitle>
    <Button type="button" variant="ghost" size="lg" aria-label="关闭历史会话" title="关闭历史会话" onClick={onClose}>
      <X data-icon="inline-start" aria-hidden="true" />关闭
    </Button>
  </PopoverHeader>
}

export function EmployeeHistory({ conversations, selectedConversationId, positions, onSelectConversation }: {
  conversations: DigitalEmployeeConversation[]
  selectedConversationId: string
  positions: ReadPositions
  onSelectConversation: (id: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const visible = conversations.filter(conversation => matchesEmployeeConversation(conversation, query))

  const changeOpen = (next: boolean) => {
    if (next) setQuery('')
    setOpen(next)
  }

  return <Popover open={open} onOpenChange={changeOpen}>
    <PopoverTrigger asChild>
      <Button type="button" variant="ghost" size="lg" aria-label="历史会话" title="历史会话">
        <History data-icon="inline-start" aria-hidden="true" />
        <span className="@min-[560px]:hidden">历史</span>
        <span className="hidden @min-[560px]:inline">历史会话</span>
      </Button>
    </PopoverTrigger>
    <PopoverContent align="end" className="max-h-(--radix-popover-content-available-height) w-80 max-w-[calc(100vw-1rem)] overflow-hidden">
      <EmployeeHistoryHeader onClose={() => changeOpen(false)} />
      <InputGroup className="shrink-0">
        <InputGroupAddon align="inline-start"><Search aria-hidden="true" /></InputGroupAddon>
        <InputGroupInput
          autoFocus
          type="search"
          value={query}
          autoComplete="off"
          aria-label="搜索历史会话"
          placeholder="搜索标题或摘要"
          onChange={event => setQuery(event.target.value)}
        />
      </InputGroup>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {visible.length === 0 ? <EmptyState
          title={conversations.length === 0 ? '暂无历史会话' : '没有匹配的会话'}
          desc={conversations.length === 0 ? '开始对话后会显示在这里' : '换个标题或消息关键词试试'}
          icon={<MessagesSquare aria-hidden="true" />}
        /> : <ul className="flex flex-col gap-1" aria-label="历史会话列表">
          {visible.map(conversation => {
            const current = conversation.id === selectedConversationId
            return <li key={conversation.id}>
              <Button
                type="button"
                variant={current ? 'secondary' : 'ghost'}
                className={CONTENT_BUTTON}
                aria-current={current ? 'true' : undefined}
                title={conversation.title || '新会话'}
                onClick={() => {
                  onSelectConversation(conversation.id)
                  setOpen(false)
                }}
              >
                <MessagesSquare aria-hidden="true" />
                <span className="flex min-w-0 flex-1 flex-col gap-1">
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="min-w-0 flex-1 truncate text-sm">{conversation.title || '新会话'}</span>
                    <TimeText seconds={conversation.updatedAt} withClock />
                  </span>
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="min-w-0 flex-1 truncate text-sm font-normal text-muted-foreground">{contactPreviewText(conversation.preview) || '暂无消息摘要'}</span>
                    <HistoryStatuses conversation={conversation} current={current} positions={positions} />
                  </span>
                </span>
              </Button>
            </li>
          })}
        </ul>}
      </div>
    </PopoverContent>
  </Popover>
}
