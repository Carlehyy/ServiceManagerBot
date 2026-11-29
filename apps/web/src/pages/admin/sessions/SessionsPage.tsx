import { useCallback, useEffect, useState } from 'react'
import { ChevronLeft, ChevronRight, Eye, MessageSquareText, RefreshCw, Search } from 'lucide-react'
import { toast } from 'sonner'
import { PageHead, SectionHead } from '@/components/layout'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { fetchSessions, fmtMs, type SessionsListResp } from './sessionsApi'
import { SessionDetailSheet } from './SessionDetailSheet'

const PAGE_SIZE = 20
const KIND_OPTIONS = [{ value: '', label: '全部会话' }, { value: 'dm', label: '私聊' }, { value: 'group', label: '群聊' }]

/** 数据局限说明默认收起，避免技术说明抢占列表主体。 */
function LimitationsNote({ recordsDir, note }: { recordsDir?: string; note?: string }) {
  return <details className="group rounded-lg border bg-card px-4 py-3">
    <summary className="cursor-pointer list-none text-xs font-medium text-muted-foreground">会话数据范围 <span className="ml-1 inline-block transition-transform group-open:rotate-90">›</span></summary>
    <div className="mt-3 space-y-2 border-t pt-3 text-xs leading-5 text-muted-foreground">
      <p>记录按当前进程的数据目录独立读取；进程重启后，仅展示已经落盘的内容。</p>
      <p>工具审计通常只记录工具名与是否允许，不保证还原完整内存轨迹。</p>
      <details className="border-t pt-2">
        <summary className="cursor-pointer font-medium text-foreground">接口返回与数据目录</summary>
        {note && <p className="mt-2">{note}</p>}
        <p className="mt-2 break-all">数据目录：<span className="font-mono">{recordsDir || '尚未加载'}</span></p>
      </details>
    </div>
  </details>
}

