import { lazy, Suspense, useMemo, useState } from 'react'
import { type ColumnDef, type SortingState, useTable } from '@tanstack/react-table'
import { ChartNoAxesCombined, Table2 } from 'lucide-react'
import { Frame, FramePanel } from '@/components/reui/frame'
import { DataGrid, dataGridFeatures, type DataGridFeatures } from '@/components/reui/data-grid/data-grid'
import { DataGridColumnHeader } from '@/components/reui/data-grid/data-grid-column-header'
import { DataGridPagination } from '@/components/reui/data-grid/data-grid-pagination'
import { DataGridTable } from '@/components/reui/data-grid/data-grid-table'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/spinner'
import { ActiveFilters, Columns, Filters, Results, Summary } from './TableControls'
import { analyze, orderRows, selectRows, type Field, type Filter, type RecordRow } from './tableAnalysis'

const AnalysisChart = lazy(() => import('./AnalysisChart'))
const labels = {
  sortAscending: '升序', sortDescending: '降序', empty: '没有匹配的行',
  pinColumnStart: '固定到左侧', pinColumnEnd: '固定到右侧', unpinColumn: (name: string) => '取消固定' + name,
  rowsPerPage: '每页', previousPage: '上一页', nextPage: '下一页', goToPage: (page: number) => '第 ' + page + ' 页',
}

function Grid({ fields, data, sorting, change }: {
  fields: Field[]; data: RecordRow[]; sorting: SortingState; change: (sort: SortingState) => void
}) {
  const columns = useMemo<ColumnDef<DataGridFeatures, RecordRow>[]>(() => fields.map((f, i) => ({
    id: String(f.index), accessorFn: row => row.cells[f.index] ?? '',
    size: i ? 158 : 134, enablePinning: !i, meta: f.kind === 'number' ? {
      cellClassName: 'text-end tabular-nums', headerClassName: '[&>div]:justify-end',
    } : undefined,
    header: ({ column }) => <div title={f.name} className="flex min-w-0 items-center">
      <DataGridColumnHeader column={column} title={f.name} className="max-w-full truncate" />
    </div>,
    cell: ({ row }) => <span className="whitespace-pre-wrap wrap-anywhere">{row.original.cells[f.index]}</span>,
  })), [fields])
  const table = useTable({
    features: dataGridFeatures, data, columns, manualSorting: true, enableMultiSort: false,
    initialState: { pagination: { pageIndex: 0, pageSize: 50 }, columnPinning: { start: [String(fields[0].index)], end: [] } },
    state: { sorting }, onSortingChange: update => change(typeof update === 'function' ? update(sorting) : update),
  })
  return <DataGrid table={table} recordCount={data.length} i18n={{ labels }}
    tableLayout={{ headerSticky: true, columnsPinnable: true, width: 'fixed' }}>
    <Frame spacing="sm" className="min-w-0 shrink-0">
      <FramePanel className="min-w-0 p-0">
        <div role="region" aria-label="分析表格" tabIndex={0} className="max-h-[55dvh] min-w-0 overflow-auto overscroll-contain">
          <DataGridTable />
        </div>
      </FramePanel>
    </Frame>
    {data.length > 50 && <DataGridPagination sizes={[50, 100, 200]} info="{from}–{to} / {count}" moreLimit={3} />}
  </DataGrid>
}

export default function ExpandedTable({ rows, limited, chartUnit }: { rows: string[][]; limited?: boolean; chartUnit?: string }) {
  const { fields, data } = useMemo(() => analyze(rows, chartUnit), [rows, chartUnit])
  const [query, setQuery] = useState('')
  const [filters, setFilters] = useState<Filter[]>([])
  const [hidden, setHidden] = useState<number[]>([])
  const [sorting, setSorting] = useState<SortingState>([])
  const [chart, setChart] = useState(false)
  const visible = useMemo(() => fields.filter(f => !hidden.includes(f.index)), [fields, hidden])
  const current = useMemo(() => {
    const sort = sorting[0]
    return orderRows(selectRows(data, fields, query, filters), fields, sort && { index: Number(sort.id), desc: sort.desc })
  }, [data, fields, query, filters, sorting])
  const canPlot = visible.length > 1 && visible.some(f => f.kind === 'number')
  return <div className="-mx-1 flex min-h-0 min-w-0 flex-col gap-3 overflow-auto overscroll-contain px-1 py-1">
    {limited && <span className="text-sm text-muted-foreground">仅分析和导出已预览的 {data.length} 行、{fields.length} 列，完整数据请下载原文件。</span>}
    {chart && <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button type="button" variant="outline" onClick={() => setChart(false)}><Table2 data-icon="inline-start" />返回表格</Button>
        <span className="text-xs text-muted-foreground">根据表格绘制 · 不修改原文</span>
      </div>
      <Suspense fallback={<Spinner aria-label="正在加载图表" />}>
        <AnalysisChart fields={visible} current={current} data={data} limited={limited} />
      </Suspense>
    </>}
    <div className={chart ? 'hidden' : 'contents'}>
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        <div className="min-w-32 flex-1 sm:max-w-64">
          <Input type="search" value={query} onChange={e => setQuery(e.target.value)} aria-label="筛选表格" placeholder="搜索所有列" />
        </div>
        <Filters fields={fields} filters={filters} searching={!!query} change={setFilters}
          reset={() => { setQuery(''); setFilters([]) }} />
        <Columns fields={fields} hidden={hidden} change={indices => {
          if (sorting[0] && indices.includes(Number(sorting[0].id))) setSorting([])
          setHidden(indices)
        }} />
        <span className="mr-auto text-xs tabular-nums text-muted-foreground">{current.length} / {data.length} 行</span>
        <Results rows={rows} current={current} visible={visible} limited={limited} />
        {canPlot && <Button type="button" disabled={!current.length} onClick={() => setChart(true)}>
          <ChartNoAxesCombined data-icon="inline-start" />生成图表
        </Button>}
      </div>
      <ActiveFilters fields={fields} filters={filters} change={setFilters} />
      <Summary fields={visible} data={current} />
      <Grid key={visible[0].index} fields={visible} data={current} sorting={sorting} change={setSorting} />
    </div>
  </div>
}
