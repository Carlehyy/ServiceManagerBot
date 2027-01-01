import { useState } from 'react'
import { ASSISTANT_NAME } from '../../../../../smbot/src/branding'
import { Bot, ChevronDown, Info, TriangleAlert, UserRound } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { Spike } from '@/components/layout'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { cn } from '@/lib/utils'
import {
  backendLabel,
  fmtDuration,
  fmtWhen,
  outcomeBadgeVariant,
  outcomeLabel,
  turnKindBadgeVariant,
  turnKindLabel,
  type BadgeVariant,
} from './sessionsFormat'
import {
  extraRepliesOf,
  fmtActiveTime,
  fmtDayTime,
  turnBotTextOf,
  turnErrorOf,
  turnFailed,
  turnSummaryOf,
  turnTimeMs,
  tsToMs,
  turnsNewestFirst,
} from './sessionsFlow'
import type { DetailMessage, SessionTrace, SessionTurn } from './sessionsApi'

/** 原始问答气泡：站在用户视角，用户消息靠右，Bot 回复靠左。 */
export function MessageBubble({ message }: { message: DetailMessage }) {
  const isUser = message.role === 'user'
  return (
    <div className={cn('flex gap-2', isUser ? 'justify-end' : 'justify-start')}>
      <div className={cn('flex max-w-[92%] min-w-0 flex-col gap-1 rounded-2xl px-4 py-3 text-sm', isUser ? 'bg-accent' : 'bg-secondary')}>
        <div className={cn('flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground', isUser && 'justify-end')}>
          {isUser ? <UserRound aria-hidden className="size-4" /> : <Bot aria-hidden className="size-4" />}
          <span>{isUser ? '用户' : 'Bot'}</span>
          {message.sender ? <span className="font-mono">{message.sender}</span> : null}
          {message.fromKb ? <Badge variant="info-light">知识库</Badge> : null}
          <span>{fmtWhen(message.ts)}</span>
        </div>
        <p className={cn('whitespace-pre-wrap break-words leading-6', !isUser && 'text-muted-foreground')}>
          {message.text || <span className="text-muted-foreground">（空消息）</span>}
        </p>
      </div>
    </div>
  )
}

export function MessageList({ messages }: { messages: DetailMessage[] }) {
  return (
    <div className="flex flex-col gap-3">
      {messages.map((m, i) => (
        <MessageBubble key={`${m.role}-${String(m.ts)}-${i}`} message={m} />
      ))}
    </div>
  )
}

/**
 * 详情接口同时返回 turns（轨迹回合）与 messages（chat.jsonl / questions.jsonl 的原始问答）时，
 * 挑出"没有被 turns 覆盖、且早于首条轨迹回合"的旧消息，交给页面在时间线里一起展示，
 * 避免只渲染回合时间线而漏掉升级前的历史问答（去重口径与后端一致：msgId 优先，其次正文）。
 */
export function legacyMessagesOf(turns: SessionTurn[], messages: DetailMessage[]): DetailMessage[] {
  if (turns.length === 0 || messages.length === 0) return []
  const coveredIds = new Set<string>()
  const coveredTexts = new Set<string>()
  for (const t of turns) {
    if (t.inbound?.msgId) coveredIds.add(t.inbound.msgId)
    if (t.inbound?.text) coveredTexts.add(t.inbound.text.trim())
    if (t.outbound?.text) coveredTexts.add(t.outbound.text.trim())
    for (const r of t.outbound?.replies ?? []) coveredTexts.add(r.trim())
  }
  const starts = turns
    .filter((t) => t.traceSource !== 'legacy' && Number.isFinite(t.at))
    .map((t) => t.at)
    .filter((n) => n > 0)
  const cutoff = starts.length > 0 ? Math.min(...starts) : 0
  const seenIds = new Set<string>()
  const picked: DetailMessage[] = []
  for (const m of messages) {
    const text = m.text.trim()
    if (!text) continue
    const msgId = typeof m.meta.msgId === 'string' ? m.meta.msgId : ''
    if (msgId && coveredIds.has(msgId)) continue
    if (coveredTexts.has(text)) continue
    if (msgId) {
      if (seenIds.has(msgId)) continue
      seenIds.add(msgId)
    }
    const at = tsToMs(m.ts)
    // 轨迹起点之后的未覆盖消息（例如分条发送的差异文本）仍保留在"原始问答记录"里，
    // 不混进历史问答，避免把升级后的消息误标成"无执行过程"。
    if (cutoff > 0 && at > 0 && at >= cutoff) continue
    picked.push(m)
  }
  return picked
}

