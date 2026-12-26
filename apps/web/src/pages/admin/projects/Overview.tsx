import { useId, useState } from 'react'
import { ArrowRight, CircleCheck, Clock, Target, TriangleAlert } from 'lucide-react'
import { Area, AreaChart, Bar, BarChart, CartesianGrid, XAxis } from 'recharts'
import { Frame, FrameHeader, FrameDescription, FrameTitle, FramePanel } from '@/components/reui/frame'
import { Badge } from '@/components/reui/badge'
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@/components/ui/select'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '@/components/ui/card'
import { ChartContainer, ChartTooltip, ChartTooltipContent } from '@/components/ui/chart'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { performance, type Period, type Row } from './model'

const colors = ['var(--primary)', 'var(--info)', 'var(--success)']
const pace = {
  done: { label: '已完成', color: colors[0] },
  added: { label: '新增', color: colors[1] },
  due: { label: '到期', color: 'var(--muted-foreground)' },
}
const periods = { week: '近 7 天', month: '近 30 天', year: '近 12 个月' }

export function Overview({ rows, show }: { rows: Row[]; show: () => void }) {
  const [period, setPeriod] = useState<Period>('week')
  const [highlight, setHighlight] = useState('')
  const pattern = useId().replace(/:/g, '')
  const stats = performance(rows, period, new Date())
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
  const summaries = [
    ['已完成', done],
    ['到期任务', stats.due],
    ['按时完成', onTime],
  ] as const
  return (
    <>
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle>执行概况</CardTitle>
            <Tabs value={period} onValueChange={(value) => setPeriod(value as Period)}>
              <TabsList aria-label="统计周期">
                {Object.entries(periods).map(([key, label]) => (
                  <TabsTrigger key={key} value={key}>
                    {label}
                  </TabsTrigger>
                ))}
              </TabsList>
            </Tabs>
          </div>
        </CardHeader>
        <CardContent className="flex min-w-0 flex-col gap-6">
          <div className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
            {metrics.map(({ key, label, value, icon: Icon, note }) => (
              <div key={key} className="flex min-w-0 flex-col gap-2 xl:border-e xl:pe-4 xl:last:border-0">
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
      <div className="grid min-w-0 gap-4 lg:grid-cols-[minmax(0,1.5fr)_minmax(300px,1fr)]">
        <Frame dense className="min-w-0">
          <FrameHeader>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-col gap-0.5">
                <FrameTitle>完成趋势</FrameTitle>
                <FrameDescription>对比完成、新增与到期任务</FrameDescription>
              </div>
              <div className="flex gap-3 text-xs text-muted-foreground">
                {Object.values(pace).map((line) => (
                  <span key={line.label} className="flex items-center gap-1">
                    <span className="size-2 rounded-full" style={{ backgroundColor: line.color }} />
                    {line.label}
                  </span>
                ))}
              </div>
            </div>
          </FrameHeader>
          <FramePanel className="flex min-w-0 flex-col gap-4">
            <div className="grid grid-cols-3 gap-3">
              {summaries.map(([label, value]) => (
                <div key={label} className="flex flex-col gap-1">
                  <span className="text-xs text-muted-foreground">{label}</span>
                  <span className="text-xl font-semibold tabular-nums">{value}</span>
                </div>
              ))}
            </div>
            <ChartContainer className="aspect-auto h-64 w-full" config={pace}>
              <AreaChart data={points} margin={{ left: 12, right: 12, top: 12 }}>
                <defs>
                  <pattern id={pattern} width={6} height={6} patternUnits="userSpaceOnUse">
                    <path d="M-1 1L1 -1M0 6L6 0M5 7L7 5" stroke="var(--primary)" strokeOpacity={0.3} />
                  </pattern>
                </defs>
                <CartesianGrid vertical={false} strokeDasharray="3 3" />
                <XAxis dataKey="label" axisLine={false} tickLine={false} minTickGap={18} />
                <ChartTooltip content={<ChartTooltipContent />} />
                {Object.entries(pace).map(([key, line]) => (
                  <Area
                    key={key}
                    dataKey={key}
                    type="monotone"
                    fill={key === 'done' ? 'url(#' + pattern + ')' : line.color}
                    stroke={line.color}
                    strokeWidth={2}
                    fillOpacity={key === 'done' ? 1 : key === 'due' ? 0 : 0.06}
                    strokeDasharray={key === 'due' ? '4 4' : undefined}
                    isAnimationActive={false}
                  />
                ))}
              </AreaChart>
            </ChartContainer>
          </FramePanel>
        </Frame>
        <Frame dense className="min-w-0">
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
                  <XAxis dataKey="label" axisLine={false} tickLine={false} minTickGap={12} />
                  <ChartTooltip content={<ChartTooltipContent />} />
                  {groups.map((g) => (
                    <Bar key={g.key} dataKey={g.key} fill={g.color} stackId="tasks" maxBarSize={48} isAnimationActive={false} />
                  ))}
                </BarChart>
              </ChartContainer>
            )}
          </FramePanel>
        </Frame>
      </div>
    </>
  )
}
