import { useMemo, useState, type ReactNode } from 'react'
import type { Element } from 'hast'
import { ClipboardCopy, CodeXml, Download, Maximize2 } from 'lucide-react'
import { type ColumnDef, useTable } from '@tanstack/react-table'
import { DataGrid, dataGridFeatures, type DataGridFeatures } from '@/components/reui/data-grid/data-grid'
import { DataGridColumnHeader } from '@/components/reui/data-grid/data-grid-column-header'
import { DataGridTable } from '@/components/reui/data-grid/data-grid-table'
import { DialogContent } from '@/components/dialog-content'
import { Dialog, DialogTrigger, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import { Table } from '@/components/ui/table'
import { copyContent, downloadContent } from './actions'
import { serializeTable, tableRows } from './table'

function ExpandedTable({ rows }: { rows: string[][] }) {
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

export function TableView({ node, children, assistant }: { assistant?: boolean; node?: Element; children: ReactNode }) {
  const rows = useMemo(() => node ? tableRows(node) : [], [node])
  if (!node || !rows[0]?.length) return <Table>{children}</Table>
  const preview = assistant && rows.length > 21
  return <div data-table-preview={preview || undefined} className="flex min-w-0 flex-col gap-1">
    <div className="flex items-center justify-end gap-1">
      <span className="mr-auto text-xs tabular-nums text-muted-foreground">{rows.length - 1} 行 · {rows[0].length} 列</span>
      <Button type="button" size="icon-xs" variant="ghost" aria-label="复制到 Excel" title="复制到 Excel"
        onClick={() => copyContent(serializeTable(rows, 'tsv'), '表格，可粘贴到 Excel')}><ClipboardCopy /></Button>
      <Button type="button" size="icon-xs" variant="ghost" aria-label="复制 Markdown 表格" title="复制 Markdown 表格"
        onClick={() => copyContent(serializeTable(tableRows(node, true), 'markdown'), 'Markdown 表格')}><CodeXml /></Button>
      <Button type="button" size="icon-xs" variant="ghost" aria-label="下载 CSV" title="下载 CSV"
        onClick={() => downloadContent(serializeTable(rows, 'csv'), 'table.csv', 'text/csv')}><Download /></Button>
      <Dialog>
        <DialogTrigger asChild><Button type="button" size={preview ? 'sm' : 'icon-xs'} variant="ghost"
            aria-label={preview ? undefined : '放大表格'} title="放大表格">
            <Maximize2 />{preview && '查看全部 ' + (rows.length - 1) + ' 行'}
          </Button></DialogTrigger>
        <DialogContent className="flex min-w-0 flex-col overflow-hidden sm:max-w-[94vw]" aria-describedby={undefined}>
          <DialogTitle>表格详情</DialogTitle>
          <ExpandedTable rows={rows} />
        </DialogContent>
      </Dialog>
    </div>
    <Table>{children}</Table>
  </div>
}
