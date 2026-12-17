import { useState } from 'react'
import { Bot, ChevronDown, ChevronRight, CodeXml, Route, Send, StickyNote, Wrench, type LucideIcon } from 'lucide-react'
import { Badge } from '@/components/reui/badge'
import { CodeWindow } from '@/components/layout'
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

const NODE_STATUS: Record<ExecutionNode['tone'], string> = {
  success: 'text-success-foreground dark:text-success',
  error: 'text-destructive-foreground dark:text-destructive',
  neutral: 'text-muted-foreground',
}

function StepText({ label, text, error }: { label: string; text: string; error?: boolean }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      {text ? (
        <CodeWindow className={cn('max-h-56 whitespace-pre-wrap', error && 'text-destructive-foreground dark:text-destructive')}>
          {text}
        </CodeWindow>
      ) : (
        <p className="text-xs text-muted-foreground">—</p>
      )}
    </div>
  )
}

/** 工具调用的参数与结果：默认折叠，需要排查时再展开。 */
function CallDetails({ call }: { call: NonNullable<ExecutionNode['call']> }) {
  return (
    <Collapsible className="group/call flex flex-col items-start gap-2">
      <CollapsibleTrigger asChild>
        <Button type="button" variant="outline" size="sm">
          <CodeXml aria-hidden data-icon="inline-start" className="text-muted-foreground" />
          查看调用参数
          <ChevronRight aria-hidden data-icon="inline-end" className="text-muted-foreground transition-transform group-data-[state=open]/call:rotate-90" />
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent className="flex w-full min-w-0 flex-col gap-2">
        <StepText label="参数" text={call.args} />
        <StepText label="结果" text={call.result} error={call.isError} />
      </CollapsibleContent>
    </Collapsible>
  )
}

/** 时间线上的一个节点：图标、标题、状态与摘要；节点之间用竖线相连。 */
function NodeRow({ node, last }: { node: ExecutionNode; last: boolean }) {
  const Icon = NODE_ICONS[node.icon]
  return (
    <li className="relative flex gap-3">
      {last ? null : <span aria-hidden className="absolute -bottom-4 left-[7px] top-5 w-px bg-border" />}
      <Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="break-all text-sm font-medium leading-5 text-foreground">{node.title}</p>
        <p className={cn('text-xs font-medium', NODE_STATUS[node.tone])}>
          {node.status}
          {node.durationMs > 0 ? ` · ${fmtDuration(node.durationMs)}` : ''}
        </p>
        {node.desc ? (
          <p className="line-clamp-2 break-words text-xs leading-5 text-muted-foreground" title={node.desc}>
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
  const failed = turnFailed(turn)
  const [open, setOpen] = useState(failed)
  const nodes = executionNodesOf(turn)
  const tools = nodes.filter((node) => node.call).length

  return (
    <Collapsible open={open} onOpenChange={setOpen} className="flex min-w-0 flex-col gap-3 border-b pb-4 last:border-b-0 last:pb-0">
      <CollapsibleTrigger asChild>
        <Button type="button" variant="ghost" size="sm" className="group w-full min-w-0 justify-start gap-2">
          <span className="shrink-0 text-xs font-medium text-foreground">{fmtDayTime(turnTimeMs(turn))}</span>
          {turn.kind !== 'turn' ? <Badge variant={turnKindBadgeVariant(turn.kind)}>{turnKindLabel(turn.kind)}</Badge> : null}
          {failed ? (
            <Badge variant="destructive-light">失败</Badge>
          ) : turn.outcome ? (
            <span className={cn('shrink-0 text-xs font-medium', OUTCOME_TEXT[outcomeBadgeVariant(turn.outcome)])}>{outcomeLabel(turn.outcome)}</span>
          ) : null}
          <span className="min-w-0 flex-1 truncate text-left text-xs text-muted-foreground">
            {tools} 工具 · {turn.steps.length} 步骤
          </span>
          <ChevronDown aria-hidden className={cn('shrink-0 text-muted-foreground transition-transform group-hover:text-foreground', open && 'rotate-180')} />
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent forceMount hidden={!open} className="border-t border-border/80 pt-3">
        <ol className="flex flex-col gap-4">
          {nodes.length > 0 ? (
            nodes.map((node, index) => <NodeRow key={node.key} node={node} last={index === nodes.length - 1} />)
          ) : (
            <li className="text-xs leading-5 text-muted-foreground">这一回合没有记录执行步骤。</li>
          )}
        </ol>
      </CollapsibleContent>
    </Collapsible>
  )
}

/** 执行过程：按回合分组的时间线。传入的回合应已按最新在前排列（见 executionTurnsOf）。 */
export function ExecutionTimeline({ turns }: { turns: SessionTurn[] }) {
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {turns.map((turn, index) => (
        <ExecutionGroup key={turn.turnId || `${turn.at}-${index}`} turn={turn} />
      ))}
    </div>
  )
}
