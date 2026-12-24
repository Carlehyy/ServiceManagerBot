import { useId } from 'react'
import { ArrowDownRight, Bot, CircleCheck, CirclePause, Clock3, ListChecks, MessageCircleQuestion, Webhook, ChevronRight, type LucideIcon } from 'lucide-react'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { IconTile } from '@/components/reui/icon-tile'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import type { ItemFilter, ItemOverview, SmartRoutingView } from './smartRoutingApi'
import { formatRoutingTime } from './smartRoutingFlow'

export const filters = {
  all: '全部', decision: '待决策', following: '跟进中', blocked: '受阻', completed: '已完成', closed: '已关闭',
}

const metrics = [
  { key: 'decision', icon: MessageCircleQuestion, tone: 'stroke-warning' },
  { key: 'following', icon: Clock3, tone: 'stroke-info' },
  { key: 'blocked', icon: CirclePause, tone: 'stroke-destructive' },
  { key: 'completed', icon: CircleCheck, tone: 'stroke-success' },
] as const

export function RoutingOverview({ overview, select }: { overview?: ItemOverview; select: (filter: ItemFilter) => void }) {
  const id = useId()
  const counts = overview && { ...overview.counts, following: overview.following }
  const next = overview?.nextWakeAt
  const hints = {
    decision: '等待本人决定',
    following: next ? `下次复查 ${formatRoutingTime(next).slice(5)}` :
      counts?.following ? `执行 ${counts.running}，排队 ${counts.queued}` : '暂无执行或复查',
    blocked: '助手无法继续处理',
    completed: counts?.closed ? `另有 ${counts.closed} 件已关闭` : '助手已完成处理',
  }
  return <Frame variant="ghost" spacing="sm" aria-label="事项概览" role="region">
    <div className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-4">
      {metrics.map(({ key, icon: Icon, tone }) => {
        const value = counts?.[key]
        const share = overview?.all && value ? 100 * value / overview.all : 0
        const ticks = share === 0 ? 0 : share === 100 ? 40 : Math.min(39, Math.max(1, Math.round(share * 0.4)))
        const percent = share > 0 && share < 1 ? '<1' : share > 99 && share < 100 ? '>99' : Math.round(share)
        return <FramePanel key={key} className="flex min-w-0 flex-col gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <IconTile variant="frame" size="sm" aria-hidden><Icon /></IconTile>
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <Label htmlFor={`${id}-${key}`} className="cursor-pointer after:absolute after:inset-0">{filters[key]}</Label>
              {overview ? <span className="text-xs text-muted-foreground tabular-nums">{hints[key]}</span> : <Skeleton className="h-4 w-24" />}
            </div>
            {value !== undefined && <span className="text-2xl font-semibold tracking-tight tabular-nums sm:hidden">{value}</span>}
            <Button variant="ghost" size="icon-sm" type="button" id={`${id}-${key}`} className="relative" aria-label={`查看${filters[key]}事项`} disabled={value === undefined}
              onClick={() => select(key)}><ArrowDownRight aria-hidden /></Button>
          </div>
          {value === undefined ? <Skeleton className="h-8 w-1/2" /> : <div className="hidden items-center justify-between gap-2 sm:flex">
            <span className="text-2xl font-semibold tracking-tight tabular-nums">{value}</span>
            <span className="text-xs text-muted-foreground tabular-nums">占比 {percent}%</span>
          </div>}
          <svg className="pointer-events-none hidden h-3 w-full sm:block" viewBox="0 0 200 12" preserveAspectRatio="none" aria-hidden>
            {Array.from({ length: 40 }, (_, i) => <path key={i} d={`M${i * 5 + 2.5} 1.5v9`} strokeWidth="2.5" strokeLinecap="round"
              className={i < ticks ? tone : 'stroke-border'} />)}
          </svg>
        </FramePanel>
      })}
    </div>
  </Frame>
}

export type RoutingDestination = 'assistant' | 'rules' | 'webhook' | 'runs'

