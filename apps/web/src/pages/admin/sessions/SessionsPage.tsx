import { useCallback, useEffect, useState } from 'react'
import { ChevronLeft, ChevronRight, Eye, MessageSquareText, RefreshCw, Search } from 'lucide-react'
import { toast } from 'sonner'
import { PageHead, SectionHead } from '@/components/layout'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { cn } from '@/lib/utils'
import { SessionsDiagnosticsBar } from './SessionsDiagnostics'
import { SessionDetailSheet } from './SessionDetailSheet'
import {
  fetchSessions,
  fmtMs,
  SessionsApiError,
  type SessionsDiagnostics,
  type SessionsListResult,
} from './sessionsApi'
import {
  kindBadgeVariant,
  kindLabel,
  roleBadgeVariant,
  roleLabel,
  sourceBadgeVariant,
  sourceLabel,
  traceBadge,
} from './sessionsFormat'

const PAGE_SIZE = 20
const KIND_OPTIONS = [
  { value: '', label: '全部会话' },
  { value: 'dm', label: '私聊' },
  { value: 'group', label: '群聊' },
  { value: 'system', label: '系统' },
]
const ROLE_OPTIONS = [
  { value: '', label: '全部角色' },
  { value: 'admin', label: '管理员' },
  { value: 'team', label: '团队成员' },
  { value: 'guest', label: '游客' },
]

