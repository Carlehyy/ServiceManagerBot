import { differenceInCalendarDays, parseISO } from 'date-fns'
import { lazy, Suspense, useState } from 'react'
import {
  AlertTriangle,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CirclePlay,
  Diamond,
  FolderKanban,
  HandHelping,
  Plus,
} from 'lucide-react'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Progress } from '@/components/ui/progress'
import { Skeleton } from '@/components/ui/skeleton'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { EmptyState } from '@/components/layout'
import { agenda } from './agenda'
import { Person } from './MemberPicker'
import { AgendaPanel } from './AgendaPanel'
import { editable, phaseNames, projectDay, summarize, taskRows, type Row, type Editor, type ProjectWorkspace } from './model'
import { labels, portfolio, selection, type Filter, type Action } from './portfolio'
import { completionRate } from './timeline'

const Analytics = lazy(() => import('./Overview').then((m) => ({ default: m.Overview })))
type Props = {
  data: ProjectWorkspace
  selected: string
  edit: (e: Editor) => void
  complete: (row: Row) => void
  pending: boolean
  go: (id: string) => void
}
type Portfolio = ReturnType<typeof portfolio>
type Item = Portfolio['items'][number]
type Open = Pick<Props, 'go' | 'edit'>

function select(owned: boolean, filter: Filter) {
  const key = selection(owned, filter)
  window.location.hash = 'overview' + (key ? '/' + key : '')
}

function Metrics({ view }: { view: Portfolio }) {
  const { owned, filter, groups } = view
  const closed = groups.all.filter((x) => x.project.phase === 'closed').length

  const count = groups.follow.reduce((n, x) => n + x.actions.length, 0)
  const metrics = [
    { key: 'all', Icon: FolderKanban, detail: '已结项 ' + closed },
    { key: 'active', Icon: CirclePlay, detail: '暂无风险 ' + groups.active.filter((x) => !x.issues.length).length },
    { key: 'risk', Icon: AlertTriangle, detail: groups.late.length ? '其中 ' + groups.late.length + ' 个有逾期' : '暂无逾期' },
    { key: 'follow', Icon: HandHelping, detail: count ? '待跟进 ' + count + ' 件' : '暂无待跟进事项' },
  ] as const
  return (
    <Card>
      <CardContent className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {metrics.map(({ key, Icon, detail }) => {
          const active = filter === key
          return (
            <div
              key={key}
              className="relative flex min-w-0 items-center justify-between gap-2 sm:flex-col sm:items-start xl:border-e xl:pe-4 xl:last:border-0"
            >
              <div className="flex items-center gap-2 text-sm font-medium">
                <Icon aria-hidden className="size-4 text-muted-foreground" />
                {labels[key]}
              </div>
              <div className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-2 sm:w-full sm:justify-start">
                <span className="text-xl font-semibold tracking-tight tabular-nums sm:text-2xl">{groups[key].length}</span>
                {key === 'risk' && groups.late.length ? (
                  <Badge variant="destructive-light">{detail}</Badge>
                ) : (
                  <span className="text-xs text-muted-foreground tabular-nums">{detail}</span>
                )}
                <Button
                  type="button"
                  size="icon-xs"
                  variant={active ? 'secondary' : 'ghost'}
                  className="sm:ms-auto after:absolute after:inset-0 after:cursor-pointer"
                  aria-pressed={active}
                  aria-label={labels[key] + '，' + groups[key].length + ' 个项目'}
                  onClick={() => select(owned, active ? 'all' : key)}
                >
                  <ArrowUpRight />
                </Button>
              </div>
            </div>
          )
        })}
      </CardContent>
    </Card>
  )
}

export function Completion({ name, stats }: { name: string; stats: ReturnType<typeof summarize> }) {
  const percent = completionRate(stats)
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs tabular-nums">
        <span>{percent === null ? '暂无任务' : '已完成 ' + stats.completed + '/' + stats.total}</span>
        {percent !== null && <span className="font-medium">{percent}%</span>}
      </div>
      {percent !== null && (
        <Progress
          value={percent}
          aria-label={name + ' 任务完成率'}
          aria-valuenow={percent}
          aria-valuetext={'已完成 ' + stats.completed + '/' + stats.total}
        />
      )}
    </div>
  )
}

