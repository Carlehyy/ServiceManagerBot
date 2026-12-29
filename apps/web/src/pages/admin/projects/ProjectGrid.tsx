import { useMemo, useState } from 'react'
import { useTable, type ColumnDef } from '@tanstack/react-table'
import { ChevronRight } from 'lucide-react'
import { Badge } from '@/components/reui/badge'
import { DataGrid, dataGridFeatures, type DataGridFeatures } from '@/components/reui/data-grid/data-grid'
import { DataGridPagination } from '@/components/reui/data-grid/data-grid-pagination'
import { DataGridScrollArea } from '@/components/reui/data-grid/data-grid-scroll-area'
import { DataGridTable } from '@/components/reui/data-grid/data-grid-table'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import { useIsMobile } from '@/hooks/use-mobile'
import { Person } from './MemberPicker'
import { editable, phaseNames, type Editor } from './model'
import type { portfolio } from './portfolio'

type Item = ReturnType<typeof portfolio>['items'][number]
type Props = {
  items: Item[]
  go: (id: string) => void
  edit: (editor: Editor) => void
  risks: (id: string) => void
  onPageChange: () => void
}

function Status({ item, risks }: { item: Item } & Pick<Props, 'risks'>) {
  const { project, stats, pastTarget, issues, overdue } = item
  if (!issues.length) {
    return editable(project) && stats.ready ? (
      <Badge variant="success-light">已完成</Badge>
    ) : (
      <Badge variant="outline">{phaseNames[project.phase ?? 'planning']}</Badge>
    )
  }
  const label = pastTarget
    ? '已过目标日'
    : stats.overdue
      ? stats.overdue + ' 项逾期'
      : stats.blocked
        ? stats.blocked + ' 项受阻'
        : issues.some((i) => i.delay) ? '晚于里程碑' : '超出目标日'
  return (
    <div className="relative inline-flex items-center">
      <Badge variant={overdue ? 'destructive-light' : 'warning-light'}>{label}</Badge>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        className="after:absolute after:inset-0 after:cursor-pointer"
        aria-label={project.name + '，' + label + '，查看全部风险'}
        onClick={() => risks(project.id)}
      >
        <ChevronRight />
      </Button>
    </div>
  )
}

function Milestone({ item, edit }: { item: Item } & Pick<Props, 'edit'>) {
  const { project, stats } = item
  const task = editable(project) && project.tasks.find((t) => t.id === stats.nextMilestone)
  if (!task)
    return (
      <span className="text-muted-foreground">
        {stats.milestones && stats.achieved === stats.milestones ? '全部达成' : '—'}
      </span>
    )
  return (
    <Button
      type="button"
      size="xs"
      variant="ghost"
      className="max-w-full"
      title={[task.title, task.due, '里程碑 ' + stats.achieved + '/' + stats.milestones].filter(Boolean).join(' · ')}
      onClick={() => edit({ type: 'detail', task: { ...task, project } })}
    >
      <span className="truncate">{task.title}</span>
      <Badge className="md:hidden" variant="info-light">里程碑</Badge>
    </Button>
  )
}

function Rate({ project, stats }: Item) {
  const value = stats.progress
  if (value === null) return <span className="text-muted-foreground">暂无任务</span>
  const label = value + '%，一级任务已完成 ' + stats.rootCompleted + '/' + stats.rootTotal
  return (
    <div className="flex min-w-0 items-center gap-2" title={label}>
      <Progress value={value} aria-label={project.name + ' 项目进度'} aria-valuenow={value} aria-valuetext={label} />
      <span className="min-w-10 text-end text-xs font-medium tabular-nums">{value}%</span>
    </div>
  )
}

const pageSizes = [8, 16, 32, 50]
const labels = {
  rowsPerPage: '每页',
  nextPage: '下一页',
  previousPage: '上一页',
  goToPage: (page: number) => '第 ' + page + ' 页',
  empty: '暂无项目',
}

const secondaryColumn = {
  headerClassName: '@max-[54rem]/projects:hidden',
  cellClassName: '@max-[54rem]/projects:hidden',
}

