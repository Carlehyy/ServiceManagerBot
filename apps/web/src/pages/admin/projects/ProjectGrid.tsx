import { useMemo, useState } from 'react'
import { useTable, type ColumnDef, type SortingState } from '@tanstack/react-table'
import { Badge } from '@/components/reui/badge'
import { DataGrid, dataGridFeatures, type DataGridFeatures } from '@/components/reui/data-grid/data-grid'
import { DataGridColumnHeader } from '@/components/reui/data-grid/data-grid-column-header'
import { DataGridPagination } from '@/components/reui/data-grid/data-grid-pagination'
import { DataGridTable } from '@/components/reui/data-grid/data-grid-table'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import { Person } from './MemberPicker'
import { taskDate, type Editor } from './model'
import type { OverviewTask } from './overviewTasks'

const pageSizes = [8, 16, 32, 50]
const labels = {
  rowsPerPage: '每页',
  nextPage: '下一页',
  previousPage: '上一页',
  goToPage: (page: number) => '第 ' + page + ' 页',
  empty: '暂无任务',
}
const centered = { headerClassName: 'text-center', cellClassName: 'text-center' }
const centeredSort = { ...centered, headerClassName: 'text-center [&>div]:ms-0 [&>div]:justify-center' }

function Rate({ value, label }: { value: number | null; label: string }) {
  if (value === null) return '—'
  return (
    <div className="mx-auto flex max-w-24 items-center justify-center gap-2 tabular-nums">
      <Progress value={value} aria-label={label} />
      <span className="min-w-9 text-end text-xs">{value}%</span>
    </div>
  )
}

export function ProjectGrid({ items, go, edit, onPageChange }: {
  items: OverviewTask[]
  go: (id: string) => void
  edit: (editor: Editor) => void
  onPageChange: () => void
}) {
  const columns = useMemo<ColumnDef<DataGridFeatures, OverviewTask>[]>(() => [
    {
      id: 'project', header: '项目名称', size: 140,
      cell: ({ row: { original: { task: { project } } } }) => (
        <Button type="button" size="sm" variant="ghost" className="max-w-full" title={project.name} onClick={() => go(project.id)}>
          <span className="truncate">{project.name}</span>
        </Button>
      ),
    },
    {
      id: 'task', header: '任务名称', size: 170,
      cell: ({ row: { original: { task } } }) => (
        <Button type="button" size="sm" variant="ghost" className="max-w-full" title={task.title}
          onClick={() => edit({ type: 'detail', task })}>
          <span className="truncate">{task.title}</span>
        </Button>
      ),
    },
    {
      id: 'owner', header: '负责人', size: 104, meta: centered,
      cell: ({ row: { original: { task } } }) => (
        <div className="flex justify-center"><Person member={task.group ? task.project.owner : task.assignee} /></div>
      ),
    },
    {
      id: 'taskProgress', size: 118, meta: centeredSort,
      accessorFn: ({ task }) => task.progress,
      sortFn: 'basic',
      header: ({ column }) => <DataGridColumnHeader column={column} title="任务进度" />,
      cell: ({ row: { original: { task } } }) => <Rate value={task.progress} label={task.title + ' 任务进度'} />,
    },
    {
      id: 'children', header: '子任务状态', size: 175, meta: centered,
      cell: ({ row: { original: { children } } }) => children ? (
        <div className="flex flex-wrap justify-center gap-1">
          <Badge variant="success-light">完成 {children.completed}</Badge>
          <Badge variant="outline">未完成 {children.open}</Badge>
          <Badge variant={children.overdue ? 'destructive-light' : 'outline'}>逾期 {children.overdue}</Badge>
        </div>
      ) : '—',
    },
    {
      id: 'milestone', header: '下一里程碑', size: 139, meta: centered,
      cell: ({ row: { original: { nextMilestone: task } } }) => task ? (
        <Button type="button" size="sm" variant="ghost" className="max-w-full" title={task.title + ' · ' + task.due}
          onClick={() => edit({ type: 'detail', task })}>
          <span className="truncate">{task.title}</span>
        </Button>
      ) : '—',
    },
    {
      id: 'due', header: '预计完成时间', size: 103, meta: centered,
      cell: ({ row: { original: { task } } }) => task.due ? <time dateTime={task.due} className="tabular-nums">{task.due}</time> : taskDate(task),
    },
    {
      id: 'projectProgress', size: 118, meta: centeredSort,
      accessorFn: ({ projectProgress }) => projectProgress ?? undefined,
      sortFn: 'basic',
      sortUndefined: 'last',
      header: ({ column }) => <DataGridColumnHeader column={column} title="项目进度" />,
      cell: ({ row: { original: { task, projectProgress } } }) => <Rate value={projectProgress} label={task.project.name + ' 项目进度'} />,
    },
  ], [edit, go])
  const [pagination, setPagination] = useState({ pageIndex: 0, pageSize: pageSizes[0] })
  const [sorting, setSorting] = useState<SortingState>([])
  const last = Math.max(0, Math.ceil(items.length / pagination.pageSize) - 1)
  if (pagination.pageIndex > last) setPagination({ ...pagination, pageIndex: last })
  const table = useTable({
    features: dataGridFeatures,
    columns,
    data: items,
    getRowId: ({ task }) => task.id,
    enableMultiSort: false,
    autoResetPageIndex: false,
    state: { pagination, sorting },
    onSortingChange: (update) => {
      setSorting(update)
      setPagination((page) => ({ ...page, pageIndex: 0 }))
    },
    onPaginationChange: (update) => {
      setPagination(update)
      onPageChange()
    },
  })
  return (
    <DataGrid table={table} recordCount={items.length} i18n={{ labels }}
      tableLayout={{ dense: true, width: 'fixed' }} tableClassNames={{ base: 'min-w-[64rem]' }}>
      <div role="region" tabIndex={0} aria-label="任务进展清单" className="no-scrollbar! max-w-full overflow-x-auto">
        <DataGridTable />
      </div>
      {items.length > pageSizes[0] && (
        <div className="border-t p-3">
          <DataGridPagination sizes={pageSizes} info="{from}–{to} / {count}" moreLimit={3} />
        </div>
      )}
    </DataGrid>
  )
}