function ProjectLine({ item, go, edit }: { item: Item } & Open) {
  const { project: p, stats, pastTarget, issues } = item
  const milestone = editable(p) && p.tasks.find((t) => t.id === stats.nextMilestone)
  const next = issues.find((i) => i.task)?.task ?? milestone
  const beyond = issues.some((i) => i.beyond)
  return (
    <div className="grid min-w-0 items-center gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(10rem,0.62fr)] sm:gap-5">
      <div className="flex min-w-0 flex-col items-start gap-1">
        <div className="flex max-w-full flex-wrap items-center gap-1">
          <Button type="button" variant="ghost" size="sm" className="max-w-full" title={p.name} onClick={() => go(p.id)}>
            <span className="truncate">{p.name}</span>
            <ChevronRight />
          </Button>
          {pastTarget && <Badge variant="destructive-light">已过目标日</Badge>}
          {!!issues.length && !!stats.overdue && <Badge variant="destructive-light">{stats.overdue} 项逾期</Badge>}
          {!!issues.length && !!stats.blocked && <Badge variant="warning-light">{stats.blocked} 项受阻</Badge>}
          {beyond && !pastTarget && <Badge variant="warning-light">排期超出目标日</Badge>}
          {editable(p) && stats.ready && <Badge variant="success-light">待结项</Badge>}
        </div>
        <div className="flex max-w-full flex-wrap items-center gap-x-2 gap-y-1 ps-2 text-xs text-muted-foreground">
          <span>{phaseNames[p.phase ?? 'planning']}</span>
          <Person member={p.owner} />
          {p.target && <span>目标日 {p.target}</span>}
          {milestone && next && next.id !== milestone.id ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="max-w-full"
              title={milestone.title + ' · ' + milestone.due}
              onClick={() => edit({ type: 'detail', task: { ...milestone, project: p } })}
            >
              里程碑 {stats.achieved}/{stats.milestones}
              <ChevronRight />
            </Button>
          ) : (
            !!stats.milestones && (
              <span>
                里程碑 {stats.achieved}/{stats.milestones}
              </span>
            )
          )}
        </div>
        {next && (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="max-w-full"
            onClick={() => edit({ type: 'detail', task: { ...next, project: p } })}
          >
            {next.milestone ? <Diamond aria-label="里程碑" /> : <AlertTriangle aria-label="风险任务" />}
            <span className="truncate">{next.title}</span>
            {next.due}
          </Button>
        )}
      </div>
      <Completion name={p.name} stats={stats} />
    </div>
  )
}

function FollowUp({ action, go, edit }: { action: Action } & Open) {
  const { task, project, overdue, beyond } = action
  const delay = task && overdue ? differenceInCalendarDays(parseISO(projectDay()), parseISO(task.due)) : 0
  return (
    <div className="flex min-w-0 flex-col items-start gap-1">
      <div className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
        {overdue && <Badge variant="destructive-light">{task ? '逾期 ' + delay + ' 天' : '已过目标日'}</Badge>}
        {task?.blockedAt && <Badge variant="warning-light">受阻</Badge>}
        {beyond && <Badge variant="warning-light">排期超出目标日</Badge>}
        <Person member={task?.assignee ?? project.owner} />
        {task?.due && <span>{task.due} 截止</span>}
      </div>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="max-w-full"
        onClick={() => (task ? edit({ type: 'detail', task }) : go(project.id))}
      >
        {task?.milestone && <Diamond aria-label="里程碑" />}
        <span className="truncate">{task?.title || project.name}</span>
        <ChevronRight />
      </Button>
      <div className="flex max-w-full flex-col gap-1 ps-2 text-xs text-muted-foreground">
        {task && <span className="truncate">{project.name}</span>}
        {(!task || beyond) && <span>项目目标日 {project.target}</span>}
        {task?.reason && <span className="line-clamp-2 wrap-anywhere text-sm text-foreground">{task.reason}</span>}
      </div>
    </div>
  )
}

function More({ total, limit, open, change }: { total: number; limit: number; open: boolean; change: (value: boolean) => void }) {
  return (
    total > limit && (
      <Button type="button" variant="ghost" size="sm" aria-expanded={open} onClick={() => change(!open)}>
        {open ? (
          <>
            收起
            <ChevronUp />
          </>
        ) : (
          <>
            查看全部（{total}）<ChevronDown />
          </>
        )}
      </Button>
    )
  )
}

