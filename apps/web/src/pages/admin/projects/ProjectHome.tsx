import { lazy, Suspense, useId, useMemo, useRef, useState } from 'react'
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

const deliveryPreviewSize = 4

function Deliveries({ rows, edit }: { rows: Row[]; edit: (editor: Editor) => void }) {
  const [expanded, setExpanded] = useState(false)
  const id = useId()
  return (
    <Card size="sm" className="min-w-0">
      <CardHeader><CardTitle>近期交付任务</CardTitle></CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-1">
        {rows.length ? (
          <ul id={id} className="divide-y">
            {(expanded ? rows : rows.slice(0, deliveryPreviewSize)).map((task) => (
              <li key={task.id} className="flex min-w-0 items-center justify-between gap-2 py-1.5">
                <div className="flex min-w-0 flex-col items-start">
                  <Button type="button" size="sm" variant="ghost" className="max-w-full" title={task.title}
                    onClick={() => edit({ type: 'detail', task })}>
                    <span className="truncate">{task.title}</span>
                    {task.milestone && <Badge variant="info-light">里程碑</Badge>}
                  </Button>
                  <span className="max-w-full truncate ps-2 text-xs text-muted-foreground">{task.project.name}</span>
                </div>
                <time dateTime={task.due} className="shrink-0 text-xs text-muted-foreground tabular-nums">{task.due}</time>
              </li>
            ))}
          </ul>
        ) : <p className="py-8 text-center text-sm text-muted-foreground">未来 7 天暂无待交付任务</p>}
        {rows.length > deliveryPreviewSize && (
          <Button type="button" variant="ghost" size="sm" className="self-start" aria-controls={id} aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}>
            {expanded ? '收起交付任务' : '查看全部 ' + rows.length + ' 项'}
          </Button>
        )}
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
        <div className="grid min-w-0 items-start gap-3 @min-[36rem]:grid-cols-2 @min-[54rem]:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_minmax(0,1fr)]">
          <Card size="sm" className="min-w-0 @min-[36rem]:col-span-2 @min-[54rem]:col-span-1">
            <CardContent className="grid grid-cols-2 gap-1 @min-[36rem]:grid-cols-4 @min-[54rem]:grid-cols-2">
              {metrics.map(({ key, Icon }) => {
                const active = filter === key
                const total = key === 'all' ? data.projects.length : groups[key].length
                return (
                  <Button key={key} type="button" variant="ghost"
                    className="h-auto min-h-16 min-w-0 cursor-pointer flex-col items-stretch gap-1 whitespace-normal aria-pressed:bg-accent aria-pressed:text-accent-foreground"
                    aria-pressed={active} onClick={() => select(active ? 'all' : key)}>
                    <span className="flex items-center gap-1.5"><Icon aria-hidden />{overviewLabels[key]}</span>
                    <span className="flex items-center gap-1 text-xs tabular-nums">
                      <span className="text-2xl font-semibold tracking-tight">{total}</span>
                      <span className="me-auto text-muted-foreground">{key === 'all' ? '个项目' : key === 'milestones' ? '项总计' : '项任务'}</span>
                      {active && <Check aria-hidden />}
                    </span>
                    {key === 'milestones' && (
                      <span className="text-start text-xs text-muted-foreground tabular-nums">
                        已完成 {completedMilestones} · 剩余 {total - completedMilestones}
                      </span>
                    )}
                  </Button>
                )
              })}
            </CardContent>
          </Card>
          <Suspense fallback={<Skeleton role="status" aria-label="正在加载任务总体进度" className="h-48" />}>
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
