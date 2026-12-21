import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTable, type ColumnDef } from '@tanstack/react-table'
import { Bot, Search, X } from 'lucide-react'
import { ApiError } from '@/lib/api'
import { botApi } from '@/lib/botApi'
import { EmptyState, PageHead } from '@/components/layout'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { DataGrid, dataGridFeatures, type DataGridFeatures } from '@/components/reui/data-grid/data-grid'
import { DataGridColumnHeader } from '@/components/reui/data-grid/data-grid-column-header'
import { DataGridScrollArea } from '@/components/reui/data-grid/data-grid-scroll-area'
import { DataGridTable } from '@/components/reui/data-grid/data-grid-table'
import { Frame, FrameDescription, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { IconTile } from '@/components/reui/icon-tile'
import { Button } from '@/components/ui/button'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Skeleton } from '@/components/ui/skeleton'
import { ComputersTab, AcpEnableControl, AcpShareControl, AcpWorkspaceActions, AcpWorkspaceProvider, AcpRowActions } from './AcpWorkspacePanels'
import { assistantRows, type AcpWorkspaceView, type AssistantStatus } from './acpWorkspace'
import { assistantDeepLinkAction } from './assistantDeepLink'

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

export function AssistantsPage() {
  const [workspace, setWorkspace] = useState<AcpWorkspaceView>()
  const [error, setError] = useState('')
  const [initialAction, setInitialAction] = useState<'hosts' | 'create' | null>(() => {
    if (typeof window === 'undefined') return null
    return assistantDeepLinkAction(window.location.hash)
  })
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
  useEffect(() => {
    const onHashChange = () => {
      const action = assistantDeepLinkAction(window.location.hash)
      if (action) setInitialAction(action)
    }
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [])

  const invalid = workspace?.agentRegistryStatus === 'invalid' || workspace?.status === 'invalid'
  const permissionDenied = errorStatus === 401 || errorStatus === 403
  return <div className="flex flex-col gap-4">
    <PageHead title="助手管理" />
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
      <AssistantsBody workspace={workspace} initialAction={initialAction} onInitialActionHandled={() => {
        setInitialAction(null)
        if (window.location.hash === '#computers' || window.location.hash === '#new') window.history.replaceState(window.history.state, '', `${window.location.pathname}${window.location.search}`)
      }} onRequestAction={mode => setInitialAction(mode)} />
    </AcpWorkspaceProvider>}
  </div>
}

