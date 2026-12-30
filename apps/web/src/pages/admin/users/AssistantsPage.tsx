import { OpenBotActions, OpenBotContext, OpenBotFailure, OpenBotToggle, useOpenBot } from './OpenBotControls'
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTable, type ColumnDef } from '@tanstack/react-table'
import { Bot, Search, X, MessageCircle, Monitor, Radio } from 'lucide-react'
import { ApiError } from '@/lib/api'
import { botApi } from '@/lib/botApi'
import { EmptyState } from '@/components/layout'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { DataGrid, dataGridFeatures, type DataGridFeatures } from '@/components/reui/data-grid/data-grid'
import { DataGridScrollArea } from '@/components/reui/data-grid/data-grid-scroll-area'
import { DataGridTable } from '@/components/reui/data-grid/data-grid-table'
import { Frame, FrameHeader, FramePanel } from '@/components/reui/frame'
import { EmployeeAvatar } from '../digital-employee/EmployeeAvatar'
import { DataGridColumnHeader } from '@/components/reui/data-grid/data-grid-column-header'
import { Button } from '@/components/ui/button'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { AssistantLink, HostFocus, RefreshButton, RowActionTooltip, useResultList } from './WorkspaceOverview'
import { WorkspaceTabs } from '@/components/workspace-tabs'
import { TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Skeleton } from '@/components/ui/skeleton'
import { PairFirstComputer, ComputersTab, AcpEnableControl, AcpShareControl, AcpWorkspaceActions, AcpWorkspaceProvider, AcpRowActions } from './AcpWorkspacePanels'
import { assistantRows, type AcpWorkspaceView, type AssistantStatus } from './acpWorkspace'
import { PAGE_ANCHOR_EVENT } from '@/lib/router'
import { ChannelsPanel } from '../channels/ChannelsPanel'
import { assistantDeepLinkAction, assistantDeepLinkHost, assistantTab, assistantTabHash, type AssistantDeepLinkAction, type AssistantTab } from './assistantDeepLink'
import { useIsMobile } from '@/hooks/use-mobile'
import { Sheet, SheetDescription, SheetTitle, SheetTrigger } from '@/components/ui/sheet'
import { AssistantContent, AssistantSheet, AssistantDetail, AssistantInsights, useAssistantActivity } from './AssistantInsights'
import { AssistantModelSheet, type AssistantModelTarget } from './AssistantModelList'
import { AssistantEngine } from './AssistantEngine'
import { assistantAvailability, connectionIssue, inSource, type ActivitySummary, type AgentActivity, type AssistantRow, type Source } from './assistantActivity'

const ASSISTANT_GRID_I18N = { labels: { loading: '正在加载助手', empty: '暂无助手' } }
const ASSISTANT_TABS = [
  { id: 'assistants', label: '我的助手', compact: '助手', icon: Bot, swatch: 'violet' },
  { id: 'hosts', label: '我的电脑', compact: '电脑', icon: Monitor, swatch: 'blue' },
  { id: 'channels', label: '我的通道', compact: '通道', icon: Radio, swatch: 'teal' },
] as const

function AssistantsLoading() {
  return <Frame spacing="sm" aria-busy="true">
    <FrameHeader><Skeleton className="h-5 w-40" /></FrameHeader>
    <FramePanel className="p-0">
      <div className="flex flex-col gap-3 p-4" role="status" aria-live="polite" aria-label="正在加载助手">
        <span className="sr-only">正在加载助手</span>
        {[0, 1, 2, 3].map(item => <Skeleton key={item} className="h-12 w-full" />)}
      </div>
    </FramePanel>
  </Frame>
}

function currentHash() {
  return typeof window === 'undefined' ? '' : window.location.hash
}

function updateHash(hash: string, replace = false) {
  const { pathname, search, hash: previous } = window.location
  if (previous === hash) return
  const url = `${pathname}${search}${hash}`
  if (replace) window.history.replaceState(window.history.state, '', url)
  else window.history.pushState({}, '', url)
}

