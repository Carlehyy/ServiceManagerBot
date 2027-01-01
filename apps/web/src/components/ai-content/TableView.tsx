import { lazy, Suspense, useMemo, type ReactNode } from 'react'
import type { Element } from 'hast'
import { ClipboardCopy, CodeXml, Download, Maximize2 } from 'lucide-react'
import { Spinner } from '@/components/spinner'
import { DialogContent } from '@/components/dialog-content'
import { Dialog, DialogTrigger, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Table } from '@/components/ui/table'
import { copyContent, downloadContent } from './actions'
import { serializeTable, tableRows } from './table'

const ExpandedTable = lazy(() => import('./ExpandedTable'))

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
      <TableDialog rows={rows} preview={preview} />
    </div>
    <Table>{children}</Table>
  </div>
}

export function TableDialog({ rows, label, preview, limited, chartUnit }: {
  rows: string[][]; label?: string; preview?: boolean; limited?: boolean; chartUnit?: string
}) {
  return <Dialog>
    <DialogTrigger asChild>
      <Button type="button" size={preview || label ? 'sm' : 'icon-xs'} variant="ghost"
        aria-label={preview || label ? undefined : '放大表格'} title="放大表格">
        <Maximize2 />{label ?? (preview && '查看全部 ' + (rows.length - 1) + ' 行')}
      </Button>
    </DialogTrigger>
    <DialogContent className="flex min-w-0 flex-col overflow-hidden sm:max-w-[94vw] xl:max-w-6xl" aria-describedby={undefined}
      onOpenAutoFocus={event => {
        event.preventDefault()
        if (event.currentTarget instanceof HTMLElement) event.currentTarget.querySelector('h2')?.focus()
      }}>
      <DialogTitle tabIndex={-1}>表格详情</DialogTitle>
      <Suspense fallback={<Spinner aria-label="正在加载表格详情" />}><ExpandedTable key={JSON.stringify(rows[0])} rows={rows} limited={limited} chartUnit={chartUnit} /></Suspense>
    </DialogContent>
  </Dialog>
}
