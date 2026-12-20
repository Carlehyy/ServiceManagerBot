import { BellRing, Bot, KeyRound, ListChecks } from 'lucide-react'
import { IconTile } from '@/components/reui/icon-tile'
import { Card, CardContent } from '@/components/ui/card'
import type { SmartRoutingView } from './smartRoutingApi'

type Tone = 'info' | 'success' | 'warning' | 'neutral'

/** 语义令牌组成的图标色调：用状态色区分四项指标，仍由主题深浅色一起切换。 */
const TONE_CLASS: Record<Tone, string> = {
  info: 'text-info-foreground dark:text-info',
  success: 'text-success-foreground dark:text-success',
  warning: 'text-warning-foreground dark:text-warning',
  neutral: 'text-muted-foreground',
}

/**
 * 单格指标：标题单独一行，图标与数值在同一行垂直居中，说明放最下面。
 * 这样图标与文字中心一致，且某格说明换行时不会把上面几行挤得高低不齐。
 */
function Metric({ icon, tone, label, value, hint }: {
  icon: React.ReactNode
  tone: Tone
  label: string
  value: number
  hint: string
}) {
  return <div className="flex min-w-0 flex-col gap-1">
    <dt className="text-xs text-muted-foreground">{label}</dt>
    <dd className="flex min-w-0 items-center gap-3">
      <IconTile variant={tone === 'neutral' ? 'outline' : 'soft'} size="default" className={TONE_CLASS[tone]} aria-hidden>{icon}</IconTile>
      <span className="text-2xl font-semibold tracking-tight tabular-nums">{value}</span>
    </dd>
    <dd className="text-xs text-muted-foreground">{hint}</dd>
  </div>
}

/** 页面概览：一眼看清规则、可用助手、Webhook 密钥与待处理事项，再往下配置或查看。 */
export function RoutingOverview({ view }: { view: SmartRoutingView }) {
  const enabledRules = view.rules.filter(rule => rule.enabled).length
  const onlineAgents = view.agents.filter(agent => agent.online).length
  return <Card size="sm">
    <CardContent>
      <dl className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Metric icon={<ListChecks />} tone="info" label="规则" value={view.rules.length}
          hint={`已启用 ${enabledRules} 条`} />
        <Metric icon={<Bot />} tone="success" label="可用助手" value={view.agents.length}
          hint={view.agents.length ? `${onlineAgents} 个在线` : '还没有已启用的助手'} />
        <Metric icon={<KeyRound />} tone="neutral" label="Webhook 密钥" value={view.keys.length}
          hint={view.keys.length ? '用于外部系统投递事件' : '还没有签发密钥'} />
        <Metric icon={<BellRing />} tone="warning" label="需要你处理" value={view.pendingCount}
          hint={view.pendingCount ? '等待你决定或查看' : '暂时没有待办'} />
      </dl>
    </CardContent>
  </Card>
}