export function AssistantsPage() {
  const [action, setAction] = useState(() => assistantDeepLinkAction(currentHash()))
  const [hostId, setHostId] = useState(() => assistantDeepLinkHost(currentHash()))
  const tab = assistantTab(action)
  const [visited, setVisited] = useState(() => new Set([tab]))
  const [toolbarHost, setToolbarHost] = useState<HTMLDivElement | null>(null)
  const [origin, setOrigin] = useState<{ tab: AssistantTab; assistantId: string; hostId: string }>()
  const previousTab = useRef(tab)
  const renderedTab = useRef<AssistantTab>(tab)
  const offsets = useRef<Partial<Record<AssistantTab, number>>>({})
  const focusAssistant = useRef('')
  const activate = useCallback((next: AssistantDeepLinkAction | null, host: string) => {
    const nextTab = assistantTab(next)
    if (previousTab.current !== nextTab) {
      offsets.current[previousTab.current] = document.getElementById('admin-main')?.scrollTop ?? 0
      previousTab.current = nextTab
    }
    setVisited(current => current.has(nextTab) ? current : new Set([...current, nextTab]))
    setHostId(host)
    setAction(next)
  }, [])
  useEffect(() => {
    const sync = () => {
      const hash = currentHash()
      const next = assistantDeepLinkAction(hash)
      if (next || !hash) {
        activate(next, assistantDeepLinkHost(hash))
      }
    }
    window.addEventListener('hashchange', sync)
    window.addEventListener('popstate', sync)
    window.addEventListener(PAGE_ANCHOR_EVENT, sync)
    return () => {
      window.removeEventListener('hashchange', sync)
      window.removeEventListener('popstate', sync)
      window.removeEventListener(PAGE_ANCHOR_EVENT, sync)
    }
  }, [activate])
  useLayoutEffect(() => {
    const changed = renderedTab.current !== tab
    renderedTab.current = tab
    if (hostId || action === 'create') return
    const frame = requestAnimationFrame(() => {
      if (changed) document.getElementById('admin-main')?.scrollTo({ top: offsets.current[tab] ?? 0 })
      if (tab === 'assistants' && focusAssistant.current) {
        document.getElementById(`assistant-detail-${focusAssistant.current}`)?.focus({ preventScroll: true })
      }
      focusAssistant.current = ''
    })
    return () => cancelAnimationFrame(frame)
  }, [tab, hostId, action])

  const selectTab = useCallback((value: AssistantTab, host = '', assistantId = '') => {
    const next = value === 'assistants' ? null : value
    const replace = currentHash() === '#new'
    if (host && assistantId) setOrigin({ tab: previousTab.current, assistantId, hostId: host })
    else setOrigin(undefined)
    updateHash(assistantTabHash(value, host), replace)
    activate(next, host)
  }, [activate])

  const clearHostFocus = () => {
    setOrigin(undefined)
    updateHash(assistantTabHash('hosts'), true)
    activate('hosts', '')
  }
  const backToAssistant = () => {
    if (!origin) return
    if (origin.tab === 'assistants') focusAssistant.current = origin.assistantId
    selectTab(origin.tab)
  }

  return <div className="@container w-full min-w-0">
    <h1 className="sr-only">助手管理</h1>
    <WorkspaceTabs value={tab} activationMode="manual" onValueChange={value => selectTab(value as AssistantTab)}
      className="mx-auto w-full min-w-0 max-w-[76rem] gap-4 @container/assistants">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <TabsList aria-label="助手管理" className="shrink-0">
          {ASSISTANT_TABS.map(({ id, label, compact, icon: Icon, swatch }) =>
            <TabsTrigger key={id} value={id} aria-label={label} className="group/trigger">
              <Icon data-icon="inline-start" data-swatch={swatch} aria-hidden="true"
                className="opacity-70 group-data-[state=active]/trigger:opacity-100" />
              <span className="hidden @min-[24rem]/assistants:inline">{label}</span>
              <span className="@min-[24rem]/assistants:hidden">{compact}</span>
            </TabsTrigger>)}
        </TabsList>
        <div ref={setToolbarHost} className="ms-auto flex min-w-0 flex-wrap items-center justify-end gap-2 empty:hidden" />
      </div>
      {visited.has('channels') && <TabsContent value="channels" forceMount hidden={tab !== 'channels'} className="min-w-0">
        <AssistantLink.Provider value={(id, name) => <RelatedAssistant name={name}>
          {close => <AssistantResources action={null} selectTab={selectTab}>
            {workspace => <RelatedDetails id={id} workspace={workspace} selectTab={(...args) => { close(); selectTab(...args) }} />}
          </AssistantResources>}
        </RelatedAssistant>}>
          <ChannelsPanel active={tab === 'channels'} toolbarHost={toolbarHost} />
        </AssistantLink.Provider>
      </TabsContent>}
      <HostFocus.Provider value={hostId ? { id: hostId, clear: clearHostFocus, back: origin?.hostId === hostId ? backToAssistant : undefined } : null}>
        {(visited.has('assistants') || visited.has('hosts')) && <div className={tab === 'channels' ? 'hidden' : 'contents'}>
          <AssistantResources action={action} selectTab={selectTab} visited={visited} toolbarHost={toolbarHost} />
        </div>}
      </HostFocus.Provider>
    </WorkspaceTabs>
  </div>
}