function Priorities({ view, children, ...open }: { view: Portfolio; children: React.ReactNode } & Open) {
  const [all, setAll] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const { items, groups, owned, filter } = view
  const actions = items.flatMap((x) => x.actions)
  return (
    <div className="grid min-w-0 items-start gap-4 lg:grid-cols-[minmax(0,1.8fr)_minmax(18rem,1fr)]">
      <Frame dense spacing="sm" className="min-w-0">
        <FrameHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
          <FrameTitle>
            {filter === 'all' ? '项目进展' : labels[filter]} · {items.length}
          </FrameTitle>
          <div className="flex flex-wrap gap-1">
            {!!groups.late.length && (filter === 'all' || filter === 'risk') && (
              <Button type="button" size="xs" variant="outline" onClick={() => select(owned, 'late')}>
                有逾期 · {groups.late.length}
              </Button>
            )}
            {filter !== 'all' && (
              <Button type="button" size="xs" variant="ghost" onClick={() => select(owned, 'all')}>
                清除筛选
              </Button>
            )}
          </div>
        </FrameHeader>
        <FramePanel className="flex min-w-0 flex-col gap-2">
          <div className="flex min-w-0 flex-col divide-y">
            {items.slice(0, all ? undefined : 5).map((item) => (
              <div className="min-w-0 py-3 first:pt-0 last:pb-0" key={item.project.id}>
                <ProjectLine item={item} {...open} />
              </div>
            ))}
          </div>
          <More total={items.length} limit={5} open={all} change={setAll} />
        </FramePanel>
      </Frame>
      <div className="contents lg:flex lg:min-w-0 lg:flex-col lg:gap-4">
        <Frame spacing="sm" dense className="order-first min-w-0">
          <FrameHeader>
            <FrameTitle>待我跟进 · {actions.length} 件</FrameTitle>
          </FrameHeader>
          <FramePanel className="flex min-w-0 flex-col gap-2">
            {actions.length ? (
              <>
                <div className="flex min-w-0 flex-col divide-y">
                  {actions.slice(0, expanded ? undefined : 3).map((action) => (
                    <div key={action.task?.id ?? action.project.id} className="min-w-0 py-3 first:pt-0 last:pb-0">
                      <FollowUp action={action} {...open} />
                    </div>
                  ))}
                </div>
                <More total={actions.length} limit={3} open={expanded} change={setExpanded} />
              </>
            ) : (
              <p className="text-sm text-muted-foreground">当前项目中没有需要你介入的事项</p>
            )}
          </FramePanel>
        </Frame>
        {children}
      </div>
    </div>
  )
}

export function Home({ data, selected, edit, go, complete, pending }: Props) {
  const today = projectDay()
  const view = portfolio(data.projects, selected, today)
  const { owned, filter, items, groups } = view
  const key = selection(owned, filter)
  const [analytics, setAnalytics] = useState(false)
  const projects = items.map((x) => x.project)
  const rows = taskRows(projects)
  const week = agenda(projects, today)
  const compact = items.length >= 4
  const plan = (
    <AgendaPanel
      compact={compact}
      key={today + key}
      selection={key}
      week={week}
      edit={edit}
      complete={complete}
      pending={pending}
    />
  )
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Tabs value={owned ? 'owned' : 'all'} onValueChange={(v) => select(v === 'owned', 'all')}>
          <TabsList aria-label="项目范围">
            <TabsTrigger value="all">全部项目</TabsTrigger>
            <TabsTrigger value="owned">我创建的</TabsTrigger>
          </TabsList>
        </Tabs>
        <Button type="button" size="sm" onClick={() => edit({ type: 'project' })}>
          <Plus />
          新建项目
        </Button>
      </div>
      {!!groups.all.length && <Metrics view={view} />}
      {!items.length ? (
        <EmptyState
          title={!groups.all.length ? '你还没有创建项目' : '当前范围内没有「' + labels[filter] + '」项目'}
          action={
            <Button type="button" variant="outline" onClick={() => select(groups.all.length ? owned : false, 'all')}>
              {groups.all.length ? '清除筛选' : '查看全部项目'}
            </Button>
          }
        />
      ) : (
        <>
          <Priorities key={key} view={view} go={go} edit={edit}>
            {compact && plan}
          </Priorities>
          {!compact && plan}
          {!!rows.length && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="self-start"
              aria-expanded={analytics}
              onClick={() => setAnalytics(!analytics)}
            >
              {analytics ? '收起统计' : '查看统计'}
            </Button>
          )}
          {analytics && !!rows.length && (
            <Suspense fallback={<Skeleton className="h-48" />}>
              <Analytics rows={rows} show={() => go('')} />
            </Suspense>
          )}
        </>
      )}
    </>
  )
}
