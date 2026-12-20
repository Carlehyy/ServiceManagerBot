import { useEffect, useMemo, useState } from 'react'
import { Bot, ChevronDown, MessageSquarePlus, RefreshCw, Search, X } from 'lucide-react'
import { EmptyState } from '@/components/layout'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { Spinner } from '@/components/spinner'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import type { DigitalEmployeeAgent, DigitalEmployeeConversation } from './digitalEmployeeApi'
import { contactPreviewText, contactTime, hasUnread, type ReadPositions } from './employeeInbox'
import { employeeAgentBlock, employeeRoster, matchEmployeeRosterItem, type EmployeeAgentBlock, type EmployeeRosterItem } from './employeeRoster'
import { employeeSetupGuide, employeeSetupStatusText, type EmployeeSetupGuide, type EmployeeSetupWorkspace } from './employeeSetup'
import type { AcpWorkspaceView } from '../users/acpWorkspace'
import { botApi } from '@/lib/botApi'

const AVATAR_TONES = ['bg-identity-ocean', 'bg-identity-iris', 'bg-identity-leaf', 'bg-identity-rose', 'bg-identity-amber']
const AVATAR_SIZES = {
  sm: 'size-8 text-xs',
  default: 'size-10 text-sm',
  lg: 'size-12 text-base',
}
/** 名册里的两类行：助手行（头像、名称、状态、最近一句）和它下面的会话行（标题、状态、时间）。高度都由内容决定。 */
const AGENT_ROW_BUTTON = 'h-auto min-h-16 w-full items-center justify-start gap-2.5 whitespace-normal text-left'
const CONVERSATION_ROW_BUTTON = 'h-auto min-h-9 w-full items-center justify-start gap-2 whitespace-normal text-left'
const CHEVRON_MOTION = 'transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none'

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
    <AlertTitle>名册加载失败</AlertTitle>
    <AlertDescription>{error}</AlertDescription>
    <AlertAction><Button type="button" variant="outline" size="sm" disabled={busy} onClick={onRetry}>
      {busy && <Spinner data-icon="inline-start" />}重试
    </Button></AlertAction>
  </Alert>
}

/** 上手清单按已推导的 guide 渲染；导出仅为让清单文案可以脱离工作区加载单独核对。 */
export function EmployeeSetupEmptyState({ guide, loading }: {
  guide: EmployeeSetupGuide | null
  loading: boolean
}) {
  if (loading) return <div className="flex flex-col gap-3" role="status" aria-label="正在检查上手步骤">
    <Skeleton className="h-5 w-32" />
    <Skeleton className="h-12 w-full" />
    <Skeleton className="h-12 w-full" />
    <Skeleton className="h-12 w-full" />
  </div>
  if (!guide) return <EmptyState title="暂无可用助手" desc="请先在助手管理中添加并启用助手；也可以请同事共享一个助手给你。" icon={<Bot aria-hidden="true" />}
    action={<Button asChild variant="outline" size="sm"><a href="/assistants">去助手管理</a></Button>} />
  return <div className="flex flex-col gap-3">
    <EmptyState title="开始使用数字员工" desc="完成下面几步，就能开始向助手提问。" icon={<Bot aria-hidden="true" />} />
    <ol className="flex flex-col gap-3" aria-label="数字员工上手步骤">
      {guide.steps.map((step, index) => <li key={step.id} className="flex min-w-0 items-start gap-2">
        <Badge variant={step.status === 'complete' ? 'success-light' : step.status === 'pending' ? 'warning-light' : 'outline'}>{index + 1}</Badge>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex min-w-0 flex-wrap items-center gap-2"><span className="font-medium">{step.title}</span><Badge variant="outline">{employeeSetupStatusText(step.status)}</Badge></div>
          <p className="text-xs text-muted-foreground">{step.description}</p>
          {step.action && step.actionLabel && <Button asChild variant="ghost" size="sm" className="self-start"><a href={step.action === 'computers' ? '/assistants#computers' : step.action === 'new' ? '/assistants#new' : '/assistants'}>{step.actionLabel}</a></Button>}
        </div>
      </li>)}
    </ol>
    {guide.contactDeployer && <p className="text-xs text-muted-foreground">电脑接入尚未开通，请联系平台部署负责人。也可以请同事把助手共享给你。</p>}
    {!guide.contactDeployer && <p className="text-xs text-muted-foreground">也可以请同事把助手共享给你。</p>}
    <Button asChild variant="outline" size="sm" className="self-start"><a href="/assistants">去助手管理</a></Button>
  </div>
}

