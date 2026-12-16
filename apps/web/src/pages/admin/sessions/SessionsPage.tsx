import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { RefreshCw, Search, TriangleAlert } from 'lucide-react'
import { EmptyState, PageHead } from '@/components/layout'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameDescription, FrameFooter, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Spinner } from '@/components/spinner'
import { Button } from '@/components/ui/button'
import { Field, FieldLabel } from '@/components/ui/field'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { cn } from '@/lib/utils'
import { PersonAvatar } from './PersonAvatar'
import { SessionDetailView } from './SessionDetailView'
import { scrollParentOf } from './sessionsDom'
import { fetchSessions, fmtMs, type SessionListItem, type SessionsListResult } from './sessionsApi'
import { outcomeBadgeVariant, outcomeLabel } from './sessionsFormat'
import {
  buildSessionQuery,
  createLatestGuard,
  degradedReason,
  effectivePage,
  executionStateOf,
  failureReasonOf,
  fmtActiveTime,
  fmtRelative,
  hasActiveSessionFilters,
  isExecutionFailed,
  parseSessionQuery,
  sessionMetaOf,
  sessionPageCount,
  sessionTitleOf,
  type ExecutionTone,
  type SessionKindFilter,
  type SessionRoleFilter,
} from './sessionsFlow'

const PAGE_SIZE = 20
const KIND_OPTIONS: Array<{ value: SessionKindFilter; label: string }> = [
  { value: '', label: '全部场景' },
  { value: 'dm', label: '私聊' },
  { value: 'group', label: '群聊' },
]
/** 角色筛选沿用后端旧三档；自定义角色在接口侧归入团队成员档。 */
const ROLE_OPTIONS: Array<{ value: SessionRoleFilter; label: string }> = [
  { value: '', label: '全部角色' },
  { value: 'admin', label: '管理员' },
  { value: 'team', label: '团队成员' },
  { value: 'guest', label: '游客' },
]

/** Radix Select 的 item value 不允许为空串：筛选项里的“全部”用 all 作为占位值。 */
const ALL_FILTER = 'all'
const selectValueOf = (value: string) => value || ALL_FILTER
const filterValueOf = <T extends string>(value: string) => (value === ALL_FILTER ? '' : value) as T

const TONE_TEXT: Record<ExecutionTone, string> = {
  fail: 'font-semibold text-destructive-foreground dark:text-destructive',
  success: 'font-semibold text-success-foreground dark:text-success',
  warn: 'font-semibold text-warning-foreground dark:text-warning',
  muted: 'text-muted-foreground',
}

/** 返回列表时要恢复的位置：触发行的「查看」按钮、滚动容器及其滚动位置。 */
interface ReturnTarget {
  sessionKey: string
  trigger: HTMLElement | null
  scroller: HTMLElement | null
  scrollTop: number
}

function SessionIdentity({ session, failed }: { session: SessionListItem; failed: boolean }) {
  const name = sessionTitleOf(session)
  const meta = sessionMetaOf(session)
  return (
    <div className="flex min-w-0 items-center gap-2.5">
      <PersonAvatar name={name} size="lg" />
      <div className="min-w-0">
        <p className={cn('truncate text-sm leading-5', failed ? 'font-semibold text-destructive-foreground dark:text-destructive' : 'font-medium text-foreground')} title={name}>{name}</p>
        <p className="truncate text-xs leading-5 text-muted-foreground" title={meta}>{meta}</p>
      </div>
    </div>
  )
}

/** 最近任务与结果：问题摘要 + 结果徽标；失败时在徽标后给出接口返回的失败原因。 */
function SessionOutcome({ session }: { session: SessionListItem }) {
  const summary = session.lastQuestion || session.lastAnswer
  const failed = isExecutionFailed(session)
  const reason = failed ? failureReasonOf(session) : ''
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <p className={cn('truncate text-sm leading-5', !summary && 'text-muted-foreground')} title={summary || undefined}>{summary || '无问答摘要'}</p>
      <div className="flex min-w-0 items-center gap-2">
        {failed ? <>
          <Badge variant="destructive-light">失败</Badge>
          {reason ? <span className="truncate text-xs text-destructive-foreground dark:text-destructive" title={reason}>{reason}</span> : null}
        </> : session.lastOutcome ? <Badge variant={outcomeBadgeVariant(session.lastOutcome)}>{outcomeLabel(session.lastOutcome)}</Badge> : null}
      </div>
    </div>
  )
}

