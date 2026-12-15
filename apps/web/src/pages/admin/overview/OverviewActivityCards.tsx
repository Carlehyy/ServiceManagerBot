import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowRight, CircleAlert, CircleCheck, History, Inbox, MessagesSquare, TriangleAlert } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import { Card, CardAction, CardHeader, CardTitle } from '@/components/ui/card'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { Item, ItemContent, ItemDescription, ItemGroup, ItemMedia, ItemTitle } from '@/components/ui/item'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableCaption, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { botApi } from '@/lib/botApi'
import { cn } from '@/lib/utils'
import { fetchSessions } from '../sessions/sessionsApi'
import { degradedReason } from '../sessions/sessionsFlow'
import {
  ACTIVITY_LIMIT, UNKNOWN_TIME_TEXT, formatActivityTime, toActionRows, toSessionRows,
  type RecentAction, type RecentSession, type SessionBadge,
} from './overview-activity'
import { activityReducer, initialActivityState, type ActivityState } from './overview-activity-state'
import { overviewErrorText } from './overview-api'

/**
 * 活动卡片的数据加载：挂载时加载一次，refreshToken 变化（页面「刷新状态」）时重新加载。
 * 与总览请求相同，用序号丢弃过期响应；失败不清空上次结果。
 */
function useActivity<T>(request: () => Promise<{ items: T[]; note?: string }>, refreshToken: number) {
  const [state, setState] = useState<ActivityState<T>>(initialActivityState)
  const seq = useRef(0)

  const load = useCallback(async () => {
    const current = ++seq.current
    setState((prev) => activityReducer(prev, { type: 'start', seq: current }))
    try {
      const result = await request()
      setState((prev) => activityReducer(prev, { type: 'success', seq: current, items: result.items, note: result.note }))
    } catch (error) {
      setState((prev) => activityReducer(prev, { type: 'failure', seq: current, error: overviewErrorText(error) }))
    }
  }, [request])

  useEffect(() => {
    void load()
    return () => { seq.current += 1 }
  }, [load, refreshToken])

  return { state, reload: load }
}

/** 卡片右上角的文字链接：站内路由，保留键盘焦点环。 */
function CardLink({ href, children }: { href: string; children: ReactNode }) {
  return <a
    href={href}
    className="inline-flex min-h-6 items-center gap-1 rounded-sm text-xs font-medium text-primary transition-colors hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
  >
    {children}<ArrowRight className="size-3.5" aria-hidden />
  </a>
}

/** 活动时间列：有效时间输出 <time>，并用 title 提供完整时间；无效时间显示占位符。 */
function ActivityTime({ value }: { value: unknown }) {
  const time = formatActivityTime(value)
  if (!time.iso) return <span className="text-xs leading-5 text-muted-foreground">{UNKNOWN_TIME_TEXT}</span>
  return <time dateTime={time.iso} title={time.full} className="whitespace-nowrap text-xs leading-5 text-muted-foreground">{time.text}</time>
}

/**
 * 卡片内空态 / 失败态：与共享 EmptyState 的信息结构一致，但不带外框，
 * 避免在有边框的活动卡片里再套一层边框。
 */
function ActivityEmpty({ icon, title, desc, action }: { icon?: ReactNode; title: string; desc?: string; action?: ReactNode }) {
  return <Empty className="min-h-40 gap-0 px-6 py-8 md:px-6 md:py-8">
    <EmptyHeader className="max-w-md gap-0">
      <EmptyMedia variant="icon" className="mb-3 size-9 rounded-full bg-secondary text-muted-foreground" aria-hidden>
        {icon ?? <Inbox className="size-4" />}
      </EmptyMedia>
      <EmptyTitle className="text-sm font-bold">{title}</EmptyTitle>
      {desc && <EmptyDescription className="mt-1 text-xs leading-5">{desc}</EmptyDescription>}
    </EmptyHeader>
    {action && <EmptyContent className="mt-4 gap-0">{action}</EmptyContent>}
  </Empty>
}

interface ActivityBodyProps {
  state: ActivityState<unknown>
  onRetry: () => void
  loadingLabel: string
  errorTitle: string
  emptyTitle: string
  emptyDesc?: string
  emptyAction?: ReactNode
  emptyIcon?: ReactNode
  children: ReactNode
}