function RosterSkeleton() {
  return <ul className="flex flex-col gap-2" role="status" aria-label="正在加载名册">
    {[0, 1, 2, 3].map(item => <li key={item} className="flex min-h-16 items-center gap-2.5">
      <Skeleton className="size-10 shrink-0 rounded-full" />
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="flex items-center justify-between gap-2"><Skeleton className="h-4 w-24" /><Skeleton className="h-4 w-10" /></div>
        <Skeleton className="h-4 w-full" />
      </div>
    </li>)}
  </ul>
}

/** 名册行里最多一个彩色徽章：待答用 warning，停用与离线用 destructive，运行中按列表约定用中性徽章。 */
function RosterStatus({ item, block, open }: { item: EmployeeRosterItem; block: EmployeeAgentBlock | null; open: boolean }) {
  if (block) return <Badge variant="destructive-light">{block === 'disabled' ? '已停用' : '离线'}</Badge>
  return <>
    {item.waiting && <Badge variant="warning-light">待答</Badge>}
    {/* 展开后名下哪一段在运行一目了然，助手行不再重复标一次。 */}
    {item.running && !open && <Badge variant="outline">运行中</Badge>}
  </>
}

/** 一位助手：主行打开它最该处理的一段会话，右侧箭头展开名下的全部会话。 */
function RosterAgentRow({ item, target, open, selectedAgent, selectedConversationId, readOnly, positions, onToggle, onSelectAgent, onSelectConversation, onCreate }: {
  item: EmployeeRosterItem
  target?: DigitalEmployeeConversation
  open: boolean
  selectedAgent: boolean
  selectedConversationId: string
  readOnly: boolean
  positions: ReadPositions
  onToggle: () => void
  onSelectAgent: (id: string) => void
  onSelectConversation: (id: string) => void
  onCreate?: (agentId: string) => void
}) {
  const { agent, unread } = item
  const block = employeeAgentBlock(agent)
  const summary = target ? contactPreviewText(target.preview) || '暂无消息摘要' : '尚未开始会话'
  return <Collapsible open={open} onOpenChange={onToggle} asChild>
    <li>
      <div className="flex items-start gap-1">
        <Button
          type="button"
          variant={selectedAgent ? 'secondary' : 'ghost'}
          className={cn(AGENT_ROW_BUTTON, 'relative min-w-0 flex-1')}
          aria-current={selectedAgent ? 'true' : undefined}
          title={target ? `${agent.name}：${target.title || '新会话'}` : agent.name}
          onClick={() => {
            if (target) onSelectConversation(target.id)
            else onSelectAgent(agent.id)
          }}
        >
          {selectedAgent && <span aria-hidden="true" className="absolute inset-y-2 left-0 w-0.5 rounded-full bg-primary" />}
          <span className="relative shrink-0">
            <EmployeeAvatar agent={agent} />
            {unread.length > 0 && <Badge
              variant="invert"
              radius="full"
              className="absolute -right-1 -top-1"
              aria-label={`${unread.length} 个会话未读`}
            >{unread.length > 99 ? '99+' : unread.length}</Badge>}
          </span>
          <span className="flex min-w-0 flex-1 flex-col gap-1">
            <span className="flex min-w-0 items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-sm">{agent.name}</span>
              {agent.shared && <Badge variant="outline">共享</Badge>}
              <TimeText seconds={target?.updatedAt} />
            </span>
            <span className="flex min-w-0 items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-sm font-normal text-muted-foreground">{summary}</span>
              <RosterStatus item={item} block={block} open={open} />
            </span>
          </span>
        </Button>
        <CollapsibleTrigger asChild>
          <Button type="button" variant="ghost" size="icon-sm" className="mt-1" aria-label={`${open ? '收起' : '展开'} ${agent.name} 的会话`} title={`${open ? '收起' : '展开'}会话`}>
            <ChevronDown aria-hidden className={cn(CHEVRON_MOTION, open && 'rotate-180')} />
          </Button>
        </CollapsibleTrigger>
      </div>
      <CollapsibleContent>
        <ul className="mt-0.5 ml-3 flex flex-col gap-0.5 border-l border-border pl-2" aria-label={`${agent.name} 的会话`}>
          {!readOnly && onCreate && <li>
            <Button type="button" variant="ghost" size="sm" className="w-full justify-start" disabled={block !== null} onClick={() => onCreate(agent.id)}>
              <MessageSquarePlus data-icon="inline-start" aria-hidden />新会话
            </Button>
          </li>}
          {item.conversations.map(conversation => {
            const current = conversation.id === selectedConversationId
            return <li key={conversation.id}>
              <Button
                type="button"
                variant={current ? 'secondary' : 'ghost'}
                className={CONVERSATION_ROW_BUTTON}
                aria-current={current ? 'true' : undefined}
                title={conversation.title || '新会话'}
                onClick={() => onSelectConversation(conversation.id)}
              >
                <span aria-hidden="true" className={cn('size-1.5 shrink-0 rounded-full', hasUnread(conversation, positions) ? 'bg-primary' : 'bg-transparent')} />
                <span className="min-w-0 flex-1 truncate text-sm">{conversation.title || '新会话'}</span>
                {conversation.status === 'waiting_input'
                  ? <Badge variant="warning-light">待答</Badge>
                  : conversation.status === 'running' ? <Badge variant="outline">运行中</Badge> : <TimeText seconds={conversation.updatedAt} />}
              </Button>
            </li>
          })}
          {item.conversations.length === 0 && <li className="px-2 py-1.5 text-xs text-muted-foreground">{readOnly ? '没有可查看的会话' : '点「新会话」开始第一段对话'}</li>}
        </ul>
      </CollapsibleContent>
    </li>
  </Collapsible>
}