/** 会话记录：诊断条 + 分页列表 + 按需详情，所有数据只读。 */
export function SessionsPage() {
  const [kind, setKind] = useState('')
  const [role, setRole] = useState('')
  const [personInput, setPersonInput] = useState('')
  const [person, setPerson] = useState('')
  const [page, setPage] = useState(1)
  const [list, setList] = useState<SessionsListResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [errorDiagnostics, setErrorDiagnostics] = useState<SessionsDiagnostics | null>(null)
  const [detailKey, setDetailKey] = useState<string | null>(null)
  const [detailOpen, setDetailOpen] = useState(false)

  useEffect(() => {
    const timer = setTimeout(() => {
      setPerson(personInput.trim())
      setPage(1)
    }, 300)
    return () => clearTimeout(timer)
  }, [personInput])

  const load = useCallback(() => {
    setLoading(true)
    setError(null)
    fetchSessions({ page, pageSize: PAGE_SIZE, kind, role, person })
      .then((res) => {
        setList(res)
        setErrorDiagnostics(null)
      })
      .catch((e: unknown) => {
        const msg = e instanceof Error ? e.message : String(e)
        setError(msg)
        setErrorDiagnostics(e instanceof SessionsApiError ? e.diagnostics : null)
        toast.error(`加载会话列表失败：${msg}`)
      })
      .finally(() => setLoading(false))
  }, [page, kind, role, person])
  useEffect(() => {
    load()
  }, [load])

  const items = list?.items ?? []
  const total = list?.total ?? 0
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const filtered = Boolean(kind || role || person)
  const openDetail = (key: string, allowed: boolean) => {
    if (!allowed) return
    setDetailKey(key)
    setDetailOpen(true)
  }

  return (
    <>
      <PageHead title="会话记录" />

      <div className="mb-5">
        <SessionsDiagnosticsBar
          diagnostics={list?.diagnostics ?? errorDiagnostics}
          recordsDirLabel={list?.recordsDirLabel}
          note={list?.note}
          error={error}
          loading={loading}
          onRetry={load}
        />
        {error && list ? (
          <p className="mt-2 text-xs text-muted-foreground">下方列表是上次成功加载的结果，可能已过期。</p>
        ) : null}
      </div>

      <section>
        <SectionHead title="会话列表" action={<Badge variant="secondary">只读</Badge>} />
        <Card className="mt-4 border-0 shadow-none">
          <CardContent>
            <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
              <div className="w-full space-y-1.5 sm:w-40">
                <Label htmlFor="session-kind">会话类型</Label>
                <select
                  id="session-kind"
                  className="h-9 w-full rounded-full border border-input bg-card px-3 text-sm"
                  value={kind}
                  onChange={(e) => {
                    setKind(e.target.value)
                    setPage(1)
                  }}
                >
                  {KIND_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="w-full space-y-1.5 sm:w-40">
                <Label htmlFor="session-role">角色</Label>
                <select
                  id="session-role"
                  className="h-9 w-full rounded-full border border-input bg-card px-3 text-sm"
                  value={role}
                  onChange={(e) => {
                    setRole(e.target.value)
                    setPage(1)
                  }}
                >
                  {ROLE_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="w-full space-y-1.5 sm:w-64">
                <Label htmlFor="session-person">人员工号</Label>
                <div className="relative">
                  <Search className="absolute top-2.5 left-3 size-4 text-muted-foreground" />
                  <Input
                    id="session-person"
                    className="bg-card pl-9"
                    placeholder="输入完整工号或前缀"
                    value={personInput}
                    onChange={(e) => setPersonInput(e.target.value)}
                  />
                </div>
              </div>
              <Button variant="outline" onClick={load} disabled={loading}>
                <RefreshCw className={loading ? 'animate-spin' : ''} />
                刷新
              </Button>
              {filtered ? (
                <Button
                  variant="outline"
                  onClick={() => {
                    setKind('')
                    setRole('')
                    setPersonInput('')
                    setPage(1)
                  }}
                >
                  清除筛选
                </Button>
              ) : null}
            </div>

            <div className="mt-4">
              {!list && loading ? (
                <div className="rounded-lg border bg-card p-4">
                  <Skeleton className="h-28" />
                </div>
              ) : list && items.length === 0 ? (
                <div className="rounded-lg border border-dashed bg-card px-4 py-12 text-center">
                  <MessageSquareText className="mx-auto mb-2 size-5 text-muted-foreground" />
                  <p className="text-sm font-medium">{filtered ? '没有匹配的会话' : '暂无会话记录'}</p>
                  <p className="mt-1 text-xs leading-5 text-muted-foreground">
                    {filtered
                      ? '可调整会话类型、角色或人员工号，或清除筛选后重试。'
                      : '有落盘会话后会显示在这里；也可检查上方数据诊断中的记录目录与会话库状态。'}
                  </p>
                </div>
              ) : list ? (
                <Table className="min-w-[1180px]">
                  <TableHeader>
                    <TableRow>
                      <TableHead>会话</TableHead>
                      <TableHead>人员 / 角色</TableHead>
                      <TableHead>回合 / 工具</TableHead>
                      <TableHead className="w-[22rem]">最后问答</TableHead>
                      <TableHead>最后活跃</TableHead>
                      <TableHead>记录状态</TableHead>
                      <TableHead className="w-16 text-right">操作</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {items.map((session) => {
                      const allowed = session.detailAllowed !== false
                      const traceInfo = traceBadge(session.trace)
                      const sourceTitle = [...new Set([...session.sources, session.source].filter(Boolean))]
                        .map(sourceLabel)
                        .join(' / ')
                      return (
                        <TableRow
                          key={session.key}
                          className={cn(
                            'focus-visible:bg-muted/60 focus-visible:outline-none',
                            allowed && 'cursor-pointer',
                          )}
                          tabIndex={0}
                          aria-label={`查看 ${session.person || session.key} 的${kindLabel(session.kind)}详情`}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault()
                              openDetail(session.key, allowed)
                            }
                          }}
                          onClick={() => openDetail(session.key, allowed)}
                        >
                          <TableCell>
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Badge variant={kindBadgeVariant(session.kind)}>{kindLabel(session.kind)}</Badge>
                              {session.source ? (
                                <Badge variant={sourceBadgeVariant(session.source)} title={`来源：${sourceTitle}`}>
                                  {sourceLabel(session.source)}
                                </Badge>
                              ) : null}
                              {session.legacy ? (
                                <span className="text-xs text-muted-foreground">含旧记录</span>
                              ) : null}
                            </div>
                          </TableCell>
                          <TableCell>
                            <div className="space-y-0.5">
                              <div className="font-mono text-xs font-medium">{session.person || '—'}</div>
                              <div className="flex flex-wrap items-center gap-1.5">
                                <Badge variant={roleBadgeVariant(session.role)}>{roleLabel(session.role)}</Badge>
                                {session.kind === 'group' && session.groupId ? (
                                  <span className="font-mono text-[11px] text-muted-foreground">
                                    群 {session.groupId}
                                  </span>
                                ) : null}
                              </div>
                            </div>
                          </TableCell>
                          <TableCell className="text-xs">
                            {session.counts ? (
                              <div className="space-y-0.5">
                                <p>
                                  {session.counts.turns} 回合 · {session.counts.tools} 工具
                                </p>
                                {session.counts.errors > 0 || session.counts.approx ? (
                                  <p className="text-muted-foreground">
                                    {session.counts.errors > 0 ? `${session.counts.errors} 错误` : ''}
                                    {session.counts.errors > 0 && session.counts.approx ? ' · ' : ''}
                                    {session.counts.approx ? '近似' : ''}
                                  </p>
                                ) : null}
                              </div>
                            ) : (
                              <span className="text-muted-foreground">—</span>
                            )}
                          </TableCell>
                          <TableCell className="max-w-[22rem] whitespace-normal">
                            {session.lastQuestion || session.lastAnswer ? (
                              <div className="space-y-0.5 text-xs leading-5">
                                <p className="line-clamp-2 break-words" title={session.lastQuestion}>
                                  <span className="text-muted-foreground">Q：</span>
                                  {session.lastQuestion || '—'}
                                </p>
                                <p className="line-clamp-2 break-words text-muted-foreground" title={session.lastAnswer}>
                                  <span>A：</span>
                                  {session.lastAnswer || '—'}
                                </p>
                              </div>
                            ) : (
                              <span className="text-xs text-muted-foreground">—</span>
                            )}
                          </TableCell>
                          <TableCell className="text-xs">{fmtMs(session.lastActiveAt)}</TableCell>
                          <TableCell>
                            <div className="flex flex-wrap items-center gap-1.5">
                              {session.hasSession ? <Badge>有会话</Badge> : <Badge variant="outline">无映射</Badge>}
                              {traceInfo ? (
                                <Badge variant={traceInfo.variant} title={traceInfo.title}>
                                  {traceInfo.label}
                                </Badge>
                              ) : (
                                <span className="text-xs text-muted-foreground">无轨迹信息</span>
                              )}
                            </div>
                          </TableCell>
                          <TableCell className="text-right">
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              title={allowed ? '查看会话详情' : '该会话不允许查看详情'}
                              disabled={!allowed}
                              onClick={(e) => {
                                e.stopPropagation()
                                openDetail(session.key, allowed)
                              }}
                            >
                              <Eye />
                            </Button>
                          </TableCell>
                        </TableRow>
                      )
                    })}
                  </TableBody>
                </Table>
              ) : null}
            </div>

            <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
              <span className="text-xs text-muted-foreground">
                共 {total} 条记录 · 第 {page} / {pages} 页
              </span>
              <div className="flex gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={page <= 1 || loading}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                >
                  <ChevronLeft />
                  上一页
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={page >= pages || loading}
                  onClick={() => setPage((p) => Math.min(pages, p + 1))}
                >
                  下一页
                  <ChevronRight />
                </Button>
              </div>
            </div>
          </CardContent>
        </Card>
      </section>

      <SessionDetailSheet sessionKey={detailKey ?? ''} open={detailOpen} onOpenChange={setDetailOpen} />
    </>
  )
}