function Shortcut({ icon: Icon, title, description, open, warning }: {
  icon: LucideIcon; title: string; description: string; open: () => void; warning?: string
}) {
  const id = useId()
  return <li className="relative flex min-w-0 flex-1 items-center gap-3 py-3">
    <IconTile variant="outline" size="sm" aria-hidden><Icon /></IconTile>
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
  const lead = agents.find(agent => agent.id === assistant.agentId)
  const enabled = rules.filter(rule => rule.enabled).length
  const active = keys.filter(key => key.active).length
  return <section className="flex min-w-0 flex-col" aria-label="路由配置">
    <FrameHeader className="flex-row items-center justify-between gap-2">
      <FrameTitle role="heading" aria-level={2}>路由配置</FrameTitle>
      <Button type="button" size="sm" variant="ghost" onClick={() => go('runs')}>执行记录<ChevronRight data-icon="inline-end" aria-hidden /></Button>
    </FrameHeader>
    <FramePanel className="flex">
      <ul className="flex min-w-0 flex-1 flex-col divide-y">
        <Shortcut icon={Bot} title="超级助理" open={() => go('assistant')}
          warning={assistant.enabled ? !lead ? '不可用' : !lead.online ? '电脑离线' : undefined : '未启用'}
          description={lead ? `${lead.name}，可委派 ${assistant.delegates.length} 位助手` : '选择助手接手未匹配的消息'} />
        <Shortcut icon={ListChecks} title="直接规则" open={() => go('rules')}
          description={rules.length ? `共 ${rules.length} 条，已启用 ${enabled} 条` : '指定哪些消息交给谁'} />
        <Shortcut icon={Webhook} title="Webhook 接入" open={() => go('webhook')}
          description={active ? `${active} 把有效密钥` : '签发密钥，接收外部消息'} />
      </ul>
    </FramePanel>
  </section>
}

// 来源仅列前四，其余合并。数字与图例始终可读，图形只辅助比较。
const strokes = ['stroke-info', 'stroke-success', 'stroke-warning', 'stroke-muted-foreground', 'stroke-foreground']
export function SourceChart({ overview }: { overview: ItemOverview }) {
  const { sources, all } = overview
  const rest = all - sources.reduce((sum, item) => sum + item.count, 0)
  const groups = rest > 0 ? [...sources, { source: '其他来源', count: rest }] : sources
  return <div className="flex min-w-0 flex-1 flex-col items-center justify-center gap-6 sm:flex-row sm:gap-8">
    <div className="relative grid size-40 shrink-0 place-items-center">
      <svg className="absolute inset-0 size-full" viewBox="0 0 120 120" aria-hidden>
        {groups.map(({ count, source }, i) => {
          const offset = groups.slice(0, i).reduce((sum, item) => sum + item.count, 0)
          const length = count / all * 100
          return <circle key={source} cx="60" cy="60" r="50" fill="none" pathLength="100" strokeWidth="11"
            transform="rotate(-90 60 60)" strokeDasharray={`${groups.length === 1 ? 100 : Math.max(length * 0.8, length - 0.8)} 100`}
            strokeDashoffset={-offset / all * 100} className={strokes[i]} />
        })}
      </svg>
      <div className="flex flex-col items-center gap-0.5">
        <span className="text-xs text-muted-foreground">全部事项</span>
        <span className="text-2xl font-semibold tracking-tight tabular-nums">{all}</span>
      </div>
    </div>
    <ul className="flex w-full min-w-0 max-w-xs flex-col gap-3" aria-label="各来源事项数">
      {groups.map(({ source, count }, index) => <li className="flex items-center gap-2" key={source}>
        <svg className="size-3 shrink-0" viewBox="0 0 12 12" aria-hidden><circle cx="6" cy="6" r="3" fill="none" strokeWidth="3" className={strokes[index]} /></svg>
        <span className="min-w-0 flex-1 truncate" title={source}>{source}</span>
        <span className="font-medium tabular-nums">{count}</span>
      </li>)}
    </ul>
  </div>
}