/**
 * 名册：已启用的助手按「待我回答 → 有未读 → 最近活动」排列，停用的收在底部只读。
 * 点助手行打开它最该处理的一段会话，箭头展开名下的会话列表；当前助手默认展开。
 */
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
  onCreateConversation,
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
  onCreateConversation?: (agentId: string) => void
  positions?: ReadPositions
  refreshError?: string | null
}) {
  const [query, setQuery] = useState('')
  const [unreadOnly, setUnreadOnly] = useState(false)
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set())
  const [disabledOpen, setDisabledOpen] = useState(false)
  const [setupGuide, setSetupGuide] = useState<EmployeeSetupGuide | null>(null)
  const [setupLoading, setSetupLoading] = useState(false)
  const roster = useMemo(() => employeeRoster(agents, conversations, positions), [agents, conversations, positions])
  const unreadCount = roster.active.reduce((total, item) => total + item.unread.length, 0)
  const searching = Boolean(query.trim())
  const visible = roster.active.flatMap(item => {
    const match = matchEmployeeRosterItem(item, query, unreadOnly)
    return match ? [{ ...match, open: expanded.has(item.agent.id) || item.agent.id === selectedAgentId }] : []
  })
  const disabledVisible = searching || unreadOnly ? [] : roster.disabled.map(item => ({ item, open: expanded.has(item.agent.id) }))
  const initialLoading = loading && agents.length === 0

  // 新选中的助手自动展开它的会话；之后仍可手动收起。
  useEffect(() => {
    if (!selectedAgentId) return
    setExpanded(current => current.has(selectedAgentId) ? current : new Set([...current, selectedAgentId]))
  }, [selectedAgentId])

  useEffect(() => {
    if (loading || error || agents.length > 0) return
    const controller = new AbortController()
    setSetupLoading(true)
    botApi<AcpWorkspaceView>('GET', '/acp/workspace', undefined)
      .then((value: unknown) => {
        if (controller.signal.aborted) return
        const workspace = value as Partial<EmployeeSetupWorkspace> | null
        if (!workspace || !Array.isArray(workspace.hosts) || !workspace.hosts.every(host => typeof host?.id === 'string')
          || !Array.isArray(workspace.profiles) || !workspace.profiles.every(profile => typeof profile?.id === 'string')
          || !Array.isArray(workspace.agents) || !workspace.agents.every(agent => typeof agent?.id === 'string')
          || !Array.isArray(workspace.offlineAgentIds) || !Array.isArray(workspace.sharedProfiles)
          || typeof workspace.daemon !== 'object' || workspace.daemon === null || typeof workspace.daemon.enabled !== 'boolean'
          || typeof workspace.nodes !== 'object' || workspace.nodes === null) throw new Error('workspace')
        setSetupGuide(employeeSetupGuide(workspace as EmployeeSetupWorkspace))
      })
      .catch(() => { if (!controller.signal.aborted) setSetupGuide(null) })
      .finally(() => { if (!controller.signal.aborted) setSetupLoading(false) })
    return () => controller.abort()
  }, [agents.length, error, loading])

  const toggle = (agentId: string) => {
    setExpanded(current => {
      const next = new Set(current)
      if (next.has(agentId)) next.delete(agentId)
      else next.add(agentId)
      return next
    })
  }

  const clearFilters = () => {
    setQuery('')
    setUnreadOnly(false)
  }

  return <aside className="flex h-full min-h-0 w-full min-w-0 flex-col gap-3 lg:min-w-[248px] lg:max-w-[340px]" aria-label="数字员工名册">
    <div className="flex shrink-0 flex-col gap-2">
      <div className="flex min-w-0 items-center gap-2">
        <InputGroup className="min-w-0 flex-1">
          <InputGroupAddon align="inline-start"><Search aria-hidden="true" /></InputGroupAddon>
          <InputGroupInput
            type="search"
            value={query}
            autoComplete="off"
            aria-label="搜索助手或会话"
            placeholder="搜索助手或会话"
            onChange={event => setQuery(event.target.value)}
          />
          {query && <InputGroupAddon align="inline-end">
            <Button type="button" variant="ghost" size="icon-xs" aria-label="清除搜索" title="清除搜索" onClick={() => setQuery('')}><X aria-hidden /></Button>
          </InputGroupAddon>}
        </InputGroup>
        <Button type="button" variant="outline" size="icon" aria-label="刷新名册" title="刷新名册" disabled={loading} onClick={onRetry}>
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
      {error && agents.length === 0 ? <RetryAlert error={error} busy={loading} onRetry={onRetry} /> : initialLoading ? <RosterSkeleton /> : agents.length === 0 ? (
        <EmployeeSetupEmptyState guide={setupGuide} loading={setupLoading} />
      ) : visible.length === 0 ? (
        <EmptyState
          title={searching ? '没有匹配的助手或会话' : unreadOnly ? '没有未读会话' : '没有已启用的助手'}
          desc={searching ? '试试助手名称、会话标题或消息摘要' : unreadOnly ? '有新回复时会显示在这里' : '启用的助手会显示在这里；已停用的助手收在下方，历史会话仍可查看'}
          icon={<Search aria-hidden="true" />}
          action={searching || unreadOnly
            ? <Button type="button" variant="outline" size="sm" onClick={clearFilters}>清除筛选</Button>
            : <Button asChild variant="outline" size="sm"><a href="/assistants">去助手管理</a></Button>}
        />
      ) : <ul className="flex flex-col gap-1" aria-label="助手名册">
        {visible.map(({ item, target, open }) => <RosterAgentRow
          key={item.agent.id}
          item={item}
          target={target}
          open={open}
          selectedAgent={item.agent.id === selectedAgentId}
          selectedConversationId={selectedConversationId}
          readOnly={false}
          positions={positions}
          onToggle={() => toggle(item.agent.id)}
          onSelectAgent={onSelectAgent}
          onSelectConversation={onSelectConversation}
          onCreate={onCreateConversation}
        />)}
      </ul>}

      {disabledVisible.length > 0 && <Collapsible open={disabledOpen} onOpenChange={setDisabledOpen} className="mt-2 border-t border-border pt-2">
        <CollapsibleTrigger asChild>
          <Button type="button" variant="ghost" size="sm" className="w-full justify-between" aria-label={`${disabledOpen ? '收起' : '展开'}已停用的助手`}>
            <span>已停用</span>
            <span className="flex items-center gap-1.5">
              <Badge variant="outline">{disabledVisible.length}</Badge>
              <ChevronDown aria-hidden className={cn(CHEVRON_MOTION, disabledOpen && 'rotate-180')} />
            </span>
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <ul className="mt-1 flex flex-col gap-1" aria-label="已停用的助手">
            {disabledVisible.map(({ item, open }) => <RosterAgentRow
              key={item.agent.id}
              item={item}
              target={item.recent}
              open={open}
              selectedAgent={item.agent.id === selectedAgentId}
              selectedConversationId={selectedConversationId}
              readOnly
              positions={positions}
              onToggle={() => toggle(item.agent.id)}
              onSelectAgent={onSelectAgent}
              onSelectConversation={onSelectConversation}
            />)}
          </ul>
        </CollapsibleContent>
      </Collapsible>}
    </div>
  </aside>
}
