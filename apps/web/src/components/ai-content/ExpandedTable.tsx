import { useMemo, useState } from 'react'
import { type ColumnDef, useTable } from '@tanstack/react-table'
import { DataGrid, dataGridFeatures, type DataGridFeatures } from '@/components/reui/data-grid/data-grid'
import { DataGridColumnHeader } from '@/components/reui/data-grid/data-grid-column-header'
import { DataGridTable } from '@/components/reui/data-grid/data-grid-table'
import { Input } from '@/components/ui/input'

export default function ExpandedTable({ rows }: { rows: string[][] }) {
  const [query, setQuery] = useState('')
  const data = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    return rows.slice(1).filter(row => !keyword || row.some(value => value.toLowerCase().includes(keyword)))
  }, [query, rows])
  const columns = useMemo<ColumnDef<DataGridFeatures, string[]>[]>(() =>
    rows[0]!.map((name, i) => ({
      id: 'column-' + i,
      accessorFn: row => row[i] ?? '',
      header: ({ column }) => <DataGridColumnHeader column={column} title={name || '第 ' + (i + 1) + ' 列'} />,
      cell: ({ row }) => <span className="whitespace-normal wrap-anywhere">{row.original[i]}</span>,
    })), [rows])
  const table = useTable({ features: dataGridFeatures, data, columns, manualPagination: true })
  return <>
    <Input type="search" value={query} onChange={event => setQuery(event.target.value)}
      aria-label="筛选表格" placeholder="搜索所有列" />
    <div className="min-h-0 min-w-0 overflow-auto">
      <DataGrid table={table} recordCount={data.length}
        i18n={{ labels: { sortAscending: '升序', sortDescending: '降序', empty: '没有匹配的行' } }}>
        <DataGridTable />
      </DataGrid>
    </div>
  </>
}
