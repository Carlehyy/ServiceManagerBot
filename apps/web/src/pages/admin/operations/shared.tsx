import { useId, useState, type ReactNode } from 'react'
import { useTable, type ColumnDef } from '@tanstack/react-table'
import { Badge } from '@/components/reui/badge'
import { dataGridFeatures, DataGrid, type DataGridFeatures } from '@/components/reui/data-grid/data-grid'
import { DataGridPagination } from '@/components/reui/data-grid/data-grid-pagination'
import { DataGridScrollArea } from '@/components/reui/data-grid/data-grid-scroll-area'
import { DataGridTable } from '@/components/reui/data-grid/data-grid-table'
import { FrameFooter, FramePanel } from '@/components/reui/frame'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Field, FieldLabel } from '@/components/ui/field'
import { EmptyState } from '@/components/layout'
export type {
  Overview,
  Detail,
  Issue,
  SampleRow,
  CaseRef,
  Original,
  Finding,
} from '../../../../../smbot/src/operations/contract'
export const root = '/api/admin/operations'
export const time = (at?: number) =>
  at
    ? new Date(at).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    : '暂无'
export type Save = (cmd: Record<string, unknown>) => Promise<void>
export const verdictLabel = (v?: string) => (v === '待核实' ? '证据不足' : (v ?? '未分析'))
export function Status({ value }: { value: string }) {
  const variant = ['已验证', '正常', '改善'].includes(value)
    ? 'success-light'
    : ['疑似复发', '高', '问题'].includes(value)
      ? 'destructive-light'
      : ['待复核', '中', '疑似问题', '证据不足'].includes(value)
        ? 'warning-light'
        : value === '误报' || value === '低'
          ? 'secondary'
          : 'info-light'
  return <Badge variant={variant}>{value}</Badge>
}

export function Choice({
  label,
  value,
  options,
  change,
  visible = false,
}: {
  label: string
  value: string
  options: (string | { value: string; label: string })[]
  change: (v: string) => void
  visible?: boolean
}) {
  const id = useId()
  const select = (
    <Select value={value} onValueChange={change}>
      <SelectTrigger id={id} aria-label={label} className={visible ? 'w-full min-w-0' : 'min-w-0'}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent position="popper" className="max-w-[calc(100vw-3rem)]">
        <SelectGroup>
          {options.map((item) => {
            const option = typeof item === 'string' ? { label: item, value: item } : item
            return (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            )
          })}
        </SelectGroup>
      </SelectContent>
    </Select>
  )
  return visible ? (
    <Field>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      {select}
    </Field>
  ) : (
    select
  )
}

export type Column<T> = [string, number, (item: T) => ReactNode]
const labels = {
  loading: '正在加载',
  empty: '暂无数据',
  rowsPerPage: '每页行数',
  previousPage: '上一页',
  nextPage: '下一页',
  goToPage: (page: number) => '转到第 ' + page + ' 页',
  paginationEllipsis: '…',
}
export function Grid<T extends object>({
  rows,
  columns,
  title,
  empty,
  desc,
}: {
  rows: T[]
  columns: Column<T>[]
  title: string
  empty: string
  desc?: string
}) {
  const [index, setIndex] = useState(0)
  const pageSize = 10,
    pageIndex = Math.min(index, Math.max(0, Math.ceil(rows.length / pageSize) - 1))
  const defs: ColumnDef<DataGridFeatures, T>[] = columns.map(([header, size, render]) => ({
    id: header,
    header,
    size,
    cell: ({ row }) => render(row.original),
  }))
  const table = useTable({
    features: dataGridFeatures,
    data: rows.slice(pageIndex * pageSize, (pageIndex + 1) * pageSize),
    columns: defs,
    enableSorting: false,
    manualPagination: true,
    autoResetPageIndex: false,
    rowCount: rows.length,
    state: { pagination: { pageSize, pageIndex } },
    onPaginationChange: (next) =>
      setIndex((typeof next === 'function' ? next({ pageIndex, pageSize }) : next).pageIndex),
  })
  if (!rows.length)
    return (
      <FramePanel>
        <EmptyState title={empty} desc={desc} />
      </FramePanel>
    )
  return (
    <>
      <FramePanel className="p-0">
        <DataGrid table={table} recordCount={rows.length} i18n={{ labels }} tableClassNames={{ base: 'min-w-[780px]' }}>
          <DataGridScrollArea orientation="horizontal" role="region" aria-label={title}>
            <DataGridTable />
          </DataGridScrollArea>
        </DataGrid>
      </FramePanel>
      {rows.length > pageSize && (
        <FrameFooter>
          <DataGrid table={table} recordCount={rows.length} i18n={{ labels }}>
            <DataGridPagination sizes={[pageSize]} info="共 {count} 条" />
          </DataGrid>
        </FrameFooter>
      )}
    </>
  )
}