function SessionTime({ timestamp }: { timestamp: number }) {
  const date = new Date(timestamp)
  if (!timestamp || Number.isNaN(date.getTime())) return <span className="text-xs text-muted-foreground">—</span>
  return (
    <time className="text-xs whitespace-nowrap text-muted-foreground tabular-nums" dateTime={date.toISOString()} title={`${fmtMs(timestamp)}（${fmtRelative(timestamp)}）`}>
      {fmtActiveTime(timestamp)}
    </time>
  )
}

/** 最近执行：只在接口能判定时给出结论（正常 / 当前失败），无法判定显示占位符。 */
function SessionExecution({ session }: { session: SessionListItem }) {
  const state = executionStateOf(session)
  return state ? <span className={cn('text-xs', TONE_TEXT[state.tone])}>{state.text}</span> : <span className="text-xs text-muted-foreground">—</span>
}

type OpenDetail = (session: SessionListItem, trigger?: HTMLElement | null) => void

/** 「查看」按钮：带上会话键标记，返回列表时据此把焦点交还给触发行。 */
function DetailButton({ session, onOpenDetail }: { session: SessionListItem; onOpenDetail: OpenDetail }) {
  if (session.detailAllowed === false) {
    return <span className="text-xs text-muted-foreground">{session.kind === 'group' && !session.person ? '群级历史不可展开' : '不可展开'}</span>
  }
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="min-w-[68px]"
      data-session-detail={session.key}
      aria-label={`查看 ${session.person || session.key} 的会话详情`}
      onClick={(event) => {
        event.stopPropagation()
        onOpenDetail(session, event.currentTarget)
      }}
    >查看</Button>
  )
}

/** 「会话行」（纯展示）：桌面为表格、窄屏为列表；打开详情的动作由列表页传入。 */
export function SessionsRows({ items, onOpenDetail }: { items: SessionListItem[]; onOpenDetail: OpenDetail }) {
  if (items.length === 0) return null
  return <>
    <div className="hidden md:block">
      <Table className="table-fixed min-w-[640px]">
        <TableCaption className="sr-only">会话记录列表</TableCaption>
        <colgroup>
          <col className="w-[27%] xl:w-[28%]" /><col /><col className="w-[112px] xl:w-[13%]" /><col className="w-[128px] xl:w-[19%]" /><col className="w-[96px]" />
        </colgroup>
        <TableHeader><TableRow className="hover:bg-transparent">
          <TableHead className="text-xs text-muted-foreground">会话 / 人员</TableHead>
          <TableHead className="text-xs text-muted-foreground">最近任务与结果</TableHead>
          <TableHead className="text-xs text-muted-foreground">最近活跃</TableHead>
          <TableHead className="text-xs text-muted-foreground">最近执行</TableHead>
          <TableHead className="text-xs text-muted-foreground">操作</TableHead>
        </TableRow></TableHeader>
        <TableBody>{items.map((session) => {
          const failed = isExecutionFailed(session)
          return (
            <TableRow
              key={session.key}
              className={cn(failed && 'bg-accent/60 hover:bg-accent', session.detailAllowed !== false && 'cursor-pointer')}
              onClick={(event) => {
                const trigger = event.currentTarget.querySelector<HTMLElement>('[data-session-detail]')
                onOpenDetail(session, trigger)
              }}
            >
              <TableCell><SessionIdentity session={session} failed={failed} /></TableCell>
              <TableCell><SessionOutcome session={session} /></TableCell>
              <TableCell><SessionTime timestamp={session.lastActiveAt} /></TableCell>
              <TableCell><SessionExecution session={session} /></TableCell>
              <TableCell className="text-right"><DetailButton session={session} onOpenDetail={onOpenDetail} /></TableCell>
            </TableRow>
          )
        })}</TableBody>
      </Table>
    </div>

    <div className="flex flex-col divide-y md:hidden">{items.map((session) => {
      const failed = isExecutionFailed(session)
      return (
        <article key={session.key} className="flex flex-col gap-3 p-4">
          <div className="flex items-start gap-2.5"><div className="min-w-0 flex-1"><SessionIdentity session={session} failed={failed} /></div><SessionTime timestamp={session.lastActiveAt} /></div>
          <SessionOutcome session={session} />
          <div className="flex items-center justify-between gap-3"><SessionExecution session={session} /><DetailButton session={session} onOpenDetail={onOpenDetail} /></div>
        </article>
      )
    })}</div>
  </>
}

