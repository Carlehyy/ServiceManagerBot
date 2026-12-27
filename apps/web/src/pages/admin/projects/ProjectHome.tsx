import { differenceInCalendarDays, parseISO } from 'date-fns'
import { lazy, Suspense, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowUpRight,
  ChevronRight,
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
import { DialogContent } from '@/components/dialog-content'
import { Dialog, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { ProjectGrid } from './ProjectGrid'
import { agenda } from './agenda'
import { TaskLine } from './TaskLine'
import { Person } from './MemberPicker'
import { AgendaPanel } from './AgendaPanel'
import { projectDay, summarize, taskRows, type Row, type Editor, type ProjectWorkspace } from './model'
import { labels, portfolio, selection, type Filter, type Action } from './portfolio'
import { completionRate } from './timeline'

const CompletionTrend = lazy(() => import('./Overview').then((m) => ({ default: m.Overview })))
type Props = {
  data: ProjectWorkspace
  selected: string
  edit: (e: Editor) => void
  complete: (row: Row) => void
  pending: boolean
  go: (id: string) => void
}
type Portfolio = ReturnType<typeof portfolio>
type Open = Pick<Props, 'go' | 'edit'>

function select(owned: boolean, filter: Filter) {
  const key = selection(owned, filter)
  window.location.hash = 'overview' + (key ? '/' + key : '')
}

function Metrics({ view }: { view: Portfolio }) {
  const { owned, filter, groups } = view
  const metrics = [
    { key: 'all', Icon: FolderKanban },
    { key: 'active', Icon: CirclePlay },
    { key: 'risk', Icon: AlertTriangle },
    { key: 'follow', Icon: HandHelping },
  ] as const
  return (
    <Card size="sm" className="min-w-0 @min-[36rem]:col-span-2 @min-[54rem]:col-span-1">
      <CardContent className="grid flex-1 grid-cols-2 gap-1 @min-[36rem]:grid-cols-4 @min-[54rem]:grid-cols-2">
        {metrics.map(({ key, Icon }) => {
          const active = filter === key
          return (
            <div
              key={key}
              className={
                'relative flex min-w-0 flex-col justify-center gap-1 rounded-lg px-3 py-1 ' +
                (active ? 'bg-accent text-accent-foreground' : 'hover:bg-muted')
              }
            >
              <div className="flex items-center gap-1.5 text-sm font-medium">
                <Icon aria-hidden className="size-4" />
                {labels[key]}
              </div>
              <div className="flex items-center justify-between gap-1">
                <span className="text-2xl font-semibold tracking-tight tabular-nums">{groups[key].length}</span>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  className="after:absolute after:inset-0 after:cursor-pointer"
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
      <div className="flex max-w-full flex-col gap-1 text-xs text-muted-foreground">
        {task && (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="max-w-full"
            title={project.name}
            aria-label={'查看所属项目 ' + project.name}
            onClick={() => go(project.id)}
          >
            <span className="truncate">{project.name}</span>
            <ChevronRight />
          </Button>
        )}
        {(!task || beyond) && <span className="ps-2">项目目标日 {project.target}</span>}
        {task?.reason && <span className="line-clamp-2 ps-2 wrap-anywhere text-sm text-foreground">{task.reason}</span>}
      </div>
    </div>
  )
}

function ProgressList({
  view,
  mine,
  go,
  ...tasks
}: { view: Portfolio; mine: Row[] } & Pick<Props, 'go' | 'edit' | 'complete' | 'pending'>) {
  const { items, groups, owned, filter } = view
  const noOwnedProjects = owned && !groups.all.length
  const list = useRef<HTMLDivElement>(null)
  function showPageStart() {
    const container = document.getElementById('admin-main')
    if (container && list.current && list.current.getBoundingClientRect().top < container.getBoundingClientRect().top) {
      list.current.scrollIntoView({ block: 'start' })
    }
  }
  const [panel, setPanel] = useState('')
  const follow = items.flatMap((item) => item.actions)
  const current = items.find((item) => item.project.id === panel)
  const actions = current?.issues ?? follow
  const title = panel === 'mine' ? '我的待办' : current ? current.project.name + ' · 项目风险' : '待我跟进'
  return (
    <Frame ref={list} dense spacing="sm" className="min-w-0">
      <FrameHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <FrameTitle>
              {filter === 'all' ? '项目进展' : labels[filter]} · {items.length}
            </FrameTitle>
            {filter === 'all' && items.length > 1 && <span className="text-xs text-muted-foreground">风险优先</span>}
            {!!groups.late.length && (filter === 'all' || filter === 'risk') && (
              <Button type="button" size="xs" variant="outline" onClick={() => select(owned, 'late')}>
                有逾期 · {groups.late.length}
              </Button>
            )}
            {!!items.length && filter !== 'all' && (
              <Button type="button" size="xs" variant="ghost" onClick={() => select(owned, 'all')}>
                清除筛选
              </Button>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" variant="outline" disabled={!follow.length} onClick={() => setPanel('follow')}>
              待我跟进 · {follow.length}
            </Button>
            <Button type="button" size="sm" variant="outline" disabled={!mine.length} onClick={() => setPanel('mine')}>
              我的待办 · {mine.length}
            </Button>
          </div>
        </div>
      </FrameHeader>
      <FramePanel className="@container/projects min-w-0 p-0">
        {items.length ? (
          <ProjectGrid items={items} go={go} edit={tasks.edit} risks={setPanel} onPageChange={showPageStart} />
        ) : (
          <EmptyState
            title={noOwnedProjects ? '你还没有创建项目' : '暂无符合筛选条件的项目'}
            action={
              <Button type="button" variant="outline" onClick={() => select(owned && !noOwnedProjects, 'all')}>
                {noOwnedProjects ? '查看全部项目' : '清除筛选'}
              </Button>
            }
          />
        )}
      </FramePanel>
      <Dialog
        open={panel === 'mine' || panel === 'follow' || !!current}
        onOpenChange={(open) => {
          if (!open) setPanel('')
        }}
      >
        <DialogContent className="flex min-w-0 flex-col overflow-hidden sm:max-w-lg" aria-describedby={undefined}>
          <DialogHeader>
            <DialogTitle className="wrap-anywhere">
              {title} · {panel === 'mine' ? mine.length : actions.length}
            </DialogTitle>
          </DialogHeader>
          <div className="flex min-h-0 flex-col gap-3 overflow-y-auto">
            {panel === 'mine' ? (
              mine.length ? (
                mine.map((row) => <TaskLine key={row.id} row={row} {...tasks} />)
              ) : (
                <p>暂无个人待办</p>
              )
            ) : actions.length ? (
              actions.map((action) => (
                <div className="border-b pb-3 last:border-0" key={action.task?.id ?? action.project.id}>
                  <FollowUp action={action} go={go} edit={tasks.edit} />
                </div>
              ))
            ) : (
              <p>暂无需要跟进的事项</p>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </Frame>
  )
}

export function Home({ data, selected, edit, go, complete, pending }: Props) {
  const today = projectDay()
  const view = useMemo(() => portfolio(data.projects, selected, today), [data.projects, selected, today])
  const { owned, filter, items } = view
  const key = selection(owned, filter)
  const projects = items.map((x) => x.project)
  const week = agenda(projects, today)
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
      <div className="@container">
        <div className="grid min-w-0 gap-3 @min-[36rem]:grid-cols-2 @min-[54rem]:grid-cols-[minmax(0,1.2fr)_repeat(2,minmax(0,1fr))]">
          <Metrics view={view} />
          <Suspense fallback={<Skeleton role="status" aria-label="正在加载完成趋势" className="h-48" />}>
            <CompletionTrend rows={taskRows(projects)} show={() => go('')} />
          </Suspense>
          <AgendaPanel key={key} selection={key} week={week} edit={edit} complete={complete} pending={pending} />
        </div>
      </div>
      <ProgressList key={key} view={view} go={go} edit={edit} mine={week.mine} complete={complete} pending={pending} />
    </>
  )
}
