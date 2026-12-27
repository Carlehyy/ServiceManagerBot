import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useTable, type ColumnDef } from '@tanstack/react-table'
import { CornerDownRight, Diamond, Plus, Search, SquarePen, X } from 'lucide-react'
import { EmptyState } from '@/components/layout'
import { Badge } from '@/components/reui/badge'
import { DataGrid, dataGridFeatures, type DataGridFeatures } from '@/components/reui/data-grid/data-grid'
import {
  DataGridTable,
  DataGridTableRowExpand,
  getDataGridTreeIndentStyle,
} from '@/components/reui/data-grid/data-grid-table'
import { FramePanel } from '@/components/reui/frame'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Progress } from '@/components/ui/progress'
import { Person } from './MemberPicker'
import { ProgressEditor, useTaskProgress } from './TaskProgress'
import { TaskMenu } from './TaskMenu'
import { ViewControls, readTableView } from './TaskView'
import { creationProject, scopeTasks, taskOrder } from './taskList'
import { taskTree, type TaskNode } from './taskWorkspace'
import { completionRate } from './timeline'
import {
  editable,
  late,
  phaseNames,
  priorities,
  projectDay,
  status,
  taskDate,
  taskMatches,
  taskRows,
  type Editor,
  type Project,
  type Row,
} from './model'

type Props = {
  username: string
  projects: Project[]
  project?: Project
  views: ReactNode
  edit: (editor: Editor) => void
  complete: (row: Row) => void
  refresh: () => Promise<void>
  pending: boolean
  go: (id: string) => void
}

function UpdateProgress({ task, refresh, compact }: { task: Row; refresh: Props['refresh']; compact: boolean }) {
  const label = task.blockedAt ? '跟进' : '记进展'
  const [open, setOpen] = useState(false)
  const editor = useTaskProgress(task, refresh, () => setOpen(false))
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (!editor.busy) setOpen(next)
      }}
    >
      <PopoverTrigger asChild>
        <Button type="button" variant="ghost" size={compact ? 'icon-xs' : 'sm'} aria-label={label} title={label}>
          {compact ? <SquarePen /> : label}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="w-80 max-w-[calc(100vw-2rem)] max-h-[var(--radix-popover-content-available-height)] overflow-y-auto"
      >
        <ProgressEditor task={task} editor={editor} inline />
      </PopoverContent>
    </Popover>
  )
}

function TaskState({ task, today }: { task: TaskNode; today: string }) {
  if (task.group) return null
  const overdue = editable(task.project) && late(task, today)
  if (task.blockedAt || overdue)
    return (
      <div className="flex flex-wrap justify-center gap-1">
        {overdue && <Badge variant="destructive-light">已逾期</Badge>}
        {!!task.blockedAt && (
          <Badge variant={overdue ? 'outline' : 'warning-light'} title={task.reason}>
            受阻
          </Badge>
        )}
      </div>
    )
  return (
    <Badge
      variant={task.progress === 100 ? 'success-light' : task.ongoing || task.progress ? 'info-light' : 'secondary'}
    >
      {status(task)}
    </Badge>
  )
}

function TaskRate({ task }: { task: TaskNode }) {
  const rate = task.totals ? completionRate(task.totals) : task.progress
  if (rate === null) return '—'
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_4.5ch] items-center gap-1 text-end text-xs tabular-nums">
      <Progress value={rate} aria-label={task.title + ' 进度'} />
      <span>{rate}%</span>
    </div>
  )
}

