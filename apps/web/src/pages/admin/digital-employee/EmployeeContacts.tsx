import { island } from '@/lib/island'
import { RowMenu } from '@/components/row-menu'
import { AgentMenu } from './EmployeeMenu'
import { exportConversation, formats } from './employeeExport'
import { ContextMenuItem, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger } from '@/components/ui/context-menu'
import { useEffect, useMemo, useState } from 'react'
import { Archive, ArchiveRestore, ArrowLeft, Bot, ChevronDown, Download, Pencil, Pin, PinOff, Search, X } from 'lucide-react'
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
import { isConversationActive } from './digitalEmployeeFlow'
import { contactPreviewText, contactTime, hasUnread, type ReadPositions } from './employeeInbox'
import { employeeAgentBlock, employeeRoster, matchEmployeeRosterItem, type EmployeeAgentBlock, type EmployeeRosterItem } from './employeeRoster'
import { employeeSetupGuide, employeeSetupStatusText, type EmployeeSetupGuide, type EmployeeSetupWorkspace } from './employeeSetup'
import type { AcpWorkspaceView } from '../users/acpWorkspace'
import { botApi } from '@/lib/botApi'

import { EmployeeContactAvatar } from './EmployeeAvatar'
export { EmployeeAvatar } from './EmployeeAvatar'
/** 名册里的两类行：助手行（头像、名称、状态、最近一句）和它下面的会话行（标题、状态、时间）。高度都由内容决定。 */
const AGENT_ROW_BUTTON = 'h-auto min-h-16 w-full items-center justify-start gap-2.5 whitespace-normal text-left'
const CONVERSATION_ROW_BUTTON = 'h-auto min-h-16 w-full items-center justify-start gap-2 whitespace-normal text-left'
const CHEVRON_MOTION = 'transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none'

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

/** 同一助手的多个会话共用一个输入提示。另有会话待答时优先突出待答。 */
function RosterStatus({ item, block }: { item: EmployeeRosterItem; block: EmployeeAgentBlock | null }) {
  if (block) return <Badge variant="destructive-light">{block === 'disabled' ? '已停用' : '离线'}</Badge>
  return <>
    {item.waiting && <Badge variant="warning-light">待答</Badge>}
    {item.running && <Badge role="status" variant={item.waiting ? 'outline' : 'info-light'}>
      <Spinner aria-hidden="true" />{island ? '思考中' : '输入中'}
    </Badge>}
  </>
}

/** 一位助手：主行打开它最该处理的一段会话。 */
function RosterAgentRow({ groups, reload, create, edit, item, target, selectedAgent, onSelectAgent, onSelectConversation }: {
  groups: string[]
  reload: () => void
  create?: (id: string) => void
  edit?: (id: string) => void
  item: EmployeeRosterItem
  target?: DigitalEmployeeConversation
  selectedAgent: boolean
  onSelectAgent: (id: string) => void
  onSelectConversation: (id: string) => void
}) {
  const { agent, unread } = item
  const block = employeeAgentBlock(agent)
  const preview = target?.lastFailed || target?.status === 'interrupted' ? '' : target?.preview
  const summary = target ? contactPreviewText(target.replyPreview ?? preview ?? '') || target.title || '新会话' : '尚未开始会话'
  return <li>
      <AgentMenu groups={groups} target={target?.id} agent={agent} edit={edit} create={create} reload={reload}>
        <Button
          type="button"
          variant={selectedAgent ? 'secondary' : 'ghost'}
          className={cn(AGENT_ROW_BUTTON, !island && 'employee-person', 'relative min-w-0 flex-1')}
          aria-current={selectedAgent ? 'true' : undefined}
          title={target ? `${agent.name}：${target.title || '新会话'}` : agent.name}
          onClick={() => {
            if (target) onSelectConversation(target.id)
            else onSelectAgent(agent.id)
          }}
        >
          {island && selectedAgent && <span aria-hidden="true" className="absolute inset-y-2 left-0 w-0.5 rounded-full bg-primary" />}
          <span className="relative shrink-0">
            <EmployeeContactAvatar agent={agent} mood={item.waiting ? 'waiting' : item.running ? 'working' : target?.lastFailed ? 'failed' : unread.length ? 'happy' : 'idle'} />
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
              {agent.pinned && <Pin aria-label="已置顶" />}
              {agent.shared && <Badge variant="outline">共享</Badge>}
              <TimeText seconds={item.latestReply?.replyAt ?? (target?.lastReplyId && !target.lastFailed && target.status !== 'interrupted' ? target.updatedAt : undefined)} />
            </span>
            <span className="flex min-w-0 items-center gap-2 empty:hidden">
              <span className="min-w-0 flex-1 truncate text-xs font-normal text-muted-foreground">{summary}</span>
              <RosterStatus item={item} block={block} />
            </span>
          </span>
        </Button>
      </AgentMenu>
    </li>
}