/** 会话记录：默认只保留查找与异常排查所需信息，所有数据只读。详情在列表区域内以全页视图打开。 */
export function SessionsPage() {
  const initial = useMemo(() => parseSessionQuery(window.location.search), [])
  const [kind, setKind] = useState<SessionKindFilter>(initial.kind)
  const [role, setRole] = useState<SessionRoleFilter>(initial.role)
  const [personInput, setPersonInput] = useState(initial.person)
  const [person, setPerson] = useState(initial.person)
  const [abnormal, setAbnormal] = useState(initial.abnormal)
  const [page, setPage] = useState(initial.page)
  const [list, setList] = useState<SessionsListResult | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [detailKey, setDetailKey] = useState<string | null>(null)
  const personTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const activeRequest = useRef<AbortController | null>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const returnTarget = useRef<ReturnTarget | null>(null)
  const latest = useMemo(() => createLatestGuard(), [])

  useEffect(() => {
    personTimer.current = setTimeout(() => { setPerson(personInput.trim()); setPage(1) }, 300)
    return () => { if (personTimer.current) clearTimeout(personTimer.current) }
  }, [personInput])

  const load = useCallback(() => {
    const requestId = latest.next()
    activeRequest.current?.abort()
    const controller = new AbortController()
    activeRequest.current = controller
    setLoading(true)
    setError(null)
    let correctingPage = false
    fetchSessions({ page, pageSize: PAGE_SIZE, kind, role, person, abnormal }, controller.signal)
      .then((res) => {
        if (!latest.isLatest(requestId)) return
        const nextPage = effectivePage(page, res.total, PAGE_SIZE)
        if (nextPage !== page) { correctingPage = true; setPage(nextPage); return }
        setList(res)
      })
      .catch((e: unknown) => {
        if (controller.signal.aborted || !latest.isLatest(requestId)) return
        setError(e instanceof Error ? e.message : String(e))
      })
      .finally(() => { if (latest.isLatest(requestId) && !correctingPage) setLoading(false) })
  }, [abnormal, kind, latest, page, person, role])

  useEffect(() => { load() }, [load])
  useEffect(() => () => activeRequest.current?.abort(), [])

  useEffect(() => {
    if (window.location.pathname !== '/sessions') return
    const query = buildSessionQuery({ kind, role, person, abnormal, page })
    if (window.location.search !== query) window.history.replaceState(window.history.state, '', `/sessions${query}`)
  }, [abnormal, kind, page, person, role])

  const items = list?.items ?? []
  const total = list?.total ?? 0
  const pages = sessionPageCount(total, PAGE_SIZE)
  const filterState = { kind, role, person, abnormal }
  const filtered = hasActiveSessionFilters(filterState)
  const degraded = degradedReason(list)

  const clearFilters = () => {
    if (personTimer.current) clearTimeout(personTimer.current)
    setKind('')
    setRole('')
    setPersonInput('')
    setPerson('')
    setAbnormal(false)
    setPage(1)
  }

  const openDetail = (session: SessionListItem, trigger?: HTMLElement | null) => {
    if (session.detailAllowed === false) return
    const element = trigger ?? document.activeElement as HTMLElement | null
    const scroller = scrollParentOf(element)
    returnTarget.current = { sessionKey: session.key, trigger: element && element !== document.body ? element : null, scroller, scrollTop: scroller?.scrollTop ?? 0 }
    setDetailKey(session.key)
  }

  const closeDetail = useCallback(() => setDetailKey(null), [])

  useEffect(() => {
    if (detailKey !== null) return
    const target = returnTarget.current
    if (!target) return
    returnTarget.current = null
    if (target.scroller) target.scroller.scrollTop = target.scrollTop
    let trigger = target.trigger?.isConnected && target.trigger.getClientRects().length > 0 ? target.trigger : null
    if (!trigger) {
      const candidates = listRef.current?.querySelectorAll<HTMLElement>('[data-session-detail]') ?? []
      trigger = Array.from(candidates).find((candidate) => candidate.dataset.sessionDetail === target.sessionKey && candidate.getClientRects().length > 0) ?? null
    }
    const focusTarget = trigger ?? document.getElementById('session-person')
    focusTarget?.focus({ preventScroll: true })
  }, [detailKey])

  return <>
    <div ref={listRef} hidden={detailKey !== null} className="flex min-w-0 flex-col gap-4">
      <PageHead title="会话记录" desc="检索每一次问答、执行结果与异常原因" right={<Button type="button" variant="outline" onClick={load} disabled={loading}>
        {loading ? <Spinner data-icon="inline-start" /> : <RefreshCw data-icon="inline-start" />}{loading ? '刷新中' : '刷新记录'}
      </Button>} />

      {error && list ? <Alert variant="destructive">
        <TriangleAlert /><AlertTitle>刷新失败，当前显示上次成功结果</AlertTitle><AlertDescription>{error}</AlertDescription>
        <AlertAction><Button type="button" size="sm" variant="outline" onClick={load}>重试</Button></AlertAction>
      </Alert> : null}

      {degraded && items.length > 0 && !error ? <Alert variant="warning">
        <TriangleAlert /><AlertTitle>当前结果可能不完整</AlertTitle><AlertDescription>{degraded}</AlertDescription>
        <AlertAction><Button type="button" size="sm" variant="outline" onClick={load}>重试</Button></AlertAction>
      </Alert> : null}

      <Frame spacing="sm" className="min-w-0">
        <FrameHeader className="gap-3">
          <div className="flex min-w-0 flex-col gap-3 xl:flex-row xl:items-start xl:justify-between">
            <div className="flex min-w-0 flex-col gap-0.5"><FrameTitle>会话列表</FrameTitle><FrameDescription>按人员、场景与执行状态筛选</FrameDescription></div>
            <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center xl:justify-end">
              <div className="w-full sm:w-56">
                <Label htmlFor="session-person" className="sr-only">人员工号</Label>
                <InputGroup><InputGroupAddon><Search aria-hidden /></InputGroupAddon><InputGroupInput id="session-person" placeholder="输入工号或工号片段" value={personInput} onChange={(event) => setPersonInput(event.target.value)} /></InputGroup>
              </div>
              <div className="w-full sm:w-36">
                <Label htmlFor="session-kind" className="sr-only">场景</Label>
                <Select value={selectValueOf(kind)} onValueChange={(value) => { setKind(filterValueOf<SessionKindFilter>(value)); setPage(1) }}>
                  <SelectTrigger id="session-kind" size="sm" className="w-full"><SelectValue /></SelectTrigger>
                  <SelectContent position="popper" className="w-(--radix-select-trigger-width)"><SelectGroup>{KIND_OPTIONS.map((option) => <SelectItem key={option.value || ALL_FILTER} value={selectValueOf(option.value)}>{option.label}</SelectItem>)}</SelectGroup></SelectContent>
                </Select>
              </div>
              <div className="w-full sm:w-36">
                <Label htmlFor="session-role" className="sr-only">角色</Label>
                <Select value={selectValueOf(role)} onValueChange={(value) => { setRole(filterValueOf<SessionRoleFilter>(value)); setPage(1) }}>
                  <SelectTrigger id="session-role" size="sm" title="按当前角色归类筛选；自定义角色归入团队成员档" className="w-full"><SelectValue /></SelectTrigger>
                  <SelectContent position="popper" className="w-(--radix-select-trigger-width)"><SelectGroup>{ROLE_OPTIONS.map((option) => <SelectItem key={option.value || ALL_FILTER} value={selectValueOf(option.value)}>{option.label}</SelectItem>)}</SelectGroup></SelectContent>
                </Select>
              </div>
              <Field orientation="horizontal" className="w-auto gap-2">
                <Switch id="session-abnormal" size="sm" checked={abnormal} onCheckedChange={(checked) => { setAbnormal(checked); setPage(1) }} />
                <FieldLabel htmlFor="session-abnormal" className="font-normal text-foreground">仅看执行失败</FieldLabel>
              </Field>
              <Button type="button" variant="ghost" size="sm" className="self-start sm:self-center" disabled={!filtered} onClick={clearFilters}>清除筛选</Button>
              {list ? <span className="text-xs text-muted-foreground">共 {total} 场会话</span> : null}
            </div>
          </div>
        </FrameHeader>

        <FramePanel className="p-0" aria-busy={loading}>
          {!list && loading ? <div role="status" className="flex flex-col gap-2 p-4" aria-label="正在加载会话记录">
            {Array.from({ length: 6 }, (_, index) => <Skeleton key={index} className="h-12 w-full" />)}
          </div> : null}

          {!list && error && !loading ? <div className="p-4"><Alert variant="destructive">
            <TriangleAlert /><AlertTitle>会话记录加载失败</AlertTitle><AlertDescription className="break-words">{error}</AlertDescription>
            <AlertAction><Button type="button" size="sm" variant="outline" onClick={load}>重试</Button></AlertAction>
          </Alert></div> : null}

          {list && items.length === 0 && degraded ? <div className="p-4"><Alert variant="warning">
            <TriangleAlert /><AlertTitle>暂时无法确认是否有会话</AlertTitle><AlertDescription>{degraded}</AlertDescription>
            <AlertAction><Button type="button" size="sm" variant="outline" onClick={load}>重试</Button></AlertAction>
          </Alert></div> : null}

          {list && items.length === 0 && !degraded ? <EmptyState
            title={filtered ? '没有符合当前条件的会话' : '还没有会话记录'}
            desc={filtered ? '可调整筛选条件，或清除筛选后查看全部会话。' : undefined}
            action={filtered ? <Button type="button" variant="outline" onClick={clearFilters}>清除筛选</Button> : undefined}
          /> : null}

          <SessionsRows items={items} onOpenDetail={openDetail} />
        </FramePanel>

        {list && total > 0 ? <FrameFooter><nav aria-label="会话分页" className="flex flex-wrap items-center justify-between gap-3">
          <span className="text-xs text-muted-foreground">{degraded ? '当前结果可能不完整' : '当前结果完整'} · 每页 {list.pageSize || PAGE_SIZE} 条</span>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" size="sm" disabled={page <= 1 || loading} onClick={() => setPage((value) => Math.max(1, value - 1))}>上一页</Button>
            <Button type="button" variant="outline" size="sm" disabled={page >= pages || loading} onClick={() => setPage((value) => Math.min(pages, value + 1))}>下一页</Button>
            <Badge variant="outline" radius="full" className="tabular-nums" aria-current="page">
              <span className="sr-only">第 {page} 页，共 {pages} 页</span><span aria-hidden="true">{page} <span className="text-muted-foreground">/</span> {pages}</span>
            </Badge>
          </div>
        </nav></FrameFooter> : null}
      </Frame>
    </div>

    {detailKey ? <SessionDetailView sessionKey={detailKey} onBack={closeDetail} /> : null}
  </>
}
