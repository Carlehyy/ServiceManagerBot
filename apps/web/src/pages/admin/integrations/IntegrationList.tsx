import type { ReactNode } from 'react'
import { Hammer, Mail } from 'lucide-react'
import { Badge } from '@/components/reui/badge'
import { IconTile } from '@/components/reui/icon-tile'
import { Button } from '@/components/ui/button'
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { xiaolubanRecipientTarget } from './integrationsFlow'

/**
 * 外部集成：每个集成一张卡片，宽屏并排两列、窄屏上下堆叠，同屏只有这两张。
 * 卡片只放图标、名称、状态与描述；操作在卡片底栏，点开后在居中弹窗里配置，页面本身不铺表单。
 */
export function IntegrationList({ configured, recipient, onManage }: {
  configured: boolean
  /** 服务端固定的收件人：消息发给这个账号，不是发给登录者自己。 */
  recipient: string
  /** 交出被点击的按钮：关闭配置弹窗后焦点要回到它。 */
  onManage: (trigger: HTMLButtonElement) => void
}) {
  return <ul aria-label="外部集成" className="grid grid-cols-1 gap-4 sm:grid-cols-2">
    <li className="flex min-w-0">
      <IntegrationCard
        icon={<Hammer />}
        tone="soft"
        title="小鲁班"
        description={`${xiaolubanRecipientTarget(recipient)}发送 WeLink 消息，可接入 MCP`}
        state={configured ? <Badge variant="success-light">已连接</Badge> : <Badge variant="outline">未连接</Badge>}
        action={<Button
          type="button"
          variant="outline"
          className="w-full"
          aria-label={configured ? '管理小鲁班' : '连接小鲁班'}
          onClick={event => onManage(event.currentTarget)}
        >{configured ? '管理' : '连接'}</Button>}
      />
    </li>
    {/* 未开放的集成没有可做的操作：底栏只说明状态，不放按钮。 */}
    <li className="flex min-w-0">
      <IntegrationCard
        icon={<Mail />}
        title="Outlook"
        description="邮件读取与检索，规划中"
        state={<Badge variant="outline">待开放</Badge>}
        note="开放后在这里配置"
      />
    </li>
  </ul>
}

function IntegrationCard({ icon, tone = 'outline', title, description, state, action, note }: {
  icon: ReactNode
  /** 已开通的连接用带主题色的软底图标，未开放的用中性描边。 */
  tone?: 'soft' | 'outline'
  title: string
  description: string
  state: ReactNode
  action?: ReactNode
  /** 没有操作时底栏放的一句说明，两张卡片的底栏保持对齐。 */
  note?: string
}) {
  return <Card className="min-w-0 flex-1">
    <CardHeader>
      <div className="flex min-w-0 items-center gap-3">
        <IconTile variant={tone} size="sm" aria-hidden>{icon}</IconTile>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <CardTitle>{title}</CardTitle>
          <CardDescription>{description}</CardDescription>
        </div>
      </div>
      <CardAction>{state}</CardAction>
    </CardHeader>
    {/* 底栏压到卡片底边：两张卡等高，Outlook 没有按钮时空白留在正文里，而不是垫在底栏下面。 */}
    <CardFooter className="mt-auto">
      {action ?? <p className="text-xs text-muted-foreground">{note}</p>}
    </CardFooter>
  </Card>
}

/** 加载态按真实布局铺两张卡片骨架，不用整页转圈。 */
export function IntegrationsLoading() {
  return <div role="status" aria-live="polite">
    <span className="sr-only">正在读取外部集成配置…</span>
    <ul aria-label="外部集成" className="grid grid-cols-1 gap-4 sm:grid-cols-2">
      <li className="flex min-w-0"><LoadingCard footer="button" /></li>
      <li className="flex min-w-0"><LoadingCard footer="note" /></li>
    </ul>
  </div>
}

function LoadingCard({ footer }: { footer: 'button' | 'note' }) {
  return <Card className="min-w-0 flex-1">
    <CardContent className="flex flex-col gap-4">
      <div className="flex min-w-0 items-center gap-3">
        <Skeleton className="size-8 shrink-0" />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <Skeleton className="h-4 w-20" />
          <Skeleton className="h-3 w-40 max-w-full" />
        </div>
      </div>
      {footer === 'button' ? <Skeleton className="h-8 w-full" /> : <Skeleton className="h-3 w-32" />}
    </CardContent>
  </Card>
}