function HistoryStatus({ conversation, unread }: { conversation: DigitalEmployeeConversation; unread: boolean }) {
  // 重试开始后，上一轮失败标记可能还在，优先显示当前轮次。
  if (conversation.status === 'running') return <Badge variant="info-light">进行中</Badge>
  if (conversation.status === 'idle' && conversation.lastFailed) return <Badge variant="destructive-light">出错</Badge>
  return unread ? <Badge variant="primary-light" aria-hidden>未读</Badge> : null
}

export function EmployeeHistory({ onPin, onRename, onArchive, agent, conversations, selectedConversationId, positions, onSelectConversation }: {
  onPin?: (id: string, pinned: boolean) => void
  onRename?: (c: DigitalEmployeeConversation) => void
  onArchive?: (id: string, archived: boolean) => void
  agent: DigitalEmployeeAgent | null
  conversations: DigitalEmployeeConversation[]
  selectedConversationId: string
  positions: ReadPositions
  onSelectConversation: (id: string) => void
}) {
  const all = conversations.filter(item => item.agentId === agent?.id)
  const archiveCount = all.filter(item => item.archived).length
  const selectedArchived = Boolean(all.find(c => c.id === selectedConversationId)?.archived)
  const [archived, setArchived] = useState(selectedArchived)
  useEffect(() => { setArchived(selectedArchived) }, [selectedConversationId, selectedArchived])
  const history = all.filter(item => Boolean(item.archived) === archived).sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.updatedAt - a.updatedAt)
  return <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 p-3">
    {(archived || archiveCount > 0) && <div className="flex items-center justify-end gap-2">
      {archived && <h2 className="min-w-0 flex-1 text-sm font-medium">已归档</h2>}
      <Button type="button" variant="outline" size="sm" onClick={() => setArchived(!archived)}>
        {archived ? <><ArrowLeft />返回列表</> : <><Archive />已归档（{archiveCount}）</>}
      </Button>
    </div>}
    {history.length ? <ul className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto" aria-label={agent?.name + ' 的会话'}>
          {history.map(conversation => {
            const current = conversation.id === selectedConversationId
            const unread = hasUnread(conversation, positions)
            const busy = isConversationActive(conversation.status)
            const preview = conversation.lastFailed || conversation.status === 'interrupted' ? '' : contactPreviewText(conversation.preview)
            return <li key={conversation.id} className="flex min-w-0">
              <RowMenu label={'操作会话 ' + conversation.title} items={<>
                <ContextMenuItem onSelect={() => onPin?.(conversation.id, !conversation.pinned)}>{conversation.pinned ? <><PinOff />取消置顶</> : <><Pin />置顶会话</>}</ContextMenuItem>
                <ContextMenuItem onSelect={() => onRename?.(conversation)}><Pencil />重命名会话</ContextMenuItem>
                <ContextMenuItem disabled={busy} onSelect={() => onArchive?.(conversation.id, !archived)}>{archived ? <><ArchiveRestore />恢复会话</> : <><Archive />归档会话</>}</ContextMenuItem>
                <ContextMenuSub>
                  <ContextMenuSubTrigger><Download />导出会话</ContextMenuSubTrigger>
                  <ContextMenuSubContent>
                    {formats.map(([key, title]) => <ContextMenuItem key={key} onSelect={() => void exportConversation(conversation.id, key)}>{title}</ContextMenuItem>)}
                  </ContextMenuSubContent>
                </ContextMenuSub>
              </>}>
                <Button type="button" variant={current ? 'secondary' : 'ghost'}
                  className={cn(CONVERSATION_ROW_BUTTON, 'min-w-0 flex-1', unread && 'employee-unread')}
                  aria-description={unread ? '未读' : undefined}
                  aria-current={current ? 'true' : undefined} title={conversation.title || '新会话'}
                  onClick={() => onSelectConversation(conversation.id)}>
                  <span className="flex min-w-0 flex-1 flex-col gap-1">
                    <span className="flex min-w-0 items-center gap-1">
                      {conversation.pinned && <Pin className="size-3" aria-label="已置顶" />}
                      <span className="flex-1 truncate text-sm">{conversation.title || '新会话'}</span>
                      <TimeText seconds={conversation.updatedAt} />
                    </span>
                    <span className="flex min-w-0 items-center justify-end gap-2 empty:hidden">
                      {preview && <span className="min-w-0 flex-1 truncate text-xs font-normal text-muted-foreground">{preview}</span>}
                      <HistoryStatus conversation={conversation} unread={unread} />
                    </span>
                  </span>
                </Button>
              </RowMenu>
            </li>
          })}
    </ul> : <p className="text-sm text-muted-foreground">{archived ? '没有已归档的会话' : !agent ? '选择助手后查看会话' : employeeAgentBlock(agent) ? '没有可查看的会话' : '发送第一条消息后，会话将显示在这里'}</p>}
  </div>
}

