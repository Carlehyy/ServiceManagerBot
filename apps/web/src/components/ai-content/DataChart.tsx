import { useRef, useState } from 'react'
import { Area, AreaChart, Bar, BarChart, CartesianGrid, Line, LineChart, Pie, PieChart, XAxis, YAxis } from 'recharts'
import { ChartNoAxesColumn, Download, Maximize2, Table2 } from 'lucide-react'
import { ChartContainer, ChartTooltip } from '@/components/ui/chart'
import { Card, CardContent, CardTitle } from '@/components/ui/card'
import { useDownload } from '@/components/office/useDownload'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Dialog, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { downloadContent } from './actions'
import { serializeTable } from './table'
import { chartTable, unitOf, type ChartSpec } from './chartData'
import { palette, savePlot, short } from './plotExport'
import { TableDialog } from './TableView'

const colors = ['var(--ring)', 'var(--info)', 'var(--success)', 'var(--warning)', 'var(--destructive)', 'var(--muted-foreground)']
type Selection = { hidden: number[]; onToggle: (index: number) => void }

function Plot({ spec, large, hidden }: { spec: ChartSpec; large: boolean; hidden: number[] }) {
  const { type, points } = spec
  const unit = unitOf(spec)
  if (type === 'metric' || type === 'progress') return <div className="grid max-h-80 gap-3 overflow-auto">
    {points.map(p => <div key={p.label} className="flex flex-col gap-1">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="text-muted-foreground">{p.label}</span>
        <strong className={large ? 'text-2xl tabular-nums' : 'text-lg tabular-nums'}>{p.value}{unit}</strong>
      </div>
      {type === 'progress' && <Progress value={p.value} aria-label={p.label} />}
    </div>)}
  </div>
  const circular = type === 'pie' || type === 'donut'
  const sectors = circular ? points.map((p, i) => ({ ...p, fill: colors[i % colors.length] })) : []
  const series = spec.version === 2 ? spec.series : ['数值']
  const minWidth = spec.version === 2 ? 64 + points.length * (type === 'bar' ? series.length * 12 + 12 : 16) : undefined
  const tooltip = <ChartTooltip isAnimationActive={false} content={({ payload }) => {
    const point = payload?.[0]?.payload
    return point ? <div className="max-w-48 rounded-md bg-popover p-2 text-popover-foreground wrap-anywhere">
      {spec.version === 1 ? <>{point.label} · {point.value}{unit}</> : <>
        <strong>{point.label}</strong>
        {series.map((name, i) => !hidden.includes(i) && <div key={name} className="flex justify-between gap-3 tabular-nums">
          <span><span aria-hidden style={{ color: palette[i] }}>●</span> {name}</span>
          <span>{point.values[i]}{unit}</span>
        </div>)}
      </>}
    </div> : null
  }} />
  const Series = type === 'bar' ? BarChart : type === 'line' ? LineChart : AreaChart
  return <>
    <ChartContainer style={{ minWidth }} config={{}} aria-label={spec.title} className={large ? 'aspect-auto h-96 w-full' : 'aspect-auto h-52 w-full'}>
      {circular ? <PieChart>
        <Pie data={sectors} nameKey="label" dataKey="value" innerRadius={type === 'donut' ? '55%' : 0} isAnimationActive={false} />
        {tooltip}
      </PieChart> : <Series<typeof points[number]> data={points} margin={{ top: 8, right: 14, bottom: 0, left: 0 }}>
        <CartesianGrid vertical={false} />
        <XAxis dataKey="label" tick={{ fill: 'var(--muted-foreground)' }} tickFormatter={short} axisLine={false} tickLine={false} minTickGap={12} />
        <YAxis width="auto" tick={{ fill: 'var(--muted-foreground)' }} axisLine={false} tickLine={false} />
        {tooltip}
        {series.map((name, i) => {
          // Keep the axes, bar positions and export geometry stable when the user hides a series.
          const visible = !hidden.includes(i)
          const props = {
            name, dataKey: spec.version === 1 ? 'value' : 'values.' + i,
            className: visible ? undefined : 'invisible', isAnimationActive: false,
          }
          const ink = spec.version === 1 ? colors[0] : palette[i]
          if (type === 'bar') return <Bar key={i} {...props} fill={ink} radius={4}
            barSize={spec.version === 2 ? 42 : undefined} maxBarSize={56} />
          // Recharts renders point markers in a separate SVG layer.
          const dot = visible ? true : { className: 'invisible' }
          return type === 'line'
            ? <Line key={i} {...props} stroke={ink} strokeWidth={2} dot={dot} activeDot={visible} />
            : <Area key={i} {...props} stroke={ink} fill={ink} fillOpacity={0.18} dot={dot} activeDot={visible} />
        })}
      </Series>}
    </ChartContainer>
    {circular && <div className="flex flex-wrap gap-3 text-xs">{sectors.map(p =>
      <span key={p.label}><span aria-hidden style={{ color: p.fill }}>●</span> {p.label} {p.value}{unit}</span>)}</div>}
  </>
}

