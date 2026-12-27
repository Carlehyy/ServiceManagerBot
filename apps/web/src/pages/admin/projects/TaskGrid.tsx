import { differenceInCalendarDays, parseISO } from 'date-fns'
import { lazy, useMemo, useState } from 'react'
import { ChartNoAxesGantt, ChevronDown, ChevronRight, Diamond, ListChecks, Plus, Search, X } from 'lucide-react'
import { EmptyState } from '@/components/layout'
import { TaskSummary } from './TaskSummary'
import { FramePanel } from '@/components/reui/frame'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { Progress } from '@/components/ui/progress'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { useIsMobile } from '@/hooks/use-mobile'
import { TaskMenu } from './TaskMenu'
import { ProgressEditor, useTaskProgress } from './TaskProgress'
import { readView, ViewControls, type TaskView } from './TaskView'
import { Person } from './MemberPicker'
import { creationProject, taskList } from './taskList'
import {
  parentTitle,
  taskDate,
  editable,
  projectDay,
  priorities,
  status,
  type Editor,
  type Project,
  type Row,
} from './model'

const Timeline = lazy(() => import('./Schedules').then((m) => ({ default: m.ProjectTimeline })))
type Props = {
  go: (id: string) => void
  username: string
  rows: Row[]
  projects: Project[]
  edit: (editor: Editor) => void
  complete: (row: Row) => void
  refresh: () => Promise<void>
  pending: boolean
}
type Actions = Pick<Props, 'edit' | 'go' | 'refresh' | 'complete' | 'pending'> & { view: TaskView; today: string }

function InlineProgress({ row, refresh, close }: { row: Row; refresh: Props['refresh']; close: () => void }) {
  const editor = useTaskProgress(row, refresh, close)
  return (
    <div className="flex flex-col gap-2 bg-muted/40 p-3">
      <ProgressEditor task={row} editor={editor} inline />
    </div>
  )
}

function Deadline({ row, today }: { row: Row; today: string }) {
  if (row.progress === 100)
    return <span>{row.completedAt ? projectDay(new Date(row.completedAt)) + ' 完成' : '已完成'}</span>
  if (!row.due) return <span>待排期</span>
  const days = differenceInCalendarDays(parseISO(row.due), parseISO(today))
  if (days < 0)
    return (
      <Badge variant="destructive-light" title={row.due}>
        逾期 {-days} 天
      </Badge>
    )
  return <span title={row.due}>{days === 0 ? '今天截止' : days === 1 ? '明天截止' : taskDate(row)}</span>
}