/** 会话记录：分页列表 + 按需详情，所有数据只读。 */
export function SessionsPage() {
  const [kind, setKind] = useState('')
  const [personInput, setPersonInput] = useState('')
  const [person, setPerson] = useState('')
  const [page, setPage] = useState(1)
  const [list, setList] = useState<SessionsListResp | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [detailKey, setDetailKey] = useState<string | null>(null)
  const [detailOpen, setDetailOpen] = useState(false)

  useEffect(() => {
    const timer = setTimeout(() => { setPerson(personInput.trim()); setPage(1) }, 300)
    return () => clearTimeout(timer)
  }, [personInput])

  const load = useCallback(() => {
    setLoading(true)
    setError(null)
    fetchSessions({ page, pageSize: PAGE_SIZE, kind, person })
      .then(setList)
      .catch((e: unknown) => {
        const msg = e instanceof Error ? e.message : String(e)
        setError(msg)
        toast.error(`加载会话列表失败：${msg}`)
      })
      .finally(() => setLoading(false))
  }, [page, kind, person])
  useEffect(() => { load() }, [load])

  const total = list?.total ?? 0
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const openDetail = (key: string) => { setDetailKey(key); setDetailOpen(true) }

  return <>
    <PageHead title="会话记录" />
    <div className="mb-4"><LimitationsNote recordsDir={list?.recordsDir} note={list?.note} /></div>

    <section>
      <SectionHead title="会话列表" action={<Badge variant="secondary">只读</Badge>} />
      <Card className="mt-4 border-0 shadow-none">
        <CardContent>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
            <div className="w-full space-y-1.5 sm:w-40">
              <Label htmlFor="session-kind">会话类型</Label>
              <select id="session-kind" className="h-9 w-full rounded-full border border-input bg-card px-3 text-sm" value={kind} onChange={e => { setKind(e.target.value); setPage(1) }}>
                {KIND_OPTIONS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
            </div>
            <div className="w-full space-y-1.5 sm:w-72">
              <Label htmlFor="session-person">人员工号</Label>
              <div className="relative"><Search className="absolute left-3 top-2.5 size-4 text-muted-foreground" /><Input id="session-person" className="bg-card pl-9" placeholder="输入完整工号或前缀" value={personInput} onChange={e => setPersonInput(e.target.value)} /></div>
            </div>
            <Button variant="outline" onClick={load} disabled={loading}><RefreshCw className={loading ? 'animate-spin' : ''} />刷新</Button>
            {(kind || personInput) && <Button variant="outline" onClick={() => { setKind(''); setPersonInput(''); setPage(1) }}>清除筛选</Button>}
          </div>

          <div className="mt-4">
            {!list && loading ? <div className="rounded-lg border bg-card p-4"><Skeleton className="h-28" /></div> : error ? <div role="alert" className="rounded-lg border border-destructive/20 bg-destructive/5 px-4 py-8 text-center text-sm leading-6 text-destructive">加载失败：{error}，请登录后刷新重试。</div> : list && list.sessions.length === 0 ? <div className="rounded-lg border border-dashed bg-card px-4 py-12 text-center"><MessageSquareText className="mx-auto mb-2 size-5 text-muted-foreground" /><p className="text-sm font-medium">{kind || person ? '没有匹配的会话' : '暂无会话记录'}</p><p className="mt-1 text-xs leading-5 text-muted-foreground">{kind || person ? '可调整会话类型或人员工号，或清除筛选后重试。' : '有落盘会话后会显示在这里。'}</p></div> : list ? <Table className="min-w-[840px]">
              <TableHeader><TableRow>
                <TableHead>会话</TableHead><TableHead>人员工号</TableHead><TableHead>群 ID</TableHead><TableHead>最后活动</TableHead><TableHead>记录状态</TableHead><TableHead className="w-20 text-right">操作</TableHead>
              </TableRow></TableHeader>
              <TableBody>
                {list.sessions.map(session => <TableRow key={session.key} className="cursor-pointer focus-visible:bg-muted/60 focus-visible:outline-none" tabIndex={0} aria-label={`查看 ${session.person} 的${session.kind === 'dm' ? '私聊' : '群聊'}详情`} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDetail(session.key) } }} onClick={() => openDetail(session.key)}>
                  <TableCell><div className="flex items-center gap-2"><Badge variant={session.kind === 'dm' ? 'info' : 'default'}>{session.kind === 'dm' ? '私聊' : '群聊'}</Badge>{session.legacy && <span className="text-xs text-muted-foreground">含旧记录</span>}</div></TableCell>
                  <TableCell className="font-mono text-xs font-medium">{session.person}</TableCell>
                  <TableCell className="font-mono text-xs text-muted-foreground">{session.kind === 'group' ? session.groupId : '—'}</TableCell>
                  <TableCell className="text-xs">{fmtMs(session.lastActiveAt)}</TableCell>
                  <TableCell><div className="flex items-center gap-2">{session.hasSession ? <Badge>有会话</Badge> : <Badge variant="outline">无映射</Badge>}<span className="text-xs text-muted-foreground" title={`来源：${session.source}`}>{session.source}</span></div></TableCell>
                  <TableCell className="text-right"><Button variant="ghost" size="icon-sm" title="查看会话详情" onClick={e => { e.stopPropagation(); openDetail(session.key) }}><Eye /></Button></TableCell>
                </TableRow>)}
              </TableBody>
            </Table> : null}
          </div>

          <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
            <span className="text-xs text-muted-foreground">共 {total} 条记录 · 第 {page} / {pages} 页</span>
            <div className="flex gap-2">
              <Button variant="outline" size="sm" disabled={page <= 1 || loading} onClick={() => setPage(p => Math.max(1, p - 1))}><ChevronLeft />上一页</Button>
              <Button variant="outline" size="sm" disabled={page >= pages || loading} onClick={() => setPage(p => Math.min(pages, p + 1))}>下一页<ChevronRight /></Button>
            </div>
          </div>
        </CardContent>
      </Card>
    </section>
    {list && error && <Alert variant="destructive" className="mt-4"><AlertDescription>{error}</AlertDescription></Alert>}
    <SessionDetailSheet sessionKey={detailKey ?? ''} open={detailOpen} onOpenChange={setDetailOpen} />
  </>
}
