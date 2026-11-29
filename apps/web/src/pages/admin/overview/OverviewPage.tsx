import { useEffect, useState } from 'react'
import { ArrowUpRight, CheckCircle2, CircleDashed, Clock3, MessageSquareText, Reply, ShieldCheck, UserCheck, UsersRound, Workflow } from 'lucide-react'
import { botApi } from '@/lib/botApi'
import { PageHead, SectionHead } from '@/components/layout'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import {
  BRAND_NAME, FLOW_STAGES, ROLE_CARDS, displayNameOrFallback,
  type FlowStage, type RoleCapability,
} from './overview-flow'

/** 极轻量只读状态：只取显示名，失败/为空降级静态品牌名，不阻塞页面。 */
function useBotDisplayName(): string {
  const [name, setName] = useState(BRAND_NAME)
  useEffect(() => {
    let alive = true
    botApi<{ bot?: { displayName?: unknown } }>('GET', '/status')
      .then(st => { if (alive) setName(displayNameOrFallback(st?.bot?.displayName)) })
      .catch(() => { /* 保持静态品牌名即可，页面照常可用 */ })
    return () => { alive = false }
  }, [])
  return name
}

const CAP_BADGES: Record<RoleCapability['status'], { label: string; variant: 'default' | 'secondary' | 'outline' }> = {
  open: { label: '已开放', variant: 'default' },
  confirmed: { label: '入口待上线', variant: 'secondary' },
  pending: { label: '待归类', variant: 'outline' },
}

const STAGE_ICONS = [MessageSquareText, ShieldCheck, UserCheck, Workflow, Reply]

function CapabilityRow({ cap }: { cap: RoleCapability }) {
  const badge = CAP_BADGES[cap.status]
  return <li className="border-t py-3 first:border-t-0 first:pt-0 last:pb-0">
    <div className="flex items-start justify-between gap-3">
      <span className="text-[13px] font-medium leading-5">{cap.name}</span>
      <Badge variant={badge.variant}>{badge.label}</Badge>
    </div>
    <p className="mt-1.5 text-xs leading-5 text-muted-foreground">{cap.note}</p>
  </li>
}

function StageCard({ stage, index }: { stage: FlowStage; index: number }) {
  const Icon = STAGE_ICONS[index]
  return <li className="relative min-w-0">
    <Card className="h-full border-border/80 shadow-none">
      <CardContent className="flex h-full flex-col">
        <div className="mb-4 flex items-center justify-between">
          <span className="flex size-9 items-center justify-center rounded-lg bg-mint text-green-strong"><Icon className="size-[18px]" /></span>
          <span className="font-mono text-xs text-muted-foreground">0{stage.step}</span>
        </div>
        <h3 className="text-[15px] font-semibold leading-6">{stage.title}</h3>
        <p className="mt-2 text-xs leading-5 text-muted-foreground">{stage.summary}</p>
        <details className="group mt-4 border-t pt-3">
          <summary className="cursor-pointer list-none text-xs font-medium text-primary">查看这一环节 <span className="inline-block transition-transform group-open:rotate-90">›</span></summary>
          <ul className="mt-3 space-y-2 text-xs leading-5 text-muted-foreground">
            {stage.points.map(point => <li key={point} className="flex gap-2"><span className="mt-2 size-1 shrink-0 rounded-full bg-border" />{point}</li>)}
          </ul>
        </details>
        {stage.links?.length ? <div className="mt-auto flex flex-wrap gap-x-4 gap-y-1 pt-4 text-xs">
          {stage.links.map(link => <a key={link.path} href={link.path} className="inline-flex items-center gap-1 font-medium text-primary hover:underline">{link.label}<ArrowUpRight className="size-3" /></a>)}
        </div> : null}
      </CardContent>
    </Card>
  </li>
}

export function OverviewPage() {
  const displayName = useBotDisplayName()
  return <>
    <PageHead
      eyebrow="业务链路"
      title="运行总览"
      desc={`了解 ${displayName} 如何接收消息、识别同事身份、完成办事并原路回复。这里关注业务如何运转，不展示进程与端口监控。`}
      right={<Button variant="outline" asChild><a href="/users">管理角色与接入<ArrowUpRight /></a></Button>}
    />

    <section aria-labelledby="overview-flow" className="mb-8">
      <SectionHead title="一条消息的服务旅程" desc="从同事发出消息，到服务经理Bot 给出回应，共经过五个环节。点击每个环节可查看具体规则。" />
      <ol className="mt-4 grid gap-3 md:grid-cols-2 xl:grid-cols-5">
        {FLOW_STAGES.map((stage, index) => <StageCard key={stage.id} stage={stage} index={index} />)}
      </ol>
    </section>

    <section aria-labelledby="overview-roles">
      <SectionHead title="三种角色，各自能办什么" desc="角色只由发送人工号所在的角色名单决定；私聊或群聊不会改变角色。" />
      <div className="mt-4 grid gap-4 xl:grid-cols-3">
        {ROLE_CARDS.map(role => {
          const RoleIcon = role.key === 'admin' ? ShieldCheck : role.key === 'team' ? UsersRound : UserCheck
          return <Card key={role.key} className={role.key === 'admin' ? 'border-primary/25' : ''}>
            <CardContent>
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-center gap-3">
                  <span className={`flex size-9 items-center justify-center rounded-lg ${role.key === 'admin' ? 'bg-mint text-green-strong' : 'bg-muted text-muted-foreground'}`}><RoleIcon className="size-[18px]" /></span>
                  <div>
                    <h3 className="text-base font-semibold">{role.name}</h3>
                    <p className="mt-0.5 text-xs text-muted-foreground">{role.rule}</p>
                  </div>
                </div>
                <Badge variant="outline">{role.key === 'admin' ? '优先认定' : role.key === 'guest' ? '默认身份' : '名单认定'}</Badge>
              </div>
              <ul className="mt-5">{role.capabilities.map(cap => <CapabilityRow key={cap.name} cap={cap} />)}</ul>
            </CardContent>
          </Card>
        })}
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-2 rounded-lg border bg-card px-4 py-3 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5"><CheckCircle2 className="size-3.5 text-primary" />已开放：当前可用</span>
        <span className="inline-flex items-center gap-1.5"><Clock3 className="size-3.5 text-warning" />入口待上线：职责已确认，尚未开放</span>
        <span className="inline-flex items-center gap-1.5"><CircleDashed className="size-3.5" />待归类：尚未开放</span>
      </div>
    </section>
  </>
}
