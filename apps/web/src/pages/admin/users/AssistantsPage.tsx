import { useCallback, useEffect, useRef, useState } from 'react'
import { Bot, Search, X } from 'lucide-react'
import { botApi } from '@/lib/botApi'
import { EmptyState, PageHead } from '@/components/layout'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameDescription, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { IconTile } from '@/components/reui/icon-tile'
import { Button } from '@/components/ui/button'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { AcpWorkspaceActions, AcpWorkspaceProvider, AcpRowActions } from './AcpWorkspacePanels'
import { assistantRows, type AcpWorkspaceView, type AssistantStatus } from './acpWorkspace'

function AssistantsLoading() {
  return <Frame spacing="sm" aria-busy="true">
    <FrameHeader><Skeleton className="h-5 w-40" /></FrameHeader>
    <FramePanel className="p-0">
      <div className="flex flex-col gap-3 p-4" role="status" aria-live="polite">
        <span className="sr-only">正在读取助手与主机</span>
        {[0, 1, 2, 3].map(item => <Skeleton key={item} className="h-12 w-full" />)}
      </div>
    </FramePanel>
  </Frame>
}

export function AssistantsPage() {
  const [workspace, setWorkspace] = useState<AcpWorkspaceView>()
  const [error, setError] = useState('')
  const sequence = useRef(0)
  const reload = useCallback(async () => {
    const request = ++sequence.current
    try {
      const next = await botApi<AcpWorkspaceView>('GET', '/acp/workspace')
      if (request !== sequence.current) return
      if (!next?.revision || !Array.isArray(next.hosts) || !Array.isArray(next.profiles) || !Array.isArray(next.presets)
        || !Array.isArray(next.agents) || !Array.isArray(next.offlineAgentIds) || !next.agentRegistryStatus) {
        throw new Error('助手与主机数据不完整，请检查服务版本。')
      }
      setWorkspace(next)
      setError('')
    } catch (e) {
      if (request === sequence.current) setError(e instanceof Error ? e.message : '读取助手与主机失败')
    }
  }, [])
  useEffect(() => {
    void reload()
    return () => { sequence.current++ }
  }, [reload])

  const invalid = workspace?.agentRegistryStatus === 'invalid' || workspace?.status === 'invalid'
  return <div className="flex flex-col gap-4">
    <PageHead title="助手管理" right={workspace && !invalid ? <Badge variant="outline" className="tabular-nums">共 {workspace.agents.length} 个助手</Badge> : null} />
    {(error || invalid) && <Alert variant="destructive">
      <AlertTitle>{error ? '助手登记加载失败' : 'ACP 登记配置无效'}</AlertTitle>
      <AlertDescription>{error || '请检查 acp-agents.json 和 acp-workspace.json 的格式与重复 ID，修复后重新读取。'}</AlertDescription>
      <AlertAction><Button type="button" variant="outline" size="sm" onClick={() => void reload()}>重新读取助手</Button></AlertAction>
    </Alert>}
    {!workspace && !error && <AssistantsLoading />}
    {workspace && !invalid && <AcpWorkspaceProvider workspace={workspace} disabled={Boolean(error)} onChange={reload}>
      <AssistantsBody workspace={workspace} />
    </AcpWorkspaceProvider>}
  </div>
}

export function AssistantsBody({ workspace }: { workspace: AcpWorkspaceView }) {
  const [query, setQuery] = useState('')
  const [status, setStatus] = useState<AssistantStatus>('all')
  const rows = assistantRows(workspace, query, status)
  const clear = () => { setQuery(''); setStatus('all') }
  return <Frame spacing="sm">
    <FrameHeader className="gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-0.5">
          <FrameTitle>助手列表</FrameTitle>
          <FrameDescription>管理运行位置、预设与上线状态</FrameDescription>
        </div>
        <AcpWorkspaceActions onCreated={clear} />
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <InputGroup className="min-w-0 max-w-sm flex-1 basis-64">
          <InputGroupAddon><Search aria-hidden /></InputGroupAddon>
          <InputGroupInput type="search" aria-label="搜索助手" placeholder="搜索名称、ID、预设或主机" value={query} onChange={event => setQuery(event.target.value)} />
        </InputGroup>
        <Select value={status} onValueChange={value => setStatus(value as AssistantStatus)}>
          <SelectTrigger size="sm" className="shrink-0" aria-label="上线状态"><SelectValue /></SelectTrigger>
          <SelectContent position="popper"><SelectGroup>
            <SelectItem value="all">全部状态</SelectItem><SelectItem value="online">已上线</SelectItem><SelectItem value="offline">已下线</SelectItem>
          </SelectGroup></SelectContent>
        </Select>
      </div>
    </FrameHeader>
    <FramePanel className="p-0">
      <Table className="min-w-[960px]">
        <TableHeader><TableRow className="bg-muted/50">
          <TableHead className="text-xs text-muted-foreground">助手名称 / ID</TableHead>
          <TableHead className="text-xs text-muted-foreground">Agent 预设</TableHead>
          <TableHead className="text-xs text-muted-foreground">所属主机</TableHead>
          <TableHead className="text-xs text-muted-foreground">状态</TableHead>
          <TableHead className="text-right text-xs text-muted-foreground">操作</TableHead>
        </TableRow></TableHeader>
        <TableBody>
          {rows.map(row => <TableRow key={row.id}>
            <TableCell className="min-w-44 whitespace-normal wrap-anywhere">
              <div className="flex items-center gap-3">
                <IconTile size="sm" aria-hidden><Bot /></IconTile>
                <div className="flex min-w-0 max-w-52 flex-col gap-0.5"><p className="font-medium">{row.name}</p><p className="font-mono text-xs text-muted-foreground">{row.id}</p></div>
              </div>
            </TableCell>
            <TableCell className="min-w-28 max-w-44 whitespace-normal wrap-anywhere">
              <div className="flex flex-col gap-0.5">{row.preset}{row.profile?.model && <p className="text-xs text-muted-foreground">{row.profile.model}</p>}</div>
            </TableCell>
            <TableCell className="min-w-28 max-w-48 whitespace-normal wrap-anywhere">{row.location}</TableCell>
            <TableCell><Badge variant={row.offline ? 'destructive-light' : 'success-light'}>{row.offline ? '已下线' : '已上线'}</Badge></TableCell>
            <TableCell className="w-64 whitespace-normal"><AcpRowActions key={workspace.revision} agentId={row.id} /></TableCell>
          </TableRow>)}
          {!rows.length && <TableRow><TableCell colSpan={5} className="whitespace-normal">
            {workspace.agents.length
              ? <EmptyState icon={<Search />} title="没有匹配的助手" desc="尝试更换关键词或上线状态。"
                action={<Button type="button" size="sm" variant="outline" onClick={clear}><X data-icon="inline-start" />清除筛选</Button>} />
              : <EmptyState icon={<Bot />} title="还没有助手" desc="在「主机管理」中准备运行环境，或直接新增本地助手。" />}
          </TableCell></TableRow>}
        </TableBody>
      </Table>
    </FramePanel>
  </Frame>
}
