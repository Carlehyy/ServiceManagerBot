import { useId, type ReactNode } from 'react'
import { Activity, Bot, CalendarClock, CircleAlert, Layers, ListChecks, Webhook, ChevronRight, type LucideIcon } from 'lucide-react'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameHeader, FrameFooter, FramePanel, FrameTitle } from '@/components/reui/frame'
import { IconTile } from '@/components/reui/icon-tile'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import type { ItemFilter, ItemOverview, SmartRoutingView } from './smartRoutingApi'
import { formatRoutingTime } from './smartRoutingFlow'
import { activity, percentage } from './activitySeries'

export const filters = {
  all: '全部', decision: '待决策', following: '跟进中', blocked: '受阻', completed: '本轮已处理', closed: '已关闭',
}
export type RoutingDestination = 'rules' | 'channels' | 'runs'

function Key({ tone, children }: { tone: string; children: ReactNode }) {
  return <span className="inline-flex items-center gap-1"><span data-swatch={tone} className="h-2 w-0.5 rounded-full bg-current" />{children}</span>
}

function Metric({ icon: Icon, label, hint, action, open, children, footer }: {
  icon: LucideIcon; label: string; hint: string; action: string
  open: () => void; children: ReactNode; footer: ReactNode
}) {
  const id = useId()
  return <Frame dense className="min-w-0">
    <FramePanel className="flex min-w-0 flex-col gap-3.5 transition-colors hover:bg-muted/30 focus-within:ring-2 focus-within:ring-ring">
      <div className="flex items-start gap-3">
        <IconTile variant="elevated" size="sm" className="text-foreground" aria-hidden><Icon /></IconTile>
        <div className="flex min-w-0 flex-col gap-1">
          <Label htmlFor={id} className="cursor-pointer after:absolute after:inset-0 after:z-10">{label}</Label>
          <span className="truncate text-xs text-muted-foreground" title={hint}>{hint}</span>
        </div>
        <Button type="button" className="sr-only" id={id} aria-label={action} onClick={open}>{action}</Button>
      </div>
      {children}
    </FramePanel>
    <FrameFooter className="flex-row flex-wrap items-center gap-x-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums">{footer}</div>
    </FrameFooter>
  </Frame>
}

function Value({ children, note }: { children: ReactNode; note?: ReactNode }) {
  return <div className="flex items-baseline gap-1.5 tabular-nums">
    <span className="text-2xl font-semibold tracking-tight">{children}</span>
    {note && <span className="truncate text-muted-foreground">{note}</span>}
  </div>
}

function Sparkline({ overview }: { overview: ItemOverview }) {
  const id = useId()
  const { buckets } = activity(overview, 'week')
  const daily = Array.from({ length: 7 }, (_, i) => buckets.slice(i * 4, i * 4 + 4).reduce((n, b) => n + b.completed, 0))
  const max = Math.max(...daily, 1)
  const y = daily.map(n => 34 - 30 * n / max)
  const average = y.reduce((total, value) => total + value, 0) / y.length
  const d = y.reduce((path, v, i) => i ? path + ` C${40*i-20} ${y[i-1]} ${40*i-20} ${v} ${40*i} ${v}` : 'M0 ' + v, '')
  return <div className="flex flex-1 items-end" role="img" aria-label={'近 7 天每日处理量（从早到晚）' + daily.join('、')}>
    <svg viewBox="0 0 240 40" className="h-10 w-full" data-swatch="teal" preserveAspectRatio="none" aria-hidden>
      <defs><linearGradient id={id} x2="0" y2="1">
        <stop stopColor="currentColor" stopOpacity=".22" /><stop offset="1" stopColor="currentColor" stopOpacity="0" />
      </linearGradient></defs>
      <path d={d + ' V40 H0 Z'} fill={`url(#${id})`} />
      <path d={`M0 ${average}H240`} strokeDasharray="3 3" className="stroke-muted-foreground/40" />
      <path d={d} stroke="currentColor" strokeWidth="1.5" fill="none" />
      <circle cx="237" cy={y[6]} r="2.5" className="fill-success stroke-card" />
    </svg>
  </div>
}

function Track({ value, total, tone, rest }: { value: number; total: number; tone: string; rest: string }) {
  return <div className="flex h-1.5 gap-0.5 overflow-hidden rounded-full bg-muted" aria-hidden>
    {total > 0 && <>
      {value > 0 && <span data-swatch={tone} className="rounded-full bg-current" style={{ flex: value }} />}
      {total > value && <span data-swatch={rest} className="rounded-full bg-current" style={{ flex: total - value }} />}
    </>}
  </div>
}