/** 活动卡片正文：加载中 / 接口失败 / 空态 / 列表四种状态互斥，刷新失败时保留上次结果并提示。 */
function ActivityBody({ state, onRetry, loadingLabel, errorTitle, emptyTitle, emptyDesc, emptyAction, emptyIcon, children }: ActivityBodyProps) {
  const hasItems = state.items.length > 0
  const showSkeleton = !hasItems && (state.phase === 'idle' || state.phase === 'loading')
  return <>
    {hasItems && state.phase === 'error' && <p role="status" className="flex flex-wrap items-center gap-2 px-(--card-spacing) text-xs text-destructive">
      <TriangleAlert className="size-3.5" aria-hidden />刷新失败，当前显示上次结果
      <Button type="button" variant="outline" size="xs" onClick={onRetry}>重试</Button>
    </p>}
    {hasItems && state.note && <p className="px-(--card-spacing) text-xs text-warning">{state.note}</p>}
    {showSkeleton && <div role="status" aria-label={loadingLabel} className="flex flex-col gap-3 px-(--card-spacing)">
      {Array.from({ length: ACTIVITY_LIMIT }, (_, index) => <div key={index} aria-hidden className="flex items-center gap-3">
        <Skeleton className="size-7 shrink-0 rounded-full" />
        <Skeleton className="h-4 flex-1" />
        <Skeleton className="h-4 w-12 shrink-0" />
      </div>)}
    </div>}
    {!hasItems && state.phase === 'error' && <ActivityEmpty
      icon={<TriangleAlert className="size-4" />}
      title={errorTitle}
      desc={state.error}
      action={<Button type="button" variant="outline" size="sm" onClick={onRetry}>重新加载</Button>}
    />}
    {!hasItems && state.phase === 'ready' && <ActivityEmpty
      icon={emptyIcon}
      title={emptyTitle}
      desc={emptyDesc}
      action={emptyAction}
    />}
    {hasItems && children}
  </>
}

function ActivityCard({ title, titleId, action, children }: {
  title: string
  titleId: string
  action: ReactNode
  children: ReactNode
}) {
  return <section aria-labelledby={titleId} className="flex min-w-0 flex-col">
    <Card className="min-w-0 flex-1 gap-4">
      <CardHeader className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <CardTitle asChild className="text-[17px] leading-6"><h2 id={titleId}>{title}</h2></CardTitle>
        <CardAction className="self-center">{action}</CardAction>
      </CardHeader>
      {children}
    </Card>
  </section>
}

/* --------------------------------- 最近会话 --------------------------------- */

/** 头像色调（仅装饰）：与状态无关，按工号稳定取色。 */
const AVATAR_TONES = [
  'bg-success/10 text-success',
  'bg-cold/10 text-cold',
  'bg-warning-surface text-warning',
  'bg-accent text-primary',
]

function SessionIdentity({ row }: { row: RecentSession }) {
  // 限宽：群标识很长时在列内截断，不挤占「最近任务与结果」列。
  return <div className="flex min-w-0 max-w-56 items-center gap-2.5" title={`${row.person} · ${row.scene}`}>
    <Avatar aria-hidden className={cn('size-7 text-xs font-semibold', AVATAR_TONES[row.avatar])}>
      <AvatarFallback className="bg-transparent text-xs font-semibold">{row.person.slice(0, 1).toUpperCase()}</AvatarFallback>
    </Avatar>
    <p className="truncate text-[13px] leading-5">
      {row.person}
      <span className="text-muted-foreground"> · {row.scene}</span>
    </p>
  </div>
}

function SessionSummary({ row }: { row: RecentSession }) {
  return <div className="min-w-0">
    <p className={cn('truncate text-[13px] leading-5', !row.summary && 'text-muted-foreground')} title={row.summary || undefined}>
      {row.summary || '无问答摘要'}
    </p>
    {row.failure && <p className="truncate text-xs leading-4 text-destructive" title={row.failure}>{row.failure}</p>}
  </div>
}

function SessionBadgeView({ badge }: { badge: SessionBadge | null }) {
  if (!badge) return <span className="text-xs text-muted-foreground">—</span>
  return <Badge variant={badge.variant} className="max-w-40">{badge.label}</Badge>
}

