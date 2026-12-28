import { OpenBotActions, OpenBotContext, OpenBotFailure, OpenBotToggle, useOpenBot } from './OpenBotControls'
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTable, type ColumnDef } from '@tanstack/react-table'
import { Bot, Search, X, MessageCircle, MessageCircleQuestion } from 'lucide-react'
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
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { Button } from '@/components/ui/button'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { AssistantLink, HostFocus, useResultList } from './WorkspaceOverview'
import { WorkspaceTabs } from '@/components/workspace-tabs'
import { TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Skeleton } from '@/components/ui/skeleton'
import { PairFirstComputer, ComputersTab, AcpEnableControl, AcpShareControl, AcpWorkspaceActions, AcpWorkspaceProvider, AcpRowActions } from './AcpWorkspacePanels'
import { assistantRows, type AcpWorkspaceView, type AssistantStatus } from './acpWorkspace'
import { PAGE_ANCHOR_EVENT } from '@/lib/router'
import { ChannelsPanel } from '../channels/ChannelsPanel'
import { assistantDeepLinkAction, assistantDeepLinkHost, type AssistantDeepLinkAction } from './assistantDeepLink'
import { useIsMobile } from '@/hooks/use-mobile'
import { Sheet, SheetDescription, SheetTitle, SheetTrigger } from '@/components/ui/sheet'
import { ActivityPeriod, AssistantContent, AssistantSheet, AssistantDetail, AssistantInsights, AssistantStats, ReplyPerformance, useAssistantActivity } from './AssistantInsights'
import { activityRates, connectionIssue, inSource, type ActivitySummary, type AgentActivity, type AssistantRow, type Attention, type Source } from './assistantActivity'

const ASSISTANT_GRID_I18N = { labels: { loading: '正在加载助手', empty: '暂无助手' } }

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

function updateHash(hash: string) {
  const { pathname, search } = window.location
  window.history.replaceState(window.history.state, '', `${pathname}${search}${hash}`)
}

export function AssistantsPage() {
  const [action, setAction] = useState(() => assistantDeepLinkAction(currentHash()))
  const [hostId, setHostId] = useState(() => assistantDeepLinkHost(currentHash()))
  const tab = action === 'hosts' || action === 'channels' ? action : 'assistants'
  useEffect(() => {
    const sync = () => {
      const hash = currentHash()
      const next = assistantDeepLinkAction(hash)
      if (next || !hash) {
        setHostId(assistantDeepLinkHost(hash))
        setAction(next)
      }
    }
    window.addEventListener('hashchange', sync)
    window.addEventListener(PAGE_ANCHOR_EVENT, sync)
    return () => {
      window.removeEventListener('hashchange', sync)
      window.removeEventListener(PAGE_ANCHOR_EVENT, sync)
    }
  }, [])
  useEffect(() => {
    if (action === 'hosts' && window.location.hash === '#computers') updateHash('')
  }, [action])

  const selectTab = useCallback((value: string, host = '') => {
    setHostId(value === 'hosts' ? host : '')
    setAction(value === 'hosts' || value === 'channels' ? value : null)
    // 手动切页时清除电脑定位；通道标签仍可收藏、刷新。
    if (value === 'channels') updateHash('#channels')
    else if (assistantDeepLinkAction(currentHash())) updateHash('')
  }, [])

  const clearHostFocus = () => {
    setHostId('')
    if (assistantDeepLinkHost(currentHash())) updateHash('#computers')
  }

  return <div className="@container w-full min-w-0">
    <h1 className="sr-only">助手管理</h1>
    <WorkspaceTabs value={tab} onValueChange={selectTab}
      className="mx-auto w-full min-w-0 max-w-[76rem] gap-4">
      <TabsList aria-label="助手管理">
        <TabsTrigger value="assistants">我的助手</TabsTrigger>
        <TabsTrigger value="hosts">我的电脑</TabsTrigger>
        <TabsTrigger value="channels">我的通道</TabsTrigger>
      </TabsList>
      <TabsContent value="channels" className="min-w-0">
        <AssistantLink.Provider value={(id, name) => <RelatedAssistant name={name}>
          <AssistantResources action={null} selectTab={selectTab}>
            {workspace => <RelatedDetails id={id} workspace={workspace} selectTab={selectTab} />}
          </AssistantResources>
        </RelatedAssistant>}>
          <ChannelsPanel />
        </AssistantLink.Provider>
      </TabsContent>
      <HostFocus.Provider value={hostId ? { id: hostId, clear: clearHostFocus } : null}>
        {action !== 'channels' && <AssistantResources action={action} selectTab={selectTab} />}
      </HostFocus.Provider>
    </WorkspaceTabs>
  </div>
}

