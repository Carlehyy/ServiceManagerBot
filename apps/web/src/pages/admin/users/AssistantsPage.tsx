import { useCallback, useEffect, useRef, useState } from 'react'
import { Bot, Search, X } from 'lucide-react'
import { ApiError } from '@/lib/api'
import { botApi } from '@/lib/botApi'
import { PageHead } from '@/components/layout'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { AcpEnableControl, AcpWorkspaceActions, AcpWorkspaceProvider, AcpRowActions } from './AcpWorkspacePanels'
import { assistantRows, type AcpWorkspaceView, type AssistantStatus } from './acpWorkspace'

export function AssistantsPage() {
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
        || !next.hosts.every(host => host.kind === 'ssh' && (host.os === 'windows' || host.os === 'linux') && typeof host.ownerId === 'number')
        || !next.profiles.every(profile => typeof profile.hostId === 'string' && profile.hostId
          && typeof profile.ownerId === 'number' && (typeof profile.welinkConfigured === 'boolean' || profile.welinkConfigured === null))) {
        throw new Error('助手与主机数据不完整，请检查服务版本。')
      }
      setWorkspace(next)
      setError('')
      setErrorStatus(0)
    } catch (caught) {
      if (request !== sequence.current) return
      const status = caught instanceof ApiError ? caught.status : 0
      setError(caught instanceof Error ? caught.message : '读取助手与主机失败')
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
    <PageHead title="助手管理" right={workspace && !invalid ? <Badge variant="secondary">共 {workspace.agents.length} 个助手</Badge> : null} />
    {(error || invalid) && <Alert variant="destructive" className="mb-4">
      <AlertTitle>{permissionDenied ? '无权访问助手资源' : error ? '助手登记加载失败' : 'ACP 登记配置无效'}</AlertTitle>
      <AlertDescription><p>{permissionDenied
        ? '当前账号没有查看或管理这些资源的权限。团队成员仅能访问自己的资源，资源范围由服务端判定。'
        : error || '请检查 ACP 登记与工作区格式、主机系统和重复 ID，修复后重新读取。'}</p>
        {!permissionDenied && <Button variant="outline" size="sm" onClick={() => void reload()}>重新读取</Button>}
      </AlertDescription>
    </Alert>}
    {!workspace && !error && <Card className="gap-0 py-0"><CardContent className="flex flex-col gap-3 py-4" role="status" aria-label="正在加载助手">
      <div className="flex items-center justify-between gap-3"><Skeleton className="h-8 w-72 max-w-full" /><Skeleton className="h-8 w-44" /></div>
      <Skeleton className="h-10 w-full" /><Skeleton className="h-14 w-full" /><Skeleton className="h-14 w-full" />
    </CardContent></Card>}
    {workspace && !invalid && workspace.secretsStatus === 'unavailable' && <Alert variant="warning" className="mb-4">
      <AlertTitle>WeLink 凭据状态暂不可读</AlertTitle>
      <AlertDescription>主机、Agent、普通配置保存和测试连接仍可使用，但暂不能更换凭据，删除助手也可能被拒绝。请保留凭据文件并联系管理员从备份恢复，不要删除或移走，否则已保存的 WeLink 凭据会丢失。</AlertDescription>
    </Alert>}
    {workspace && !invalid && <AcpWorkspaceProvider workspace={workspace} disabled={Boolean(error)} onChange={reload}>
      <AssistantsBody workspace={workspace} />
    </AcpWorkspaceProvider>}
  </>
}

export function AssistantsBody({ workspace }: { workspace: AcpWorkspaceView }) {
  const [query, setQuery] = useState('')
  const [status, setStatus] = useState<AssistantStatus>('all')
  const rows = assistantRows(workspace, query, status)
  const clear = () => { setQuery(''); setStatus('all') }
  return <Card className="gap-0 overflow-hidden py-0">
    <CardContent className="flex flex-wrap items-center justify-between gap-3 py-3">
      <div className="flex min-w-0 flex-1 basis-80 flex-wrap items-center gap-2 sm:flex-nowrap">
        <div className="relative min-w-0 max-w-sm flex-1 basis-56">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input type="search" className="h-8 pl-9" aria-label="搜索助手" placeholder="搜索名称、ID、Agent 或主机" value={query} onChange={event => setQuery(event.target.value)} />
        </div>
        <Select value={status} onValueChange={value => setStatus(value as AssistantStatus)}>
          <SelectTrigger size="sm" className="shrink-0" aria-label="启用状态"><SelectValue /></SelectTrigger>
          <SelectContent position="popper"><SelectGroup>
            <SelectItem value="all">全部状态</SelectItem><SelectItem value="online">已启用</SelectItem><SelectItem value="offline">已停用</SelectItem>
          </SelectGroup></SelectContent>
        </Select>
      </div>
      <AcpWorkspaceActions onCreated={clear} />
    </CardContent>
    <p className="border-t px-5 py-2 text-xs text-muted-foreground sm:hidden">左右滑动查看主机与操作</p>
    <Table className="min-w-[48rem] border-t" aria-label="助手资源列表">
      <TableHeader><TableRow className="bg-muted/55">
        <TableHead className="pl-5 text-left">助手名称 / ID</TableHead>
        <TableHead className="text-center">Agent</TableHead><TableHead className="text-center">所属主机</TableHead>
        <TableHead className="text-center">启用</TableHead><TableHead className="pr-5 text-center">操作</TableHead>
      </TableRow></TableHeader>
      <TableBody>
        {rows.map(row => <TableRow key={row.id}>
          <TableCell className="min-w-44 py-3 pl-5 text-left whitespace-normal wrap-anywhere">
            <div className="max-w-60"><p className="font-medium">{row.name}</p><p className="mt-0.5 font-mono text-xs text-muted-foreground">{row.id}</p></div>
          </TableCell>
          <TableCell className="min-w-28 max-w-44 text-center whitespace-normal wrap-anywhere">{row.preset}
            {row.profile?.model && <p className="mt-0.5 text-xs text-muted-foreground">{row.profile.model}</p>}
          </TableCell>
          <TableCell className="min-w-32 max-w-48 text-center whitespace-normal wrap-anywhere">{row.location}</TableCell>
          <TableCell className="min-w-28 text-center"><AcpEnableControl agentId={row.id} /></TableCell>
          <TableCell className="min-w-56 py-3 pr-5 text-center whitespace-normal"><AcpRowActions agentId={row.id} /></TableCell>
        </TableRow>)}
        {!rows.length && <TableRow><TableCell colSpan={5} className="whitespace-normal">
          {workspace.agents.length ? <Empty className="min-h-48 gap-3">
            <EmptyHeader><EmptyTitle>没有匹配的助手</EmptyTitle><EmptyDescription>调整搜索词或启用状态后再试。</EmptyDescription></EmptyHeader>
            <EmptyContent><Button size="sm" variant="outline" onClick={clear}><X data-icon="inline-start" />清除筛选</Button></EmptyContent>
          </Empty> : <Empty className="min-h-56 gap-3">
            <EmptyHeader><EmptyMedia variant="icon"><Bot /></EmptyMedia><EmptyTitle>还没有助手</EmptyTitle>
              <EmptyDescription>先添加远程 SSH 主机并准备 Agent 环境，再创建助手。</EmptyDescription></EmptyHeader>
          </Empty>}
        </TableCell></TableRow>}
      </TableBody>
    </Table>
  </Card>
}
