import { createContext, useId, useRef, useState, type ReactNode } from 'react'
import { Spinner } from '@/components/ui/spinner'
import { RefreshCw, type LucideIcon } from 'lucide-react'
import { Area, Bar, ComposedChart, Pie, PieChart, YAxis } from 'recharts'
import { IconTile } from '@/components/reui/icon-tile'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { ChartContainer } from '@/components/ui/chart'
import { useIsMobile } from '@/hooks/use-mobile'
import { Skeleton } from '@/components/ui/skeleton'

// 仅从概览进入筛选时移动焦点，列表内搜索和后台轮询不打断用户。
export function useResultList() {
  const target = useRef<HTMLDivElement>(null)
  function reveal() {
    requestAnimationFrame(() => {
      const list = target.current
      if (!list) return
      list.focus({ preventScroll: true })
      const top = list.getBoundingClientRect().top
      if (top < 64 || top > window.innerHeight / 2) list.scrollIntoView({ block: 'start' })
    })
  }
  return { target, reveal }
}

export function OverviewPanel({ title, controls, children }: {
  title: string; controls?: ReactNode; children: ReactNode
}) {
  return <Card className="min-w-0" aria-label={title}>
    <CardHeader className="border-b">
      <div className="flex flex-wrap items-center gap-2">
        <CardTitle>{title}</CardTitle>
        {controls}
      </div>
    </CardHeader>
    <CardContent className="flex min-w-0 flex-1 flex-col gap-3">{children}</CardContent>
  </Card>
}

type Tone = 'success' | 'info' | 'warning' | 'destructive' | 'muted'
type Series = (number | null)[]

function Sparkline({ values, tone, bars }: { values: Series; tone: Tone; bars?: boolean }) {
  const id = useId()
  const color = 'var(--' + tone + ')'
  const samples = values.filter(v => v !== null)
  if (!samples.length) return null
  const low = Math.min(...samples)
  const high = Math.max(...samples)
  const range = high - low
  const margin = Math.max(range * 0.1, high * 0.02, 0.01)
  return <ChartContainer aria-hidden config={{}} className="aspect-auto h-10 w-full">
    <ComposedChart accessibilityLayer={false} data={values.map(value => ({ value }))} margin={{ top: 4, bottom: 2, left: 3, right: 3 }}>
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity={0.28} />
          <stop offset="100%" stopColor={color} stopOpacity={0} />
        </linearGradient>
      </defs>
      <YAxis hide domain={bars ? [0, 'auto'] : [Math.max(0, low - margin), high + margin]} />
      {bars ? <Bar dataKey="value" fill={color} radius={4} isAnimationActive={false} maxBarSize={12} />
        : <Area type="monotone" dataKey="value" stroke={color} strokeWidth={1.6} fill={'url(#' + id + ')'}
            dot={({ cx, cy, index }) => <circle key={index} cx={cx ?? 0} cy={cy ?? 0} fill={color}
              r={values[index] !== null && values[index + 1] == null ? 2.5 : 0} />}
            connectNulls={false} isAnimationActive={false} />}
    </ComposedChart>
  </ChartContainer>
}

type Segment = [Tone, number]
export function Stat({ icon: Icon, label, value, total, period, hint, tone, values, segments, bars, loading }: {
  icon: LucideIcon; label: string; value?: string | number; total?: number; period?: number; hint: string
  tone: Tone; values?: Series; segments?: Segment[]; bars?: boolean; loading?: boolean
}) {
  const mobile = useIsMobile()
  return <Card size="sm" className="min-w-0">
    <CardContent className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <IconTile variant="elevated" size="sm"><Icon aria-hidden style={{ color: 'var(--' + tone + ')' }} /></IconTile>
        <span className="font-medium">{label}</span>
        <span className="ml-auto hidden text-xs text-muted-foreground @min-[55rem]:inline">{period ? period + ' 天' : '当前'}</span>
      </div>
      {loading ? <Skeleton className="h-12 w-full" /> : <div className="flex min-w-0 items-center justify-between gap-2">
        <div className="min-w-0 tabular-nums">
          <div className="font-numeric text-xl font-semibold tracking-tight wrap-anywhere @min-[45rem]:text-2xl">
            <MetricValue value={value} />{total !== undefined && <span className="text-base font-normal text-muted-foreground"> / {total}</span>}
          </div>
          <div title={hint} className="truncate text-xs text-muted-foreground">{hint}</div>
        </div>
        {!mobile && segments && <ChartContainer aria-hidden config={{}} className="aspect-square w-12 shrink-0">
          <PieChart accessibilityLayer={false}>
            <Pie data={segments.filter(([, n]) => n).map(([key, value]) => ({ value, fill: 'var(--' + key + ')' }))}
              dataKey="value" innerRadius="69%" outerRadius="100%" stroke="var(--card)" strokeWidth={2}
              startAngle={90} endAngle={-270} isAnimationActive={false} />
          </PieChart>
        </ChartContainer>}
        {!mobile && values && <div className="min-w-10 flex-1">
          <Sparkline values={values} tone={tone} bars={bars} />
        </div>}
      </div>}
    </CardContent>
  </Card>
}

export function CheckRow({ icon: Icon, label, count, selected, onClick, tone, unit }: {
  icon: LucideIcon; label: string; count?: number; selected: boolean; onClick: () => void
  tone: 'warning' | 'info' | 'destructive'; unit: string
}) {
  return <div className="relative flex flex-1 items-center gap-2 py-2">
    <IconTile size="sm" variant="frame"><Icon aria-hidden style={{ color: count ? 'var(--' + tone + ')' : 'var(--muted-foreground)' }} /></IconTile>
    <span className="flex-1">{label}</span>
    <Badge variant={count ? `${tone}-light` : 'outline'}>{count === undefined ? '—' : count + ' ' + unit}</Badge>
    {(!!count || selected) && <Button type="button" size="sm" variant={selected ? 'secondary' : 'outline'} aria-pressed={selected}
      className="after:absolute after:inset-0" aria-label={label + (selected ? '，取消筛选' : '，筛选')} onClick={onClick}>
      {selected ? '取消' : '筛选'}
    </Button>}
  </div>
}

export function Stripe({ id, color }: { id: string; color: string }) {
  return <pattern id={id} width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
    <rect width="5" height="5" fill={color} fillOpacity={0.32} />
    <path d="M0 0V5" stroke={color} strokeWidth="4" />
  </pattern>
}

// 只传递当前页面内的导航目标，不把资源 ID、搜索词或草稿写入地址栏。
export const AssistantLink = createContext<((id: string, name: string) => ReactNode) | null>(null)
export const HostFocus = createContext<{ id: string; clear: () => void } | null>(null)

export function RefreshButton({ label, run, busy, disabled }: {
  label: string; run: () => void | Promise<void>; busy?: boolean; disabled?: boolean
}) {
  const [waiting, setWaiting] = useState(false)
  const pending = waiting || busy
  return <Button type="button" variant="ghost" size="icon-sm" aria-label={label} aria-busy={pending}
    disabled={disabled || pending} onClick={async () => {
      setWaiting(true)
      try { await run() } finally { setWaiting(false) }
    }}>
    {pending ? <Spinner aria-label="刷新中" /> : <RefreshCw />}
  </Button>
}

// 只在内容变更时播放短淡入，轮询返回相同数值不会重播。
export function MetricValue({ value }: { value?: string | number }) {
  return <span key={value} className="motion-safe:animate-in motion-safe:fade-in duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]">{value ?? '—'}</span>
}
