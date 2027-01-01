import { useState } from 'react'
import { Columns3, Download, ListFilter, X } from 'lucide-react'
import { useDownload } from '@/components/office/useDownload'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Field, FieldError, FieldLabel } from '@/components/ui/field'
import { copyContent, downloadContent } from './actions'
import { serializeTable } from './table'
import { filterError, missingUnitLabel, operators, projectRows, statistics, type Field as Column, type Filter, type RecordRow } from './tableAnalysis'

export function Choice({ label, value, options, change }: {
  label: string; value: string; options: string[][]; change: (value: string) => void
}) {
  return <Select value={value} onValueChange={change}>
    <SelectTrigger className="min-w-0 max-w-full" aria-label={label}><SelectValue /></SelectTrigger>
    <SelectContent position="popper" className="max-w-[min(24rem,80vw)]">
      {options.map(([key, name]) => <SelectItem key={key} value={key}><span className="truncate">{name}</span></SelectItem>)}
    </SelectContent>
  </Select>
}

export function columnOptions(fields: Column[]) {
  return fields.map(f => [String(f.index), f.name])
}

const initial = (field: Column): Filter => ({
  index: field.index, op: field.kind === 'text' ? 'contains' : 'between', from: '', to: '',
})

function condition(filter: Filter, field: Column) {
  const { op, from, to } = filter
  const unit = missingUnitLabel(field) ? '（' + field.unit + '）' : ''
  const label = op === 'between' ? from + ' – ' + to : operators[op] + (from && ' ' + from)
  return field.name + unit + ' ' + label
}

export function Filters({ fields, filters, change, reset, searching }: {
  fields: Column[]; filters: Filter[]; change: (filters: Filter[]) => void; reset: () => void; searching: boolean
}) {
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState(() => initial(fields[0]))
  const [error, setError] = useState('')
  const field = fields[draft.index]
  const typed = field.kind !== 'text'
  const choices = typed ? ['between', 'gt', 'lt', 'equal', 'valid', 'invalid', 'empty', 'filled'] : ['contains', 'equal', 'empty', 'filled']
  const requiresValue = ['between', 'gt', 'lt', 'contains', 'equal'].includes(draft.op)
  const select = (index: number) => {
    setError('')
    setDraft(filters.find(f => f.index === index) ?? initial(fields[index]))
  }
  const input = (key: 'from' | 'to', label: string) => <Field>
    <FieldLabel>{label}{field.unit && '（' + field.unit + '）'}</FieldLabel>
    <Input type={field.kind === 'date' ? 'date' : 'text'} aria-label={label}
      className="min-w-0" value={draft[key]} aria-invalid={!!error} onChange={e => {
        setDraft({ ...draft, [key]: e.target.value })
        setError('')
      }} />
  </Field>
  return <>
    <Popover open={open} onOpenChange={next => {
      if (next) select(fields.find(f => !filters.some(active => active.index === f.index))?.index ?? 0)
      setOpen(next)
    }}>
      <PopoverTrigger asChild><Button type="button" variant="outline"><ListFilter data-icon="inline-start" />筛选{filters.length || ''}</Button></PopoverTrigger>
      <PopoverContent align="start" collisionPadding={12} className="max-h-[var(--radix-popover-content-available-height)] max-w-[90vw] overflow-auto">
        <form className="flex min-w-0 flex-col gap-3" onSubmit={event => {
          event.preventDefault()
          const message = filterError(field, draft)
          if (message) return setError(message)
          change([...filters.filter(f => f.index !== field.index), draft])
          setOpen(false)
        }}>
          <Field>
            <FieldLabel>筛选列</FieldLabel>
            <Choice label="筛选列" value={String(field.index)} options={columnOptions(fields)} change={value => select(Number(value))} />
          </Field>
          <Field>
            <FieldLabel>条件</FieldLabel>
            <Choice label="筛选条件" value={draft.op} options={choices.map(op => [op, operators[op as Filter['op']]])}
              change={op => { setDraft({ ...draft, op: op as Filter['op'], from: '', to: '' }); setError('') }} />
          </Field>
          {requiresValue && input('from', draft.op === 'between' ? '起始值' : '筛选值')}
          {draft.op === 'between' && input('to', '结束值')}
          {error && <FieldError>{error}</FieldError>}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => setOpen(false)}>取消</Button>
            <Button type="submit">应用筛选</Button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
    {(filters.length > 0 || searching) && <Button type="button" variant="ghost" onClick={reset}>清空筛选</Button>}
  </>
}

