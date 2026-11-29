import { Fragment, useEffect, useState } from 'react'
import { botApi } from '@/lib/botApi'
import { PageHead } from '@/components/layout'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import {
  BRAND_NAME, FLOW_STAGES, ROLE_CARDS, displayNameOrFallback,
  type FlowStage, type RoleCapability,
} from './overview-flow'
/* 运行总览（01）：业务逻辑模块图页 —— 口径与数据见 ./overview-flow.ts。 */

/** 极轻量只读状态：只取显示名，失败/为空降级静态品牌名，不阻塞页面。 */
function useBotDisplayName(): string {
  const [name, setName] = useState(BRAND_NAME)
  useEffect(() => {
    let alive = true
    botApi<{ bot?: { displayName?: unknown } }>('GET', '/status')
      .then((st) => { if (alive) setName(displayNameOrFallback(st?.bot?.displayName)) })
      .catch(() => { /* 保持静态品牌名即可，页面照常可用 */ })
    return () => { alive = false }
  }, [])
  return name
}

/** 能力三态徽章：已开放 / 已确认·入口待上线 / 待归类（后两态均未开放）。 */
const CAP_BADGES: Record<RoleCapability['status'], { label: string; variant: 'default' | 'secondary' | 'outline' }> = {
  open: { label: '已开放', variant: 'default' },
  confirmed: { label: '已确认·入口待上线', variant: 'secondary' },
  pending: { label: '待归类', variant: 'outline' },
}

function CapabilityRow({ cap }: { cap: RoleCapability }) {
  const badge = CAP_BADGES[cap.status]
  return (
    <li className="flex flex-col gap-1 rounded-md border bg-muted/40 p-2.5">
      <span className="flex items-center justify-between gap-2">
        <span className="font-medium">{cap.name}</span>
        <Badge variant={badge.variant}>{badge.label}</Badge>
      </span>
      <span className="text-xs leading-relaxed text-muted-foreground">{cap.note}</span>
    </li>
  )
}

function StageCard({ stage }: { stage: FlowStage }) {
  return (
    <li>
      <Card>
        <CardHeader className="items-center gap-2 sm:flex-row">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-mint text-sm font-bold text-green-strong" aria-hidden>
            {stage.step}
          </span>
          <div className="min-w-0 flex-1">
            <CardTitle className="text-base">{stage.title}</CardTitle>
            <p className="mt-0.5 text-sm leading-relaxed text-muted-foreground">{stage.summary}</p>
          </div>
        </CardHeader>
        <CardContent>
          <ul className="list-disc space-y-1.5 pl-5 text-sm leading-relaxed">
            {stage.points.map((p) => <li key={p}>{p}</li>)}
          </ul>
          {stage.links?.length ? (
            <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-sm">
              {stage.links.map((l) => (
                <a key={l.path} href={l.path} className="text-primary underline-offset-4 hover:underline">{l.label} →</a>
              ))}
            </div>
          ) : null}
        </CardContent>
      </Card>
    </li>
  )
}

/** 阶段之间的向下箭头（纯 CSS，不引图形库）。 */
function FlowArrow() {
  return (
    <li aria-hidden className="flex flex-col items-center py-1">
      <span className="h-5 w-px bg-border" />
      <span className="text-border">▼</span>
    </li>
  )
}

export function OverviewPage() {
  const displayName = useBotDisplayName()
  return <>
    <PageHead
      title="运行总览"
      desc={`${displayName} 是怎么运转的：一条消息从 WeLink 进来，先过接入名单，再按发送人分角色办事，最后原路回复。`}
    />
    <ol className="flex flex-col">
      {FLOW_STAGES.map((stage, i) => (
        <Fragment key={stage.id}>
          {i > 0 && <FlowArrow />}
          <StageCard stage={stage} />
        </Fragment>
      ))}
    </ol>
    <Card className="mt-6">
      <CardHeader><CardTitle className="text-base">三张角色卡：谁能办什么</CardTitle></CardHeader>
      <CardContent>
        <div className="grid gap-4 md:grid-cols-3">
          {ROLE_CARDS.map((role) => (
            <div key={role.key} className="flex flex-col gap-3 rounded-lg border p-4">
              <div className="flex items-center gap-2">
                <span className="font-bold">{role.name}</span>
                <Badge variant="secondary">{role.key === 'admin' ? '优先认定' : role.key === 'guest' ? '默认身份' : '名单认定'}</Badge>
              </div>
              <p className="text-sm text-muted-foreground">{role.rule}</p>
              <ul className="flex flex-col gap-2">
                {role.capabilities.map((cap) => <CapabilityRow key={cap.name} cap={cap} />)}
              </ul>
            </div>
          ))}
        </div>
        <p className="mt-4 text-xs leading-relaxed text-muted-foreground">
          「已确认·入口待上线」是已确认但入口尚未开放的职责；「待归类」是尚未确认归类、未开放的能力，待管理员确认归类后再放开；游客与团队成员的边界以「用户配置」里的两份名单为准。
        </p>
      </CardContent>
    </Card>
  </>
}
