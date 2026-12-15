import { useCallback, useEffect, useRef, useState } from 'react'
import { Bot, Search, X } from 'lucide-react'
import { botApi } from '@/lib/botApi'
import { PageHead } from '@/components/layout'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { AcpWorkspaceActions, AcpWorkspaceProvider, AcpRowActions } from './AcpWorkspacePanels'
import { assistantRows, type AcpWorkspaceView, type AssistantStatus } from './acpWorkspace'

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
  return <>
    <PageHead title="助手配置" right={workspace && !invalid ? <Badge variant="secondary">共 {workspace.agents.length} 个助手</Badge> : null} />
    {(error || invalid) && <Alert variant="destructive" className="mb-4">
      <AlertTitle>{error ? '助手登记加载失败' : 'ACP 登记配置无效'}</AlertTitle>
      <AlertDescription>{error || '请检查 acp-agents.json 和 acp-workspace.json 的格式与重复 ID，修复后重新读取。'}
        <Button variant="outline" size="sm" onClick={() => void reload()}>重新读取助手</Button>
      </AlertDescription>
    </Alert>}
    {!workspace && !error && <Skeleton className="h-48 w-full" />}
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
    <CardContent className="flex flex-wrap items-center justify-between gap-3 py-4">
      <div className="flex min-w-0 flex-1 basis-80 items-center gap-2">
        <div className="relative min-w-0 max-w-sm flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input type="search" className="h-9 pl-9" aria-label="搜索助手" placeholder="搜索名称、ID、预设或主机" value={query} onChange={event => setQuery(event.target.value)} />
        </div>
        <Select value={status} onValueChange={value => setStatus(value as AssistantStatus)}>
          <SelectTrigger className="h-9 shrink-0" aria-label="上线状态"><SelectValue /></SelectTrigger>
          <SelectContent position="popper"><SelectGroup>
            <SelectItem value="all">全部状态</SelectItem><SelectItem value="online">已上线</SelectItem><SelectItem value="offline">已下线</SelectItem>
          </SelectGroup></SelectContent>
        </Select>
      </div>
      <AcpWorkspaceActions onCreated={clear} />
    </CardContent>
    <Table className="border-t">
      <TableHeader><TableRow className="bg-muted/55">
        <TableHead className="pl-5">助手名称 / ID</TableHead>
        <TableHead>Agent 预设</TableHead><TableHead>所属主机</TableHead><TableHead>状态</TableHead>
        <TableHead className="pr-5 text-right">操作</TableHead>
      </TableRow></TableHeader>
      <TableBody>
        {rows.map(row => <TableRow key={row.id}>
          <TableCell className="min-w-44 py-4 pl-5 whitespace-normal wrap-anywhere">
            <div className="flex items-center gap-3">
              <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-cold/10 text-cold"><Bot className="size-5" aria-hidden /></span>
              <div className="min-w-0 max-w-52"><p className="font-medium">{row.name}</p><p className="mt-0.5 font-mono text-xs text-muted-foreground">{row.id}</p></div>
            </div>
          </TableCell>
          <TableCell className="min-w-28 max-w-44 whitespace-normal wrap-anywhere">{row.preset}
            {row.profile?.model && <p className="mt-0.5 text-xs text-muted-foreground">{row.profile.model}</p>}
          </TableCell>
          <TableCell className="min-w-28 max-w-48 whitespace-normal wrap-anywhere">{row.location}</TableCell>
          <TableCell><Badge variant={row.offline ? 'secondary' : 'default'}><span className="size-1.5 rounded-full bg-current" />{row.offline ? '已下线' : '已上线'}</Badge></TableCell>
          <TableCell className="w-64 pr-5 whitespace-normal"><AcpRowActions key={workspace.revision} agentId={row.id} /></TableCell>
        </TableRow>)}
        {!rows.length && <TableRow><TableCell colSpan={5} className="py-14 text-center whitespace-normal">
          {workspace.agents.length ? <div className="flex flex-col items-center gap-2">没有匹配的助手<Button size="sm" variant="outline" onClick={clear}><X />清除筛选</Button></div>
            : <div className="flex flex-col items-center gap-2"><Bot className="size-7 text-muted-foreground" /><p className="font-medium">还没有助手</p>
              <p className="text-sm text-muted-foreground">在「主机管理」中准备运行环境，或直接新增本地助手。</p></div>}
        </TableCell></TableRow>}
      </TableBody>
    </Table>
  </Card>
}
