import { lazy, useMemo, useState } from 'react'
import { useTable, type ColumnDef } from '@tanstack/react-table'
import { ChartNoAxesGantt, Diamond, Funnel, ListChecks, Plus, Search, X } from 'lucide-react'
import { EmptyState } from '@/components/layout'
import { DataGrid, dataGridFeatures, type DataGridFeatures } from '@/components/reui/data-grid/data-grid'
import { DataGridColumnHeader } from '@/components/reui/data-grid/data-grid-column-header'
import { DataGridPagination } from '@/components/reui/data-grid/data-grid-pagination'
import { DataGridScrollArea } from '@/components/reui/data-grid/data-grid-scroll-area'
import { DataGridTable } from '@/components/reui/data-grid/data-grid-table'
import { Frame, FrameDescription, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { Progress } from '@/components/ui/progress'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { useIsMobile } from '@/hooks/use-mobile'
import { TaskLine } from './TaskLine'
import { TaskMenu } from './TaskMenu'
import { readView, statuses, ViewControls } from './TaskView'
import { Person } from './MemberPicker'
import {
  parentTitle,
  dueOrder,
  taskDate,
  taskMatches,
  editable,
  projectDay,
  late,
  priorities,
  status,
  type Editor,
  type Row,
} from './model'

const Timeline = lazy(() => import('./Schedules').then((m) => ({ default: m.ProjectTimeline })))
const labels = {
  sortAscending: '升序',
  sortDescending: '降序',
  rowsPerPage: '每页',
  nextPage: '下一页',
  previousPage: '上一页',
  goToPage: (page: number) => '第 ' + page + ' 页',
  empty: '暂无任务',
}
type Props = {
  go: (id: string) => void
  username: string
  rows: Row[]
  canCreate: boolean
  edit: (editor: Editor) => void
  complete: (row: Row) => void
  refresh: () => Promise<void>
  pending: boolean
}

export function TaskGrid({ go, username, rows, canCreate, edit, complete, pending, refresh }: Props) {
  const [query, setQuery] = useState('')
  const storageKey = 'projects.mine.v1.' + username
  const [view, setView] = useState(() => readView(storageKey))
  const { priority, filter, hidden, sorting, dense } = view
  const setFilter = (filter: string) => setView((v) => ({ ...v, filter, completed: filter === '全部' }))
  const setPriority = (priority: string) => setView((v) => ({ ...v, priority }))
  const clear = () => {
    setQuery('')
    setView((v) => ({ ...v, priority: 'all', filter: '待办', completed: false }))
  }
  const mobile = useIsMobile()
  const [mode, setMode] = useState('list')
  const timeline = mode === 'timeline'
  const today = projectDay()
  const filtered = useMemo(
    () =>
      rows.filter(
        (row) =>
          (priority === 'all' || row.priority === priority) &&
          [row.title, parentTitle(row) ?? '', row.project.name, row.assignee.name, row.assignee.username].some((s) =>
            s.toLowerCase().includes(query.trim().toLowerCase()),
          ),
      ),
    [rows, priority, query],
  )
  const visible = useMemo(() => filtered.filter((row) => taskMatches(row, filter, today)), [filtered, filter, today])
  const groups = useMemo(() => {
    const dates = new Map<string, Row[]>()
    if (mobile && timeline)
      for (const row of [...visible].sort(dueOrder)) {
        const key = row.due ? (row.due === today ? '今天截止' : row.due + ' 截止') : taskDate(row)
        const rows = dates.get(key) ?? []
        rows.push(row)
        dates.set(key, rows)
      }
    return [...dates]
  }, [mobile, timeline, visible, today])
  const projects = useMemo(() => [...new Map(visible.map((t) => [t.project.id, t.project])).values()], [visible])
  const finished = rows.filter((t) => t.progress === 100).length
  const counts = statuses.map((key) => ({ key, count: filtered.filter((t) => taskMatches(t, key, today)).length }))
  const hasSearch = !!query.trim() || priority !== 'all'
  const allDone = !hasSearch && filter === '待办' && finished > 0 && finished === rows.length
  const columns = useMemo<ColumnDef<DataGridFeatures, Row>[]>(
    () => [
      {
        accessorKey: 'title',
        size: 208,
        header: ({ column }) => <DataGridColumnHeader column={column} title="任务" />,
        cell: ({ row: { original: task } }) => (
          <div className="flex min-w-0 items-center gap-1">
            {task.mine && editable(task.project) && (
              <Checkbox
                className="rounded-full"
                aria-label={(task.progress === 100 ? '取消完成 ' : '完成 ') + task.title}
                disabled={pending}
                checked={task.progress === 100}
                onCheckedChange={() => complete(task)}
              />
            )}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="min-w-0 shrink"
              title={task.title}
              onClick={() => edit({ type: 'detail', task })}
            >
              {task.milestone && <Diamond aria-label="里程碑" />}
              <span className={task.progress === 100 ? 'truncate text-muted-foreground line-through' : 'truncate'}>
                {task.title}
              </span>
            </Button>
          </div>
        ),
      },
      {
        id: 'state',
        accessorFn: status,
        size: 118,
        header: ({ column }) => <DataGridColumnHeader column={column} title="状态" />,
        cell: ({ row: { original: t } }) => (
          <div className="flex flex-wrap gap-1">
            <Badge variant={t.blockedAt ? 'warning-light' : 'outline'}>
              {status(t)}
              {hidden.includes('progress') && t.progress > 0 && t.progress < 100 ? ' ' + t.progress + '%' : ''}
            </Badge>
            {late(t, today) && <Badge variant={t.blockedAt ? 'outline' : 'destructive-light'}>已逾期</Badge>}
          </div>
        ),
      },
      {
        id: 'assignee',
        accessorFn: (t) => t.assignee.name,
        size: 112,
        header: ({ column }) => <DataGridColumnHeader column={column} title="负责人" />,
        cell: ({ row }) => <Person member={row.original.assignee} />,
      },
      {
        id: 'priority',
        accessorFn: (t) => Object.keys(priorities).indexOf(t.priority),
        size: 88,
        header: ({ column }) => <DataGridColumnHeader column={column} title="优先级" />,
        cell: ({ row: { original: t } }) => (
          <Badge
            variant={
              late(t, today)
                ? 'outline'
                : t.priority === 'urgent'
                  ? 'destructive-light'
                  : t.priority === 'high'
                    ? 'warning-light'
                    : 'outline'
            }
          >
            {priorities[t.priority]}
          </Badge>
        ),
      },
      {
        id: 'project',
        accessorFn: (t) => t.project.name,
        size: 104,
        header: ({ column }) => <DataGridColumnHeader column={column} title="项目" />,
        cell: ({ row }) => (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="max-w-full"
            title={row.original.project.name}
            onClick={() => go(row.original.project.id)}
          >
            <span className="truncate">{row.original.project.name}</span>
          </Button>
        ),
      },
      {
        accessorKey: 'progress',
        size: 106,
        header: ({ column }) => <DataGridColumnHeader column={column} title="进度" />,
        cell: ({ row }) => (
          <span className="flex items-center gap-2 tabular-nums">
            <Progress aria-label="任务进度" value={row.original.progress} />
            {row.original.progress}%
          </span>
        ),
      },
      {
        accessorKey: 'due',
        size: 106,
        cell: ({ row }) =>
          row.original.due === today && row.original.progress < 100 ? (
            <Badge variant="outline" title={today}>
              今天截止
            </Badge>
          ) : (
            taskDate(row.original)
          ),
        header: ({ column }) => <DataGridColumnHeader column={column} title="截止日期" />,
      },
      {
        accessorKey: 'createdAt',
        size: 110,
        header: ({ column }) => <DataGridColumnHeader column={column} title="创建日期" />,
        cell: ({ row }) => projectDay(new Date(row.original.createdAt)),
      },
      {
        id: 'action',
        size: 52,
        header: () => <span className="sr-only">操作</span>,
        cell: ({ row: { original: task } }) => <TaskMenu row={task} refresh={refresh} edit={edit} detail />,
      },
    ],
    [today, pending, edit, complete, refresh, go, hidden],
  )
  const table = useTable({
    features: dataGridFeatures,
    columns,
    data: visible,
    getRowId: (t) => t.id,
    state: { sorting, columnVisibility: Object.fromEntries(hidden.map((id) => [id, false])) },
    onSortingChange: (updater) =>
      setView((v) => ({ ...v, sorting: typeof updater === 'function' ? updater(v.sorting) : updater })),
    initialState: { pagination: { pageIndex: 0, pageSize: 10 } },
  })
  const search = (
    <InputGroup className="min-w-32 flex-1 sm:max-w-64">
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
  )
  const quick = counts.slice(0, 5)
  const more = counts.slice(5)
  const selector = (items: typeof counts) => (
    <Select value={items.some((t) => t.key === filter) ? filter : ''} onValueChange={setFilter}>
      <SelectTrigger size="sm" aria-label={mobile ? '任务状态' : '更多筛选'}>
        <SelectValue placeholder="更多" />
      </SelectTrigger>
      <SelectContent>
        {items.map(({ key, count }) => (
          <SelectItem key={key} value={key}>
            {key} · {count}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
  return (
    <>
      <Frame spacing="sm" dense className="min-w-0">
        <FrameHeader>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-col gap-0.5">
              <FrameTitle>我的任务</FrameTitle>
              <FrameDescription>{'待办 ' + (rows.length - finished) + ' 项 · 已完成 ' + finished + ' 项'}</FrameDescription>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {rows.length > 0 && (
                <Tabs value={mode} onValueChange={setMode}>
                  <TabsList aria-label="任务视图">
                    <TabsTrigger value="list">
                      <ListChecks />
                      清单
                    </TabsTrigger>
                    <TabsTrigger value="timeline">
                      <ChartNoAxesGantt />
                      时间轴
                    </TabsTrigger>
                  </TabsList>
                </Tabs>
              )}
              {canCreate && (
                <Button size="sm" type="button" onClick={() => edit({ type: 'task' })}>
                  <Plus />
                  新建任务
                </Button>
              )}
            </div>
          </div>
        </FrameHeader>
        <FramePanel className="p-0">
          {rows.length > 0 && (
            <>
              {mobile ? (
                <div className="flex items-center gap-2 px-3 py-2">
                  {selector(counts)}
                  <div className="grow" />
                  {!timeline && <ViewControls view={view} storageKey={storageKey} change={setView} />}
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-2 border-b px-3 py-1">
                  <Tabs value={filter} onValueChange={setFilter} className="min-w-0 overflow-x-auto overflow-y-hidden">
                    <TabsList aria-label="任务状态" variant="line" className="gap-4">
                      {quick.map(({ key, count }) => (
                        <TabsTrigger key={key} value={key}>
                          {key}
                          <Badge variant="secondary">{count}</Badge>
                        </TabsTrigger>
                      ))}
                    </TabsList>
                  </Tabs>
                  {selector(more)}
                </div>
              )}
              <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5">
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                  <Select value={priority} onValueChange={setPriority}>
                    <SelectTrigger aria-label="优先级筛选">
                      <Funnel />
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">优先级</SelectItem>
                      {Object.entries(priorities).map(([key, label]) => (
                        <SelectItem key={key} value={key}>
                          {label}优先级
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {search}
                  {hasSearch && (
                    <Button type="button" variant="ghost" size="icon-sm" aria-label="清除筛选" onClick={clear}>
                      <X />
                    </Button>
                  )}
                </div>
                {!mobile && !timeline && <ViewControls view={view} storageKey={storageKey} change={setView} />}
              </div>
            </>
          )}
          {visible.length ? (
            timeline ? null : (
              <DataGrid
                table={table}
                recordCount={visible.length}
                i18n={{ labels }}
                tableLayout={{ dense, width: 'fixed' }}
                tableClassNames={{ base: hidden.length > 1 ? 'min-w-[620px]' : 'min-w-[880px]' }}
              >
                {mobile ? (
                  <div className="flex min-w-0 flex-col gap-4 p-3">
                    {table.getRowModel().rows.map(({ original: row }) => (
                      <TaskLine key={row.id} row={row} edit={edit} pending={pending} complete={complete}>
                        <TaskMenu row={row} edit={edit} refresh={refresh} detail />
                      </TaskLine>
                    ))}
                  </div>
                ) : (
                  <DataGridScrollArea orientation="horizontal" role="region" aria-label="任务列表">
                    <DataGridTable />
                  </DataGridScrollArea>
                )}
                {(visible.length > 10 || table.getPageCount() > 1) && (
                  <div className="border-t p-3">
                    <DataGridPagination sizes={[5, 10, 20, 50]} info="{from}–{to} / {count}" />
                  </div>
                )}
              </DataGrid>
            )
          ) : (
            <EmptyState
              title={
                !rows.length
                  ? '暂时没有分给你的任务'
                  : allDone
                    ? '待办已全部完成'
                    : hasSearch
                      ? '没有匹配的任务'
                      : '暂无' + filter + '任务'
              }
              action={
                allDone ? (
                  <Button variant="outline" type="button" onClick={() => setFilter('已完成')}>
                    查看已完成
                  </Button>
                ) : rows.length ? (
                  <Button type="button" variant="outline" onClick={clear}>
                    {hasSearch ? '清除筛选' : '返回待办'}
                  </Button>
                ) : !canCreate ? (
                  <Button type="button" variant="outline" onClick={() => edit({ type: 'project' })}>
                    新建项目
                  </Button>
                ) : undefined
              }
            />
          )}
        </FramePanel>
      </Frame>
      {groups.map(([label, rows]) => (
        <Frame key={label} dense spacing="sm">
          <FrameHeader>
            <FrameTitle>
              {label} · {rows.length} 项
            </FrameTitle>
          </FrameHeader>
          <FramePanel className="flex min-w-0 flex-col gap-3">
            {rows.map((row) => (
              <TaskLine key={row.id} row={row} edit={edit} complete={complete} pending={pending} hideDue />
            ))}
          </FramePanel>
        </Frame>
      ))}
      {!mobile && timeline && visible.length > 0 && (
        <Timeline projects={projects} personal={visible} edit={edit} refresh={refresh} go={go} />
      )}
    </>
  )
}