type ResourceProps = {
  action: Exclude<AssistantDeepLinkAction, 'channels'> | null
  selectTab: (value: string, hostId?: string) => void
}

function RelatedAssistant({ name, children }: { name: string; children: ReactNode }) {
  return <Sheet>
    <SheetTrigger asChild>
      <Button type="button" size="sm" variant="link" className="min-w-0 max-w-full" aria-label={`查看 ${name} 详情`}>
        <span className="truncate">{name}</span>
      </Button>
    </SheetTrigger>
    <AssistantSheet>
      {children}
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
    canChat={!row.offline && !!(workspace.sharingEnabled || row.bot)}
    issue={connectionIssue(row, workspace.nodes)}
    onHosts={selectTab && hostId ? () => selectTab('hosts', hostId) : undefined}
    actions={row.bot ? <OpenBotActions bot={row.bot} online={workspace.nodes[row.bot.hostId]?.state === 'online'} />
      : row.canManage && <AcpRowActions key={workspace.revision} agentId={id} labeled />} />
}

function AssistantResources({ action, selectTab, children }: ResourceProps & { children?: (workspace: AcpWorkspaceView) => ReactNode }) {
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
      <AlertTitle>WeLink 凭据状态暂不可读</AlertTitle>
      <AlertDescription>电脑、Agent、普通配置保存和测试连接仍可使用，但暂不能更换凭据，删除助手也可能被拒绝。请保留凭据文件并联系管理员从备份恢复，不要删除或移走，否则已保存的 WeLink 凭据会丢失。</AlertDescription>
    </Alert>}
    {workspace && !invalid && <AcpWorkspaceProvider workspace={workspace} disabled={Boolean(error)} onChange={reload}>
      {children ? children(workspace) : <AssistantsBody workspace={workspace} action={action} selectTab={selectTab} reload={reload} />}
    </AcpWorkspaceProvider>}
  </>
}