/** 最近会话：复用会话记录页的列表接口取最近几场；只读，详情仍在会话记录页查看。 */
export function RecentSessionsCard({ refreshToken }: { refreshToken: number }) {
  const request = useCallback(() => fetchSessions({ page: 1, pageSize: ACTIVITY_LIMIT }).then((result) => ({
    items: toSessionRows(result),
    note: degradedReason(result) ?? '',
  })), [])
  const { state, reload } = useActivity(request, refreshToken)
  const rows = state.items
  const uncertain = state.phase === 'ready' && rows.length === 0 && Boolean(state.note)

  return <ActivityCard
    title="最近会话"
    titleId="overview-recent-sessions-title"
    action={<CardLink href="/sessions">查看全部</CardLink>}
  >
    <ActivityBody
      state={state}
      onRetry={() => void reload()}
      loadingLabel="正在加载最近会话"
      errorTitle="会话记录加载失败"
      emptyTitle={uncertain ? '暂时无法确认是否有会话' : '还没有会话记录'}
      emptyDesc={uncertain ? state.note : '同事与数字员工的对话开始后，会在这里显示最近的会话。'}
      emptyAction={uncertain ? <Button type="button" variant="outline" size="sm" onClick={() => void reload()}>重试</Button> : undefined}
      emptyIcon={<MessagesSquare className="size-4" />}
    >
      {/* 宽屏用表格（列内截断，容器可横向滚动）；窄屏降级为列表。 */}
      <div className="hidden md:block">
        <Table>
          <TableCaption className="sr-only">最近 {rows.length} 场会话</TableCaption>
          <TableHeader><TableRow>
            <TableHead>会话 / 人员</TableHead>
            <TableHead>最近任务与结果</TableHead>
            <TableHead>状态</TableHead>
            <TableHead className="text-right">时间</TableHead>
          </TableRow></TableHeader>
          <TableBody className="[&_tr]:border-0 [&_td]:py-3">
            {rows.map((row) => <TableRow key={row.key} className="hover:bg-transparent">
              <TableCell><SessionIdentity row={row} /></TableCell>
              <TableCell className="w-full max-w-0"><SessionSummary row={row} /></TableCell>
              <TableCell><SessionBadgeView badge={row.badge} /></TableCell>
              <TableCell className="text-right"><ActivityTime value={row.activeAt} /></TableCell>
            </TableRow>)}
          </TableBody>
        </Table>
      </div>
      <ul className="divide-y divide-border md:hidden">
        {rows.map((row) => <li key={row.key} className="py-3">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0"><SessionIdentity row={row} /></div>
            <ActivityTime value={row.activeAt} />
          </div>
          <div className="mt-1.5 flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1"><SessionSummary row={row} /></div>
            <SessionBadgeView badge={row.badge} />
          </div>
        </li>)}
      </ul>
    </ActivityBody>
  </ActivityCard>
}

/* --------------------------------- 最近操作 --------------------------------- */

/** 操作结果图标色调：成功绿、被拒绝或失败红。 */
const ACTION_TONES = {
  ok: { tile: 'bg-success/10 text-success', icon: <CircleCheck className="size-4" /> },
  error: { tile: 'bg-destructive/10 text-destructive', icon: <CircleAlert className="size-4" /> },
}

/** 审计接口的读取条数：略多于展示条数，避免最新几条被同类记录挤出。 */
const AUDIT_ACTIVITY_LINES = 50

/**
 * 最近操作：复用交办动作审计接口（GET /api/admin/audit，与角色配置页审计卡同 shape 同请求层）
 * 取最近几条，只展示动作、操作人、对象、结果与时间；完整审计在角色配置页查看。
 */
export function RecentActionsCard({ refreshToken }: { refreshToken: number }) {
  const request = useCallback(() => botApi<{ records: unknown }>('GET', `/audit?lines=${AUDIT_ACTIVITY_LINES}`).then((result) => ({
    items: toActionRows(result),
  })), [])
  const { state, reload } = useActivity(request, refreshToken)
  const rows: RecentAction[] = state.items

  return <ActivityCard
    title="最近操作"
    titleId="overview-recent-actions-title"
    action={<CardLink href="/roles">交办动作审计</CardLink>}
  >
    <ActivityBody
      state={state}
      onRetry={() => void reload()}
      loadingLabel="正在加载最近操作"
      errorTitle="最近操作加载失败"
      emptyTitle="还没有操作记录"
      emptyDesc="派发消息、保存策略、签发令牌等后台操作会记入审计，并在这里显示最近几条。"
      emptyIcon={<History className="size-4" />}
    >
      <ItemGroup className="gap-0 divide-y divide-border px-(--card-spacing)">
        {rows.map((row) => {
          const tone = row.allowed ? ACTION_TONES.ok : ACTION_TONES.error
          return <Item key={row.key} size="sm" title={`${row.operator} → ${row.target}`} className="gap-3 px-0 py-2.5">
            <ItemMedia aria-hidden className={cn('size-7 rounded-full', tone.tile)}>{tone.icon}</ItemMedia>
            <ItemContent className="gap-0">
              <ItemTitle className="truncate text-[13px] leading-5">{row.action}</ItemTitle>
              <ItemDescription className="line-clamp-none truncate text-xs leading-[18px]">{row.operator} → {row.target}</ItemDescription>
            </ItemContent>
            <ActivityTime value={row.at} />
          </Item>
        })}
      </ItemGroup>
    </ActivityBody>
  </ActivityCard>
}
