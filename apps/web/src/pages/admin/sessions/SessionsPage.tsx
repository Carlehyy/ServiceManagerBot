import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { RefreshCw, Search, TriangleAlert } from 'lucide-react'
import { EmptyState, PageHead } from '@/components/layout'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Field, FieldLabel } from '@/components/ui/field'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/ui/spinner'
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

/** 筛选区控件的胶囊外观：与既有设计一致（无描边、浅底、聚焦环）。 */
const FILTER_PILL = 'h-9 w-full rounded-full border-0 bg-secondary pl-4 pr-9 text-[13px] font-semibold text-foreground focus-visible:ring-2 focus-visible:ring-ring/25'
const FILTER_GROUP = 'h-9 rounded-full border-0 bg-secondary has-[>[data-slot=input-group-control]:focus-visible]:ring-2 has-[>[data-slot=input-group-control]:focus-visible]:ring-ring/25'

/**
 * 表格行底色画在单元格的伪元素上：左右内缩 10px、上下内缩 8px 并带圆角，对齐设计稿的行高亮。
 * 因此单元格自身不留左右内边距（保证底色连续），间距交给内层元素。
 */
const ROW_SURFACE = cn(
  '[&>td]:relative [&>td]:isolate',
  "[&>td::before]:content-[''] [&>td::before]:pointer-events-none [&>td::before]:absolute [&>td::before]:inset-x-0 [&>td::before]:inset-y-2 [&>td::before]:-z-10",
  '[&>td:first-child::before]:left-2.5 [&>td:first-child::before]:rounded-l-xl',
  '[&>td:last-child::before]:right-2.5 [&>td:last-child::before]:rounded-r-xl',
)
const ROW_NORMAL = cn(ROW_SURFACE, '[&:hover>td::before]:bg-muted')
const ROW_FAILED = cn(ROW_SURFACE, '[&>td::before]:bg-accent/60 [&:hover>td::before]:bg-accent')
const CELL = 'px-0 py-2'
const CELL_INNER = 'flex min-h-16 min-w-0 items-center px-3'

const TONE_TEXT: Record<ExecutionTone, string> = {
  fail: 'font-semibold text-destructive',
  success: 'font-semibold text-success',
  warn: 'font-semibold text-warning',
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
  return <div className="flex min-w-0 items-center gap-2.5">
    <PersonAvatar name={name} className="size-9" />
    <div className="min-w-0">
      <p className={cn('truncate text-sm leading-5', failed ? 'font-semibold text-destructive' : 'font-medium text-foreground')} title={name}>{name}</p>
      <p className="truncate text-xs leading-5 text-muted-foreground" title={meta}>{meta}</p>
    </div>
  </div>
}

/** 最近任务与结果：问题摘要 + 结果徽标；失败时在徽标后给出接口返回的失败原因。 */
function SessionOutcome({ session }: { session: SessionListItem }) {
  const summary = session.lastQuestion || session.lastAnswer
  const failed = isExecutionFailed(session)
  const reason = failed ? failureReasonOf(session) : ''
  return <div className="min-w-0">
    <p className={cn('truncate text-sm leading-5', !summary && 'text-muted-foreground')} title={summary || undefined}>
      {summary || '无问答摘要'}
    </p>
    <div className="mt-1 flex min-w-0 items-center gap-2">
      {failed ? <>
        <Badge variant="destructive">失败</Badge>
        {reason ? <span className="truncate text-xs text-destructive" title={reason}>{reason}</span> : null}
      </> : session.lastOutcome ? <Badge variant={outcomeBadgeVariant(session.lastOutcome)}>{outcomeLabel(session.lastOutcome)}</Badge> : null}
    </div>
  </div>
}

function SessionTime({ timestamp }: { timestamp: number }) {
  const date = new Date(timestamp)
  if (!timestamp || Number.isNaN(date.getTime())) return <span className="text-xs text-muted-foreground">—</span>
  return <time
    className="text-xs whitespace-nowrap text-muted-foreground tabular-nums"
    dateTime={date.toISOString()}
    title={`${fmtMs(timestamp)}（${fmtRelative(timestamp)}）`}
  >
    {fmtActiveTime(timestamp)}
  </time>
}

/** 最近执行：只在接口能判定时给出结论（正常 / 当前失败），无法判定显示占位符。 */
function SessionExecution({ session }: { session: SessionListItem }) {
  const state = executionStateOf(session)
  return state
    ? <span className={cn('text-xs', TONE_TEXT[state.tone])}>{state.text}</span>
    : <span className="text-xs text-muted-foreground">—</span>
}

type OpenDetail = (session: SessionListItem, trigger?: HTMLElement | null) => void

