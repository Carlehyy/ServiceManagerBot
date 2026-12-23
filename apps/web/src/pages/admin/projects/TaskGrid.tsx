import { useMemo, useState } from 'react'
import { useTable, type ColumnDef } from '@tanstack/react-table'
import { Ellipsis, Eye, Funnel, Pencil, Plus, Search, X } from 'lucide-react'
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
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuItem, DropdownMenuContent } from '@/components/ui/dropdown-menu'
import { readView, statuses, ViewControls } from './TaskView'
import { Person } from './MemberPicker'
import { dateKey, late, priorities, status, type Editor, type Row } from './model'

const labels = { sortAscending: '升序', sortDescending: '降序', rowsPerPage: '每页', nextPage: '下一页', previousPage: '上一页',
  goToPage: (page: number) => '第 ' + page + ' 页', empty: '暂无任务' }
type Props = {
  username: string; rows: Row[]; mine?: boolean; canCreate: boolean; edit: (editor: Editor) => void
  complete: (row: Row) => void; pending: boolean
}

export function TaskGrid({ username, rows, mine, canCreate, edit, complete, pending }: Props) {
  const [query, setQuery] = useState('')
  const storageKey = 'projects.mine.v1.' + username
  const [view, setView] = useState(() => readView(mine ? storageKey : null))
  const { priority, filter, hidden, sorting, dense, completed } = view
  const setFilter = (filter: string) => setView(v => ({ ...v, filter, completed: v.completed || filter === '已完成' }))
  const setPriority = (priority: string) => setView(v => ({ ...v, priority }))
  const clear = () => { setQuery(''); setView(v => ({ ...v, priority: 'all', filter: '全部', completed: true })) }
  const today = dateKey(new Date())
  const filtered = useMemo(() => rows.filter(row =>
    (completed || row.progress < 100) && (priority === 'all' || row.priority === priority) &&
    [row.title, row.project.name, row.assignee.name, row.assignee.username].some(s => s.toLowerCase().includes(query.trim().toLowerCase()))
  ), [rows, priority, query, completed])
  const visible = useMemo(() => filter === '全部' ? filtered : filtered.filter(row =>
    filter === '已逾期' ? late(row, today) : status(row) === filter), [filtered, filter, today])
  const columns = useMemo<ColumnDef<DataGridFeatures, Row>[]>(() => [
    {
      accessorKey: 'title', size: 208, header: ({ column }) => <DataGridColumnHeader column={column} title="任务" />,
      cell: ({ row: { original: task } }) => <div className="flex min-w-0 items-center gap-1">
        {task.mine && <Checkbox className="rounded-full" aria-label={'完成 ' + task.title} disabled={pending} checked={task.progress === 100} onCheckedChange={() => complete(task)} />}
        <Button type="button" variant="ghost" size="sm" className="min-w-0 shrink" title={task.title} onClick={() => edit({ type: 'detail', task })}>
          <span className={task.progress === 100 ? 'truncate text-muted-foreground line-through' : 'truncate'}>{task.title}</span>
        </Button>
      </div>,
    },
    { id: 'state', accessorFn: t => t.progress, size: 102, header: ({ column }) => <DataGridColumnHeader column={column} title="状态" />,
      cell: ({ row: { original: t } }) => <Badge variant="outline">
        <span className="size-1.5 rounded-full" style={{ backgroundColor: late(t, today) ? 'var(--destructive)' : t.progress === 100 ? 'var(--success)' : t.progress ? 'var(--info)' : 'var(--muted-foreground)' }} />
        {late(t, today) ? '已逾期' : status(t)}</Badge> },
    { id: 'assignee', accessorFn: t => t.assignee.name, size: 112, header: ({ column }) => <DataGridColumnHeader column={column} title="负责人" />,
      cell: ({ row }) => <Person member={row.original.assignee} /> },
    { id: 'priority', accessorFn: t => Object.keys(priorities).indexOf(t.priority), size: 88,
      header: ({ column }) => <DataGridColumnHeader column={column} title="优先级" />,
      cell: ({ row: { original: t } }) => <Badge variant={late(t, today) ? 'outline' : t.priority === 'urgent' ? 'destructive-light' : t.priority === 'high' ? 'warning-light' : 'outline'}>{priorities[t.priority]}</Badge> },
    { id: 'project', accessorFn: t => t.project.name, size: 104, header: ({ column }) => <DataGridColumnHeader column={column} title="项目" />,
      cell: ({ row }) => <Badge variant="outline" className="max-w-full"><span className="truncate" title={row.original.project.name}>{row.original.project.name}</span></Badge> },
    { accessorKey: 'progress', size: 106, header: ({ column }) => <DataGridColumnHeader column={column} title="进度" />,
      cell: ({ row }) => <span className="flex items-center gap-2 tabular-nums"><Progress aria-label="任务进度" value={row.original.progress} />{row.original.progress}%</span> },
    { accessorKey: 'due', size: 106, header: ({ column }) => <DataGridColumnHeader column={column} title="截止日期" /> },
    { accessorKey: 'createdAt', size: 110, header: ({ column }) => <DataGridColumnHeader column={column} title="创建日期" />,
      cell: ({ row }) => dateKey(row.original.createdAt) },
    { id: 'action', size: 52, header: () => <span className="sr-only">操作</span>, cell: ({ row: { original: task } }) =>
      <DropdownMenu>
        <DropdownMenuTrigger asChild><Button type="button" variant="ghost" size="icon-sm" aria-label={task.title + ' 操作'}><Ellipsis /></Button></DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => edit({ type: 'detail', task })}><Eye />{task.mine ? '查看与更新进度' : '查看详情'}</DropdownMenuItem>
          {task.project.owned && <DropdownMenuItem onSelect={() => edit({ type: 'task', task, project: task.project })}><Pencil />编辑任务</DropdownMenuItem>}
        </DropdownMenuContent>
      </DropdownMenu> },
  ], [today, pending, edit, complete])
  const table = useTable({ features: dataGridFeatures, columns, data: visible, getRowId: t => t.id,
    state: { sorting, columnVisibility: Object.fromEntries(hidden.map(id => [id, false])) },
    onSortingChange: updater => setView(v => ({ ...v, sorting: typeof updater === 'function' ? updater(v.sorting) : updater })),
    initialState: { pagination: { pageIndex: 0, pageSize: mine ? 10 : 5 } } })
  const filteredOut = filter !== '全部' || query || priority !== 'all' || !completed
  const search = <InputGroup className="min-w-32 flex-1 sm:max-w-64">
    <InputGroupInput aria-label="搜索任务" placeholder="搜索任务、项目或负责人" value={query} onChange={e => setQuery(e.target.value)} />
    <InputGroupAddon><Search /></InputGroupAddon>
  </InputGroup>
  return <Frame spacing="sm" dense className="min-w-0">
    <FrameHeader>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-col gap-0.5"><FrameTitle>{mine ? '任务交付' : '任务队列'}</FrameTitle><FrameDescription>共 {rows.length} 项任务</FrameDescription></div>
        <div className={mine ? 'flex items-center gap-2' : 'flex min-w-0 flex-wrap items-center gap-2 max-sm:w-full'}>
          {!mine && <>{search}<Button type="button" variant={filter === '已逾期' ? 'secondary' : 'outline'} aria-pressed={filter === '已逾期'}
            onClick={() => setFilter(filter === '已逾期' ? '全部' : '已逾期')}><Funnel />仅逾期</Button></>}
          <Button type="button" onClick={() => edit({ type: canCreate ? 'task' : 'project' })}><Plus />{canCreate ? '新建任务' : '新建项目'}</Button>
        </div>
      </div>
    </FrameHeader>
    <FramePanel className="p-0">
      {mine && <>
        <Tabs value={filter} onValueChange={setFilter} className="overflow-x-auto overflow-y-hidden border-b px-3 py-1">
          <TabsList aria-label="任务状态" variant="line" className="gap-4">
            {statuses.map(key => {
              return <TabsTrigger key={key} value={key}>{key}<Badge variant="secondary">
                {key === '全部' ? filtered.length : filtered.filter(t => key === '已逾期' ? late(t, today) : status(t) === key).length}
              </Badge></TabsTrigger>
            })}
          </TabsList>
        </Tabs>
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <Select value={priority} onValueChange={setPriority}>
              <SelectTrigger aria-label="优先级筛选"><Funnel /><SelectValue /></SelectTrigger>
              <SelectContent><SelectItem value="all">筛选</SelectItem>
                {Object.entries(priorities).map(([key, label]) => <SelectItem key={key} value={key}>{label}优先级</SelectItem>)}
              </SelectContent>
            </Select>
            {search}
            {filteredOut && <Button type="button" variant="ghost" size="icon-sm" aria-label="清除筛选" onClick={clear}><X /></Button>}
          </div>
          <ViewControls view={view} storageKey={storageKey} change={setView} />
        </div>
      </>}
      {visible.length ? <DataGrid table={table} recordCount={visible.length} i18n={{ labels }} tableLayout={{ dense, width: 'fixed' }}
        tableClassNames={{ base: hidden.length > 1 ? 'min-w-[620px]' : 'min-w-[880px]' }}>
        <DataGridScrollArea orientation="horizontal" role="region" aria-label="任务列表"><DataGridTable /></DataGridScrollArea>
        <div className="border-t p-3"><DataGridPagination sizes={[5, 10, 20, 50]} info="{from}–{to} / {count}" /></div>
      </DataGrid> : <EmptyState title={filteredOut ? '没有匹配的任务' : mine ? '暂时没有分给你的任务' : '还没有任务'}
        action={filteredOut ? <Button type="button" variant="outline" onClick={clear}>清除筛选</Button>
          : <Button type="button" variant="outline" onClick={() => edit({ type: canCreate ? 'task' : 'project' })}>{canCreate ? '新建任务' : '新建项目'}</Button>} />}
    </FramePanel>
  </Frame>
}
