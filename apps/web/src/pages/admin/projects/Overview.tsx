import { useId, useState } from 'react'
import { ArrowRight, CircleCheck, Clock, Target, TriangleAlert } from 'lucide-react'
import { Area, AreaChart, Bar, BarChart, CartesianGrid, XAxis, YAxis } from 'recharts'
import { Frame, FrameHeader, FrameDescription, FrameTitle, FramePanel } from '@/components/reui/frame'
import { Badge } from '@/components/reui/badge'
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@/components/ui/select'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '@/components/ui/card'
import { ChartContainer, ChartTooltip, ChartTooltipContent } from '@/components/ui/chart'
import { DialogContent } from '@/components/dialog-content'
import { Dialog, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { performance, type Period, type Row } from './model'

const colors = ['var(--ring)', 'var(--info)', 'var(--success)']
const pace = {
  done: { label: '已完成', color: colors[0] },
  added: { label: '新增', color: colors[1] },
  due: { label: '到期', color: 'var(--muted-foreground)' },
}
const periods = { week: '近 7 天', month: '近 30 天', year: '近 12 个月' }

export function Overview({ rows, show }: { rows: Row[]; show: () => void }) {
  const [period, setPeriod] = useState<Period>('week')
  const [details, setDetails] = useState(false)
  const pattern = useId().replace(/:/g, '')
  const stats = performance(rows, period, new Date())
  const { points, done, added, due } = stats
  const cycle = (
    <Select value={period} onValueChange={(value) => setPeriod(value as Period)}>
      <SelectTrigger size="sm" aria-label="统计周期">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {Object.entries(periods).map(([key, label]) => (
          <SelectItem key={key} value={key}>
            {label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
  return (
    <Card size="sm" className="min-w-0">
      <CardContent className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex min-h-7 flex-wrap items-center justify-between gap-1">
          <CardTitle>完成趋势</CardTitle>
          {cycle}
        </div>
        <div className="flex items-center justify-between gap-2">
          <div role="group" className="flex items-baseline gap-1.5" aria-label={periods[period] + '完成 ' + done + ' 项'}>
            <span className="text-2xl font-semibold tracking-tight tabular-nums">{done}</span>
            <span className="text-sm">项已完成</span>
          </div>
          <Button type="button" size="xs" variant="ghost" disabled={!rows.length} onClick={() => setDetails(true)}>
            更多统计
            <ArrowRight />
          </Button>
        </div>
        {done ? (
          <ChartContainer className="aspect-auto h-25 w-full" config={pace}>
            <AreaChart data={points} margin={{ left: 4, right: 4, top: 10, bottom: 0 }}>
              <defs>
                <linearGradient id={pattern} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="var(--color-done)" stopOpacity={0.22} />
                  <stop offset="100%" stopColor="var(--color-done)" stopOpacity={0.02} />
                </linearGradient>
              </defs>
              <CartesianGrid vertical={false} strokeDasharray="3 3" />
              <XAxis
                tick={{ fill: 'var(--muted-foreground)' }}
                dataKey="label"
                axisLine={false}
                tickLine={false}
                padding={{ left: 14, right: 14 }}
                minTickGap={6}
                interval="preserveStartEnd"
                tickFormatter={(label) => (period !== 'year' && label === points.at(-1)?.label ? '今天' : label)}
              />
              <YAxis hide allowDecimals={false} domain={[0, 'dataMax']} />
              <ChartTooltip content={<ChartTooltipContent />} />
              <Area
                dataKey="done"
                type="linear"
                fill={'url(#' + pattern + ')'}
                stroke="var(--color-done)"
                strokeWidth={2}
                dot={period !== 'month' ? { r: 2.5, fill: 'var(--color-done)' } : false}
                isAnimationActive={false}
              />
            </AreaChart>
          </ChartContainer>
        ) : (
          <div className="flex min-h-24 items-center justify-center text-sm text-muted-foreground">
            {rows.length ? '本期暂无完成的任务' : '暂无任务'}
          </div>
        )}
      </CardContent>
      <Dialog open={details} onOpenChange={setDetails}>
        <DialogContent className="flex min-w-0 flex-col overflow-hidden sm:max-w-3xl" aria-describedby={undefined}>
          <DialogHeader className="shrink-0 flex-row flex-wrap items-center gap-3">
            <DialogTitle>更多统计</DialogTitle>
            {cycle}
          </DialogHeader>
          <div className="-mx-1 grid min-h-0 min-w-0 auto-rows-max grid-cols-1 gap-4 overflow-y-auto overscroll-contain px-1 py-1">
            <div className="flex flex-wrap gap-3 text-xs text-muted-foreground">
              {Object.entries(pace).map(([key, line]) => (
                <span key={key} className="flex items-center gap-1.5 tabular-nums">
                  <span aria-hidden className="size-2 rounded-full" style={{ backgroundColor: line.color }} />
                  {line.label} {key === 'added' ? added : key === 'due' ? due : done}
                </span>
              ))}
            </div>
            <ChartContainer className="aspect-auto h-40 w-full" config={pace}>
              <AreaChart data={points} margin={{ right: 18, top: 10 }}>
                <CartesianGrid vertical={false} strokeDasharray="3 3" />
                <XAxis
                  tick={{ fill: 'var(--muted-foreground)' }}
                  dataKey="label"
                  axisLine={false}
                  tickLine={false}
                  padding={{ left: 12 }}
                  minTickGap={8}
                  interval="preserveStartEnd"
                />
                <YAxis
                  tick={{ fill: 'var(--muted-foreground)' }}
                  allowDecimals={false}
                  axisLine={false}
                  tickLine={false}
                  width="auto"
                />
                <ChartTooltip content={<ChartTooltipContent />} />
                {(['due', 'added', 'done'] as const).map((key) => (
                  <Area
                    key={key}
                    dataKey={key}
                    type="linear"
                    fill="none"
                    stroke={pace[key].color}
                    strokeWidth={key === 'done' ? 2.5 : 1.5}
                    strokeDasharray={key === 'due' ? '4 4' : undefined}
                    isAnimationActive={false}
                  />
                ))}
              </AreaChart>
            </ChartContainer>
            <Statistics stats={stats} period={period} show={show} />
          </div>
        </DialogContent>
      </Dialog>
    </Card>
  )
}

function Statistics({ stats, period, show }: { stats: ReturnType<typeof performance>; period: Period; show: () => void }) {
  const [highlight, setHighlight] = useState('')
  const { points, projects, done, dated, onTime, added, active, late } = stats
  const metrics = [
    { key: 'done', label: '已完成', value: done, icon: CircleCheck, note: periods[period] + '完成' },
    { key: 'active', label: '进行中', value: active, icon: Clock, note: '不含受阻任务' },
    { key: 'late', label: '已逾期', value: late, icon: TriangleAlert, note: '未完成且超过截止日' },
    {
      key: 'rate',
      label: '按期交付率',
      value: dated ? Math.round((onTime * 100) / dated) + '%' : '—',
      icon: Target,
      note: dated ? '按时完成 / 有截止日' : '本期无带截止日的交付',
    },
  ]
  const groups = projects
    .slice(0, 3)
    .map((p, i) => ({ key: 'group' + i, label: i === 2 && projects.length > 3 ? '其他项目' : p.name, color: colors[i] }))
  const featured = projects.find((p) => p.id === highlight) ?? projects[0]
  const distribution = points.map((p) => ({ ...p, group0: p.work[0], group1: p.work[1], group2: p.work[2] }))
  const featuredCount = points.reduce((sum, p) => sum + (p.byProject.get(featured?.id) ?? 0), 0)
  return (
    <>
      <Card size="sm">
        <CardHeader>
          <CardTitle>执行概况</CardTitle>
        </CardHeader>
        <CardContent className="flex min-w-0 flex-col gap-6">
          <div className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-4">
            {metrics.map(({ key, label, value, icon: Icon, note }) => (
              <div key={key} className="flex min-w-0 flex-col gap-2 sm:border-e sm:pe-4 sm:last:border-0">
                <div className="flex items-center gap-1.5 font-medium">
                  <Icon className="size-4 text-muted-foreground" />
                  {label}
                </div>
                <div className="flex min-w-0 items-center justify-between gap-2">
                  <span className="text-xl font-semibold tracking-tight tabular-nums">{value}</span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                  <Badge variant={key === 'late' && late ? 'warning-light' : 'outline'}>
                    {key === 'rate' ? (dated ? onTime + '/' + dated : '暂无') : key === 'done' ? '本期' : '当前'}
                  </Badge>
                  {note}
                </div>
              </div>
            ))}
          </div>
        </CardContent>
        <CardFooter className="flex flex-wrap justify-between gap-2">
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <Badge variant="outline" radius="full">
              按时完成 {onTime} 项
            </Badge>
            本期统计含已结项的交付
          </div>
          <Button type="button" variant="ghost" size="sm" onClick={show}>
            查看项目
            <ArrowRight />
          </Button>
        </CardFooter>
      </Card>
      <Frame spacing="sm" dense className="min-w-0">
        <FrameHeader>
          <div className="flex items-center justify-between gap-2">
            <div className="flex shrink-0 flex-col gap-0.5">
              <FrameTitle>新增任务分布</FrameTitle>
              <FrameDescription>各项目新增任务分布</FrameDescription>
            </div>
            {featured && (
              <Select value={featured.id} onValueChange={setHighlight}>
                <SelectTrigger aria-label="查看项目占比" className="min-w-0 max-w-40">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {projects.map((p) => (
                    <SelectItem key={p.id} value={p.id}>
                      {p.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </div>
        </FrameHeader>
        <FramePanel className="flex min-w-0 flex-col gap-4">
          <div className="grid grid-cols-2 gap-3">
            <div className="flex flex-col gap-1">
              <span className="text-xs text-muted-foreground">新增任务</span>
              <span className="text-xl font-semibold tabular-nums">{added}</span>
            </div>
            <div className="flex min-w-0 flex-col gap-1">
              <span className="truncate text-xs text-muted-foreground" title={featured?.name}>
                {featured?.name ?? '首位项目'}占比
              </span>
              <span className="text-xl font-semibold tabular-nums">
                {added ? Math.round((featuredCount * 100) / added) + '%' : '—'}
              </span>
            </div>
          </div>
          <div className="flex min-w-0 gap-2 text-xs text-muted-foreground">
            {groups.length
              ? groups.map((group) => (
                  <span key={group.key} className="flex min-w-0 items-center gap-1">
                    <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: group.color }} />
                    <span className="truncate" title={group.label}>
                      {group.label}
                    </span>
                  </span>
                ))
              : '本期没有新增任务'}
          </div>
          {groups.length > 0 && (
            <ChartContainer className="aspect-auto h-56 w-full" config={Object.fromEntries(groups.map((g) => [g.key, g]))}>
              <BarChart data={distribution}>
                <CartesianGrid vertical={false} strokeDasharray="3 3" />
                <XAxis
                  tick={{ fill: 'var(--muted-foreground)' }}
                  dataKey="label"
                  axisLine={false}
                  tickLine={false}
                  minTickGap={12}
                />
                <ChartTooltip content={<ChartTooltipContent />} />
                {groups.map((g) => (
                  <Bar
                    key={g.key}
                    dataKey={g.key}
                    fill={g.color}
                    stackId="tasks"
                    maxBarSize={48}
                    isAnimationActive={false}
                  />
                ))}
              </BarChart>
            </ChartContainer>
          )}
        </FramePanel>
      </Frame>
    </>
  )
}