/** 「查看」按钮：带上会话键标记，返回列表时据此把焦点交还给触发行。 */
function DetailButton({ session, onOpenDetail }: { session: SessionListItem; onOpenDetail: OpenDetail }) {
  if (session.detailAllowed === false) {
    return <span className="text-xs text-muted-foreground">
      {session.kind === 'group' && !session.person ? '群级历史不可展开' : '不可展开'}
    </span>
  }
  return <Button
    variant="outline"
    size="sm"
    className="min-w-[68px] rounded-[10px] font-medium"
    data-session-detail={session.key}
    aria-label={`查看 ${session.person || session.key} 的会话详情`}
    onClick={(event) => {
      event.stopPropagation()
      onOpenDetail(session, event.currentTarget)
    }}
  >
    查看
  </Button>
}

/** 会话行（纯展示）：桌面为表格、窄屏为卡片；打开详情的动作由列表页传入，便于静态渲染测试。 */
export function SessionsRows({ items, onOpenDetail }: { items: SessionListItem[]; onOpenDetail: OpenDetail }) {
  if (items.length === 0) return null
  return <>
    <div className="hidden px-2.5 pb-2 md:block">
      <Table className="table-fixed min-w-[640px]">
        <TableCaption className="sr-only">会话记录列表</TableCaption>
        <colgroup>
          <col className="w-[27%] xl:w-[28%]" />
          <col />
          <col className="w-[112px] xl:w-[13%]" />
          <col className="w-[128px] xl:w-[19%]" />
          {/* 操作列固定宽度：保证「查看」按钮与两侧留白在任何桌面宽度下都放得下。 */}
          <col className="w-[96px]" />
        </colgroup>
        <TableHeader><TableRow className="h-13 hover:bg-transparent">
          <TableHead>会话 / 人员</TableHead>
          <TableHead>最近任务与结果</TableHead>
          <TableHead>最近活跃</TableHead>
          <TableHead>最近执行</TableHead>
          <TableHead>操作</TableHead>
        </TableRow></TableHeader>
        <TableBody>{items.map((session) => {
          const failed = isExecutionFailed(session)
          return <TableRow
            key={session.key}
            className={cn('h-20 border-b-0 hover:bg-transparent', failed ? ROW_FAILED : ROW_NORMAL, session.detailAllowed !== false && 'cursor-pointer')}
            onClick={(event) => {
              const trigger = event.currentTarget.querySelector<HTMLElement>('[data-session-detail]')
              onOpenDetail(session, trigger)
            }}
          >
            <TableCell className={CELL}><div className={CELL_INNER}><SessionIdentity session={session} failed={failed} /></div></TableCell>
            <TableCell className={CELL}><div className={CELL_INNER}><SessionOutcome session={session} /></div></TableCell>
            <TableCell className={CELL}><div className={CELL_INNER}><SessionTime timestamp={session.lastActiveAt} /></div></TableCell>
            <TableCell className={CELL}><div className={CELL_INNER}><SessionExecution session={session} /></div></TableCell>
            <TableCell className={CELL}><div className={cn(CELL_INNER, 'justify-end')}><DetailButton session={session} onOpenDetail={onOpenDetail} /></div></TableCell>
          </TableRow>
        })}</TableBody>
      </Table>
    </div>

    <div className="flex flex-col gap-2 p-4 md:hidden">{items.map((session) => {
      const failed = isExecutionFailed(session)
      return <article key={session.key} className={cn('rounded-xl border border-border/80 p-4', failed && 'border-destructive/20 bg-accent/60')}>
        <div className="flex items-start gap-2.5">
          <div className="min-w-0 flex-1"><SessionIdentity session={session} failed={failed} /></div>
          <SessionTime timestamp={session.lastActiveAt} />
        </div>
        <div className="mt-3"><SessionOutcome session={session} /></div>
        <div className="mt-3 flex min-h-8 items-center justify-between gap-3">
          <SessionExecution session={session} />
          <DetailButton session={session} onOpenDetail={onOpenDetail} />
        </div>
      </article>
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
  // 详情是列表区域内的全页视图：只记下要打开的会话键，列表本身保持挂载（仅隐藏），返回时状态与滚动位置原样恢复。
  const [detailKey, setDetailKey] = useState<string | null>(null)
  const personTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const activeRequest = useRef<AbortController | null>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const returnTarget = useRef<ReturnTarget | null>(null)
  const latest = useMemo(() => createLatestGuard(), [])

  useEffect(() => {
    personTimer.current = setTimeout(() => {
      setPerson(personInput.trim())
      setPage(1)
    }, 300)
    return () => {
      if (personTimer.current) clearTimeout(personTimer.current)
    }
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
        if (nextPage !== page) {
          correctingPage = true
          setPage(nextPage)
          return
        }
        setList(res)
      })
      .catch((e: unknown) => {
        if (controller.signal.aborted || !latest.isLatest(requestId)) return
        setError(e instanceof Error ? e.message : String(e))
      })
      .finally(() => {
        if (latest.isLatest(requestId) && !correctingPage) setLoading(false)
      })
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
    // 记住触发行与滚动位置：返回时列表原样恢复，并把焦点交还给这一行的「查看」。
    returnTarget.current = {
      sessionKey: session.key,
      trigger: element && element !== document.body ? element : null,
      scroller,
      scrollTop: scroller?.scrollTop ?? 0,
    }
    setDetailKey(session.key)
  }

  const closeDetail = useCallback(() => setDetailKey(null), [])

  // 返回列表：先还原滚动位置，再把焦点交还给触发行里的「查看」按钮。
  useEffect(() => {
    if (detailKey !== null) return
    const target = returnTarget.current
    if (!target) return
    returnTarget.current = null
    if (target.scroller) target.scroller.scrollTop = target.scrollTop
    // 触发元素通常仍在（列表在详情打开期间保持挂载）；若它已不可见，退回同一会话当前可见的「查看」按钮。
    let trigger = target.trigger?.isConnected && target.trigger.getClientRects().length > 0 ? target.trigger : null
    if (!trigger) {
      const candidates = listRef.current?.querySelectorAll<HTMLElement>('[data-session-detail]') ?? []
      trigger = Array.from(candidates).find((candidate) =>
        candidate.dataset.sessionDetail === target.sessionKey && candidate.getClientRects().length > 0) ?? null
    }
    // 兜底：该行已不在列表中时，焦点落到列表顶部的人员工号输入框。
    const focusTarget = trigger ?? document.getElementById('session-person')
    focusTarget?.focus({ preventScroll: true })
  }, [detailKey])

  return <>
    <div ref={listRef} hidden={detailKey !== null} className="min-w-0">
      <PageHead title="会话记录" desc="检索每一次问答、执行结果与异常原因" right={<Button variant="outline" onClick={load} disabled={loading}>
        {loading ? <Spinner data-icon="inline-start" /> : <RefreshCw data-icon="inline-start" />}{loading ? '刷新中' : '刷新记录'}
      </Button>} />

      {error && list ? <Alert variant="destructive" className="mb-4">
        <TriangleAlert />
        <AlertTitle>刷新失败，当前显示上次成功结果</AlertTitle>
        <AlertDescription>{error}</AlertDescription>
        <AlertAction><Button size="sm" variant="outline" onClick={load}>重试</Button></AlertAction>
      </Alert> : null}

      {degraded && items.length > 0 && !error ? <Alert variant="warning" className="mb-4">
        <TriangleAlert />
        <AlertTitle>当前结果可能不完整</AlertTitle>
        <AlertDescription>{degraded}</AlertDescription>
        <AlertAction><Button size="sm" variant="outline" onClick={load}>重试</Button></AlertAction>
      </Alert> : null}

      {/* 筛选区：人员工号 / 场景 / 角色 / 仅看执行失败 / 清除筛选 */}
      <Card>
        {/* 窄屏竖排；中等宽度折成两行（搜索 + 场景 / 开关 + 清除 + 计数）；1280 起为设计稿的单行。 */}
        <CardContent className="flex flex-col gap-3 py-0 sm:flex-row sm:flex-wrap sm:items-center xl:flex-nowrap">
          <div className="w-full sm:w-[calc(100%-176px)] xl:w-[253px]">
            <Label htmlFor="session-person" className="sr-only">人员工号</Label>
            <InputGroup className={FILTER_GROUP}>
              <InputGroupAddon className="pl-3.5 pr-0"><Search aria-hidden /></InputGroupAddon>
              <InputGroupInput
                id="session-person"
                className="h-full pl-2.5 pr-4"
                placeholder="输入工号或工号片段"
                value={personInput}
                onChange={(event) => setPersonInput(event.target.value)}
              />
            </InputGroup>
          </div>
          <div className="w-full sm:w-40">
            <Label htmlFor="session-kind" className="sr-only">场景</Label>
            <Select value={selectValueOf(kind)} onValueChange={(value) => { setKind(filterValueOf<SessionKindFilter>(value)); setPage(1) }}>
              <SelectTrigger id="session-kind" className={FILTER_PILL}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent position="popper" className="w-(--radix-select-trigger-width)">
                <SelectGroup>
                  {KIND_OPTIONS.map((option) => <SelectItem key={option.value || ALL_FILTER} value={selectValueOf(option.value)}>{option.label}</SelectItem>)}
                </SelectGroup>
              </SelectContent>
            </Select>
          </div>
          <div className="w-full sm:w-40">
            <Label htmlFor="session-role" className="sr-only">角色</Label>
            <Select value={selectValueOf(role)} onValueChange={(value) => { setRole(filterValueOf<SessionRoleFilter>(value)); setPage(1) }}>
              <SelectTrigger id="session-role" title="按当前角色归类筛选；自定义角色归入团队成员档" className={FILTER_PILL}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent position="popper" className="w-(--radix-select-trigger-width)">
                <SelectGroup>
                  {ROLE_OPTIONS.map((option) => <SelectItem key={option.value || ALL_FILTER} value={selectValueOf(option.value)}>{option.label}</SelectItem>)}
                </SelectGroup>
              </SelectContent>
            </Select>
          </div>
          <Field orientation="horizontal" className="w-auto gap-2.5 xl:ml-24">
            <Switch
              id="session-abnormal"
              checked={abnormal}
              onCheckedChange={(checked) => {
                setAbnormal(checked)
                setPage(1)
              }}
            />
            <FieldLabel htmlFor="session-abnormal" className="text-[13px] font-normal leading-5 text-foreground">仅看执行失败</FieldLabel>
          </Field>
          {/* 设计稿常驻该入口；没有生效的筛选时置灰，避免出现无效操作。 */}
          <Button
            variant="link"
            size="sm"
            className="h-9 self-start px-2 text-[13px] font-semibold hover:no-underline sm:self-center"
            disabled={!filtered}
            onClick={clearFilters}
          >
            清除筛选
          </Button>
          {list ? <span className="text-xs text-muted-foreground sm:ml-auto">共 {total} 场会话</span> : null}
        </CardContent>
      </Card>

      <Card className="mt-4 gap-0 py-0">
        <div className="p-4 md:p-0" aria-busy={loading}>
          {!list && loading ? <div className="flex flex-col gap-2 rounded-lg border bg-card p-4 md:m-4" aria-label="正在加载会话记录">
            {Array.from({ length: 6 }, (_, index) => <Skeleton key={index} className="h-12 w-full" />)}
          </div> : null}

          {!list && error && !loading ? <div className="md:p-4"><EmptyState
            title="会话记录加载失败"
            desc={error}
            action={<Button variant="outline" onClick={load}>重新加载</Button>}
          /></div> : null}

          {list && items.length === 0 && degraded ? <div className="md:p-4"><EmptyState
            title="暂时无法确认是否有会话"
            desc={degraded}
            action={<Button variant="outline" onClick={load}>重试</Button>}
          /></div> : null}

          {list && items.length === 0 && !degraded ? <div className="md:p-4"><EmptyState
            title={filtered ? '没有符合当前条件的会话' : '还没有会话记录'}
            desc={filtered ? '可调整筛选条件，或清除筛选后查看全部会话。' : undefined}
            action={filtered ? <Button variant="outline" onClick={clearFilters}>清除筛选</Button> : undefined}
          /></div> : null}

          <SessionsRows items={items} onOpenDetail={openDetail} />
        </div>
      </Card>

      {list && total > 0 ? <Card className="mt-4 gap-0 py-2">
        <CardContent className="py-0">
          <nav aria-label="会话分页" className="flex flex-wrap items-center justify-between gap-3">
            <span className="text-xs text-muted-foreground">
              {degraded ? '当前结果可能不完整' : '当前结果完整'} · 每页 {list.pageSize || PAGE_SIZE} 条
            </span>
            <div className="flex flex-wrap items-center gap-3">
              <Button variant="outline" className="h-9 rounded-[10px] px-5 text-[13px]" disabled={page <= 1 || loading} onClick={() => setPage((value) => Math.max(1, value - 1))}>
                上一页
              </Button>
              <Button variant="outline" className="h-9 rounded-[10px] px-5 text-[13px]" disabled={page >= pages || loading} onClick={() => setPage((value) => Math.min(pages, value + 1))}>
                下一页
              </Button>
              <Badge variant="outline" className="h-9 rounded-full border-transparent bg-accent px-4 text-[13px] font-semibold tabular-nums text-primary" aria-current="page">
                <span className="sr-only">第 {page} 页，共 {pages} 页</span>
                <span aria-hidden="true">{page} <span className="font-normal text-primary/60">/</span> {pages}</span>
              </Badge>
            </div>
          </nav>
        </CardContent>
      </Card> : null}
    </div>

    {detailKey ? <SessionDetailView sessionKey={detailKey} onBack={closeDetail} /> : null}
  </>
}