type ResourceProps = {
  action: AssistantDeepLinkAction | null
  selectTab: (value: AssistantTab, hostId?: string, assistantId?: string) => void
  visited?: ReadonlySet<AssistantTab>
  toolbarHost?: HTMLElement | null
}

function RelatedAssistant({ name, children }: { name: string; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false)
  return <Sheet open={open} onOpenChange={setOpen}>
    <SheetTrigger asChild>
      <Button type="button" size="sm" variant="link" className="min-w-0 max-w-full" aria-label={`查看 ${name} 详情`}>
        <span className="truncate">{name}</span>
      </Button>
    </SheetTrigger>
    <AssistantSheet>
      {children(() => setOpen(false))}
    </AssistantSheet>
  </Sheet>
}

function RelatedDetails({ id, workspace, bots, selectTab }: {
  id: string
  workspace: AcpWorkspaceView
  bots?: NonNullable<AssistantRow['bot']>[]
  selectTab?: ResourceProps['selectTab']
}) {
  const rows = useMemo(() => assistantRows(workspace, '', 'all', bots), [workspace, bots])
  const row = rows.find(item => item.id === id)
  const activity = useAssistantActivity(!!row, workspace.revision, rows)
  if (!row) return <div className="flex flex-col gap-2 p-5">
    <SheetTitle>助手已不可用</SheetTitle>
    <SheetDescription>请关闭详情，刷新列表并检查助手绑定。</SheetDescription>
  </div>
  const hostId = row.profile?.hostId ?? row.bot?.hostId
  return <AssistantContent row={row} period={activity.period} usage={activity.summary?.agents.get(id)}
    series={activity.summary?.series} retry={activity.retry} error={activity.error}
    availability={assistantAvailability(row, workspace.nodes, workspace.sharingEnabled)}
    issue={connectionIssue(row, workspace.nodes)}
    onHosts={selectTab && hostId ? () => selectTab('hosts', hostId, id) : undefined}
    actions={row.bot ? <OpenBotActions bot={row.bot} online={workspace.nodes[row.bot.hostId]?.state === 'online'} />
      : row.canManage && <AcpRowActions agentId={id} />}>
    <AssistantManagement row={row} />
  </AssistantContent>
}