export function AssistantsBody({ workspace, action, selectTab, reload }: ResourceProps & { workspace: AcpWorkspaceView; reload?: () => Promise<void> }) {
  const mobile = useIsMobile()
  const list = useResultList()
  const [query, setQuery] = useState('')
  const [status, setStatus] = useState<AssistantStatus>('all')
  const [source, setSource] = useState<Source>('all')
  const [attention, setAttention] = useState<Attention | null>(null)
  const openbot = useOpenBot(workspace)
  const bots = openbot.catalog?.bots
  const [includeHidden, setIncludeHidden] = useState(false)
  const assistants = useMemo(() => assistantRows(workspace, '', 'all', bots), [workspace, bots])
  const activity = useAssistantActivity(action !== 'hosts' && assistants.length > 0, workspace.revision + ':' + (openbot.catalog?.revision ?? ''), assistants)
  const { summary, period } = activity
  const groups = useMemo(() => {
    const result = { connection: new Set<string>(), waiting: new Set<string>(), failed: new Set<string>() }
    for (const row of assistants) {
      const usage = summary?.agents.get(row.id)
      if (connectionIssue(row, workspace.nodes)) result.connection.add(row.id)
      if (usage?.failed) result.failed.add(row.id)
      if (usage?.waiting.length) result.waiting.add(row.id)
    }
    return result
  }, [assistants, summary, workspace.nodes])
  const rows = useMemo(() => assistantRows(workspace, query, status, bots, includeHidden)
    .filter(row => inSource(row, source) && (!attention || groups[attention].has(row.id)))
    .map(row => ({ ...row, usage: summary?.agents.get(row.id), series: summary?.series })),
    [workspace, query, status, bots, includeHidden, source, attention, groups, summary])
  const clear = useCallback(() => { setQuery(''); setStatus('all'); setSource('all'); setAttention(null) }, [])
  useEffect(() => { if (activity.error && attention !== 'connection') setAttention(null) }, [activity.error, attention])

  const columns = useMemo(() => {
    const all: ColumnDef<DataGridFeatures, AssistantRow & { usage?: AgentActivity; series?: ActivitySummary['series'] }>[] = [
      {
        id: 'assistant',
        accessorFn: item => item.name,
        sortFn: (a, b) => a.original.name.localeCompare(b.original.name, 'zh-CN'),
        header: ({ column }) => <DataGridColumnHeader column={column} title={mobile ? '助手' : '助手名称 / ID'} />,
        meta: { headerClassName: 'text-left', cellClassName: mobile ? 'whitespace-normal wrap-anywhere' : 'min-w-40 whitespace-normal wrap-anywhere' },
        cell: ({ row }) => <div className="flex items-center gap-3">
          <EmployeeAvatar size="sm" agent={{ id: row.original.id, name: row.original.name, enabled: !row.original.offline }}
            mood={row.original.usage?.waiting.length ? 'waiting' : 'idle'} />
          <div className="flex min-w-0 max-w-52 flex-col gap-0.5">{(workspace.sharingEnabled || row.original.bot) && !row.original.offline
            ? <a className="font-medium hover:text-primary hover:underline" title="在数字员工中对话" href={'/digital-employee?agent=' + encodeURIComponent(row.original.id)}>{row.original.name}</a>
            : <p className="font-medium">{row.original.name}</p>}
            {mobile ? <p className="text-xs text-muted-foreground">{row.original.preset} · {connectionIssue(row.original, workspace.nodes) ?? (row.original.offline ? '已停用' : row.original.sharedProfile ? '同事共享' : '已启用')}</p>
              : <p className="font-mono text-xs text-muted-foreground">{row.original.id}</p>}
            {mobile && row.original.usage && <span className="text-xs text-muted-foreground">
              近 {period} 天 {row.original.usage.total} 轮{!!row.original.usage.failed && ` · ${row.original.usage.failed} 轮失败`}
            </span>}
          </div>
        </div>,
      },
      {
        id: 'preset',
        header: 'Agent',
        meta: { headerClassName: 'text-center', cellClassName: 'min-w-28 max-w-44 text-center whitespace-normal wrap-anywhere' },
        cell: ({ row }) => <div className="flex flex-col gap-0.5">{row.original.preset}{row.original.model && <p className="text-xs text-muted-foreground">{row.original.model}</p>}</div>,
      },
      {
        id: 'location',
        header: '所属电脑',
        meta: { headerClassName: 'text-center', cellClassName: 'min-w-32 max-w-48 text-center text-balance whitespace-normal wrap-anywhere' },
        cell: ({ row }) => {
          const issue = connectionIssue(row.original, workspace.nodes)
          return <div className="flex flex-col items-center gap-1">{row.original.location}
            {issue && <Badge variant="destructive-light">{issue}</Badge>}</div>
        },
      },
      {
        id: 'activity',
        accessorFn: item => item.usage ? activityRates(item.usage).completion ?? undefined : undefined,
        sortUndefined: 'last',
        sortFn: 'basic',
        header: ({ column }) => <DataGridColumnHeader column={column} title={`近 ${period} 天完成率`} />,
        meta: { cellClassName: 'min-w-36' },
        cell: ({ row }) => <ReplyPerformance usage={row.original.usage} />,
      },
      {
        id: 'enabled',
        header: '启用',
        meta: { headerClassName: 'text-center', cellClassName: 'min-w-28 text-center' },
        cell: ({ row }) => row.original.bot ? <OpenBotToggle bot={row.original.bot} /> : <AcpEnableControl agentId={row.original.id} readOnly={!row.original.canManage} />,
      },
      {
        id: 'sharing',
        header: '共享',
        meta: { headerClassName: 'text-center', cellClassName: 'min-w-28 text-center' },
        cell: ({ row }) => row.original.bot ? <span className="text-muted-foreground">仅自己</span> : row.original.canManage ? <AcpShareControl agentId={row.original.id} /> : <Badge variant="outline" title="同事共享的助手：可以在「数字员工」里与它对话">同事共享</Badge>,
      },
      {
        id: 'actions',
        header: '操作',
        meta: { headerClassName: 'text-center', cellClassName: 'text-center whitespace-normal' },
        cell: ({ row: { original: item } }) => {
          const controls = item.bot ? <OpenBotActions bot={item.bot} online={workspace.nodes[item.bot.hostId]?.state === 'online'} />
            : item.canManage && <AcpRowActions key={workspace.revision} agentId={item.id} />
          const waiting = item.usage?.waiting[0]
          const canChat = !item.offline && (workspace.sharingEnabled || item.bot)
          return <div className="flex items-center justify-center gap-1 max-md:flex-col">
            {canChat && (waiting ? <Button asChild size="sm" variant="outline">
              <a href={'/digital-employee?c=' + encodeURIComponent(waiting)} aria-label={`继续 ${item.name} 的待答会话`}>
                <MessageCircleQuestion data-icon="inline-start" />待答 {item.usage?.waiting.length}
              </a>
            </Button> : !mobile && <Tooltip>
              <TooltipTrigger asChild>
                <Button asChild size="icon-sm" variant="ghost">
                  <a aria-label={`与 ${item.name} 对话`} href={'/digital-employee?agent=' + encodeURIComponent(item.id)}><MessageCircle /></a>
                </Button>
              </TooltipTrigger>
              <TooltipContent>发起对话</TooltipContent>
            </Tooltip>)}
            <AssistantDetail mobile={mobile} row={item} usage={item.usage} series={item.series} period={period}
              canChat={!!canChat} error={activity.error} retry={activity.retry}
              actions={item.bot ? controls : item.canManage && <AcpRowActions key={workspace.revision} agentId={item.id} labeled />}
              issue={connectionIssue(item, workspace.nodes)} onHosts={() => selectTab('hosts', item.profile?.hostId ?? item.bot?.hostId)}>
              {mobile && item.canManage && <div className="flex flex-wrap items-start gap-3 border-t pt-4">
                {item.bot ? <OpenBotToggle bot={item.bot} /> : <AcpEnableControl agentId={item.id} readOnly={!item.canManage} />}
                {!item.bot && item.canManage && <AcpShareControl agentId={item.id} />}
              </div>}
            </AssistantDetail>
            {!mobile && controls}
          </div>
        },
      },
    ]
    return mobile ? all.filter(col => col.id === 'assistant' || col.id === 'actions') : all
  }, [workspace, period, mobile, selectTab, activity.error, activity.retry])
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
    <TabsContent value="hosts" className="min-w-0">
      <AssistantLink.Provider value={(id, name) => <RelatedAssistant name={name}>
        <RelatedDetails id={id} workspace={workspace} bots={bots} />
      </RelatedAssistant>}>
        <ComputersTab onCreated={() => { clear(); selectTab('assistants') }} />
      </AssistantLink.Provider>
    </TabsContent>
    <TabsContent value="assistants" className="min-w-0">
      <div className="flex min-w-0 flex-col gap-4">
        {!!assistants.length && <AssistantStats activity={activity} total={assistants.length}
          enabled={assistants.filter(row => !row.offline).length} />}
        {!workspace.hosts.length && !!assistants.length && assistants.every(row => row.sharedProfile) && <Alert variant="info">
          <Bot />
          <AlertTitle>当前可用的是同事共享的助手</AlertTitle>
          <AlertDescription>可以直接对话。要创建自己的助手或接入消息通道，请先配对电脑。</AlertDescription>
          <AlertAction><PairFirstComputer /></AlertAction>
        </Alert>}
        <Frame spacing="sm" dense ref={list.target} tabIndex={-1} aria-label={`助手列表，显示 ${rows.length} 个助手`}>
          <div className="p-2">
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-2 pl-2">
                <Bot className="size-4 text-muted-foreground" aria-hidden /><span className="text-sm font-medium">助手列表</span><Badge variant="outline">{rows.length}</Badge>
              </div>
              {!!assistants.length && <div className="ml-auto @min-[58rem]:ml-1"><ActivityPeriod activity={activity} /></div>}
              <div className="contents @min-[40rem]:flex @min-[40rem]:min-w-0 @min-[40rem]:flex-1 @min-[40rem]:flex-wrap @min-[40rem]:justify-end @min-[40rem]:items-center @min-[40rem]:gap-2">
                <InputGroup className="min-w-0 flex-1 basis-full @min-[40rem]:max-w-64 @min-[40rem]:basis-60">
                  <InputGroupAddon><Search aria-hidden /></InputGroupAddon>
                  <InputGroupInput type="search" aria-label="搜索助手" placeholder="搜索名称、ID、Agent 或电脑" value={query} onChange={event => setQuery(event.target.value)} />
                </InputGroup>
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
                {attention && <Button type="button" variant="outline" onClick={() => setAttention(null)}>
                  {{ connection: '连接异常', failed: '有失败记录', waiting: '等我回答' }[attention]}<X data-icon="inline-end" />
                </Button>}
              </div>
              {bots?.some(bot => bot.hidden) && <Button type="button" variant="outline" aria-pressed={includeHidden}
                onClick={() => setIncludeHidden(value => !value)}>{includeHidden ? '收起已隐藏' : '显示已隐藏'}</Button>}
              <AcpWorkspaceActions onCreated={clear} initialMode={action === 'create' ? 'create' : null} onInitialModeHandled={() => selectTab('assistants')} />
            </div>
          </div>
          {rows.length > 0 && !mobile && <p className="border-t px-4 py-2 text-xs text-muted-foreground @min-[63rem]:hidden">左右滑动查看电脑与操作</p>}
          <FramePanel className="p-0">
            <span className="sr-only" role="status">当前显示 {rows.length} 个助手</span>
            <DataGrid
              table={table}
              recordCount={rows.length}
              i18n={ASSISTANT_GRID_I18N}
              emptyMessage={emptyMessage}
              tableLayout={{ width: 'auto' }}
              tableClassNames={rows.length ? mobile ? {} : { base: 'min-w-[56rem]' } : { header: 'hidden' }}
            >
              <DataGridScrollArea orientation="horizontal" role="region" aria-label="助手资源列表"><DataGridTable /></DataGridScrollArea>
            </DataGrid>
          </FramePanel>
        </Frame>
        {action !== 'hosts' && !!assistants.length &&
          <AssistantInsights activity={activity} selected={attention} mobile={mobile}
            refresh={async () => { activity.retry(); await reload?.() }}
            counts={{ connection: groups.connection.size, failed: groups.failed.size, waiting: groups.waiting.size }}
            filter={key => {
              clear()
              setAttention(attention === key ? null : key)
              if (attention !== key) list.reveal()
            }} />}
      </div>
    </TabsContent>
  </OpenBotContext.Provider>
}