export function RoutingOverview({ overview, select }: { overview?: ItemOverview; select: (filter: ItemFilter) => void }) {
  const blockedId = useId()
  const grid = 'grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-4'
  if (!overview) return <div className={grid} role="status" aria-label="正在加载事项概览">
    {['all', 'completed', 'decision', 'following'].map(key => <Skeleton key={key} className="h-52" />)}
  </div>
  const { counts: c, all, following, nextWakeAt, messages } = overview
  const finished = c.completed + c.closed
  const attention = c.decision + c.blocked
  const rate = percentage(c.completed, all)
  return <div className={grid} aria-label="事项概览" role="region">
    <Metric icon={Layers} label="全部事项" hint={`来自 ${messages} 条消息`} action="查看全部事项" open={() => select('all')}
      footer={<><Key tone="teal">{finished} 已结束</Key><Key tone="violet">{following} 跟进中</Key><Key tone="amber">{attention} 待介入</Key></>}>
      <Value note="件">{all}</Value>
      <div className="flex flex-1 items-end">
        <svg className="h-4 w-full" viewBox="0 0 240 16" preserveAspectRatio="none" aria-hidden>
          {Array.from({length: 29}, (_, i) => {
            const pos = (i + 0.5) * all / 29
            return <path key={i} d={`M${2 + i * 236/28} 2v12`} strokeWidth="3" strokeLinecap="round"
              className={!all ? 'stroke-border' : pos < finished ? 'stroke-success' : pos < finished + following ? 'stroke-info' : 'stroke-warning'} />
          })}
        </svg>
      </div>
    </Metric>
    <Metric icon={Activity} label="处理率" hint="按当前保留的事项统计" action="查看本轮已处理事项" open={() => select('completed')}
      footer={<><Key tone="teal">近 7 天处理量</Key><span>{c.closed ? `另有 ${c.closed} 件已关闭` : `共 ${all} 件事项`}</span></>}>
      <div className="flex items-center gap-2"><Value>{rate}</Value>
        {c.completed > 0 && <Badge variant="success-light">{c.completed} 本轮已处理</Badge>}
      </div>
      <Sparkline overview={overview} />
    </Metric>
    <Metric icon={CircleAlert} label="待决策" hint="等待本人决定" action="查看待决策事项" open={() => select('decision')}
      footer={<><Key tone="amber">{c.decision} 待决策</Key>
        <Label htmlFor={blockedId} className="cursor-pointer hover:underline [&:has(+button:focus-visible)]:ring-2"><span className="text-xs"><Key tone="rose">{c.blocked} 受阻</Key></span></Label>
        <Button type="button" className="sr-only" id={blockedId} aria-label="查看受阻事项" onClick={() => select('blocked')}>查看受阻事项</Button>
      </>}>
      <Value>{c.decision}</Value>
      <div className="flex flex-1 flex-col justify-end gap-4">
        <div className="flex items-center justify-between gap-1"><span className="text-muted-foreground">需介入</span><span>{attention} 件</span></div>
        <Track value={c.decision} total={attention} tone="amber" rest="rose" />
      </div>
    </Metric>
    <Metric icon={CalendarClock} label="跟进中" hint={`${c.running} 件处理中，${c.queued} 件排队`} action="查看跟进中事项" open={() => select('following')}
      footer={<><Key tone="slate">{c.waiting} 等待复查</Key><span>占比 {percentage(following, all)}</span></>}>
      <Value>{following}</Value>
      <div className="flex flex-1 flex-col justify-end gap-4">
        <div className="flex items-center justify-between gap-1"><span className="text-muted-foreground">下次复查</span>
          <span className="tabular-nums">{nextWakeAt ? formatRoutingTime(nextWakeAt).slice(5) : '暂无安排'}</span>
        </div>
        <Track value={c.waiting} total={following} tone="slate" rest="violet" />
      </div>
    </Metric>
  </div>
}

function Shortcut({ icon: Icon, title, description, open, warning }: {
  icon: LucideIcon; title: string; description: string; open: () => void; warning?: string
}) {
  const id = useId()
  return <li className="relative flex min-w-0 items-center gap-3 py-3">
    <IconTile variant="frame" size="sm" aria-hidden><Icon /></IconTile>
    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
      <div className="flex flex-wrap items-center gap-2">
        <Label htmlFor={id} className="cursor-pointer after:absolute after:inset-0">{title}</Label>
        {warning && <Badge variant="warning-light">{warning}</Badge>}
      </div>
      <span className="truncate text-xs text-muted-foreground" title={description}>{description}</span>
    </div>
    <Button type="button" variant="ghost" size="icon-sm" id={id} className="relative" aria-label={`管理${title}`} onClick={open}><ChevronRight aria-hidden /></Button>
  </li>
}

export function RoutingSetup({ view, go }: { view: SmartRoutingView; go: (tab: RoutingDestination) => void }) {
  const { assistant, agents, keys, rules } = view
  const lead = assistant.agentId === '@personal' && view.personal
    ? view.personal.ready ? { name: view.personal.name, online: true } : undefined
    : agents.find(agent => agent.id === assistant.agentId)
  const enabled = rules.filter(rule => rule.enabled).length
  const active = keys.filter(key => key.active).length
  return <Frame dense aria-label="路由配置">
    <FrameHeader className="flex-row items-center justify-between gap-2">
      <FrameTitle role="heading" aria-level={2}>路由配置</FrameTitle>
      <Button type="button" size="sm" variant="outline" onClick={() => go('runs')}>执行记录<ChevronRight data-icon="inline-end" aria-hidden /></Button>
    </FrameHeader>
    <FramePanel>
      <ul className="flex min-w-0 flex-col divide-y">
        <Shortcut icon={Bot} title="未匹配时" open={() => go('rules')}
          warning={assistant.enabled ? !lead ? '不可用' : !lead.online ? '电脑离线' : undefined : '未启用'}
          description={!assistant.enabled ? '仅保留执行记录' : lead ? `${lead.name}，可委派 ${assistant.delegates.filter(d => agents.some(a => a.id === d.agentId && a.online)).length} 位助手` : '规则优先，未匹配的消息可交给助理'} />
        <Shortcut icon={ListChecks} title="路由规则" open={() => go('rules')}
          description={rules.length ? `共 ${rules.length} 条，已启用 ${enabled} 条` : '指定哪些消息交给谁'} />
        <Shortcut icon={Webhook} title="事件通道" open={() => go('channels')}
          description={active ? `${active} 个通道接收中` : keys.length ? '暂无通道接收消息' : '签发密钥，接收外部消息'} />
      </ul>
    </FramePanel>
  </Frame>
}
