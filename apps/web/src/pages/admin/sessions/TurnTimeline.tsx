import { useId, useState } from 'react'
import { Bot, ChevronDown, TriangleAlert, UserRound } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Spike } from '@/components/layout'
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
      <div className={cn('max-w-[92%] min-w-0 rounded-2xl px-4 py-3 text-sm', isUser ? 'bg-accent' : 'bg-secondary')}>
        <div className={cn('mb-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground', isUser && 'justify-end')}>
          {isUser ? <UserRound className="size-3" /> : <Bot className="size-3" />}
          <span>{isUser ? '用户' : 'Bot'}</span>
          {message.sender ? <span className="font-mono">{message.sender}</span> : null}
          {message.fromKb ? <Badge variant="info">知识库</Badge> : null}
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

/** 执行过程整体不可用（旧数据）时的原因横幅。 */
export function TraceNotice({ trace }: { trace: SessionTrace }) {
  if (trace.available) {
    if (!trace.reason && trace.notes.length === 0) return null
    return (
      <div className="flex flex-col gap-1">
        {trace.reason ? <p className="text-xs text-muted-foreground">{trace.reason}</p> : null}
        {trace.notes.map((n) => (
          <p key={n} className="text-xs text-muted-foreground">
            {n}
          </p>
        ))}
      </div>
    )
  }
  return (
    <Alert variant="warning">
      <TriangleAlert />
      <AlertTitle>没有执行过程记录</AlertTitle>
      <AlertDescription>
        <p className="break-words">{trace.reason || '升级前的历史数据没有执行过程记录，仅还原问答。'}</p>
        {trace.notes.length > 0 ? (
          <ul className="mt-1 list-inside list-disc">
            {trace.notes.map((n) => (
              <li key={n} className="mt-0.5 first:mt-0">{n}</li>
            ))}
          </ul>
        ) : null}
        <p className="mt-1 text-xs">本轮升级后产生的新会话才会带工具调用与推送过程。</p>
      </AlertDescription>
    </Alert>
  )
}

/** 回合结果的文字颜色：与列表结果徽标同色，这里只着色不加底，贴近设计稿的「已回复」。对话区与执行过程共用。 */
export const OUTCOME_TEXT: Record<BadgeVariant, string> = {
  default: 'text-success',
  secondary: 'text-secondary-foreground',
  destructive: 'text-destructive',
  info: 'text-cold',
  warning: 'text-warning',
  premium: 'text-premium',
  outline: 'text-foreground',
  ghost: 'text-muted-foreground',
}

/**
 * 单个回合：失败回合默认展开完整对话，其余折叠成一行摘要；点击标题切换。
 * 展开区始终保留在 DOM 中（仅隐藏），让 aria-controls 始终指向真实节点。
 */