export function ActiveFilters({ fields, filters, change }: {
  fields: Column[]; filters: Filter[]; change: (filters: Filter[]) => void
}) {
  if (!filters.length) return null
  return <div className="flex max-h-24 shrink-0 flex-wrap gap-1 overflow-auto">
    {filters.map(f => {
      const text = condition(f, fields[f.index])
      return <Button key={f.index} type="button" size="sm" variant="secondary" className="max-w-full"
        aria-label={'移除筛选 ' + text} title={text} onClick={() => change(filters.filter(item => item !== f))}>
        <span className="truncate">{text}</span><X data-icon="inline-end" />
      </Button>
    })}
  </div>
}

export function Columns({ fields, hidden, change }: {
  fields: Column[]; hidden: number[]; change: (indices: number[]) => void
}) {
  return <DropdownMenu>
    <DropdownMenuTrigger asChild><Button type="button" variant="outline" aria-label="显示列" title="显示列" size="icon"><Columns3 /></Button></DropdownMenuTrigger>
    <DropdownMenuContent align="end" className="w-56">
      {fields.map(f => {
        const shown = !hidden.includes(f.index)
        return <DropdownMenuCheckboxItem key={f.index} checked={shown} disabled={shown && hidden.length + 1 === fields.length}
          onSelect={event => event.preventDefault()} onCheckedChange={() => change(shown ? [...hidden, f.index] : hidden.filter(i => i !== f.index))}>
          <span className="truncate">{f.name}</span>
        </DropdownMenuCheckboxItem>
      })}
      <DropdownMenuSeparator />
      <DropdownMenuItem onSelect={() => change([])}>显示全部列</DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
}

export function Results({ rows, current, visible, limited }: { limited?: boolean; rows: string[][]; current: RecordRow[]; visible: Column[] }) {
  const { busy, excel } = useDownload()
  const selection = () => projectRows(current, visible, rows[0])
  return <DropdownMenu>
    <DropdownMenuTrigger asChild><Button type="button" variant="outline" disabled={busy}><Download data-icon="inline-start" />导出</Button></DropdownMenuTrigger>
    <DropdownMenuContent align="end" className="w-60">
      <DropdownMenuItem disabled={!current.length} onSelect={() => downloadContent(serializeTable(selection(), 'csv'), 'results.csv', 'text/csv')}>
        当前结果 CSV · {current.length} 行 {visible.length} 列
      </DropdownMenuItem>
      <DropdownMenuItem disabled={!current.length} onSelect={() => void excel('results', { name: '当前结果', rows: selection() })}>
        当前结果 Excel · {current.length} 行 {visible.length} 列
      </DropdownMenuItem>
      <DropdownMenuItem disabled={!current.length} onSelect={() => copyContent(serializeTable(selection(), 'tsv'), '当前结果，可粘贴到 Excel')}>
        复制当前结果到 Excel
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem onSelect={() => downloadContent(serializeTable(rows, 'csv'), 'table.csv', 'text/csv')}>
        {limited ? '全部预览行' : '全部数据'} CSV · {rows.length - 1} 行
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => void excel('table', { name: limited ? '预览数据' : '全部数据', rows })}>
        {limited ? '全部预览行' : '全部数据'} Excel · {rows.length - 1} 行
      </DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
}

export function Summary({ fields, data }: { fields: Column[]; data: RecordRow[] }) {
  const [index, setIndex] = useState<number>()
  const numeric = fields.filter(f => f.kind === 'number')
  const field = numeric.find(f => f.index === index) ?? numeric[0]
  const mixed = fields.filter(f => f.mixed)
  if (!field && !mixed.length) return null
  const stats = field && statistics(data, field)
  return <div className="flex shrink-0 flex-col gap-1">
    {field && <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 text-sm tabular-nums">
      <div className="flex min-w-0 max-w-full items-center gap-2">
        <span className="shrink-0 text-muted-foreground">统计</span>
        <Choice label="统计列" value={String(field.index)} options={columnOptions(numeric)} change={v => setIndex(Number(v))} />
      </div>
      {stats ? <>
        {[['合计', stats.sum], ['平均', stats.average], ['最小', stats.min], ['最大', stats.max]].map(([label, value]) =>
          <span className="wrap-anywhere" key={label}><span className="text-muted-foreground">{label} </span>{value}{field.unit}</span>)}
        {stats.count < data.length && <span className="text-xs text-muted-foreground">已排除 {data.length - stats.count} 行缺失或无效值</span>}
      </> : <span className="text-muted-foreground">无有效数值</span>}
    </div>}
    {!!mixed.length && <span className="truncate text-xs text-muted-foreground" title={mixed.map(f => f.name).join('、')}>
      {mixed.map(f => f.name).join('、')} 的单位或类型不一致，按文本处理
    </span>}
  </div>
}
