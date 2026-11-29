import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { PageHead } from '@/components/layout'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { ChevronLeft, ChevronRight, Eye, RefreshCw } from 'lucide-react'
import { fetchSessions, fmtMs, type SessionsListResp } from './sessionsApi'
import { SessionDetailSheet } from './SessionDetailSheet'

const PAGE_SIZE = 20

const KIND_OPTIONS = [
  { value: '', label: '全部' },
  { value: 'dm', label: '私聊' },
  { value: 'group', label: '群' },
]

/** 固定展示（不折叠）的数据局限性说明 + recordsDir 标签。 */
function LimitationsAlert({ recordsDir }: { recordsDir?: string }) {
  return <Alert>
    <AlertDescription className="space-y-1 text-xs">
      <div>① 工具审计日志通常只记录工具名与是否允许，data 可能为空（详情中如实显示「（无参数记录）」）；本页不含、也不假装有 DSH 级完整轨迹。</div>
      <div>② 完整 Pi 会话轨迹只存在于进程内存（SessionManager.inMemory），不在磁盘；进程重启后不可还原，此处展示的只是落盘记录（会话映射 / 消息问答 jsonl / 工具审计）。</div>
      <div className="flex flex-wrap items-center gap-1">
        <span>③ 数据目录：</span>
        <Badge variant="outline" className="font-mono">{recordsDir || '—（尚未加载）'}</Badge>
        <span>开发隔离副本（data/smbot-dev/records）是本地开发/测试数据；现网目录（records）是线上运行数据，两者按当前进程配置读取、不混用。</span>
      </div>
    </AlertDescription>
  </Alert>
}

/**
 * 会话记录页（05）：分页会话列表 + 按需详情（消息时间线 + 工具执行过程开关）。
 * 数据全部来自落盘（smbot_sessions.db、chat/questions jsonl、tool-audit.jsonl），只读。
 */
export function SessionsPage() {
  const [kind, setKind] = useState('')
  const [personInput, setPersonInput] = useState('')
  const [person, setPerson] = useState('') // 输入防抖后的工号筛选
  const [page, setPage] = useState(1)
  const [list, setList] = useState<SessionsListResp | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [detailKey, setDetailKey] = useState<string | null>(null)
  const [detailOpen, setDetailOpen] = useState(false)

  // 工号筛选防抖 300ms；筛选（类型/工号）变更时回到第 1 页
  useEffect(() => {
    const t = setTimeout(() => {
      setPerson(personInput.trim())
      setPage(1)
    }, 300)
    return () => clearTimeout(t)
  }, [personInput])

  const load = useCallback(() => {
    setLoading(true)
    setError(null)
    fetchSessions({ page, pageSize: PAGE_SIZE, kind, person })
      .then(d => setList(d))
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
  const changeKind = (k: string) => { setKind(k); setPage(1) }
  const openDetail = (key: string) => { setDetailKey(key); setDetailOpen(true) }

  return <>
    <PageHead title="会话记录" desc="按落盘数据分页查看私聊/群会话与消息详情；数据来自会话映射库、聊天/问答记录与工具审计日志，只读、不改运行时。" />

    <LimitationsAlert recordsDir={list?.recordsDir} />

    <Card>
      <CardContent className="space-y-4 py-4">
        <div className="flex flex-wrap items-end gap-4">
          <div className="w-36 space-y-1">
            <Label>类型</Label>
            <select
              className="h-9 w-full rounded-md border bg-background px-3 text-sm"
              value={kind}
              onChange={e => changeKind(e.target.value)}
            >
              {KIND_OPTIONS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </div>
          <div className="w-56 space-y-1">
            <Label>人员工号（模糊）</Label>
            <Input placeholder="如 h00914276 或其前缀" value={personInput} onChange={e => setPersonInput(e.target.value)} />
          </div>
          <Button variant="outline" size="sm" onClick={load} disabled={loading}>
            <RefreshCw className="size-4" />刷新
          </Button>
        </div>

        {list?.note && <p className="text-xs text-muted-foreground">{list.note}</p>}

        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>场所</TableHead>
              <TableHead>群ID</TableHead>
              <TableHead>人员工号</TableHead>
              <TableHead>最后活动时间</TableHead>
              <TableHead>状态</TableHead>
              <TableHead className="w-24">操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {!list && loading && (
              <TableRow><TableCell colSpan={6}><Skeleton className="h-6" /></TableCell></TableRow>
            )}
            {list && error && (
              <TableRow><TableCell colSpan={6} className="text-sm text-destructive">
                加载失败：{error}（接口须登录；请登录后点击「刷新」重试）
              </TableCell></TableRow>
            )}
            {list && !error && list.sessions.length === 0 && (
              <TableRow><TableCell colSpan={6} className="text-sm text-muted-foreground">暂无会话记录</TableCell></TableRow>
            )}
            {list && !error && list.sessions.map(s => (
              <TableRow key={s.key} className="cursor-pointer" onClick={() => openDetail(s.key)}>
                <TableCell className="whitespace-nowrap">
                  {s.kind === 'dm' ? '私聊' : '群'}
                  {s.legacy && <Badge variant="outline" className="ml-2">含旧键</Badge>}
                </TableCell>
                <TableCell className="font-mono text-xs">{s.kind === 'group' ? s.groupId : '—'}</TableCell>
                <TableCell className="font-mono">{s.person}</TableCell>
                <TableCell className="text-xs">{fmtMs(s.lastActiveAt)}</TableCell>
                <TableCell>
                  {s.hasSession ? <Badge>有会话</Badge> : <Badge variant="outline">无映射</Badge>}
                  <span className="ml-2 text-xs text-muted-foreground" title={`来源：${s.source}`}>{s.source}</span>
                </TableCell>
                <TableCell>
                  <Button variant="outline" size="sm" onClick={e => { e.stopPropagation(); openDetail(s.key) }}>
                    <Eye className="size-4" />详情
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-muted-foreground">共 {total} 条 · 第 {page} / {pages} 页</span>
          <div className="flex gap-2">
            <Button variant="outline" size="sm" disabled={page <= 1 || loading} onClick={() => setPage(p => Math.max(1, p - 1))}>
              <ChevronLeft className="size-4" />上一页
            </Button>
            <Button variant="outline" size="sm" disabled={page >= pages || loading} onClick={() => setPage(p => Math.min(pages, p + 1))}>
              下一页<ChevronRight className="size-4" />
            </Button>
          </div>
        </div>
      </CardContent>
    </Card>

    <SessionDetailSheet sessionKey={detailKey ?? ''} open={detailOpen} onOpenChange={setDetailOpen} />
  </>
}
