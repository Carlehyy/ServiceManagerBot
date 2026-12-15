import { useId, useState } from 'react'
import { Bot, ChevronDown, ChevronRight, CodeXml, Route, Send, StickyNote, Wrench, type LucideIcon } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { cn } from '@/lib/utils'
import {
  fmtDuration,
  outcomeBadgeVariant,
  outcomeLabel,
  turnKindBadgeVariant,
  turnKindLabel,
} from './sessionsFormat'
import { executionNodesOf, fmtDayTime, turnFailed, turnTimeMs, type ExecutionNode } from './sessionsFlow'
import { OUTCOME_TEXT } from './TurnTimeline'
import type { SessionTurn } from './sessionsApi'

const NODE_ICONS: Record<ExecutionNode['icon'], LucideIcon> = {
  tool: Wrench,
  router: Route,
  agent: Bot,
  note: StickyNote,
  reply: Send,
}

/** 图标底色：完成为成功色、错误为品牌浅红（对齐设计稿）、仅作说明的节点用中性灰。 */
const NODE_TILE: Record<ExecutionNode['tone'], string> = {
  success: 'bg-success/10 text-success',
  error: 'bg-accent text-destructive',
  neutral: 'bg-secondary text-muted-foreground',
}

const NODE_STATUS: Record<ExecutionNode['tone'], string> = {
  success: 'text-success',
  error: 'text-destructive',
  neutral: 'text-muted-foreground',
}

function StepText({ label, text, error }: { label: string; text: string; error?: boolean }) {
  return (
    <div className="min-w-0">
      <p className="mb-1 text-xs font-medium text-muted-foreground">{label}</p>
      {text ? (
        <pre
          className={cn(
            'max-h-56 overflow-auto rounded-md bg-muted/50 p-2 font-mono text-xs leading-5 whitespace-pre-wrap break-all',
            error && 'text-destructive',
          )}
        >
          {text}
        </pre>
      ) : (
        <p className="text-xs text-muted-foreground">—</p>
      )}
    </div>
  )
}

/** 工具调用的参数与结果：默认折叠，需要排查时再展开。 */
function CallDetails({ call }: { call: NonNullable<ExecutionNode['call']> }) {
  return (
    <Collapsible className="group/call mt-2.5">
      <CollapsibleTrigger asChild>
        <Button type="button" variant="outline" size="sm" className="h-auto gap-1.5 rounded-[10px] px-3 py-1.5 text-xs font-semibold">
          <CodeXml aria-hidden data-icon="inline-start" className="size-3.5 text-muted-foreground" />
          查看调用参数
          <ChevronRight aria-hidden data-icon="inline-end" className="size-3.5 text-muted-foreground transition-transform group-data-[state=open]/call:rotate-90" />
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-2 flex flex-col gap-2 rounded-xl border border-border/80 bg-card p-3">
        <StepText label="参数" text={call.args} />
        <StepText label="结果" text={call.result} error={call.isError} />
      </CollapsibleContent>
    </Collapsible>
  )
}

/** 时间线上的一个节点：图标块 + 标题 + 状态 + 摘要；节点之间用竖线相连。 */
function NodeRow({ node, last }: { node: ExecutionNode; last: boolean }) {
  const Icon = NODE_ICONS[node.icon]
  return (
    <li className="relative flex gap-4 pb-6 last:pb-0">
      {last ? null : (
        <span
          aria-hidden
          className={cn(
            'absolute bottom-0 left-[17px] top-9 w-0.5 rounded-full',
            node.tone === 'error' ? 'bg-destructive/30' : 'bg-border',
          )}
        />
      )}
      <span aria-hidden className={cn('relative flex size-9 shrink-0 items-center justify-center rounded-[10px]', NODE_TILE[node.tone])}>
        <Icon className="size-4" />
      </span>
      <div className="min-w-0 flex-1">
        <p className="break-all text-[15px] font-semibold leading-6 text-foreground">{node.title}</p>
        <p className={cn('mt-0.5 text-xs font-semibold', NODE_STATUS[node.tone])}>
          {node.status}
          {node.durationMs > 0 ? ` · ${fmtDuration(node.durationMs)}` : ''}
        </p>
        {node.desc ? (
          <p className="mt-1.5 line-clamp-2 break-words text-xs leading-5 text-muted-foreground" title={node.desc}>
            {node.desc}
          </p>
        ) : null}
        {node.call ? <CallDetails call={node.call} /> : null}
      </div>
    </li>
  )
}

/**
 * 一个回合的执行分组：失败回合默认展开（与对话区同一判定），其余折叠成一行摘要。
 * 展开区始终保留在 DOM 中（仅隐藏），让 aria-controls 始终指向真实节点。
 */
function ExecutionGroup({ turn }: { turn: SessionTurn }) {
  const bodyId = useId()
  const failed = turnFailed(turn)
  const [open, setOpen] = useState(failed)
  const nodes = executionNodesOf(turn)
  const tools = nodes.filter((node) => node.call).length

  return (
    <section className="min-w-0 rounded-xl border border-border/80 bg-card">
      <Button
        type="button"
        variant="ghost"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setOpen((value) => !value)}
        className="group h-auto w-full items-center justify-start gap-2 rounded-none px-3 py-2.5 text-left font-normal whitespace-normal hover:bg-transparent focus-visible:ring-2 focus-visible:ring-ring/25"
      >
        <span className="shrink-0 rounded-full bg-secondary px-2.5 py-1 text-xs font-medium text-foreground">
          {fmtDayTime(turnTimeMs(turn))}
        </span>
        {turn.kind !== 'turn' ? <Badge variant={turnKindBadgeVariant(turn.kind)}>{turnKindLabel(turn.kind)}</Badge> : null}
        {failed ? (
          <Badge variant="destructive">失败</Badge>
        ) : turn.outcome ? (
          <span className={cn('text-xs font-semibold', OUTCOME_TEXT[outcomeBadgeVariant(turn.outcome)])}>{outcomeLabel(turn.outcome)}</span>
        ) : null}
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
          {tools} 工具 · {turn.steps.length} 步骤
        </span>
        <ChevronDown
          aria-hidden
          className={cn('size-4 shrink-0 text-muted-foreground transition-transform group-hover:text-foreground', open && 'rotate-180')}
        />
      </Button>
      <ol id={bodyId} hidden={!open} className="border-t border-border/80 px-4 pb-4 pt-4">
        {nodes.length > 0 ? (
          nodes.map((node, index) => <NodeRow key={node.key} node={node} last={index === nodes.length - 1} />)
        ) : (
          <li className="text-xs leading-5 text-muted-foreground">这一回合没有记录执行步骤。</li>
        )}
      </ol>
    </section>
  )
}

/** 执行过程：按回合分组的时间线。传入的回合应已按最新在前排列（见 executionTurnsOf）。 */
export function ExecutionTimeline({ turns }: { turns: SessionTurn[] }) {
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {turns.map((turn, index) => (
        <ExecutionGroup key={turn.turnId || `${turn.at}-${index}`} turn={turn} />
      ))}
    </div>
  )
}