export function ProjectGrid({ items, go, edit, risks, onPageChange }: Props) {
  const mobile = useIsMobile()
  const columns = useMemo<ColumnDef<DataGridFeatures, Item>[]>(
    () => [
      {
        id: 'name',
        header: '项目名称',
        size: 225,
        cell: ({ row }) => {
          const { project } = row.original
          return (
            <div className="flex min-w-0 flex-col items-start gap-1">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="max-w-full"
                title={project.name}
                onClick={() => go(project.id)}
              >
                <span className="truncate">{project.name}</span>
                <ChevronRight />
              </Button>
              <div className="flex max-w-full flex-wrap items-center gap-x-2 ps-2 text-xs text-muted-foreground @min-[54rem]/projects:hidden">
                <span className="truncate">{project.owner.name}</span>
                {project.target && <span>目标日 {project.target}</span>}
              </div>
            </div>
          )
        },
      },
      {
        id: 'owner',
        header: '负责人',
        meta: secondaryColumn,
        size: 125,
        cell: ({ row }) => <Person member={row.original.project.owner} />,
      },
      { id: 'status', header: '状态 / 风险', size: 135, cell: ({ row }) => <Status item={row.original} risks={risks} /> },
      { id: 'milestone', header: '下一里程碑', size: 190, cell: ({ row }) => <Milestone item={row.original} edit={edit} /> },
      {
        id: 'target',
        header: '目标日期',
        meta: secondaryColumn,
        size: 115,
        cell: ({ row }) => <span className="tabular-nums">{row.original.project.target || '—'}</span>,
      },
      { id: 'progress', header: '项目进度', size: 155, cell: ({ row }) => <Rate {...row.original} /> },
    ],
    [go, edit, risks],
  )
  const [pagination, setPagination] = useState({ pageIndex: 0, pageSize: pageSizes[0] })
  // Live refresh or completion can remove the last page. Keep the current page when it still exists.
  const last = Math.max(0, Math.ceil(items.length / pagination.pageSize) - 1)
  if (pagination.pageIndex > last) setPagination({ ...pagination, pageIndex: last })
  const table = useTable({
    features: dataGridFeatures,
    columns,
    data: items,
    getRowId: (item) => item.project.id,
    enableSorting: false,
    autoResetPageIndex: false,
    state: { pagination },
    onPaginationChange: (update) => {
      setPagination(update)
      onPageChange()
    },
  })
  return (
    <DataGrid
      table={table}
      recordCount={items.length}
      i18n={{ labels }}
      tableLayout={{ dense: true, width: 'fixed' }}
      tableClassNames={{ base: 'min-w-[580px]' }}
    >
      {mobile ? (
        <div className="flex min-w-0 flex-col divide-y">
          {table.getRowModel().rows.map(({ original: item }) => (
            <div key={item.project.id} className="flex min-w-0 flex-col items-start gap-2 p-3">
              <Button type="button" size="sm" variant="ghost" className="max-w-full" onClick={() => go(item.project.id)}>
                <span className="truncate">{item.project.name}</span>
                <ChevronRight />
              </Button>
              <div className="flex max-w-full flex-wrap items-center gap-2 text-xs">
                <Person member={item.project.owner} />
                <Status item={item} risks={risks} />
                {item.project.target && <span>目标日 {item.project.target}</span>}
              </div>
              {!!item.stats.milestones && <Milestone item={item} edit={edit} />}
              <div className="w-full">
                <Rate {...item} />
              </div>
            </div>
          ))}
        </div>
      ) : (
        <DataGridScrollArea orientation="horizontal" role="region" aria-label="项目进展清单">
          <DataGridTable />
        </DataGridScrollArea>
      )}
      {items.length > pageSizes[0] && (
        <div className="border-t p-3">
          <DataGridPagination sizes={pageSizes} info="{from}–{to} / {count}" moreLimit={3} />
        </div>
      )}
    </DataGrid>
  )
}
