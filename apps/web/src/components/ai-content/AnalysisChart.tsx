import { useRef, useState } from 'react'
import { Area, Bar, CartesianGrid, ComposedChart, LabelList, Line, ReferenceLine, XAxis, YAxis } from 'recharts'
import { ChevronDown, Download } from 'lucide-react'
import { useDownload } from '@/components/office/useDownload'
import { Button } from '@/components/ui/button'
import { ChartContainer, ChartTooltip } from '@/components/ui/chart'
import { Checkbox } from '@/components/ui/checkbox'
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Field, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Choice, columnOptions } from './TableControls'
import { downloadContent } from './actions'
import { palette, plotSvg, savePlot, short } from './plotExport'
import { serializeTable } from './table'
import { buildPlot, chartTypes, decimal, filterValue, missingUnitLabel, orderRows, statistics, type ChartType, type Field as Column, type Plot, type RecordRow } from './tableAnalysis'

type Props = { current: RecordRow[]; data: RecordRow[]; fields: Column[]; limited?: boolean }

function defaults(columns: Column[], x: number) {
  const available = columns.filter(f => f.index !== x)
  return available.filter(f => f.unit === available[0].unit).slice(0, 5).map(f => f.index)
}

export default function AnalysisChart({ fields, data, current, limited }: Props) {
  const numeric = fields.filter(f => f.kind === 'number')
  const [category, setCategory] = useState(() => (fields.find(f => f.kind !== 'number') ?? fields[0]).index)
  const [selection, setSelection] = useState(() => defaults(numeric, category))
  const [type, setType] = useState<ChartType>('bar')
  const [all, setAll] = useState(false)
  const [sort, setSort] = useState('none')
  const x = fields.find(f => f.index === category)!
  const series = numeric.filter(f => selection.includes(f.index))
  const available = numeric.filter(f => f.index !== category)
  const order = sort === 'none' ? undefined : {
    index: sort.startsWith('x') ? x.index : series[0].index, desc: sort.endsWith('desc'),
  }
  const rows = orderRows(all ? data : current, fields, order)
  // The selected fields can be a subset with non-contiguous original indices.
  const plot = buildPlot(rows, x, series, type)
  const scope = (all ? (limited ? '全部预览行' : '全部数据') : '当前结果') + ' · ' + rows.length + ' 行'
  return <>
    <div className="grid shrink-0 grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
      <Field>
        <FieldLabel>图表类型</FieldLabel>
        <Choice label="图表类型" options={Object.entries(chartTypes)} value={type} change={v => setType(v as ChartType)} />
      </Field>
      <Field>
        <FieldLabel>{type === 'horizontal' ? '分类轴' : '横轴'}</FieldLabel>
        <Choice label="分类字段" options={columnOptions(fields.filter(f => f.kind !== 'number' || numeric.length > 1))}
          value={String(category)} change={v => {
            const index = Number(v)
            setCategory(index)
            const kept = selection.filter(i => i !== index)
            setSelection(kept.length ? kept : defaults(numeric, index))
          }} />
      </Field>
      <Field>
        <FieldLabel>数据系列</FieldLabel>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="outline" aria-label="数据系列" className="min-w-0 justify-between">
              <span className="truncate">{series.map(f => f.name).join('、')}</span><ChevronDown data-icon="inline-end" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-60">
            {available.map(f => {
              const checked = selection.includes(f.index)
              return <DropdownMenuCheckboxItem key={f.index} checked={checked} disabled={selection.length === (checked ? 1 : 5)}
                onSelect={e => e.preventDefault()} onCheckedChange={() => setSelection(checked ? selection.filter(i => i !== f.index) : [...selection, f.index])}>
                <span className="truncate">{f.name}</span>
              </DropdownMenuCheckboxItem>
            })}
          </DropdownMenuContent>
        </DropdownMenu>
      </Field>
      <Field>
        <FieldLabel>数据范围</FieldLabel>
        <Choice label="数据范围" value={all ? 'all' : 'current'} change={v => setAll(v === 'all')}
          options={[['current', '当前结果 · ' + current.length + ' 行'], ['all', (limited ? '全部预览行' : '全部数据') + ' · ' + data.length + ' 行']]} />
      </Field>
      <Field>
        <FieldLabel>排序方式</FieldLabel>
        <Choice label="排序方式" value={sort} change={setSort}
          options={[['none', all ? '原始顺序' : '表格顺序'], ['x-asc', '分类升序'], ['x-desc', '分类降序'],
            ['y-asc', series[0].name + '升序'], ['y-desc', series[0].name + '降序']]} />
      </Field>
    </div>
    {plot.points ? <Figure key={type + '-' + series[0].index} plot={plot} rows={rows} series={series} type={type} scope={scope} />
      : <p role="status" className="py-6 text-center text-muted-foreground">{plot.error}</p>}
  </>
}

