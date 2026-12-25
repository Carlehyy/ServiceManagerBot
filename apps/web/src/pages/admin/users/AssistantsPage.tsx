import { OpenBotActions, OpenBotContext, OpenBotFailure, OpenBotToggle, useOpenBot } from './OpenBotControls'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTable, type ColumnDef } from '@tanstack/react-table'
import { Bot, Search, X, Monitor, CircleCheck, Share2, Wifi, WifiOff, ArrowUpCircle } from 'lucide-react'
import { ApiError } from '@/lib/api'
import { botApi } from '@/lib/botApi'
import { EmptyState } from '@/components/layout'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { DataGrid, dataGridFeatures, type DataGridFeatures } from '@/components/reui/data-grid/data-grid'
import { Card, CardContent } from '@/components/ui/card'
import { Progress } from '@/components/ui/progress'
import { DataGridScrollArea } from '@/components/reui/data-grid/data-grid-scroll-area'
import { DataGridTable } from '@/components/reui/data-grid/data-grid-table'
import { Frame, FrameHeader, FramePanel } from '@/components/reui/frame'
import { IconTile } from '@/components/reui/icon-tile'
import { Button } from '@/components/ui/button'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { WorkspaceTabs } from '@/components/workspace-tabs'
import { TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Skeleton } from '@/components/ui/skeleton'
import { ComputersTab, AcpEnableControl, AcpShareControl, AcpWorkspaceActions, AcpWorkspaceProvider, AcpRowActions } from './AcpWorkspacePanels'
import { acpUpgradeState, assistantRows, type AcpWorkspaceView, type AssistantStatus } from './acpWorkspace'
import { PAGE_ANCHOR_EVENT } from '@/lib/router'
import { ChannelsPanel } from '../channels/ChannelsPanel'
import { assistantDeepLinkAction, type AssistantDeepLinkAction } from './assistantDeepLink'

const ASSISTANT_GRID_I18N = { labels: { loading: '正在加载助手', empty: '暂无助手' } }
type AssistantRow = ReturnType<typeof assistantRows>[number]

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

function currentAction() {
  return typeof window === 'undefined' ? null : assistantDeepLinkAction(window.location.hash)
}

function updateHash(hash: string) {
  const { pathname, search } = window.location
  window.history.replaceState(window.history.state, '', `${pathname}${search}${hash}`)
}