/** 执行过程说明；整体不可用（旧数据）时给出警示与原因。 */
export function TraceNotice({ trace }: { trace: SessionTrace }) {
  if (trace.available) {
    if (!trace.reason && trace.notes.length === 0) return null
    return (
      <Alert variant="info">
        <Info />
        <AlertTitle>执行过程说明</AlertTitle>
        <AlertDescription>
          {trace.reason ? <p className="break-words">{trace.reason}</p> : null}
          {trace.notes.map((n) => <p key={n} className="break-words">{n}</p>)}
        </AlertDescription>
      </Alert>
    )
  }
  return (
    <Alert variant="warning">
      <TriangleAlert />
      <AlertTitle>没有执行过程记录</AlertTitle>
      <AlertDescription>
        <p className="break-words">{trace.reason || '升级前的历史数据没有执行过程记录，仅还原问答。'}</p>
        {trace.notes.length > 0 ? (
          <ul className="flex list-inside list-disc flex-col gap-0.5">
            {trace.notes.map((n) => <li key={n}>{n}</li>)}
          </ul>
        ) : null}
        <p className="text-xs">本轮升级后产生的新会话才会带工具调用与推送过程。</p>
      </AlertDescription>
    </Alert>
  )
}

/** 回合结果使用与浅色徽章一致的前景色；对话区与执行过程共用。 */
export const OUTCOME_TEXT: Record<BadgeVariant, string> = {
  'success-light': 'text-success-foreground dark:text-success',
  'destructive-light': 'text-destructive-foreground dark:text-destructive',
  'info-light': 'text-info-foreground dark:text-info',
  'warning-light': 'text-warning-foreground dark:text-warning',
  'primary-light': 'text-primary',
  outline: 'text-foreground',
}

/**
 * 单个回合：失败回合默认展开完整对话，其余折叠成一行摘要；点击标题切换。
 * 展开区始终保留在 DOM 中（仅隐藏），让 aria-controls 始终指向真实节点。
 */