function AssistantResources({ action, selectTab, visited, toolbarHost, children }: ResourceProps & { children?: (workspace: AcpWorkspaceView) => ReactNode }) {
  const [workspace, setWorkspace] = useState<AcpWorkspaceView>()
  const [error, setError] = useState('')
  const [errorStatus, setErrorStatus] = useState(0)
  const sequence = useRef(0)
  const reload = useCallback(async () => {
    const request = ++sequence.current
    try {
      const next = await botApi<AcpWorkspaceView & { ok?: boolean; error?: string }>('GET', '/acp/workspace')
      if (request !== sequence.current) return
      if (next?.ok === false) throw new ApiError(next.error || '无权访问助手资源', 403)
      if (!next?.revision || !Array.isArray(next.hosts) || !Array.isArray(next.profiles) || !Array.isArray(next.presets)
        || !Array.isArray(next.agents) || !Array.isArray(next.offlineAgentIds) || !next.agentRegistryStatus
        || (next.secretsStatus !== 'ready' && next.secretsStatus !== 'unavailable')
        || typeof next.daemon !== 'object' || next.daemon === null || typeof next.nodes !== 'object' || next.nodes === null
        || !next.hosts.every(host => host.kind === 'daemon' && ['windows', 'linux', 'macos'].includes(host.os) && typeof host.ownerId === 'number')
        || !next.profiles.every(profile => typeof profile.hostId === 'string' && profile.hostId
          && (profile.description === undefined || typeof profile.description === 'string')
          && typeof profile.ownerId === 'number' && (typeof profile.welinkConfigured === 'boolean' || profile.welinkConfigured === null)
          && typeof profile.canShare === 'boolean')
        || typeof next.sharingEnabled !== 'boolean'
        || (next.sharedProfiles !== undefined && (!Array.isArray(next.sharedProfiles) || !next.sharedProfiles.every(profile => typeof profile.id === 'string' && typeof profile.name === 'string' && typeof profile.preset === 'string' && typeof profile.hostName === 'string' && typeof profile.offline === 'boolean')))) {
        throw new Error('助手与电脑数据不完整，请检查服务版本。')
      }
      setWorkspace(next)
      setError('')
      setErrorStatus(0)
    } catch (caught) {
      if (request !== sequence.current) return
      const status = caught instanceof ApiError ? caught.status : 0
      setError(caught instanceof Error ? caught.message : '读取助手与电脑失败')
      setErrorStatus(status)
      if (status === 401 || status === 403) setWorkspace(undefined)
    }
  }, [])
  useEffect(() => {
    void reload()
    return () => { sequence.current++ }
  }, [reload])
  const invalid = workspace?.agentRegistryStatus === 'invalid' || workspace?.status === 'invalid'
  const permissionDenied = errorStatus === 401 || errorStatus === 403
  return <>
    {children && (!workspace || invalid) && <div className="flex flex-col gap-1 p-5">
      <SheetTitle>关联助手</SheetTitle>
      <SheetDescription>{error || invalid ? '暂时无法查看详情' : '正在读取助手配置…'}</SheetDescription>
    </div>}
    {(error || invalid) && <Alert variant="destructive">
      <AlertTitle>{permissionDenied ? '无权访问助手资源' : error ? '助手登记加载失败' : 'ACP 登记配置无效'}</AlertTitle>
      <AlertDescription>{permissionDenied
        ? '当前账号没有查看或管理这些资源的权限。团队成员仅能访问自己的资源，资源范围由服务端判定。'
        : error || '请检查 ACP 登记与工作区格式、电脑状态和重复 ID，修复后重新读取。'}</AlertDescription>
      {!permissionDenied && <AlertAction><Button type="button" variant="outline" size="sm" onClick={() => void reload()}>重新读取</Button></AlertAction>}
    </Alert>}
    {!workspace && !error && <AssistantsLoading />}
    {workspace && !invalid && workspace.secretsStatus === 'unavailable' && <Alert variant="warning">
      <AlertTitle>历史凭据暂不可读</AlertTitle>
      <AlertDescription>删除助手前，请联系管理员恢复历史凭据文件。</AlertDescription>
    </Alert>}
    {workspace && !invalid && <AcpWorkspaceProvider workspace={workspace} disabled={Boolean(error)} onChange={reload}>
      {children ? children(workspace) : <AssistantsBody workspace={workspace} action={action} selectTab={selectTab}
        visited={visited} toolbarHost={toolbarHost} reload={reload} />}
    </AcpWorkspaceProvider>}
  </>
}

function AssistantManagement({ row }: { row: AssistantRow }) {
  if (!row.canManage) return null
  return <div aria-label="启用与共享" className="flex flex-wrap items-center gap-3">
    {row.bot ? <OpenBotToggle bot={row.bot} /> : <>
      <AcpEnableControl agentId={row.id} />
      <AcpShareControl agentId={row.id} />
    </>}
  </div>
}