function TurnCard({ turn, onShowExecution }: { turn: SessionTurn; onShowExecution?: () => void }) {
  const bodyId = useId()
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
    // ACP 回合带 Agent ID：与后端并列展示，轨迹里的 agentId 据此可见。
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
    <article className="min-w-0 overflow-hidden rounded-xl border border-border/80 bg-card">
      <Button
        type="button"
        variant="ghost"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setOpen((value) => !value)}
        className="group h-auto w-full items-start justify-start gap-3 rounded-none px-4 py-3 text-left font-normal whitespace-normal hover:bg-transparent focus-visible:ring-2 focus-visible:ring-ring/25"
      >
        <span className="flex shrink-0 flex-wrap items-center gap-2">
          <span className="rounded-full bg-secondary px-3 py-1 text-xs font-medium text-foreground">{fmtActiveTime(turnTimeMs(turn))}</span>
          {turn.kind !== 'turn' ? <Badge variant={turnKindBadgeVariant(turn.kind)}>{turnKindLabel(turn.kind)}</Badge> : null}
          {turn.outcome ? (
            <span className={cn('text-xs font-semibold', OUTCOME_TEXT[outcomeBadgeVariant(turn.outcome)])}>{outcomeLabel(turn.outcome)}</span>
          ) : null}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px] leading-5 text-muted-foreground">
            {summary || (isPush ? '推送回合' : '没有提问内容')}
          </span>
          {botText && !open ? <span className="mt-0.5 block truncate text-xs leading-5 text-muted-foreground/80">{botText}</span> : null}
        </span>
        <ChevronDown
          aria-hidden
          className={cn('mt-1 size-4 shrink-0 text-muted-foreground transition-transform group-hover:text-foreground', open && 'rotate-180')}
        />
      </Button>

      <div id={bodyId} hidden={!open} className="flex min-w-0 flex-col gap-3 border-t border-border/80 px-4 pb-4 pt-4">
        {turn.inbound && (turn.inbound.text || turn.inbound.quoted) ? (
          <div className="flex justify-end">
            <div className="min-w-0 max-w-[85%]">
              <div className="rounded-2xl bg-accent px-4 py-3">
                {turn.inbound.text ? <p className="whitespace-pre-wrap break-words text-sm leading-6 text-foreground">{turn.inbound.text}</p> : null}
                {turn.inbound.quoted ? (
                  <p className="mt-1 whitespace-pre-wrap break-words text-xs leading-5 text-muted-foreground">引用：{turn.inbound.quoted}</p>
                ) : null}
              </div>
              <p className="mt-1.5 text-right text-xs text-muted-foreground">{turn.person || '用户'}</p>
            </div>
          </div>
        ) : null}

        {/* 失败但没有回复文本的回合（例如模型超时）也要有 Bot 行，否则错误提示无处展示。 */}
        {botText || isPush || errorText ? (
          <div className="flex items-start gap-3">
            <Spike size={36} className="mt-0.5 shrink-0" />
            <div className="min-w-0 flex-1">
              <div className="mb-1.5 flex flex-wrap items-center gap-2">
                <span className="text-sm font-semibold text-foreground">服务经理 Bot</span>
                <span className="text-xs text-muted-foreground">{fmtDayTime(turnTimeMs(turn))}</span>
                {turn.outbound?.sent === false ? <Badge variant="warning">未发送</Badge> : null}
                {turn.traceSource === 'push' ? <Badge variant="outline">push</Badge> : null}
              </div>
              <div className="rounded-2xl bg-secondary px-4 py-3">
                {turn.outbound?.fromKb ? <Badge variant="info" className="mb-2">知识库</Badge> : null}
                {botText ? (
                  <p className="whitespace-pre-wrap break-words text-sm leading-6 text-muted-foreground">{botText}</p>
                ) : (
                  <p className="text-xs text-muted-foreground">{isPush ? '（没有推送文本）' : '（没有回复内容）'}</p>
                )}
                {replies.length > 0 ? (
                  <div className="mt-2 border-t border-border pt-1.5">
                    <p className="text-xs text-muted-foreground">连续回复 {replies.length} 条</p>
                    <ul className="mt-1 flex flex-col gap-1">
                      {replies.map((reply, index) => (
                        <li
                          key={`${index}-${reply.slice(0, 12)}`}
                          className="line-clamp-3 overflow-hidden whitespace-pre-wrap break-words rounded bg-card/60 px-1.5 py-1 text-xs leading-5 text-muted-foreground"
                        >
                          {reply}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
                {errorText ? (
                  <div className="mt-3 rounded-xl border border-border/80 bg-card p-2">
                    <Alert className="border-0 bg-accent px-3 py-2.5 text-destructive">
                      <TriangleAlert />
                      <AlertTitle className="break-words">
                        <span className="sr-only">执行失败：</span>
                        {errorText}
                      </AlertTitle>
                      {failureContext.length > 0 ? <AlertDescription className="break-words">
                        {failureContext.map((part, index) => (
                          <span key={part} className="whitespace-nowrap">{index > 0 ? ' · ' : ''}{part}</span>
                        ))}
                      </AlertDescription> : null}
                    </Alert>
                  </div>
                ) : null}
              </div>
            </div>
          </div>
        ) : null}

        {failed ? (
          <p className="text-xs font-medium text-destructive">
            {onShowExecution ? (
              <Button
                type="button"
                variant="link"
                onClick={onShowExecution}
                className="h-auto rounded-sm p-0 text-xs font-medium text-destructive hover:text-destructive/80 focus-visible:ring-2 focus-visible:ring-ring/25 xl:hidden"
              >
                失败回合已自动展开执行过程
              </Button>
            ) : null}
            {/* 窄屏下执行过程排在对话下方，文案改为可点击跳转；桌面端双栏并排，只保留说明。 */}
            <span className={onShowExecution ? 'hidden xl:inline' : undefined}>失败回合已自动展开执行过程</span>
          </p>
        ) : null}

        {failedSteps && meta.length > 0 ? (
          <p className="flex flex-wrap gap-x-3 gap-y-1 border-t border-border/80 pt-3 text-xs text-muted-foreground">
            {meta.map((item) => (
              <span key={item} className="break-all">
                {item}
              </span>
            ))}
          </p>
        ) : null}
      </div>
    </article>
  )
}

/** 对话记录：最新回合在前，失败回合默认展开、其余折叠为摘要行。 */
export function TurnTimeline({ turns, onShowExecution }: { turns: SessionTurn[]; onShowExecution?: () => void }) {
  return (
    <ol aria-label="对话回合" className="flex min-w-0 flex-col gap-3">
      {turnsNewestFirst(turns).map((turn, index) => (
        <li key={turn.turnId || `${turn.at}-${index}`} className="min-w-0">
          <TurnCard turn={turn} onShowExecution={onShowExecution} />
        </li>
      ))}
    </ol>
  )
}