function Figure({ plot, rows, series, type, scope }: {
  plot: Plot; rows: RecordRow[]; series: Column[]; type: ChartType; scope: string
}) {
  const ref = useRef<HTMLDivElement>(null)
  const { busy, excel, png } = useDownload()
  const [labels, setLabels] = useState(false)
  const [mean, setMean] = useState(false)
  const [target, setTarget] = useState('')
  const horizontal = type === 'horizontal'
  const percent = type === 'percent'
  const stacked = type === 'stacked' || percent
  const dual = plot.axes.length === 2
  const unit = plot.axes[0]
  const value = filterValue(series[0], target)
  const markers = []
  if (target && value !== undefined && !percent) markers.push({ label: '目标', n: Number(decimal(value)), color: 'var(--warning)' })
  if (mean && !percent) markers.push({ label: series[0].name + '平均', n: Number(statistics(rows, series[0])!.average), color: 'var(--muted-foreground)' })
  const legend = series.map((field, i) => {
    const axis = dual ? (plot.lines[i] ? '右轴' : '左轴') : ''
    const role = type === 'combo' ? (plot.lines[i] ? '折线' : '柱形') : ''
    const detail = [axis, role, percent ? '占比 %' : (dual && !field.unit ? '无单位' : missingUnitLabel(field))].filter(Boolean).join(' · ')
    return detail ? field.name + '（' + detail + '）' : field.name
  })
  const title = plot.matrix[0][0] + ' · ' + chartTypes[type]
  const tick = { fill: 'var(--muted-foreground)' }
  const length = rows.length
  const barWidth = !stacked && (type === 'bar' || type === 'combo') ? series.length * (labels ? 56 : 16) : 0
  return <>
    <div className="flex shrink-0 flex-wrap items-center gap-3">
      <FieldLabel className="w-auto"><Checkbox checked={labels} onCheckedChange={v => setLabels(!!v)} />数值标签</FieldLabel>
      {!percent && <>
        <FieldLabel className="w-auto"><Checkbox checked={mean} onCheckedChange={v => setMean(!!v)} />平均线</FieldLabel>
        <div className="w-40">
          <Input value={target} onChange={e => setTarget(e.target.value)} aria-label="目标线"
            placeholder={'目标线' + (dual ? ' · 左轴' : '') + (unit ? '（' + unit + '）' : '')} aria-invalid={!!target && value === undefined} />
        </div>
        {!!target && value === undefined && <span role="status" className="text-xs text-muted-foreground">请输入有效目标值</span>}
      </>}
      <div className="ml-auto flex max-w-full flex-wrap gap-2">
        <Button type="button" variant="outline" aria-label="下载图表数据" onClick={() => downloadContent(serializeTable(plot.matrix, 'csv'), 'chart.csv', 'text/csv')}>
          <Download data-icon="inline-start" />CSV
        </Button>
        <Button type="button" variant="outline" disabled={busy} aria-label="下载图表 Excel"
          onClick={() => excel('chart', { name: title, rows: plot.matrix })}>Excel</Button>
        <Button type="button" variant="outline" disabled={busy} aria-label="下载图表 PNG" onClick={() => {
          const svg = plotSvg(ref.current, title, scope, plot.matrix, legend, true)
          void png('chart', 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg ?? ''))
        }}>PNG</Button>
        <Button type="button" variant="outline" aria-label="下载图表 SVG" onClick={() => savePlot(ref.current, title, scope, plot.matrix, legend)}>
          <Download data-icon="inline-start" />SVG
        </Button>
      </div>
    </div>
    <div ref={ref} className="flex min-w-0 shrink-0 flex-col gap-3">
      <div role="group" aria-label="图例" className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm wrap-anywhere">
        {legend.map((name, i) => <span key={i}><span aria-hidden data-series-marker style={{ color: palette[i] }}>●</span> {name}</span>)}
        {markers.map(m => <span key={m.label} className="text-muted-foreground">{m.label} {m.n}{unit}</span>)}
      </div>
      <div className="max-h-[55dvh] min-w-0 overflow-auto overscroll-contain">
        <ChartContainer config={{}} aria-label={title} className="aspect-auto h-80 w-full sm:h-96"
          style={{ minWidth: horizontal ? 300 : Math.max(dual ? 460 : 300, 104 + length * Math.max(labels ? 72 : 24, barWidth + 16)),
            minHeight: horizontal ? length * (series.length * 21 + 14) + 50 : undefined }}>
          <ComposedChart data={plot.points} layout={horizontal ? 'vertical' : 'horizontal'} stackOffset="sign"
            margin={{ top: 24, right: horizontal && labels ? 75 : 24, bottom: 8, left: 8 }}>
            <CartesianGrid vertical={horizontal} horizontal={!horizontal} />
            {horizontal ? <XAxis type="number" tick={tick} tickFormatter={n => n + unit} />
              : <XAxis type="category" dataKey="label" tick={tick} minTickGap={12} tickFormatter={short} />}
            {horizontal ? <YAxis type="category" dataKey="label" tick={tick} width="auto" tickFormatter={short} />
              : plot.axes.map((axis, i) => <YAxis key={i} yAxisId={i} type="number" orientation={i ? 'right' : 'left'}
                tick={tick} width="auto" tickFormatter={n => n + axis} domain={percent ? [0, 100] : undefined} />)}
            <ChartTooltip isAnimationActive={false} content={({ activeIndex }) => {
              const point = plot.points[Number(activeIndex)]
              return point ? <div className="flex max-w-60 flex-col gap-1 bg-popover p-2 text-popover-foreground wrap-anywhere">
                <strong>{point.label}</strong>
                {series.map((s, i) => <span key={i}>{s.name} · {point.values[i]}{percent ? '%' : s.unit}</span>)}
              </div> : null
            }} />
            {series.map((s, i) => {
              const props = { name: s.name, dataKey: 'values.' + i, yAxisId: dual && plot.lines[i] ? 1 : 0, isAnimationActive: false,
                label: labels && !stacked ? { position: horizontal ? 'right' as const : 'top' as const,
                  fill: 'var(--foreground)' } : false }
              if (plot.lines[i] || type === 'line') return <Line key={i} {...props} stroke={palette[i]} strokeWidth={2} />
              if (type === 'area') return <Area key={i} {...props} stroke={palette[i]} fill={palette[i]} fillOpacity={0.18} />
              return <Bar key={i} {...props} fill={palette[i]} maxBarSize={stacked && labels ? 88 : 60} stackId={stacked ? 'total' : undefined}>
                {stacked && labels && <LabelList dataKey={props.dataKey} position="center" fill="var(--background)"
                  formatter={n => percent ? Number(Number(n).toFixed(2)) + '%' : String(n)} />}
              </Bar>
            })}
            {markers.map(m => <ReferenceLine key={m.label} {...(horizontal ? { x: m.n } : { y: m.n })}
              stroke={m.color} strokeDasharray="5 4" ifOverflow="extendDomain"
              label={{ value: m.label + ' ' + m.n + unit, fill: 'var(--foreground)', position: m.label === '目标' ? 'insideTopRight' : 'insideTopLeft' }} />)}
          </ComposedChart>
        </ChartContainer>
      </div>
    </div>
  </>
}
