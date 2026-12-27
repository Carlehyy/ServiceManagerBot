import { createContext, useContext, type ReactNode } from 'react'
import { useTable, type ColumnDef } from '@tanstack/react-table'
import { DataGrid, dataGridFeatures, type DataGridFeatures } from '@/components/reui/data-grid/data-grid'
import { DataGridTable } from '@/components/reui/data-grid/data-grid-table'
import { DataGridScrollArea } from '@/components/reui/data-grid/data-grid-scroll-area'

interface DocumentRow {
  id: string
  select: ReactNode
  name: ReactNode
  tags: ReactNode
  status: ReactNode
  actions: ReactNode
}

const Selection = createContext<ReactNode>(null)
function SelectionHeader() {
  return useContext(Selection)
}

const columns: ColumnDef<DataGridFeatures, DocumentRow>[] = [
  { id: 'select', header: SelectionHeader, size: 44, cell: ({ row }) => row.original.select },
  { id: 'name', header: '文档名称', size: 320, cell: ({ row }) => row.original.name },
  { id: 'tags', header: '标签', size: 154, cell: ({ row }) => row.original.tags },
  { id: 'status', header: '解析状态', size: 162, cell: ({ row }) => row.original.status },
  { id: 'actions', header: '操作', size: 64, meta: { headerClassName: 'text-right', cellClassName: 'text-right' },
    cell: ({ row }) => row.original.actions },
]

export function DocumentList({ rows, selectAll }: { rows: DocumentRow[]; selectAll: ReactNode }) {
  const table = useTable({
    features: dataGridFeatures, columns, data: rows, getRowId: row => row.id,
    manualPagination: true, enableSorting: false, autoResetPageIndex: false,
  })
  return <div className="@container/list min-w-0">
    <div className="hidden @2xl/list:block">
      <Selection.Provider value={selectAll}>
        <DataGrid table={table} recordCount={rows.length} tableLayout={{ dense: true }}>
          <DataGridScrollArea orientation="horizontal" role="region" aria-label="文档列表">
            <DataGridTable />
          </DataGridScrollArea>
        </DataGrid>
      </Selection.Provider>
    </div>
    <div className="flex items-center gap-3 border-b py-2 text-xs text-muted-foreground @2xl/list:hidden">
      {selectAll}全选当前文档
    </div>
    <ul aria-label="文档列表" className="divide-y @2xl/list:hidden">
      {rows.map(row => <li key={row.id} className="flex min-w-0 items-center gap-3 py-3">
        {row.select}
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          {row.name}
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">{row.status}{row.tags}</div>
        </div>
        {row.actions}
      </li>)}
    </ul>
  </div>
}
