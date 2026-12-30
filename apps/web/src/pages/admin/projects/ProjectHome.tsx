import { lazy, Suspense, useMemo, useRef } from 'react'
import { CalendarDays, Check, Flag, FolderKanban, TriangleAlert } from 'lucide-react'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { EmptyState } from '@/components/layout'
import { ProjectGrid } from './ProjectGrid'
import { agenda } from './agenda'
import { projectDay, type Row, type Editor, type ProjectWorkspace } from './model'
import { overviewFilter, overviewLabels, overviewTasks, type OverviewFilter } from './overviewTasks'

const TaskTrend = lazy(() => import('./Overview').then((m) => ({ default: m.Overview })))
const metrics = [
  { key: 'today', Icon: CalendarDays },
  { key: 'late', Icon: TriangleAlert },
  { key: 'all', Icon: FolderKanban },
  { key: 'milestones', Icon: Flag },
] as const

function select(filter: OverviewFilter) {
  window.location.hash = filter === 'all' ? 'overview' : 'overview/' + filter
}

const rankVariants = ['warning-light', 'info-light', 'success-light'] as const

function Deliveries({ rows, edit }: { rows: Row[]; edit: (editor: Editor) => void }) {
  return (
    <Card size="sm" className="min-w-0">
      <CardHeader><CardTitle>近期交付任务</CardTitle></CardHeader>
      <CardContent className="no-scrollbar! min-w-0 flex-1 overflow-y-auto focus-visible:-outline-offset-2 focus-visible:outline-ring"
        role="region" aria-label="近期交付清单" tabIndex={rows.length ? 0 : undefined}>
        {rows.length ? (
          <ul className="divide-y">
            {rows.map((task, index) => (
              <li key={task.id} className="flex min-w-0 items-center gap-2 py-px">
                {index < rankVariants.length && <Badge variant={rankVariants[index]} className="shrink-0">Top{index + 1}</Badge>}
                <div className="flex min-w-0 flex-1 flex-col items-start">
                  <Button type="button" size="xs" variant="ghost" className="max-w-full" title={task.title}
                    onClick={() => edit({ type: 'detail', task })}>
                    <span className="truncate">{task.title}</span>
                    {task.milestone && <Badge variant="info-light">里程碑</Badge>}
                  </Button>
                  <span className="max-w-full truncate ps-2 text-xs leading-none text-muted-foreground">{task.project.name}</span>
                </div>
                <time dateTime={task.due} className="shrink-0 text-xs text-muted-foreground tabular-nums">{task.due}</time>
              </li>
            ))}
          </ul>
        ) : <p className="grid min-h-full place-items-center text-center text-sm text-muted-foreground">未来 7 天暂无待交付任务</p>}
      </CardContent>
    </Card>
  )
}

export function Home({ data, selected, edit, go }: {
  data: ProjectWorkspace
  selected: string
  edit: (editor: Editor) => void
  go: (id: string) => void
}) {
  const today = projectDay()
  const filter = overviewFilter(selected)
  const { groups, tasks, completedMilestones } = useMemo(() => overviewTasks(data.projects, today), [data.projects, today])
  const deliveries = useMemo(() => agenda(data.projects, today).days.flatMap((day) => day.rows), [data.projects, today])
  const list = useRef<HTMLDivElement>(null)
  const items = groups[filter]
  return (
    <>
      <div className="@container">
        <div className="grid min-w-0 grid-rows-[auto_repeat(2,11rem)] gap-3 @min-[36rem]:grid-cols-2 @min-[36rem]:grid-rows-[auto_11rem] @min-[54rem]:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_minmax(0,1fr)] @min-[54rem]:grid-rows-[11rem]">
          <Card size="sm" className="min-w-0 @min-[36rem]:col-span-2 @min-[54rem]:col-span-1">
            <CardContent className="grid flex-1 auto-rows-fr grid-cols-2 gap-1 @min-[36rem]:grid-cols-4 @min-[54rem]:grid-cols-2">
              {metrics.map(({ key, Icon }) => {
                const active = filter === key
                const total = key === 'all' ? data.projects.length : groups[key].length
                return (
                  <Button key={key} type="button" variant="ghost"
                    className="h-auto min-h-16 min-w-0 cursor-pointer flex-col items-stretch gap-0.5 whitespace-normal aria-pressed:bg-accent aria-pressed:text-accent-foreground"
                    aria-pressed={active} onClick={() => select(active ? 'all' : key)}>
                    <span className="flex items-center gap-1.5 leading-4"><Icon aria-hidden />{overviewLabels[key]}</span>
                    <span className="flex items-center gap-1 text-xs tabular-nums">
                      <span className="text-xl font-semibold leading-none tracking-tight">{total}</span>
                      <span className="me-auto text-muted-foreground">{key === 'all' ? '个项目' : key === 'milestones' ? '项总计' : '项任务'}</span>
                      {active && <Check aria-hidden />}
                    </span>
                    {key === 'milestones' && (
                      <span className="text-start text-xs leading-tight text-muted-foreground tabular-nums">
                        已完成 {completedMilestones} · 剩余 {total - completedMilestones}
                      </span>
                    )}
                  </Button>
                )
              })}
            </CardContent>
          </Card>
          <Suspense fallback={<Skeleton role="status" aria-label="正在加载任务总体进度" />}>
            <TaskTrend rows={tasks} today={today} />
          </Suspense>
          <Deliveries rows={deliveries} edit={edit} />
        </div>
      </div>
      <Frame ref={list} dense spacing="sm" className="min-w-0">
        <FrameHeader>
          <div className="flex flex-wrap items-center gap-2">
            <FrameTitle>任务进展 · {items.length}</FrameTitle>
            {filter !== 'all' && <span className="text-xs text-muted-foreground">{overviewLabels[filter]}</span>}
          </div>
        </FrameHeader>
        <FramePanel className="min-w-0 p-0">
          {items.length ? (
            <ProjectGrid key={filter} items={items} go={go} edit={edit} onPageChange={() => {
              const container = document.getElementById('admin-main')
              if (container && list.current && list.current.getBoundingClientRect().top < container.getBoundingClientRect().top)
                list.current.scrollIntoView({ block: 'start' })
            }} />
          ) : (
            <EmptyState title={filter === 'all' ? '暂无任务' : '暂无符合筛选条件的任务'}
              action={filter !== 'all' && <Button type="button" variant="outline" onClick={() => select('all')}>清除筛选</Button>} />
          )}
        </FramePanel>
      </Frame>
    </>
  )
}
