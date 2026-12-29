import { useRef, useState } from 'react'
import { Area, AreaChart, Bar, BarChart, CartesianGrid, Line, LineChart, Pie, PieChart, XAxis, YAxis } from 'recharts'
import { ChartNoAxesColumn, Download, Maximize2, Table2 } from 'lucide-react'
import { ChartContainer, ChartTooltip } from '@/components/ui/chart'
import { Card, CardContent, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Dialog, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { downloadContent } from './actions'
import { serializeTable } from './table'
import type { ChartSpec } from './chartData'

const colors = ['var(--ring)', 'var(--info)', 'var(--success)', 'var(--warning)', 'var(--destructive)', 'var(--muted-foreground)']
const ink = 'var(--ring)'
const short = (s: string) => s.length > 6 ? s.slice(0, 5) + '…' : s
const unitOf = (spec: ChartSpec) => spec.type === 'progress' ? '%' : spec.unit || ''

function Plot({ spec, large }: { spec: ChartSpec; large: boolean }) {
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
  const sectors = points.map((p, i) => ({ ...p, fill: colors[i % colors.length] }))
  const tooltip = <ChartTooltip isAnimationActive={false} content={({ payload }) => {
    const point = payload?.[0]?.payload
    return point ? <div className="max-w-48 rounded-md bg-popover p-2 text-popover-foreground wrap-anywhere">
      {point.label} · {point.value}{unit}
    </div> : null
  }} />
  const Series = type === 'bar' ? BarChart : type === 'line' ? LineChart : AreaChart
  return <>
    <ChartContainer config={{}} aria-label={spec.title} className={large ? 'aspect-auto h-96 w-full' : 'aspect-auto h-52 w-full'}>
      {circular ? <PieChart>
        <Pie data={sectors} nameKey="label" dataKey="value" innerRadius={type === 'donut' ? '55%' : 0} isAnimationActive={false} />
        {tooltip}
      </PieChart> : <Series data={points} margin={{ top: 8, right: 14, bottom: 0, left: 0 }}>
        <CartesianGrid vertical={false} />
        <XAxis dataKey="label" tickFormatter={short} axisLine={false} tickLine={false} minTickGap={12} />
        <YAxis width="auto" axisLine={false} tickLine={false} />
        {tooltip}
        {type === 'bar' ? <Bar dataKey="value" fill={ink} radius={4} maxBarSize={56} isAnimationActive={false} />
          : type === 'line' ? <Line dataKey="value" stroke={ink} strokeWidth={2} isAnimationActive={false} />
          : <Area dataKey="value" stroke={ink} fill={ink} fillOpacity={0.18} dot isAnimationActive={false} />}
      </Series>}
    </ChartContainer>
    {circular && <div className="flex flex-wrap gap-3 text-xs">{sectors.map(p =>
      <span key={p.label}><span aria-hidden style={{ color: p.fill }}>●</span> {p.label} {p.value}{unit}</span>)}</div>}
  </>
}

// Serialize only the installed chart's SVG. Resolve theme variables locally
// so that the exported plot does not depend on the application's stylesheet.
function savePlot(root: HTMLDivElement | null) {
  const svg = root?.querySelector('svg.recharts-surface')
  if (!svg) return
  const copy = svg.cloneNode(true) as SVGSVGElement
  const originals = svg.querySelectorAll('*')
  copy.querySelectorAll('*').forEach((el, i) => {
    const style = getComputedStyle(originals[i]!)
    for (const name of ['fill', 'stroke', 'font-size']) el.setAttribute(name, style.getPropertyValue(name))
  })
  copy.setAttribute('width', String(svg.clientWidth))
  copy.setAttribute('height', String(svg.clientHeight))
  downloadContent(new XMLSerializer().serializeToString(copy), 'chart.svg', 'image/svg+xml')
}

type Props = { spec: ChartSpec; source: string }
function View({ spec, source, large = false }: Props & { large?: boolean }) {
  const [table, toggle] = useState(false)
  const plot = useRef<HTMLDivElement>(null)
  const unit = unitOf(spec)
  const heading = unit ? '数值（' + unit + '）' : '数值'
  const csv = () => downloadContent(serializeTable([['类别', heading], ...spec.points.map(p => [p.label, String(p.value)])], 'csv'), 'chart.csv', 'text/csv')
  return <div className="flex min-w-0 flex-col gap-2 wrap-anywhere">
    <div className="flex flex-wrap items-center gap-1">
      <span className="mr-auto text-xs text-muted-foreground">{source}{unit && ' · ' + unit}</span>
      <Button type="button" size="xs" variant="ghost" onClick={() => toggle(!table)}>
        {table ? <><ChartNoAxesColumn />图形</> : <><Table2 />数据表</>}
      </Button>
      <Button type="button" size="icon-xs" variant="ghost" aria-label="下载图表数据" title="下载图表数据 CSV" onClick={csv}><Download /></Button>
      {!table && !['metric', 'progress'].includes(spec.type) &&
        <Button type="button" size="xs" variant="ghost" aria-label="下载图表 SVG" onClick={() => savePlot(plot.current)}>SVG</Button>}
      {!large && <Dialog>
        <DialogTrigger asChild><Button type="button" size="icon-xs" variant="ghost" aria-label="放大图表" title="放大图表"><Maximize2 /></Button></DialogTrigger>
        <DialogContent className="min-w-0 sm:max-w-4xl" aria-describedby={undefined}>
          <DialogTitle className="wrap-anywhere">{spec.title}</DialogTitle>
          <View spec={spec} source={source} large />
        </DialogContent>
      </Dialog>}
    </div>
    {table ? <div className="max-h-96 min-w-0 overflow-auto">
      <Table aria-label={spec.title}>
        <TableHeader><TableRow><TableHead>类别</TableHead><TableHead>{heading}</TableHead></TableRow></TableHeader>
        <TableBody>{spec.points.map(p => <TableRow key={p.label}>
          <TableCell>{p.label}</TableCell><TableCell>{p.value}</TableCell>
        </TableRow>)}</TableBody>
      </Table>
    </div> : <div ref={plot} className="min-w-0"><Plot spec={spec} large={large} /></div>}
  </div>
}

export default function DataChart(props: Props) {
  return <Card size="sm" className="min-w-0">
    <CardContent className="flex min-w-0 flex-col gap-1">
      <CardTitle>{props.spec.title}</CardTitle>
      <View {...props} />
    </CardContent>
  </Card>
}