export function ProjectTaskTable({ username, projects, project, views, edit, complete, refresh, pending, go }: Props) {
  const storageKey = (project ? 'projects.table.v1.' : 'projects.all.v1.') + username
  const [view, setView] = useState(() => readTableView(storageKey, !!project))
  const [query, setQuery] = useState('')
  const single = !!project
  const panel = useRef<HTMLDivElement>(null)
  const [compact, setCompact] = useState(false)
  useEffect(() => {
    const element = panel.current
    if (!element) return
    const observer = new ResizeObserver(() => setCompact(element.clientWidth < 704))
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  const today = projectDay()
  const selected = project ?? projects.find((p) => p.id === view.projectId)
  const scope = useMemo(() => (selected ? [selected] : projects), [projects, selected])
  const rows = useMemo(() => taskRows(scope), [scope])
  const count = Number(view.filter !== '全部') + Number(view.priority !== 'all') + Number(!project && !!selected)
  const filtered = count > 0 || !!query.trim()
  const data = useMemo(() => {
    const leaves = scopeTasks(rows, view, query, '').filter((t) => taskMatches(t, view.filter, today))
    if (view.sorting.length) leaves.sort((a, b) => taskOrder(a, b, view.sorting))
    const tree = taskTree(scope, leaves, filtered)
    // Show new work first while preserving the entered order within a split task.
    if (!view.sorting.length) for (const root of tree) root.children?.reverse()
    return tree
  }, [rows, scope, view, query, filtered, today])
  const columns = useMemo<ColumnDef<DataGridFeatures, TaskNode>[]>(() => {
    const show = (id: string) => !view.hidden.includes(id)
    const center = { headerClassName: 'text-center', cellClassName: 'text-center' }
    const result: ColumnDef<DataGridFeatures, TaskNode>[] = [
      {
        id: 'control',
        header: () => <span className="sr-only">展开或完成任务</span>,
        size: 40,
        meta: { cellClassName: compact ? 'align-top' : undefined },
        cell: ({ row }) => {
          const t = row.original
          if (!t.group && (!t.mine || !editable(t.project))) return null
          const done = t.progress === 100
          return (
            <div className="flex min-h-7 items-center justify-center">
              {t.group ? (
                <DataGridTableRowExpand row={row} />
              ) : (
                <Checkbox
                  className="rounded-full"
                  aria-label={(done ? '取消完成 ' : '完成 ') + t.title}
                  checked={done}
                  disabled={pending}
                  onCheckedChange={() => complete(t)}
                />
              )}
            </div>
          )
        },
      },
      {
        id: 'title',
        header: () => <span className="ps-2.5">任务名称</span>,
        size: compact ? 190 : 150,
        cell: ({ row }) => {
          const t = row.original
          const done = !t.group && t.progress === 100
          return (
            <div
              className="relative flex min-w-0 flex-col items-start gap-0.5 ps-(--data-grid-tree-padding)"
              style={getDataGridTreeIndentStyle(row)}
            >
              {row.depth > 0 && (
                <CornerDownRight aria-hidden className="absolute start-1 top-1.5 size-4 text-muted-foreground" />
              )}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="max-w-full"
                title={t.title}
                disabled={t.group && !row.getCanExpand()}
                onClick={() => (t.group ? row.toggleExpanded() : edit({ type: 'detail', task: t }))}
              >
                <span
                  className={
                    t.group
                      ? 'truncate font-semibold'
                      : done
                        ? 'truncate text-muted-foreground line-through'
                        : 'truncate'
                  }
                >
                  {t.title}
                </span>
                {t.milestone && <Diamond aria-label="里程碑" />}
                {t.totals && (
                  <span className="ms-1 shrink-0 text-xs text-muted-foreground tabular-nums">
                    <span aria-hidden>{t.totals.total ? t.totals.completed + '/' + t.totals.total : '无子任务'}</span>
                    <span className="sr-only">{`已完成 ${t.totals.completed} 项，共 ${t.totals.total} 项子任务`}</span>
                  </span>
                )}
              </Button>
              {!single && show('project') && (
                <Button type="button" variant="link" size="xs" className="max-w-full" onClick={() => go(t.project.id)}>
                  <span className="truncate">{t.project.name}</span>
                  {t.project.phase && !editable(t.project) && <span>{phaseNames[t.project.phase]}</span>}
                </Button>
              )}
              {t.reason && (
                <span className="max-w-full truncate ps-2.5 text-xs text-muted-foreground" title={t.reason}>
                  {t.reason}
                </span>
              )}
              {compact && (
                <div className="flex max-w-full flex-wrap items-center gap-2 ps-2.5 text-xs text-muted-foreground">
                  {show('assignee') && !t.group && <span className="truncate">{t.assignee.name}</span>}
                  {show('due') && (t.group ? t.due : taskDate(t))}
                  {show('priority') && !t.group && <span>{priorities[t.priority]}</span>}
                  {show('state') && <TaskState task={t} today={today} />}
                  {show('progress') && (
                    <div className="w-20">
                      <TaskRate task={t} />
                    </div>
                  )}
                  {show('createdAt') && <span>{projectDay(new Date(t.createdAt))} 创建</span>}
                </div>
              )}
            </div>
          )
        },
      },
    ]
    if (!compact) {
      if (show('assignee'))
        result.push({
          id: 'assignee',
          header: '负责人',
          size: 108,
          cell: ({ row: { original: t } }) => (t.group ? null : <Person member={t.assignee} />),
        })
      if (show('priority'))
        result.push({
          id: 'priority',
          header: '优先级',
          size: 60,
          meta: center,
          cell: ({ row: { original: t } }) =>
            t.group ? null : <span className="text-muted-foreground">{priorities[t.priority]}</span>,
        })
      if (show('due'))
        result.push({
          id: 'due',
          header: '截止日期',
          size: 94,
          meta: center,
          cell: ({ row: { original: t } }) => (
            <span className="text-xs tabular-nums">{t.group ? t.due || '—' : taskDate(t)}</span>
          ),
        })
      if (show('state'))
        result.push({
          id: 'state',
          header: '状态',
          size: 68,
          meta: center,
          cell: ({ row }) => <TaskState task={row.original} today={today} />,
        })
      if (show('progress'))
        result.push({
          id: 'progress',
          header: '进度',
          size: 84,
          meta: { headerClassName: 'text-end', cellClassName: 'text-end' },
          cell: ({ row }) => <TaskRate task={row.original} />,
        })
      if (show('createdAt'))
        result.push({
          id: 'createdAt',
          header: '创建日期',
          size: 94,
          meta: center,
          cell: ({ row }) => (
            <span className="text-xs tabular-nums">{projectDay(new Date(row.original.createdAt))}</span>
          ),
        })
    }
    result.push({
      id: 'actions',
      header: '操作',
      size: compact ? 72 : 100,
      meta: { headerClassName: 'text-end', cellClassName: compact ? 'align-top' : undefined },
      cell: ({ row: { original: t } }) => (
        <div className="flex items-center justify-end">
          {!t.group && t.mine && t.progress < 100 && editable(t.project) && (
            <UpdateProgress task={t} refresh={refresh} compact={compact} />
          )}
          <TaskMenu row={t} edit={edit} refresh={refresh} detail={!t.group} />
        </div>
      ),
    })
    return result
  }, [compact, single, view.hidden, go, edit, pending, complete, refresh, today])
  const table = useTable({
    features: dataGridFeatures,
    columns,
    data,
    getRowId: (t) => t.id,
    getSubRows: (t) => t.children,
    enableSorting: false,
    manualPagination: true,
    rowCount: data.length,
    initialState: { expanded: true },
    autoResetExpanded: false,
  })
  // TanStack returns a fresh table wrapper on render. Only a scope change should reopen collapsed rows.
  useEffect(() => {
    table.toggleAllRowsExpanded(true)
    panel.current?.scrollTo({ top: 0 })
  }, [query, view.filter, view.priority, selected?.id])
  const canCreate = selected ? selected.owned && editable(selected) : projects.some((p) => p.owned && editable(p))
  const clear = () => {
    setQuery('')
    setView((v) => ({ ...v, filter: '全部', projectId: '', priority: 'all', completed: true }))
  }
  const toolbar = (
    <div
      className={`flex min-w-0 flex-wrap items-center justify-between gap-2 px-3 ${project ? 'border-b py-2' : 'pb-3'}`}
    >
      {views}
      <div className="flex min-w-0 flex-auto items-center justify-end gap-2">
        <InputGroup className="min-w-0 flex-1 sm:max-w-48">
          <InputGroupInput
            aria-label="搜索任务"
            placeholder="搜索任务"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <InputGroupAddon>
            <Search />
          </InputGroupAddon>
        </InputGroup>
        <ViewControls
          single={!!project}
          storageKey={storageKey}
          projects={projects}
          view={view}
          change={setView}
          projectId={project ? '' : (selected?.id ?? '')}
          choose={(id) => setView((v) => ({ ...v, projectId: id }))}
          count={count}
        />
        {filtered && (
          <Button type="button" variant="ghost" size="icon" aria-label="清除筛选" onClick={clear}>
            <X />
          </Button>
        )}
        {canCreate && (
          <Button
            type="button"
            onClick={() =>
              edit({
                type: 'task',
                project: creationProject(projects, selected?.id ?? ''),
                milestone: view.filter === '里程碑',
                day: view.filter === '今天截止' ? today : undefined,
              })
            }
          >
            <Plus data-icon="inline-start" />
            新建任务
          </Button>
        )}
      </div>
    </div>
  )
  return (
    <>
      {!project && toolbar}
      <FramePanel className="flex min-w-0 flex-1 flex-col p-0">
        {project && toolbar}
        <div ref={panel} className="min-w-0 flex-1 overflow-auto" role="region" aria-label="任务表格">
          {data.length ? (
            <DataGrid
              table={table}
              recordCount={data.length}
              i18n={{ labels: { expandRow: '展开子任务', collapseRow: '收起子任务' } }}
              tableClassNames={{ base: 'border-b' }}
              tableLayout={{ dense: view.dense, width: 'fixed', headerSticky: true, cellBorder: !compact }}
            >
              <DataGridTable />
            </DataGrid>
          ) : (
            <EmptyState
              title={filtered ? '没有匹配的任务' : '还没有任务'}
              action={
                filtered ? (
                  <Button type="button" variant="outline" onClick={clear}>
                    清除筛选
                  </Button>
                ) : undefined
              }
            />
          )}
        </div>
      </FramePanel>
    </>
  )
}