export function AssistantsBody({ workspace, action, selectTab, visited, toolbarHost, reload }: ResourceProps & { workspace: AcpWorkspaceView; reload?: () => Promise<void> }) {
  const mobile = useIsMobile()
  const tab = assistantTab(action)
  const list = useResultList()
  const [modelTarget, setModelTarget] = useState<AssistantModelTarget>()
  const [modelOpen, setModelOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [status, setStatus] = useState<AssistantStatus>('all')
  const [source, setSource] = useState<Source>('all')
  const openbot = useOpenBot(workspace, tab !== 'channels')
  const bots = openbot.catalog?.bots
  const [includeHidden, setIncludeHidden] = useState(false)
  const assistants = useMemo(() => assistantRows(workspace, '', 'all', bots), [workspace, bots])
  const activity = useAssistantActivity(tab === 'assistants' && assistants.length > 0, workspace.revision + ':' + (openbot.catalog?.revision ?? ''), assistants)
  const { summary, period, waiting, conversations, modelCounts } = activity
  const rows = useMemo(() => assistantRows(workspace, query, status, bots, includeHidden)
    .filter(row => inSource(row, source))
    .map(row => ({ ...row, usage: summary?.agents.get(row.id), series: summary?.series, waiting: waiting.get(row.id) ?? [] })),
    [workspace, query, status, bots, includeHidden, source, summary, waiting])
  const clear = useCallback(() => { setQuery(''); setStatus('all'); setSource('all') }, [])

  const columns = useMemo(() => {
    type ListRow = AssistantRow & { usage?: AgentActivity; series?: ActivitySummary['series']; waiting: string[] }
    const identity = (item: ListRow) => {
      const issue = connectionIssue(item, workspace.nodes)
      const hostId = item.profile?.hostId ?? item.bot?.hostId
      const availability = assistantAvailability(item, workspace.nodes, workspace.sharingEnabled)
      return <div className="flex min-w-0 items-center gap-1">
        <EmployeeAvatar size="sm" agent={{ id: item.id, name: item.name, enabled: !item.offline }}
          mood={item.waiting.length ? 'waiting' : 'idle'} />
        <div className="flex min-w-0 max-w-64 flex-col">
          <AssistantDetail row={item} usage={item.usage} series={item.series} period={period} availability={availability}
            error={activity.error} retry={activity.retry} issue={issue}
            onHosts={hostId ? () => selectTab('hosts', hostId, item.id) : undefined}>
            {item.canManage && !item.bot && <AcpShareControl agentId={item.id} />}
          </AssistantDetail>
          <div className="flex min-w-0 flex-col gap-1 pl-2.5">
            {(item.sharedProfile || issue || item.waiting.length > 0) && <div className="flex min-w-0 flex-wrap items-center gap-1">
              {item.sharedProfile && <Badge variant="outline">同事共享</Badge>}
              {issue && <Badge variant="destructive-light">{issue}</Badge>}
              {item.waiting.length > 0 && <Badge variant="warning-light">待答 {item.waiting.length}</Badge>}
            </div>}
          </div>
        </div>
      </div>
    }
    const enabled = (item: ListRow) => item.bot ? <OpenBotToggle bot={item.bot} />
      : <AcpEnableControl agentId={item.id} readOnly={!item.canManage} />
    const models = (item: ListRow) => {
      const total = modelCounts.get(item.id)
      const label = total === undefined ? item.bot ? '未提供' : '待读取' : `共${total}个模型`
      return <Button type="button" id={'assistant-model-list-' + item.id} variant="ghost" size="sm"
        aria-haspopup="dialog" aria-label={`${label}，查看 ${item.name} 的模型列表`}
        onClick={() => { setModelTarget({ id: item.id, name: item.name, openBot: !!item.bot }); setModelOpen(true) }}>
        <span className="tabular-nums">{label}</span>
      </Button>
    }
    const engine = (item: ListRow) => <AssistantEngine preset={item.profile?.preset ?? item.sharedProfile?.preset} fallback={item.preset} />
    const count = (item: ListRow) => conversations ? conversations.get(item.id) ?? 0 : '—'
    const actions = (item: ListRow) => {
      const { canChat } = assistantAvailability(item, workspace.nodes, workspace.sharingEnabled)
      const href = item.waiting[0] ? '/digital-employee?c=' + encodeURIComponent(item.waiting[0])
        : canChat ? '/digital-employee?agent=' + encodeURIComponent(item.id) : undefined
      const chatLabel = item.waiting.length ? '继续待答会话' : '进行对话'
      return <div className="flex flex-wrap items-center justify-center gap-1">
        <RowActionTooltip label={chatLabel} disabled={!href}>
          {href ? <Button asChild size="icon-sm" variant="ghost">
            <a href={href} aria-label={item.waiting.length ? `继续 ${item.name} 的待答会话` : `与 ${item.name} 进行对话`}>
              <MessageCircle aria-hidden />
            </a>
          </Button> : <Button type="button" size="icon-sm" variant="ghost" aria-label="进行对话" disabled><MessageCircle aria-hidden /></Button>}
        </RowActionTooltip>
        {item.bot ? <OpenBotActions bot={item.bot} online={workspace.nodes[item.bot.hostId]?.state === 'online'} iconOnly />
          : item.canManage && <AcpRowActions agentId={item.id} iconOnly />}
      </div>
    }
    const desktop: ColumnDef<DataGridFeatures, ListRow>[] = [
      {
        id: 'assistant',
        accessorFn: item => item.name,
        sortFn: (a, b) => a.original.name.localeCompare(b.original.name, 'zh-CN'),
        header: ({ column }) => <DataGridColumnHeader column={column} title="助手名称" />,
        meta: { headerClassName: 'text-left', cellClassName: 'whitespace-normal wrap-anywhere' },
        cell: ({ row }) => identity(row.original),
      },
      {
        id: 'description',
        header: '助手描述',
        meta: { headerClassName: 'text-left', cellClassName: 'min-w-32 max-w-56 whitespace-normal' },
        cell: ({ row }) => <span className="line-clamp-2 wrap-anywhere text-muted-foreground" title={row.original.profile?.description}>{row.original.profile?.description || '—'}</span>,
      },
      {
        id: 'engine',
        header: '执行引擎',
        meta: { headerClassName: 'text-left', cellClassName: 'max-w-48 whitespace-normal' },
        cell: ({ row }) => engine(row.original),
      },
      {
        id: 'enabled',
        header: '启用状态',
        meta: { headerClassName: 'text-center', cellClassName: 'text-center' },
        cell: ({ row }) => enabled(row.original),
      },
      {
        id: 'models',
        header: '模型列表',
        meta: { headerClassName: 'text-center', cellClassName: 'text-center' },
        cell: ({ row }) => models(row.original),
      },
      {
        id: 'conversations',
        header: '对话数量',
        meta: { headerClassName: 'text-center', cellClassName: 'text-center tabular-nums' },
        cell: ({ row }) => count(row.original),
      },
      {
        id: 'actions',
        header: '操作总览',
        meta: { headerClassName: 'text-center', cellClassName: 'text-center whitespace-normal' },
        cell: ({ row }) => actions(row.original),
      },
    ]
    if (!mobile) return desktop
    return [{
      ...desktop[0],
      cell: ({ row }: { row: { original: ListRow } }) => <div className="flex min-w-0 flex-col gap-2">
        <div className="flex min-w-0 items-center justify-between gap-2">
          {identity(row.original)}
          <div className="shrink-0">{enabled(row.original)}</div>
        </div>
        {row.original.profile?.description && <p className="wrap-anywhere text-xs text-muted-foreground">{row.original.profile.description}</p>}
        <div className="flex flex-wrap items-center justify-between gap-1">
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
            {engine(row.original)}
            <span className="text-xs text-muted-foreground tabular-nums">对话 {count(row.original)}</span>
          </div>
          <div className="ml-auto">{models(row.original)}</div>
        </div>
        {actions(row.original)}
      </div>,
    }]
  }, [workspace, period, mobile, selectTab, activity.error, activity.retry, conversations, modelCounts])
  const table = useTable({
    features: dataGridFeatures,
    data: rows,
    columns,
    getRowId: (row) => row.id,
    enableMultiSort: false,
    manualPagination: true,
    autoResetPageIndex: false,
    rowCount: rows.length,
  })
  const emptyMessage = assistants.length || (includeHidden && bots?.length)
    ? <EmptyState icon={<Search />} title="没有匹配的助手" desc="调整搜索词或筛选条件后再试。"
      action={<Button type="button" size="sm" variant="outline" onClick={clear}><X data-icon="inline-start" />清除筛选</Button>} />
    : <EmptyState icon={<Bot />} title="还没有助手" desc={!workspace.hosts.length ? '先添加电脑，在目标电脑执行配对命令。连接后即可检测 Agent 并创建助手。'
      : workspace.hosts.some(host => workspace.nodes[host.id]?.state === 'online')
        ? '电脑已在线。到「我的电脑」检测 Agent 环境，或连接 OpenBot 同步助手。'
        : '已添加电脑，等待连接。请先检查电脑上的 Daemon 是否正在运行。'}
      action={workspace.hosts.length ? <Button type="button" size="sm" variant="outline" onClick={() => selectTab('hosts')}>我的电脑</Button> : <PairFirstComputer />} />

  return <OpenBotContext.Provider value={openbot}>
    <OpenBotFailure />
    <TabsContent value="hosts" forceMount={visited?.has('hosts') || undefined} hidden={tab !== 'hosts'} className="min-w-0">
      <AssistantLink.Provider value={(id, name) => <RelatedAssistant name={name}>
        {() => <RelatedDetails id={id} workspace={workspace} bots={bots} />}
      </RelatedAssistant>}>
        <ComputersTab active={tab === 'hosts'} toolbarHost={toolbarHost} onCreated={() => { clear(); selectTab('assistants') }} />
      </AssistantLink.Provider>
    </TabsContent>
    <TabsContent value="assistants" className="min-w-0">
      <AcpWorkspaceActions toolbarHost={toolbarHost} onCreated={clear} initialMode={action === 'create' ? 'create' : null}
        onInitialModeHandled={() => selectTab('assistants')} />
      <div className="flex min-w-0 flex-col gap-4">
        {!workspace.hosts.length && !!assistants.length && assistants.every(row => row.sharedProfile) && <Alert variant="info">
          <Bot />
          <AlertTitle>当前可用的是同事共享的助手</AlertTitle>
          <AlertDescription>可以直接对话。要创建自己的助手或接入消息通道，请先配对电脑。</AlertDescription>
          <AlertAction><PairFirstComputer /></AlertAction>
        </Alert>}
        <Frame spacing="sm" dense ref={list.target} tabIndex={-1} aria-label={`助手列表，显示 ${rows.length} 个助手`}>
          <div className="flex flex-col gap-2 p-2">
            <div className="flex flex-wrap items-center gap-2">
              <InputGroup className="min-w-0 basis-full @min-[40rem]:w-60 @min-[40rem]:basis-auto">
                <InputGroupAddon><Search aria-hidden /></InputGroupAddon>
                <InputGroupInput type="search" aria-label="搜索助手" placeholder="搜索助手" value={query} onChange={event => setQuery(event.target.value)} />
                <InputGroupAddon align="inline-end">
                  <RefreshButton label="刷新助手和统计" busy={activity.loading} run={async () => { activity.retry(); await reload?.() }} />
                </InputGroupAddon>
              </InputGroup>
              <div className="flex min-w-0 flex-wrap items-center gap-2 @min-[40rem]:flex-1">
                <Select value={status} onValueChange={value => setStatus(value as AssistantStatus)}>
                  <SelectTrigger className="shrink-0" aria-label="启用状态"><SelectValue /></SelectTrigger>
                  <SelectContent position="popper"><SelectGroup>
                    <SelectItem value="all">全部状态</SelectItem><SelectItem value="online">已启用</SelectItem><SelectItem value="offline">已停用</SelectItem>
                  </SelectGroup></SelectContent>
                </Select>
                <Select value={source} onValueChange={value => setSource(value as Source)}>
                  <SelectTrigger className="shrink-0" aria-label="助手来源"><SelectValue /></SelectTrigger>
                  <SelectContent position="popper"><SelectGroup>
                    <SelectItem value="all">全部来源</SelectItem><SelectItem value="own">我管理的</SelectItem>
                    <SelectItem value="outgoing">我共享的</SelectItem><SelectItem value="incoming">同事共享</SelectItem>
                  </SelectGroup></SelectContent>
                </Select>
                {bots?.some(bot => bot.hidden) && <Button type="button" variant="outline" aria-pressed={includeHidden}
                  onClick={() => setIncludeHidden(value => !value)}>{includeHidden ? '收起已隐藏' : '显示已隐藏'}</Button>}
                {rows.length > 0 && (query || status !== 'all' || source !== 'all') &&
                  <Button type="button" size="sm" variant="ghost" onClick={clear}>清除筛选</Button>}
              </div>
            </div>
          </div>
          <FramePanel className="p-0">
            <span className="sr-only" role="status">当前显示 {rows.length} 个助手</span>
            <DataGrid
              table={table}
              recordCount={rows.length}
              i18n={ASSISTANT_GRID_I18N}
              emptyMessage={emptyMessage}
              tableLayout={{ width: 'auto' }}
              tableClassNames={rows.length ? {} : { header: 'hidden' }}
            >
              <DataGridScrollArea orientation="horizontal" role="region" aria-label="助手资源列表"><DataGridTable /></DataGridScrollArea>
            </DataGrid>
          </FramePanel>
        </Frame>
        {!!assistants.length && <AssistantInsights activity={activity} mobile={mobile} />}
        {modelTarget && <AssistantModelSheet target={modelTarget} open={modelOpen} onOpenChange={setModelOpen} onModelsRead={activity.retry}
          returnFocus={() => (document.getElementById('assistant-model-list-' + modelTarget.id) ?? list.target.current)?.focus({ preventScroll: true })} />}
      </div>
    </TabsContent>
  </OpenBotContext.Provider>
}