function TaskItem({ row, go, edit, complete, pending, refresh, view, today }: { row: Row } & Actions) {
  const [writing, setWriting] = useState<boolean>()
  const done = row.progress === 100
  const active = row.mine && editable(row.project)
  const manage = row.project.owned && editable(row.project)
  const parent = parentTitle(row)
  const show = (key: string) => !view.hidden.includes(key)
  const schedule = manage && !row.due && !row.blockedAt
  const details = () => edit({ type: 'detail', task: row })
  return (
    <li className="min-w-0">
      <div
        className={
          'grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 px-3 @min-[38rem]:grid-cols-[auto_minmax(0,1fr)_minmax(14rem,34%)_7rem] ' +
          (view.dense ? 'py-2' : 'py-4')
        }
      >
        <div className="row-span-2 flex items-center @min-[38rem]:row-span-1">
          {active ? (
            <Checkbox
              className="rounded-full"
              aria-label={(done ? '取消完成 ' : '完成 ') + row.title}
              checked={done}
              disabled={pending || !!writing}
              onCheckedChange={() => complete(row)}
            />
          ) : (
            <span className="size-4" />
          )}
        </div>
        <div className="flex min-w-0 flex-col items-start">
          <Button type="button" size="sm" variant="ghost" className="max-w-full" title={row.title} onClick={details}>
            {row.milestone && <Diamond aria-label="里程碑" className="text-primary" />}
            <span className={done ? 'truncate text-muted-foreground line-through' : 'truncate'}>{row.title}</span>
          </Button>
          <div className="flex max-w-full flex-wrap items-center gap-x-1 gap-y-0.5 text-xs text-muted-foreground">
            {show('project') && (
              <Button
                size="xs"
                type="button"
                variant="ghost"
                title={row.project.name}
                className="max-w-full"
                onClick={() => go(row.project.id)}
              >
                <span className="truncate">{row.project.name}</span>
              </Button>
            )}
            {parent && (
              <span className="truncate" title={parent}>
                子任务 · {parent}
              </span>
            )}
            {show('assignee') && <Person member={row.assignee} />}
            {show('priority') && (
              <Badge variant={row.priority === 'urgent' ? 'destructive-light' : 'outline'}>
                {priorities[row.priority]}优先级
              </Badge>
            )}
            {show('createdAt') && <span>{projectDay(new Date(row.createdAt))} 创建</span>}
          </div>
          {row.blockedAt && row.reason && (
            <span className="line-clamp-2 ps-2 text-xs wrap-anywhere text-muted-foreground" title={row.reason}>
              {row.reason}
            </span>
          )}
        </div>
        <div className="col-start-2 flex min-w-0 flex-wrap items-center gap-2 ps-2 text-xs text-muted-foreground @min-[38rem]:col-start-auto @min-[38rem]:grid @min-[38rem]:grid-cols-2 @min-[38rem]:ps-0">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {row.blockedAt ? (
              <Badge variant="warning-light">受阻</Badge>
            ) : (
              show('state') && (done || !row.progress || !show('progress')) && <span>{status(row)}</span>
            )}
            {!done && row.progress > 0 && show('progress') && (
              <div className="flex items-center gap-1.5 tabular-nums">
                <div className="w-12">
                  <Progress value={row.progress} aria-label={row.title + ' 进度'} />
                </div>
                {row.progress}%
              </div>
            )}
          </div>
          {show('due') && <Deadline row={row} today={today} />}
        </div>
        <div className="col-start-3 row-span-2 row-start-1 flex items-center justify-end gap-1 @min-[38rem]:col-start-auto @min-[38rem]:row-span-1 @min-[38rem]:row-start-auto">
          {done || !active ? (
            <Button type="button" variant="ghost" size="sm" onClick={details}>
              查看
            </Button>
          ) : schedule ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => edit({ type: 'task', task: row, project: row.project })}
            >
              安排日期
            </Button>
          ) : (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="text-primary"
              aria-expanded={!!writing}
              onClick={() => setWriting((v) => !v)}
            >
              {writing ? '收起' : row.blockedAt ? '跟进' : '记进展'}
            </Button>
          )}
          <TaskMenu row={row} refresh={refresh} edit={edit} detail />
        </div>
      </div>
      {writing !== undefined && active && !done && !schedule && (
        <div hidden={!writing}>
          <InlineProgress row={row} refresh={refresh} close={() => setWriting(undefined)} />
        </div>
      )}
    </li>
  )
}

const batch = 10
function TaskGroup({ label, rows, ...actions }: { label: string; rows: Row[] } & Actions) {
  const [open, setOpen] = useState(true)
  const [limit, setLimit] = useState(batch)
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <div className="flex items-center bg-muted/60 px-2 py-1">
        <CollapsibleTrigger asChild>
          <Button type="button" size="sm" variant="ghost" className="w-full justify-start">
            {open ? <ChevronDown /> : <ChevronRight />}
            {label} <span className="text-muted-foreground tabular-nums">{rows.length}</span>
          </Button>
        </CollapsibleTrigger>
      </div>
      <CollapsibleContent>
        <ul className="divide-y" aria-label={label}>
          {rows.slice(0, limit).map((row) => (
            <TaskItem key={row.id} row={row} {...actions} />
          ))}
        </ul>
        {rows.length > limit && (
          <div className="flex justify-center border-t py-1">
            <Button type="button" size="sm" variant="ghost" onClick={() => setLimit((n) => n + batch)}>
              再显示 {Math.min(batch, rows.length - limit)} 项<ChevronDown />
            </Button>
          </div>
        )}
      </CollapsibleContent>
    </Collapsible>
  )
}

