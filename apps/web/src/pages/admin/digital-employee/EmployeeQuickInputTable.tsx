import type { ComponentProps, ReactNode } from 'react'
import { useTable, type ColumnDef } from '@tanstack/react-table'
import { DataGrid, dataGridFeatures, type DataGridFeatures } from '@/components/reui/data-grid/data-grid'
import { DataGridScrollArea } from '@/components/reui/data-grid/data-grid-scroll-area'
import { DataGridTableDndRowHandle, DataGridTableDndRows } from '@/components/reui/data-grid/data-grid-table-dnd-rows'
import { Frame, FramePanel } from '@/components/reui/frame'
import type { EmployeeQuickInput } from '../../../../../smbot/src/admin/employee-quick-input-contract'

type TableProps = {
  items: EmployeeQuickInput[]
  saving: boolean
  actions: (item: EmployeeQuickInput, index: number) => ReactNode
  sorting: Omit<ComponentProps<typeof DataGridTableDndRows>, 'dataIds'>
}

export function EmployeeQuickInputTable({ items, saving, actions, sorting }: TableProps) {
  const columns: ColumnDef<DataGridFeatures, EmployeeQuickInput>[] = [
    {
      id: 'handle', header: () => <span className="sr-only">排序</span>,
      meta: { headerClassName: 'w-12', cellClassName: 'text-center' },
      cell: () => <DataGridTableDndRowHandle className="touch-none" disabled={saving || items.length < 2}
        disabledLabel={saving ? '正在保存' : '只有一条快捷内容'} />,
    },
    {
      id: 'position', header: '序号',
      meta: { headerClassName: 'w-14 text-center', cellClassName: 'text-center text-muted-foreground tabular-nums' },
      cell: ({ row }) => '#' + (row.index + 1),
    },
    {
      id: 'title', header: '标题',
      meta: { headerClassName: 'w-32 text-left', cellClassName: 'max-w-32 whitespace-normal' },
      cell: ({ row }) => <span className="line-clamp-2 wrap-anywhere font-medium" title={row.original.title}>{row.original.title}</span>,
    },
    {
      id: 'content', header: '正文预览',
      meta: { headerClassName: 'text-left', cellClassName: 'max-w-64 whitespace-normal' },
      cell: ({ row }) => <span className="line-clamp-2 wrap-anywhere text-muted-foreground">{row.original.content}</span>,
    },
    {
      id: 'actions', header: '操作',
      meta: { headerClassName: 'w-24 text-center', cellClassName: 'text-center' },
      cell: ({ row }) => actions(row.original, row.index),
    },
  ]
  // 表格、拖拽目标和快捷菜单共用完整的个人顺序。
  const table = useTable({
    features: dataGridFeatures, data: items, columns, getRowId: item => item.id,
    enableSorting: false, manualPagination: true, autoResetPageIndex: false, rowCount: items.length,
  })

  return <Frame dense>
    <FramePanel className="p-0">
      <DataGrid table={table} recordCount={items.length} tableLayout={{ width: 'auto', rowsDraggable: true }}
        i18n={{ labels: { dragToReorderRow: '拖拽排序' } }}>
        <DataGridScrollArea orientation="horizontal" role="region" aria-label="快捷内容列表" aria-busy={saving}>
          <DataGridTableDndRows dataIds={items.map(item => item.id)} {...sorting} />
        </DataGridScrollArea>
      </DataGrid>
    </FramePanel>
  </Frame>
}