/** 名册按待答、未读、最近活动排序。 */
export function DigitalEmployeeSidebar({
  onSearch,
  agents,
  conversations,
  selectedAgentId,
  onCreateConversation,
  onEditAgent,
  loading,
  error,
  onRetry,
  onSelectAgent,
  onSelectConversation,
  positions = {},
  refreshError,
}: {
  onSearch?: (query: string) => void
  agents: DigitalEmployeeAgent[]
  conversations: DigitalEmployeeConversation[]
  onEditAgent?: (id: string) => void
  onCreateConversation?: (id: string) => void
  selectedAgentId: string
  loading: boolean
  error: string | null
  onRetry: () => void
  onSelectAgent: (id: string) => void
  onSelectConversation: (id: string) => void
  positions?: ReadPositions
  refreshError?: string | null
}) {
  const [query, setQuery] = useState('')
  const [disabledOpen, setDisabledOpen] = useState(false)
  const [setupGuide, setSetupGuide] = useState<EmployeeSetupGuide | null>(null)
  const [setupLoading, setSetupLoading] = useState(false)
  const roster = useMemo(() => employeeRoster(agents, conversations.filter(c => !c.archived), positions), [agents, conversations, positions])
  const searching = Boolean(query.trim())
  const visible = roster.active.flatMap(item => {
    const match = matchEmployeeRosterItem(item, query, false)
    return match ? [match] : []
  })
  const disabledVisible = searching ? [] : roster.disabled
  const initialLoading = loading && agents.length === 0

  useEffect(() => {
    if (island || loading || error || agents.length > 0) return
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

  const groups = [...new Set(agents.flatMap(a => a.group ? [a.group] : []))].sort((a, b) => a.localeCompare(b, 'zh-CN'))
  const grouped = !searching && visible.some(({ item }) => item.agent.group && !item.agent.pinned)
  const row = ({ item, target }: typeof visible[number]) => <RosterAgentRow key={item.agent.id}
    groups={groups} reload={onRetry} create={onCreateConversation} edit={onEditAgent} item={item} target={target}
    selectedAgent={item.agent.id === selectedAgentId} onSelectAgent={onSelectAgent} onSelectConversation={onSelectConversation} />

  return <aside className="flex h-full min-h-0 w-full min-w-0 flex-col gap-3 p-3" aria-label="数字员工名册">
    <div className="flex shrink-0 flex-col gap-2">
      <div className="flex min-w-0 items-center gap-2">
        <InputGroup className="min-w-0 flex-1">
          <InputGroupAddon align="inline-start">
            <Button type="button" size="icon-xs" variant="ghost" aria-label="搜索全部聊天记录" title="搜索全部聊天记录"
              onClick={() => onSearch?.(query)}><Search /></Button>
          </InputGroupAddon>
          <InputGroupInput
            type="search" className="[&::-webkit-search-cancel-button]:hidden"
            value={query} maxLength={100}
            onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) onSearch?.(query) }}
            autoComplete="off"
            aria-label="搜索助手或会话"
            placeholder="搜索助手或会话"
            onChange={event => setQuery(event.target.value)}
          />
          {query && <InputGroupAddon align="inline-end">
            <Button type="button" variant="ghost" size="icon-xs" aria-label="清除搜索" title="清除搜索" onClick={() => setQuery('')}><X aria-hidden /></Button>
          </InputGroupAddon>}
        </InputGroup>
        <AgentMenu reload={onRetry} />
      </div>
      {searching && visible.length > 0 && onSearch && <Button size="sm" variant="ghost" className="justify-start" onClick={() => onSearch(query)}>
        <Search />搜索全部聊天记录
      </Button>}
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
          title={searching ? '没有匹配的助手或会话' : '没有已启用的助手'}
          desc={searching ? '试试助手名称、会话标题或消息摘要' : '启用的助手会显示在这里；已停用的助手收在下方，历史会话仍可查看'}
          icon={<Search aria-hidden="true" />}
          action={searching
            ? onSearch && <Button type="button" variant="outline" size="sm" onClick={() => onSearch(query)}><Search />搜索全部聊天记录</Button>
            : <Button asChild variant="outline" size="sm"><a href="/assistants">去助手管理</a></Button>}
        />
      ) : <ul className="flex flex-col gap-1" aria-label="助手名册">
        {!grouped ? visible.map(row) : <>
          {visible.filter(({ item }) => item.agent.pinned).map(row)}
          {[...groups, ''].map(group => {
            const members = visible.filter(({ item }) => !item.agent.pinned && (item.agent.group ?? '') === group)
            if (!members.length) return null
            return <li key={'section:' + group}>
              <Collapsible defaultOpen>
                <CollapsibleTrigger asChild>
                  <Button type="button" variant="ghost" size="sm" className="group w-full justify-start">
                    <ChevronDown className="group-data-[state=closed]:-rotate-90" />
                    <span className="min-w-0 flex-1 truncate text-left">{group || '未分组'}</span>
                    <span className="text-xs text-muted-foreground">{members.length}</span>
                  </Button>
                </CollapsibleTrigger>
                <CollapsibleContent><ul className="flex flex-col gap-1">{members.map(row)}</ul></CollapsibleContent>
              </Collapsible>
            </li>
          })}
        </>}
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
            {disabledVisible.map(item => <RosterAgentRow groups={groups} reload={onRetry} create={onCreateConversation} edit={onEditAgent}
              key={item.agent.id}
              item={item}
              target={item.unread[0] ?? item.latestReply ?? item.recent}
              selectedAgent={item.agent.id === selectedAgentId}
              onSelectAgent={onSelectAgent}
              onSelectConversation={onSelectConversation}
            />)}
          </ul>
        </CollapsibleContent>
      </Collapsible>}
    </div>
  </aside>
}

export function SearchHitRow({ title, time, snippet, onClick }: {
  title: string; time: number; snippet: React.ReactNode; onClick: () => void
}) {
  return <Button variant="ghost" className={cn(CONVERSATION_ROW_BUTTON, 'shrink-0')} onClick={onClick}>
    <span className="flex min-w-0 flex-1 flex-col gap-1">
      <span className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate">{title}</span><TimeText seconds={time} withClock />
      </span>
      <span className="line-clamp-2 text-xs font-normal wrap-anywhere text-muted-foreground">{snippet}</span>
    </span>
  </Button>
}