type Props = { spec: ChartSpec; source: string }
function View({ spec, source, hidden, onToggle, large = false }: Props & Selection & { large?: boolean }) {
  const { save, busy, excel } = useDownload()
  const [table, toggle] = useState(false)
  const plot = useRef<HTMLDivElement>(null)
  const unit = unitOf(spec)
  const [head, ...rows] = chartTable(spec)
  const csv = () => downloadContent(serializeTable([head, ...rows], 'csv'), 'chart.csv', 'text/csv')
  return <div className="flex min-w-0 flex-col gap-2 wrap-anywhere">
    <div className="flex flex-wrap items-center gap-1">
      <span className="mr-auto text-xs text-muted-foreground">{source}{unit && ' · ' + unit}</span>
      <div className="flex flex-wrap items-center gap-1">
        <Button type="button" size="xs" variant="ghost" onClick={() => toggle(!table)}>
          {table ? <><ChartNoAxesColumn />图形</> : <><Table2 />数据表</>}
        </Button>
        {(table || large) && <TableDialog rows={[head, ...rows]} label="分析数据" chartUnit={unit} />}
        <Button type="button" size="icon-xs" variant="ghost" aria-label="下载图表数据" title="下载图表数据 CSV" onClick={csv}><Download /></Button>
        {!table && !['metric', 'progress'].includes(spec.type) &&
          <Button type="button" size="xs" variant="ghost" aria-label="下载图表 SVG" onClick={() => savePlot(plot.current, spec.title, source, spec.version === 2 ? [head, ...rows] : undefined)}>SVG</Button>}
        {table ? <Button type="button" size="xs" variant="ghost" aria-label="下载图表 Excel" disabled={busy}
          onClick={() => excel('chart', { name: spec.title, rows: [head, ...rows], chartUnit: unit })}>Excel</Button>
          : <Button type="button" size="xs" variant="ghost" aria-label="下载图表 PNG" disabled={busy}
            onClick={() => save('chart.png', async () => {
              const { chartImage } = await import('@/components/office/images')
              return (await chartImage(spec, source)).blob
            })}>PNG</Button>}
        {!large && <Dialog>
          <DialogTrigger asChild><Button type="button" size="icon-xs" variant="ghost" aria-label="放大图表" title="放大图表"><Maximize2 /></Button></DialogTrigger>
          <DialogContent className="min-w-0 sm:max-w-4xl" aria-describedby={undefined}>
            <DialogTitle className="wrap-anywhere">{spec.title}</DialogTitle>
            <View spec={spec} source={source} hidden={hidden} onToggle={onToggle} large />
          </DialogContent>
        </Dialog>}
      </div>
    </div>
    {table ? <div className="max-h-96 min-w-0 overflow-auto">
      <Table aria-label={spec.title}>
        <TableHeader><TableRow>{head.map((name, i) => <TableHead key={i}>{name}</TableHead>)}</TableRow></TableHeader>
        <TableBody>{rows.map(row => <TableRow key={row[0]}>
          {row.map((value, i) => <TableCell key={i} className="tabular-nums">{value}</TableCell>)}
        </TableRow>)}</TableBody>
      </Table>
    </div> : <div ref={plot} className="flex min-w-0 flex-col gap-2">
      {spec.version === 2 && <div role="group" aria-label="图例" className="flex flex-wrap gap-1">
        {spec.series.map((name, i) => {
          const shown = !hidden.includes(i)
          const last = shown && hidden.length === spec.series.length - 1
          return <Button key={name} type="button" size="sm" variant={shown ? 'outline' : 'ghost'}
            className="max-w-full" aria-pressed={shown} aria-disabled={last}
            title={last ? '至少保留一个系列' : (shown ? '隐藏' : '显示') + name}
            onClick={() => !last && onToggle(i)}>
            <span aria-hidden data-series-marker style={{ color: palette[i] }}>{shown ? '●' : '○'}</span>
            <span className={shown ? 'truncate' : 'truncate text-muted-foreground line-through'}>{name}</span>
          </Button>
        })}
      </div>}
      <div className={spec.version === 2 ? 'min-w-0 overflow-x-auto' : 'min-w-0'}>
        <Plot spec={spec} large={large} hidden={hidden} />
      </div>
    </div>}
  </div>
}

export default function DataChart(props: Props) {
  const [hidden, setHidden] = useState<number[]>([])
  const onToggle = (i: number) => setHidden(prev => prev.includes(i) ? prev.filter(n => n !== i) : [...prev, i])
  return <Card size="sm" className="min-w-0">
    <CardContent className="flex min-w-0 flex-col gap-1">
      <CardTitle>{props.spec.title}</CardTitle>
      <View {...props} hidden={hidden} onToggle={onToggle} />
    </CardContent>
  </Card>
}