export function AssistantsPage() {
  const [action, setAction] = useState(currentAction)
  const tab = action === 'hosts' || action === 'channels' ? action : 'assistants'
  useEffect(() => {
    const sync = () => {
      const next = currentAction()
      if (next || !window.location.hash) setAction(next)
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

  function selectTab(value: string) {
    setAction(value === 'hosts' || value === 'channels' ? value : null)
    // 通道链接可收藏、刷新；电脑和新建助手仍是一次性入口。
    if (value === 'channels') updateHash('#channels')
    else if (currentAction()) updateHash('')
  }

  return <div className="@container w-full min-w-0">
    <h1 className="sr-only">助手管理</h1>
    <WorkspaceTabs value={tab} onValueChange={selectTab}
      className="mx-auto w-full min-w-0 max-w-sm gap-4 @min-[40rem]:max-w-3xl @min-[58rem]:max-w-[70rem]">
      <TabsList aria-label="助手管理">
        <TabsTrigger value="assistants">我的助手</TabsTrigger>
        <TabsTrigger value="hosts">我的电脑</TabsTrigger>
        <TabsTrigger value="channels">我的通道</TabsTrigger>
      </TabsList>
      <TabsContent value="channels" className="min-w-0"><ChannelsPanel /></TabsContent>
      {action !== 'channels' && <AssistantResources action={action} selectTab={selectTab} />}
    </WorkspaceTabs>
  </div>
}

type ResourceProps = {
  action: Exclude<AssistantDeepLinkAction, 'channels'> | null
  selectTab: (value: string) => void
}

function AssistantResources({ action, selectTab }: ResourceProps) {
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
      <AssistantsBody workspace={workspace} action={action} selectTab={selectTab} />
    </AcpWorkspaceProvider>}
  </>
}

export function AssistantsBody({ workspace, action, selectTab }: ResourceProps & { workspace: AcpWorkspaceView }) {
  const [query, setQuery] = useState('')
  const [status, setStatus] = useState<AssistantStatus>('all')
  const openbot = useOpenBot(workspace)
  const bots = openbot.catalog?.bots
  const [includeHidden, setIncludeHidden] = useState(false)
  const rows = useMemo(() => assistantRows(workspace, query, status, bots, includeHidden), [workspace, query, status, bots, includeHidden])
  const assistants = useMemo(() => assistantRows(workspace, '', 'all', bots), [workspace, bots])
  const clear = useCallback(() => { setQuery(''); setStatus('all') }, [])
  const columns = useMemo<ColumnDef<DataGridFeatures, AssistantRow>[]>(() => [
    {
      id: 'assistant',
      header: '助手名称 / ID',
      meta: { headerClassName: 'text-left', cellClassName: 'min-w-44 whitespace-normal wrap-anywhere' },
      cell: ({ row }) => <div className="flex items-center gap-3">
        <IconTile size="sm" aria-hidden><Bot /></IconTile>
        <div className="flex min-w-0 max-w-52 flex-col gap-0.5">{(workspace.sharingEnabled || row.original.bot) && !row.original.offline
          ? <a className="font-medium text-primary hover:underline" title="在数字员工中对话" href={'/digital-employee?agent=' + encodeURIComponent(row.original.id)}>{row.original.name}</a>
          : <p className="font-medium">{row.original.name}</p>}<p className="text-xs text-muted-foreground">{row.original.id}</p></div>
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
      meta: { headerClassName: 'text-center', cellClassName: 'min-w-32 max-w-48 text-center whitespace-normal wrap-anywhere' },
      cell: ({ row }) => row.original.location,
    },
    {
      id: 'enabled',
      header: '启用',
      meta: { headerClassName: 'text-center', cellClassName: 'min-w-36 text-center' },
      cell: ({ row }) => row.original.bot ? <OpenBotToggle bot={row.original.bot} /> : <AcpEnableControl agentId={row.original.id} readOnly={!row.original.canManage} />,
    },
    {
      id: 'sharing',
      header: '共享',
      meta: { headerClassName: 'text-center', cellClassName: 'min-w-36 text-center' },
      cell: ({ row }) => row.original.bot ? <span className="text-muted-foreground">仅自己</span> : row.original.canManage ? <AcpShareControl agentId={row.original.id} /> : <Badge variant="info-light" title="同事共享的助手：可以在「数字员工」里与它对话">已共享</Badge>,
    },
    {
      id: 'actions',
      header: '操作',
      meta: { headerClassName: 'text-center', cellClassName: 'min-w-56 text-center whitespace-normal' },
      cell: ({ row }) => row.original.bot ? <OpenBotActions bot={row.original.bot} online={workspace.nodes[row.original.bot.hostId]?.state === 'online'} /> : <AcpRowActions key={workspace.revision} agentId={row.original.id} />,
    },
  ], [workspace.revision, workspace.sharingEnabled, workspace.nodes])
  const table = useTable({
    features: dataGridFeatures,
    data: rows,
    columns,
    getRowId: (row) => row.id,
    enableSorting: false,
    manualPagination: true,
    autoResetPageIndex: false,
    rowCount: rows.length,
  })
  const emptyMessage = assistants.length || (includeHidden && bots?.length)
    ? <EmptyState icon={<Search />} title="没有匹配的助手" desc="调整搜索词或启用状态后再试。"
      action={<Button type="button" size="sm" variant="outline" onClick={clear}><X data-icon="inline-start" />清除筛选</Button>} />
    : <EmptyState icon={<Bot />} title="还没有助手" desc="先添加电脑并准备 Agent 环境，再创建助手。也可以在「我的电脑」的「环境检测」中连接 OpenBot，自动同步已有助手。"
      action={<Button type="button" size="sm" variant="outline" onClick={() => selectTab('hosts')}>添加电脑</Button>} />

  return <OpenBotContext.Provider value={openbot}>
    <OpenBotFailure />
    <ResourceSummary assistants={assistants} workspace={workspace} computers={action === 'hosts'} />
    <TabsContent value="hosts" className="min-w-0">
      <ComputersTab onCreated={() => { clear(); selectTab('assistants') }} />
    </TabsContent>
    <TabsContent value="assistants" className="min-w-0">
      <Frame spacing="sm">
        <div className="py-2">
          <div className="flex flex-wrap items-center justify-end gap-3">
            <div className="flex min-w-0 flex-1 basis-80 flex-wrap items-center gap-2 sm:flex-nowrap">
              <InputGroup className="min-w-0 max-w-sm flex-1 basis-56">
                <InputGroupAddon><Search aria-hidden /></InputGroupAddon>
                <InputGroupInput type="search" aria-label="搜索助手" placeholder="搜索名称、ID、Agent 或电脑" value={query} onChange={event => setQuery(event.target.value)} />
              </InputGroup>
              <Select value={status} onValueChange={value => setStatus(value as AssistantStatus)}>
                <SelectTrigger className="shrink-0" aria-label="启用状态"><SelectValue /></SelectTrigger>
                <SelectContent position="popper"><SelectGroup>
                  <SelectItem value="all">全部状态</SelectItem><SelectItem value="online">已启用</SelectItem><SelectItem value="offline">已停用</SelectItem>
                </SelectGroup></SelectContent>
              </Select>
            </div>
            {bots?.some(bot => bot.hidden) && <Button type="button" variant="outline" aria-pressed={includeHidden}
              onClick={() => setIncludeHidden(value => !value)}>{includeHidden ? '收起已隐藏' : '显示已隐藏'}</Button>}
            <AcpWorkspaceActions onCreated={clear} initialMode={action === 'create' ? 'create' : null} onInitialModeHandled={() => selectTab('assistants')} />
          </div>
        </div>
        {rows.length > 0 && <p className="border-t px-4 py-2 text-xs text-muted-foreground lg:hidden">左右滑动查看电脑与操作</p>}
        <FramePanel className="p-0">
          <DataGrid
            table={table}
            recordCount={rows.length}
            i18n={ASSISTANT_GRID_I18N}
            emptyMessage={emptyMessage}
            tableLayout={{ width: 'auto' }}
            tableClassNames={rows.length ? { base: 'min-w-[56rem]' } : { header: 'hidden' }}
          >
            <DataGridScrollArea orientation="horizontal" role="region" aria-label="助手资源列表"><DataGridTable /></DataGridScrollArea>
          </DataGrid>
        </FramePanel>
      </Frame>
    </TabsContent>
  </OpenBotContext.Provider>
}

function ResourceSummary({ workspace, computers, assistants }: { assistants: AssistantRow[]; workspace: AcpWorkspaceView; computers: boolean }) {
  const { hosts, nodes, daemon } = workspace
  const total = hosts.length
  const online = hosts.filter(host => nodes[host.id]?.state === 'online').length
  const offline = hosts.filter(host => nodes[host.id]?.state === 'offline').length
  const upgrades = hosts.filter(host => {
    const status = acpUpgradeState(daemon, nodes[host.id])
    return host.os === 'windows' && status.visible && !status.busy
  }).length
  const count = assistants.length
  const metrics = computers ? [
    { icon: Monitor, label: '电脑总数', value: total, hint: '已登记的电脑' },
    { icon: Wifi, label: '当前在线', value: online, total },
    { icon: WifiOff, label: '离线电脑', value: offline, total },
    { icon: ArrowUpCircle, label: '可升级', value: upgrades, total },
  ] : [
    { icon: Bot, label: '助手总数', value: count, hint: '含同事共享的助手' },
    { icon: CircleCheck, label: '已启用', value: assistants.filter(row => !row.offline).length, total: count },
    { icon: Share2, label: '已共享', value: assistants.filter(row => row.shared).length, total: count },
    { icon: Monitor, label: '在线电脑', value: online, total },
  ]
  return <div className="grid grid-cols-2 gap-3 lg:grid-cols-4" aria-label={computers ? '电脑概览' : '助手概览'}>
    {metrics.map(({ icon: Icon, label, value, total, hint }) => {
      const percent = total ? Math.round(value * 100 / total) : 0
      return <Card key={label} size="sm">
        <CardContent className="flex min-w-0 flex-col gap-2">
          <div className="flex items-center justify-between gap-1 text-sm text-muted-foreground">
            {label}<Icon className="size-4" aria-hidden />
          </div>
          <div className="flex items-baseline justify-between gap-1 tabular-nums">
            <span className="text-2xl font-semibold">{value}</span>
            {total !== undefined && <span className="text-xs text-muted-foreground">{total ? percent + '%' : '—'}</span>}
          </div>
          {hint ? <span className="text-xs text-muted-foreground">{hint}</span> : <Progress aria-label={label + '占比'} value={percent} />}
        </CardContent>
      </Card>
    })}
  </div>
}