function TurnCard({ turn, onShowExecution }: { turn: SessionTurn; onShowExecution?: () => void }) {
  const failed = turnFailed(turn)
  const [open, setOpen] = useState(failed)
  const errorText = turnErrorOf(turn)
  const botText = turnBotTextOf(turn)
  const replies = extraRepliesOf(turn)
  const isPush = turn.kind === 'push'
  // 与原先「执行过程」自动展开的判定保持一致：有错误文本，或任一步骤报错。
  const failedSteps = Boolean(errorText) || turn.steps.some((step) => step.isError)
  // 仅失败回合展示的排查信息
  const meta = [
    turn.intent ? `意图：${turn.intent}` : '',
    turn.agentBackend ? `后端：${backendLabel(turn.agentBackend)}` : '',
    turn.agentId ? `Agent：${turn.agentId}` : '',
    turn.agentSlot ? `槽位：${turn.agentSlot}` : '',
    turn.sceneKey ? `场景：${turn.sceneKey}` : '',
    turn.runId ? `run：${turn.runId}` : '',
  ].filter(Boolean)
  // 错误框里的补充信息按段渲染：窄屏换行时不会把「耗时」这类词从中间断开。
  const failureContext = [
    turn.agentBackend ? `后端 ${backendLabel(turn.agentBackend)}` : '',
    turn.durationMs > 0 ? `耗时 ${fmtDuration(turn.durationMs)}` : '',
  ].filter(Boolean)
  const summary = turnSummaryOf(turn)

  return (
    <Collapsible open={open} onOpenChange={setOpen} className="flex min-w-0 flex-col gap-3">
      <CollapsibleTrigger asChild>
        <Button type="button" variant="ghost" size="sm" className="group w-full min-w-0 justify-start gap-2">
          <span className="shrink-0 text-xs font-medium text-foreground">{fmtActiveTime(turnTimeMs(turn))}</span>
          {turn.kind !== 'turn' ? <Badge variant={turnKindBadgeVariant(turn.kind)}>{turnKindLabel(turn.kind)}</Badge> : null}
          {turn.outcome ? (
            <span className={cn('shrink-0 text-xs font-medium', OUTCOME_TEXT[outcomeBadgeVariant(turn.outcome)])}>{outcomeLabel(turn.outcome)}</span>
          ) : null}
          <span className="min-w-0 flex-1 truncate text-left text-sm text-muted-foreground" title={botText || undefined}>
            {summary || (isPush ? '推送回合' : '没有提问内容')}
          </span>
          <ChevronDown aria-hidden className={cn('shrink-0 text-muted-foreground transition-transform group-hover:text-foreground', open && 'rotate-180')} />
        </Button>
      </CollapsibleTrigger>

      <CollapsibleContent forceMount hidden={!open} className="min-w-0 border-t border-border/80">
        <div className="flex min-w-0 flex-col gap-3 pt-4">
          {turn.inbound && (turn.inbound.text || turn.inbound.quoted) ? (
            <div className="flex justify-end">
              <div className="flex min-w-0 max-w-[85%] flex-col gap-1">
                <div className="flex flex-col gap-1 rounded-2xl bg-accent px-4 py-3">
                  {turn.inbound.text ? <p className="whitespace-pre-wrap break-words text-sm leading-6 text-foreground">{turn.inbound.text}</p> : null}
                  {turn.inbound.quoted ? <p className="whitespace-pre-wrap break-words text-xs leading-5 text-muted-foreground">引用：{turn.inbound.quoted}</p> : null}
                </div>
                <p className="text-right text-xs text-muted-foreground">{turn.person || '用户'}</p>
              </div>
            </div>
          ) : null}

          {/* 失败但没有回复文本的回合（例如模型超时）也要有 Bot 行，否则错误提示无处展示。 */}
          {botText || isPush || errorText ? (
            <div className="flex items-start gap-3">
              <Spike size={36} className="shrink-0" />
              <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold text-foreground">{ASSISTANT_NAME}</span>
                  <span className="text-xs text-muted-foreground">{fmtDayTime(turnTimeMs(turn))}</span>
                  {turn.outbound?.sent === false ? <Badge variant="warning-light">未发送</Badge> : null}
                  {turn.traceSource === 'push' ? <Badge variant="outline">push</Badge> : null}
                </div>
                <div className="flex flex-col gap-2 rounded-2xl bg-secondary px-4 py-3">
                  {turn.outbound?.fromKb ? <Badge variant="info-light" className="self-start">知识库</Badge> : null}
                  {botText ? (
                    <p className="whitespace-pre-wrap break-words text-sm leading-6 text-muted-foreground">{botText}</p>
                  ) : (
                    <p className="text-xs text-muted-foreground">{isPush ? '（没有推送文本）' : '（没有回复内容）'}</p>
                  )}
                  {replies.length > 0 ? (
                    <div className="flex flex-col gap-1 border-t border-border pt-2">
                      <p className="text-xs text-muted-foreground">连续回复 {replies.length} 条</p>
                      <ul className="flex flex-col gap-1">
                        {replies.map((reply, index) => (
                          <li key={`${index}-${reply.slice(0, 12)}`} className="line-clamp-3 overflow-hidden whitespace-pre-wrap break-words text-xs leading-5 text-muted-foreground">
                            {reply}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                  {errorText ? (
                    <Alert variant="destructive">
                      <TriangleAlert />
                      <AlertTitle className="line-clamp-none break-words">
                        <span className="sr-only">执行失败：</span>
                        {errorText}
                      </AlertTitle>
                      {failureContext.length > 0 ? <AlertDescription className="break-words">
                        {failureContext.map((part, index) => (
                          <span key={part} className="whitespace-nowrap">{index > 0 ? ' · ' : ''}{part}</span>
                        ))}
                      </AlertDescription> : null}
                    </Alert>
                  ) : null}
                </div>
              </div>
            </div>
          ) : null}

          {failed ? (
            <p className="text-xs font-medium text-destructive-foreground dark:text-destructive">
              {onShowExecution ? (
                <Button type="button" variant="link" size="sm" onClick={onShowExecution} className="text-destructive-foreground dark:text-destructive xl:hidden">
                  失败回合已自动展开执行过程
                </Button>
              ) : null}
              {/* 窄屏下执行过程排在对话下方，文案改为可点击跳转；桌面端双栏并排，只保留说明。 */}
              <span className={onShowExecution ? 'hidden xl:inline' : undefined}>失败回合已自动展开执行过程</span>
            </p>
          ) : null}

          {failedSteps && meta.length > 0 ? (
            <p className="flex flex-wrap gap-x-3 gap-y-1 border-t border-border/80 pt-3 text-xs text-muted-foreground">
              {meta.map((item) => <span key={item} className="break-all">{item}</span>)}
            </p>
          ) : null}
        </div>
      </CollapsibleContent>
    </Collapsible>
  )
}

/** 对话记录：最新回合在前，失败回合默认展开、其余折叠为摘要行。 */
export function TurnTimeline({ turns, onShowExecution }: { turns: SessionTurn[]; onShowExecution?: () => void }) {
  return (
    <ol aria-label="对话回合" className="flex min-w-0 flex-col gap-4">
      {turnsNewestFirst(turns).map((turn, index) => (
        <li key={turn.turnId || `${turn.at}-${index}`} className="min-w-0 border-b pb-4 last:border-b-0 last:pb-0">
          <TurnCard turn={turn} onShowExecution={onShowExecution} />
        </li>
      ))}
    </ol>
  )
}