export function TaskGrid({ username, rows, projects, ...actions }: Props) {
  const storageKey = 'projects.mine.v1.' + username
  const [query, setQuery] = useState('')
  const [view, setView] = useState(() => readView(storageKey))
  const [timeline, setTimeline] = useState(false)
  const mobile = useIsMobile()
  const today = projectDay()
  const { filter, priority } = view
  const selected = projects.find((p) => p.id === view.projectId)
  const projectId = selected?.id ?? ''
  const list = useMemo(() => taskList(rows, view, query, projectId, today), [rows, view, query, projectId, today])
  const { visible, groups, open, finished } = list
  const visibleProjects = useMemo(() => [...new Map(visible.map((t) => [t.project.id, t.project])).values()], [visible])
  const target = creationProject(projects, projectId)
  const listGroups = useMemo(() => {
    if (!mobile || !timeline) return groups
    return groups.flatMap((group) => {
      if (group.label !== '已逾期' && group.label !== '接下来') return [group]
      const dates = new Map<string, Row[]>()
      for (const row of group.rows) {
        const rows = dates.get(row.due)
        if (rows) rows.push(row)
        else dates.set(row.due, [row])
      }
      return [...dates.keys()].sort().map((date) => ({ label: date + ' 截止', rows: dates.get(date)! }))
    })
  }, [mobile, timeline, groups])
  const canCreate = selected ? !!target : projects.some((p) => p.owned && editable(p))
  const special = filter !== '待办' && filter !== '已完成'
  const filters = Number(!!selected) + Number(priority !== 'all') + Number(special)
  const restricted = !!query.trim() || !!filters
  const allDone = !restricted && filter === '待办' && !!finished && !open
  const setFilter = (filter: string) => setView((v) => ({ ...v, filter, completed: filter === '全部' }))
  const clear = () => {
    setQuery('')
    setView((v) => ({ ...v, projectId: '', priority: 'all', filter: '待办', completed: false }))
  }
  const newTask = () =>
    actions.edit({
      type: 'task',
      project: target,
      milestone: filter === '里程碑',
      day: filter === '今天截止' ? today : undefined,
    })
  return (
    <>
      <TaskSummary title="我的任务" rows={rows} />
      <div className="@container flex flex-col gap-2 px-3 pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Tabs value={filter} onValueChange={setFilter}>
            <TabsList aria-label="任务范围">
              <TabsTrigger value="待办">待办 {open}</TabsTrigger>
              <TabsTrigger value="已完成">已完成 {finished}</TabsTrigger>
            </TabsList>
          </Tabs>
          <div className="order-last flex w-full items-center gap-2 @min-[44rem]:order-none @min-[44rem]:ms-auto @min-[44rem]:w-auto">
            <InputGroup className="min-w-0 flex-1 @min-[44rem]:w-56 @min-[44rem]:flex-none">
              <InputGroupInput
                aria-label="搜索任务"
                placeholder="搜索任务或项目"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              <InputGroupAddon>
                <Search />
              </InputGroupAddon>
            </InputGroup>
            <ViewControls
              storageKey={storageKey}
              view={view}
              change={setView}
              projects={projects}
              projectId={projectId}
              count={filters}
              choose={(id) => setView((v) => ({ ...v, projectId: id }))}
            />
            <Button type="button" variant="ghost" aria-pressed={timeline} onClick={() => setTimeline((v) => !v)}>
              {timeline ? <ListChecks /> : <ChartNoAxesGantt />}
              {timeline ? '清单' : '时间轴'}
            </Button>
          </div>
          {canCreate && (
            <Button type="button" onClick={newTask}>
              <Plus />
              新建任务
            </Button>
          )}
        </div>
        {restricted && (
          <div className="flex flex-wrap items-center gap-2 pt-2 text-xs">
            {selected && (
              <Badge variant="outline" className="max-w-full">
                <span className="truncate">{selected.name}</span>
              </Badge>
            )}
            {priority !== 'all' && (
              <Badge variant="outline">{priorities[priority as keyof typeof priorities]}优先级</Badge>
            )}
            {special && <Badge variant="secondary">{filter}</Badge>}
            <span aria-live="polite" className="text-muted-foreground">
              匹配 {visible.length} 项
            </span>
            <Button type="button" size="xs" variant="ghost" onClick={clear}>
              <X />
              清除筛选
            </Button>
          </div>
        )}
      </div>
      {!visible.length ? (
        <EmptyState
          title={
            allDone
              ? '待办已全部完成'
              : restricted
                ? '没有匹配的任务'
                : !rows.length
                  ? '暂时没有分给你的任务'
                  : '暂无已完成任务'
          }
          desc={allDone ? '已完成 ' + finished + ' 项' : undefined}
          action={
            allDone ? (
              <Button type="button" variant="outline" onClick={() => setFilter('已完成')}>
                查看已完成
              </Button>
            ) : restricted ? (
              <Button type="button" variant="outline" onClick={clear}>
                查看全部待办
              </Button>
            ) : rows.length ? (
              <Button type="button" variant="outline" onClick={clear}>
                返回待办
              </Button>
            ) : !canCreate ? (
              <Button type="button" variant="outline" onClick={() => actions.edit({ type: 'project' })}>
                新建项目
              </Button>
            ) : undefined
          }
        />
      ) : timeline && !mobile ? (
        <Timeline
          projects={visibleProjects}
          personal={visible}
          edit={actions.edit}
          refresh={actions.refresh}
          go={actions.go}
        />
      ) : (
        <FramePanel className="@container min-w-0 flex-1 divide-y overflow-y-auto p-0">
          {listGroups.map((g) => (
            <TaskGroup key={g.label} {...g} view={view} today={today} {...actions} />
          ))}
        </FramePanel>
      )}
    </>
  )
}
