import { useId, useState } from 'react'
import { CalendarDays, Ellipsis, History, Inbox, ListFilter, RefreshCw, Layers, Webhook, Mail, Monitor, ListChecks } from 'lucide-react'
import { Frame, FrameDescription, FrameFooter, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { IconTile } from '@/components/reui/icon-tile'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import type { ItemOverview } from './smartRoutingApi'
import { formatRoutingTime } from './smartRoutingFlow'
import { activity, percentage, periods, series, type Period } from './activitySeries'

const clock = (value: number) => formatRoutingTime(value).slice(-5)
const date = (value: number) => formatRoutingTime(value).slice(5, 10)
const radius = 169
const circumference = 2 * Math.PI * radius

function ActivityDial({ overview, period }: { overview: ItemOverview; period: Period }) {
  const { buckets, totals, peak } = activity(overview, period)
  const [index, setIndex] = useState<number | null>(null)
  const current = index == null ? undefined : buckets[index]
  const shown = current ?? totals
  const angle = 360 / buckets.length
  const label = current ? `${date(current.start)} ${clock(current.start)} 至 ${date(current.end)} ${clock(current.end)}` : periods[period].label
  const text = [label, ...series.map(s => s.label + ' ' + shown[s.key])].join('，')
  const visible = series.filter(s => totals[s.key] > 0)
  let offset = 0
  return <div className="relative flex min-w-0 flex-col gap-4">
    <div className="relative mx-auto grid aspect-square w-full max-w-96 place-items-center rounded-full focus-visible:ring-2 focus-visible:ring-ring"
      role="slider" aria-label="按时段查看事项，左右键切换，Esc 返回汇总" aria-valuemin={0} aria-valuemax={buckets.length}
      aria-valuenow={index === null ? 0 : index + 1} aria-valuetext={text} tabIndex={0}
      onBlur={() => setIndex(null)} onPointerLeave={e => { if (e.pointerType === 'mouse') setIndex(null) }}
      onKeyDown={e => {
        if (e.key === 'ArrowRight' || e.key === 'ArrowUp') setIndex(Math.min(buckets.length - 1, (index ?? -1) + 1))
        else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') setIndex(index === 0 ? null : (index ?? buckets.length) - 1)
        else if (e.key === 'Home' || e.key === 'Escape') setIndex(null)
        else if (e.key === 'End') setIndex(buckets.length - 1)
        else return
        e.preventDefault()
      }}>
      <svg viewBox="-192 -192 384 384" className="absolute inset-0 size-full overflow-visible" aria-hidden>
        <g fill="none" className="stroke-border">
          <circle r="84" /><circle r="103" strokeDasharray="1 5" /><circle r="128" strokeDasharray="1 5" />
          <circle r="151" strokeDasharray="1 5" /><circle r={radius} strokeWidth="2" />
        </g>
        {visible.map(({ key, color }) => {
          const length = totals[key] / totals.total * circumference
          const start = offset
          offset += length
          const gap = visible.length === 1 ? 0 : Math.min(length, 12)
          return <circle key={key} r={radius} fill="none" data-swatch={color} stroke="currentColor" strokeWidth="7"
            strokeLinecap="round" strokeDasharray={`${Math.max(.01, length-gap)} ${circumference}`}
            transform={`rotate(${-90 + (start + gap/2) / circumference * 360})`} />
        })}
        {buckets.map((bucket, i) => {
          const rotation = (i + 0.5) * angle
          let start = 96
          return <g key={i} transform={`rotate(${rotation})`} strokeLinecap="round" strokeWidth="12">
            <path d="M0 -96V-149" className={index === i ? 'stroke-muted-foreground/40' : 'stroke-foreground/8'} />
            {series.map(({ key, color }) => {
              if (!bucket[key]) return null
              const from = start
              start += bucket[key] / peak * 53
              return <path key={key} data-swatch={color} stroke="currentColor" d={`M0 -${from}V-${start}`} />
            })}
            {index === i && <circle cy="-169" r="6" strokeWidth="2.5" className="stroke-foreground fill-card" />}
            <path d="M0 -85V-172" stroke="transparent" strokeWidth="24" className="cursor-pointer"
              onPointerEnter={e => { if (e.pointerType === 'mouse') setIndex(i) }}
              onClick={() => setIndex(i)} />
          </g>
        })}
        <path d="M0 -159V-178" strokeWidth="2" className="stroke-foreground" />
        {buckets.map((b, i) => {
          if (i % (period === 'week' ? 4 : 6)) return null
          const a = (i + .5) * angle * Math.PI / 180
          const x = Math.sin(a) * (period === 'week' ? 187 : 190)
          return <text key={i} x={x} y={-Math.cos(a)*183} className="fill-muted-foreground text-xs tabular-nums"
            textAnchor="middle" dominantBaseline="central">{period === 'week' ? new Date(b.start).getDate() : clock(b.start).slice(0, 2) + '时'}</text>
        })}
      </svg>
      <div className="relative flex flex-col items-center gap-1 tabular-nums" onPointerEnter={e => { if (e.pointerType === 'mouse') setIndex(null) }} onClick={() => setIndex(null)}>
        <span className="text-xs text-muted-foreground">{current ? date(current.start) : '更新事项'}</span>
        <span className="text-2xl font-semibold tracking-tight">{shown.total}</span>
        <span className="text-xs text-muted-foreground">{current ? clock(current.start) + ' – ' + clock(current.end) : shown.total ? `处理率 ${percentage(shown.completed, shown.total)}` : periods[period].label}</span>
        {shown.decision > 0 ? <Badge variant="warning-light">{shown.decision} 待决策</Badge>
          : shown.blocked > 0 ? <Badge variant="destructive-light">{shown.blocked} 受阻</Badge>
          : shown.following > 0 ? <Badge variant="info-light">{shown.following} 跟进中</Badge>
          : shown.total ? <Badge variant="success-light">已结束</Badge> : <Badge variant="outline">暂无更新</Badge>}
      </div>
    </div>
    <div className="flex flex-wrap justify-center gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums sm:gap-x-4">
      {series.map(({ key, color, label }) => <span className="inline-flex items-center gap-1" key={key}>
        <span className="h-1 w-3 rounded-full bg-current" data-swatch={color} />{label} {shown[key]}
      </span>)}
    </div>
    <div className="grid grid-cols-3 divide-x">
      {[
        ['本轮已处理', totals.completed, '处理占比 ' + percentage(totals.completed, totals.total)],
        ['跟进中', totals.following, '含等待复查'],
        ['需介入', totals.decision + totals.blocked, '待决策或受阻'],
      ].map(([name, number, desc]) => <div key={name} className="flex min-w-0 flex-col gap-1 not-first:pl-3">
        <span className="text-xs text-muted-foreground">{name}</span>
        <span className="text-2xl font-semibold tracking-tight tabular-nums">{number}</span>
        <span className="text-xs text-muted-foreground">{desc}</span>
      </div>)}
    </div>
  </div>
}

export function SourceChart({ overview }: { overview: ItemOverview }) {
  const { sources, all } = overview
  const iconFor = (source: string) => {
    if (/mail|邮件/i.test(source)) return Mail
    if (/monitor|alert|监控|告警/i.test(source)) return Monitor
    if (/ticket|project|工单|项目/i.test(source)) return ListChecks
    if (/webhook/i.test(source)) return Webhook
    return Inbox
  }
  const rest = all - sources.reduce((n, row) => n + row.count, 0)
  const groups = rest > 0 ? [...sources, { source: '其他来源', count: rest }] : sources
  return <div className="relative flex min-w-0 flex-col gap-1">
    <div className="flex justify-between text-xs text-muted-foreground"><span>全部保留事项的来源</span><span>事项数</span></div>
    <ul className="divide-y" aria-label="各来源事项数">
      {groups.map(({ source, count }, i) => {
        const Icon = i === sources.length ? Layers : iconFor(source)
        return <li key={i + source} className="flex min-w-0 items-center gap-3 py-2.5">
          <IconTile variant="elevated" size="sm" data-swatch={series[i].color} aria-hidden><Icon /></IconTile>
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="truncate font-medium" title={source}>{source}</span>
            <span className="text-xs text-muted-foreground tabular-nums">占比 {percentage(count, all)}</span>
          </div>
          <span className="font-medium tabular-nums">{count} 件事项</span>
        </li>
      })}
    </ul>
    <div className="flex justify-between border-t pt-2 font-medium"><span>全部事项</span><span className="tabular-nums">{all}</span></div>
  </div>
}

export function RoutingActivity({ overview, refresh, showRuns, showItems }: {
  overview: ItemOverview; refresh: () => void; showRuns: () => void; showItems: () => void
}) {
  const [period, setPeriod] = useState<Period>('week')
  const dots = useId()
  return <Frame dense className="min-w-0">
    <FrameHeader className="flex-row flex-wrap items-center justify-between gap-2">
      <div><FrameTitle role="heading" aria-level={2}>处理动态</FrameTitle><FrameDescription>按事项最后更新时间统计</FrameDescription></div>
      <div className="flex items-center gap-2">
        <Select value={period} onValueChange={v => setPeriod(v as Period)}>
          <SelectTrigger aria-label="统计时段" className="sm:w-40"><CalendarDays aria-hidden /><SelectValue /></SelectTrigger>
          <SelectContent>{Object.entries(periods).map(([key, item]) => <SelectItem key={key} value={key}>{item.label}</SelectItem>)}</SelectContent>
        </Select>
        <Button size="icon" variant="outline" type="button" aria-label="刷新事件总览" onClick={refresh}><RefreshCw aria-hidden /></Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild><Button type="button" variant="outline" size="icon" aria-label="更多操作"><Ellipsis aria-hidden /></Button></DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={showItems}><ListFilter aria-hidden />跟进与结果</DropdownMenuItem>
            <DropdownMenuItem onSelect={showRuns}><History aria-hidden />执行记录</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </FrameHeader>
    <FramePanel className="flex flex-col gap-6">
      <svg className="pointer-events-none absolute inset-0 h-full w-full" aria-hidden>
        <defs><pattern id={dots} width="14" height="14" patternUnits="userSpaceOnUse">
          <circle cx="7" cy="7" r=".8" className="fill-foreground/6" />
        </pattern></defs>
        <rect width="100%" height="100%" fill={`url(#${dots})`} />
      </svg>
      <ActivityDial key={period} overview={overview} period={period} />
      {overview.all > 0 && <SourceChart overview={overview} />}
    </FramePanel>
    <FrameFooter className="flex-row flex-wrap items-center justify-between gap-1">
      <span className="flex items-center gap-1 text-xs text-muted-foreground"><span className="size-1.5 rounded-full bg-success" />更新于 {clock(overview.asOf)}</span>
      <span className="text-xs text-muted-foreground">每格 {periods[period].hours} 小时</span>
    </FrameFooter>
  </Frame>
}