export function AssistantsBody({ workspace, initialAction, onInitialActionHandled, onRequestAction }: {
  workspace: AcpWorkspaceView
  initialAction?: 'hosts' | 'create' | null
  onInitialActionHandled?: () => void
  onRequestAction?: (mode: 'hosts' | 'create') => void
}) {
  const [tab, setTab] = useState(initialAction === 'hosts' ? 'hosts' : 'assistants')
  useEffect(() => {
    if (!initialAction) return
    setTab(initialAction === 'hosts' ? 'hosts' : 'assistants')
    if (initialAction === 'hosts') onInitialActionHandled?.()
  }, [initialAction, onInitialActionHandled])
  const [query, setQuery] = useState('')
  const [status, setStatus] = useState<AssistantStatus>('all')
  const rows = useMemo(() => assistantRows(workspace, query, status), [workspace, query, status])
  const clear = useCallback(() => { setQuery(''); setStatus('all') }, [])
  const columns = useMemo<ColumnDef<DataGridFeatures, AssistantRow>[]>(() => [
    {
      id: 'assistant',
      header: ({ column }) => <DataGridColumnHeader column={column} title="助手名称 / ID" className="w-full justify-start" />,
      meta: { headerClassName: 'text-left', cellClassName: 'min-w-44 whitespace-normal wrap-anywhere' },
      cell: ({ row }) => <div className="flex items-center gap-3">
        <IconTile size="sm" aria-hidden><Bot /></IconTile>
        <div className="flex min-w-0 max-w-52 flex-col gap-0.5">{workspace.sharingEnabled && !row.original.offline
          ? <a className="font-medium text-primary hover:underline" title="在数字员工中对话" href={'/digital-employee?agent=' + encodeURIComponent(row.original.id)}>{row.original.name}</a>
          : <p className="font-medium">{row.original.name}</p>}<p className="font-mono text-xs text-muted-foreground">{row.original.id}</p></div>
      </div>,
    },
    {
      id: 'preset',
      header: ({ column }) => <DataGridColumnHeader column={column} title="Agent" className="w-full justify-center" />,
      meta: { headerClassName: 'text-center', cellClassName: 'min-w-28 max-w-44 text-center whitespace-normal wrap-anywhere' },
      cell: ({ row }) => <div className="flex flex-col gap-0.5">{row.original.preset}{row.original.model && <p className="text-xs text-muted-foreground">{row.original.model}</p>}</div>,
    },
    {
      id: 'location',
      header: ({ column }) => <DataGridColumnHeader column={column} title="所属电脑" className="w-full justify-center" />,
      meta: { headerClassName: 'text-center', cellClassName: 'min-w-32 max-w-48 text-center whitespace-normal wrap-anywhere' },
      cell: ({ row }) => row.original.location,
    },
    {
      id: 'enabled',
      header: ({ column }) => <DataGridColumnHeader column={column} title="启用" className="w-full justify-center" />,
      meta: { headerClassName: 'text-center', cellClassName: 'min-w-36 text-center' },
      cell: ({ row }) => <AcpEnableControl agentId={row.original.id} readOnly={!row.original.canManage} />,
    },
    {
      id: 'sharing',
      header: ({ column }) => <DataGridColumnHeader column={column} title="共享" className="w-full justify-center" />,
      meta: { headerClassName: 'text-center', cellClassName: 'min-w-36 text-center' },
      cell: ({ row }) => row.original.canManage ? <AcpShareControl agentId={row.original.id} /> : <Badge variant="info-light" title="同事共享的助手：可以在「数字员工」里与它对话">已共享</Badge>,
    },
    {
      id: 'actions',
      header: ({ column }) => <DataGridColumnHeader column={column} title="操作" className="w-full justify-center" />,
      meta: { headerClassName: 'text-center', cellClassName: 'min-w-56 text-center whitespace-normal' },
      cell: ({ row }) => <AcpRowActions key={workspace.revision} agentId={row.original.id} />,
    },
  ], [workspace.revision, workspace.sharingEnabled])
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
  const emptyMessage = workspace.agents.length
    ? <EmptyState icon={<Search />} title="没有匹配的助手" desc="调整搜索词或启用状态后再试。"
      action={<Button type="button" size="sm" variant="outline" onClick={clear}><X data-icon="inline-start" />清除筛选</Button>} />
    : <EmptyState icon={<Bot />} title="还没有助手" desc="先添加电脑并准备 Agent 环境，再创建助手。"
      action={<Button type="button" size="sm" variant="outline" onClick={() => onRequestAction?.('hosts')}>添加电脑</Button>} />

  return <Tabs value={tab} onValueChange={setTab} className="min-w-0 gap-4">
    <TabsList aria-label="助手管理">
      <TabsTrigger value="assistants">我的助手</TabsTrigger>
      <TabsTrigger value="hosts">我的电脑</TabsTrigger>
    </TabsList>
    <TabsContent value="hosts" className="min-w-0">
      <ComputersTab onCreated={() => { clear(); setTab('assistants') }} />
    </TabsContent>
    <TabsContent value="assistants" className="min-w-0">
      <Frame spacing="sm">
        <FrameHeader className="gap-3">
          <div className="flex min-w-0 flex-col gap-0.5">
            <FrameTitle role="heading" aria-level={2}>助手列表 · {workspace.agents.length}</FrameTitle>
            <FrameDescription>管理电脑、Agent 与启用状态{workspace.sharingEnabled && '，点击已启用的助手名称开始对话'}</FrameDescription>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3">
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
            <AcpWorkspaceActions onCreated={clear} initialMode={initialAction === 'create' ? 'create' : null} onInitialModeHandled={onInitialActionHandled} />
          </div>
        </FrameHeader>
        <p className="border-t px-4 py-2 text-xs text-muted-foreground sm:hidden">左右滑动查看电脑与操作</p>
        <FramePanel className="p-0">
          <DataGrid
            table={table}
            recordCount={rows.length}
            i18n={ASSISTANT_GRID_I18N}
            emptyMessage={emptyMessage}
            tableLayout={{ width: 'auto' }}
            tableClassNames={{ base: 'min-w-[56rem]' }}
          >
            <DataGridScrollArea orientation="horizontal" role="region" aria-label="助手资源列表"><DataGridTable /></DataGridScrollArea>
          </DataGrid>
        </FramePanel>
      </Frame>
    </TabsContent>
  </Tabs>
}
