import { Bot, ChevronRight, TriangleAlert, UserRound, Wrench } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { cn } from '@/lib/utils'
import {
  fmtDuration,
  fmtWhen,
  outcomeBadgeVariant,
  outcomeLabel,
  roleBadgeVariant,
  roleLabel,
  stepKindLabel,
  turnKindBadgeVariant,
  turnKindLabel,
} from './sessionsFormat'
import type { DetailMessage, SessionTrace, SessionTurn, TraceStep } from './sessionsApi'

/** 原始问答气泡：历史数据、以及有轨迹时另开的“原始问答记录”共用。 */
export function MessageBubble({ message }: { message: DetailMessage }) {
  const isUser = message.role === 'user'
  return (
    <div className={cn('flex gap-2', isUser ? 'justify-start' : 'justify-end')}>
      <div
        className={cn(
          'max-w-[92%] min-w-0 rounded-xl border px-3 py-2 text-sm',
          isUser ? 'bg-muted/50' : 'border-primary/20 bg-primary/5',
        )}
      >
        <div className="mb-1 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
          {isUser ? <UserRound className="size-3" /> : <Bot className="size-3" />}
          <span>{isUser ? '用户' : 'Bot'}</span>
          {message.sender ? <span className="font-mono">{message.sender}</span> : null}
          {message.fromKb ? <Badge variant="info">知识库</Badge> : null}
          <span className="ml-auto">{fmtWhen(message.ts)}</span>
        </div>
        <p className="whitespace-pre-wrap break-words leading-6">
          {message.text || <span className="text-muted-foreground">（空消息）</span>}
        </p>
      </div>
    </div>
  )
}

export function MessageList({ messages }: { messages: DetailMessage[] }) {
  return (
    <div className="space-y-3">
      {messages.map((m, i) => (
        <MessageBubble key={`${m.role}-${String(m.ts)}-${i}`} message={m} />
      ))}
    </div>
  )
}

/** 详情接口的 ts 可能是毫秒数，也可能是 chat.jsonl 里的时间字符串。 */
function tsToMs(ts: number | string): number {
  if (typeof ts === 'number') return Number.isFinite(ts) ? ts : 0
  const raw = ts.trim()
  if (!raw) return 0
  if (/^\d{10,}$/.test(raw)) return Number(raw)
  const parsed = Date.parse(raw)
  return Number.isNaN(parsed) ? 0 : parsed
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
      <div className="space-y-1">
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
          <ul className="mt-1 list-inside list-disc space-y-0.5">
            {trace.notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        ) : null}
        <p className="mt-1 text-xs">本轮升级后产生的新会话才会带工具调用与推送过程。</p>
      </AlertDescription>
    </Alert>
  )
}

interface ToolCall {
  name: string
  args: string
  result: string
  isError: boolean
  durationMs: number
  sessionId: string
}

/** 把 tool_start / tool_end 按工具名配对；配不上的也单独展示，不吞掉过程。 */
function pairToolCalls(steps: TraceStep[]): { calls: ToolCall[]; others: TraceStep[] } {
  const calls: ToolCall[] = []
  const others: TraceStep[] = []
  const pending = new Map<string, TraceStep[]>()
  for (const step of steps) {
    if (step.kind === 'tool_start') {
      const key = step.tool || 'tool'
      const queue = pending.get(key) ?? []
      queue.push(step)
      pending.set(key, queue)
      continue
    }
    if (step.kind === 'tool_end') {
      const key = step.tool || 'tool'
      const start = pending.get(key)?.shift()
      calls.push({
        name: step.tool || start?.tool || '工具',
        args: start?.args ?? '',
        result: step.result || step.text,
        isError: step.isError,
        durationMs: step.durationMs || start?.durationMs || 0,
        sessionId: step.sessionId || start?.sessionId || '',
      })
      continue
    }
    others.push(step)
  }
  for (const queue of pending.values()) {
    for (const start of queue) {
      calls.push({
        name: start.tool || '工具',
        args: start.args,
        result: start.result,
        isError: start.isError,
        durationMs: start.durationMs,
        sessionId: start.sessionId,
      })
    }
  }
  return { calls, others }
}

function StepText({ label, text, error }: { label: string; text: string; error?: boolean }) {
  return (
    <div className="min-w-0">
      <p className="mb-1 text-[11px] font-medium text-muted-foreground">{label}</p>
      {text ? (
        <pre
          className={cn(
            'max-h-56 overflow-auto rounded-md bg-muted/50 p-2 font-mono text-[11px] leading-5 whitespace-pre-wrap break-all',
            error && 'text-destructive',
          )}
        >
          {text}
        </pre>
      ) : (
        <p className="text-[11px] text-muted-foreground">—</p>
      )}
    </div>
  )
}

function ToolCallRow({ call }: { call: ToolCall }) {
  return (
    <details className="group/tool rounded-md border bg-card">
      <summary className="flex cursor-pointer flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2 text-xs">
        <ChevronRight className="size-3.5 shrink-0 transition-transform group-open/tool:rotate-90" />
        <Wrench className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="font-mono font-semibold">{call.name}</span>
        {call.isError ? <Badge variant="destructive">错误</Badge> : <Badge variant="outline">完成</Badge>}
        {call.durationMs > 0 ? <span className="text-muted-foreground">耗时 {fmtDuration(call.durationMs)}</span> : null}
        {call.sessionId ? (
          <span className="max-w-[14rem] truncate font-mono text-[10px] text-muted-foreground">{call.sessionId}</span>
        ) : null}
        {!call.args && !call.result ? <span className="text-muted-foreground">（无参数/结果）</span> : null}
      </summary>
      <div className="space-y-2 border-t px-3 py-2">
        <StepText label="参数" text={call.args} />
        <StepText label="结果" text={call.result} error={call.isError} />
      </div>
    </details>
  )
}

function OtherStepRow({ step }: { step: TraceStep }) {
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md border bg-card px-3 py-2 text-xs">
      <Badge variant="outline">{stepKindLabel(step.kind)}</Badge>
      {step.tool ? <span className="font-mono">{step.tool}</span> : null}
      {step.durationMs > 0 ? <span className="text-muted-foreground">耗时 {fmtDuration(step.durationMs)}</span> : null}
      {step.text ? <span className="min-w-0 break-words text-muted-foreground">{step.text}</span> : null}
      {step.isError ? <Badge variant="destructive">错误</Badge> : null}
    </div>
  )
}

function TurnCard({ turn, trace }: { turn: SessionTurn; trace: SessionTrace }) {
  const { calls, others } = pairToolCalls(turn.steps)
  const assistantText = turn.steps
    .filter((s) => s.kind === 'assistant')
    .map((s) => s.text)
    .filter(Boolean)
    .join('\n\n')
  // 提前结束的回合（管理指令切换、审核批复、定时待确认、附件下载失败等）写侧只填 outbound.replies
  // 的分条发送内容，没有 outbound.text 也没有 assistant 步骤；这里用 replies 兜底，避免显示"（没有推送文本）"。
  const replies = (turn.outbound?.replies ?? []).filter((r) => r.trim() !== '')
  const repliesJoined = replies.join('\n\n')
  const botText = turn.outbound?.text || assistantText || repliesJoined
  // 正常回合 outbound.text 已包含整段回复，replies 只是同一段文本的分条：不重复铺一遍。
  // 仅当分多条、或单条内容与正文不同（提前结束只发了分条）时才单独列出，并做截断。
  const repliesAreBody = repliesJoined !== '' && repliesJoined.trim() === botText.trim()
  const showReplies =
    !repliesAreBody && (replies.length > 1 || (replies.length === 1 && replies[0].trim() !== botText.trim()))
  const isPush = turn.kind === 'push'
  const isLegacy = turn.kind === 'turn' && turn.traceSource !== 'trajectory' && turn.traceSource !== 'tool_audit'
  const errorText = turn.error || turn.outbound?.error || ''
  const meta = [
    turn.intent ? `意图：${turn.intent}` : '',
    turn.agentBackend ? `后端：${turn.agentBackend}` : '',
    turn.agentSlot ? `槽位：${turn.agentSlot}` : '',
    turn.sceneKey ? `场景：${turn.sceneKey}` : '',
    turn.runId ? `run：${turn.runId}` : '',
  ].filter(Boolean)

  return (
    <article className="overflow-hidden rounded-xl border bg-card">
      <header className="flex flex-wrap items-center gap-1.5 border-b bg-muted/30 px-3 py-2">
        <Badge variant={turnKindBadgeVariant(turn.kind)}>{turnKindLabel(turn.kind)}</Badge>
        {turn.role ? <Badge variant={roleBadgeVariant(turn.role)}>{roleLabel(turn.role)}</Badge> : null}
        {isLegacy ? <Badge variant="outline">历史回合</Badge> : null}
        <span className="text-[11px] text-muted-foreground">{fmtWhen(turn.ts || turn.at)}</span>
        {turn.durationMs > 0 ? (
          <span className="text-[11px] text-muted-foreground">耗时 {fmtDuration(turn.durationMs)}</span>
        ) : null}
        {turn.outcome ? <Badge variant={outcomeBadgeVariant(turn.outcome)}>{outcomeLabel(turn.outcome)}</Badge> : null}
        {turn.turnId ? <span className="ml-auto font-mono text-[10px] text-muted-foreground">{turn.turnId}</span> : null}
      </header>

      <div className="space-y-2.5 px-3 py-3">
        {isLegacy ? (
          <Alert variant="warning" className="py-2">
            <TriangleAlert />
            <AlertTitle>历史回合</AlertTitle>
            <AlertDescription className="break-words">
              {trace.reason || '升级前的历史数据没有执行过程记录，仅还原问答。'}
            </AlertDescription>
          </Alert>
        ) : null}

        {turn.inbound && (turn.inbound.text || turn.inbound.quoted) ? (
          <div className="min-w-0 rounded-lg border bg-muted/40 px-3 py-2">
            <p className="mb-1 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
              <UserRound className="size-3" />
              用户
              {turn.role ? <span>{roleLabel(turn.role)}</span> : null}
              {turn.person ? <span className="font-mono">{turn.person}</span> : null}
            </p>
            {turn.inbound.text ? (
              <p className="whitespace-pre-wrap break-words text-sm leading-6">{turn.inbound.text}</p>
            ) : null}
            {turn.inbound.quoted ? (
              <p className="mt-1 break-words text-[11px] text-muted-foreground">引用：{turn.inbound.quoted}</p>
            ) : null}
          </div>
        ) : null}

        {botText || isPush ? (
          <div
            className={cn(
              'min-w-0 rounded-lg border px-3 py-2',
              isPush ? 'border-warning/30 bg-warning-surface' : 'border-primary/20 bg-primary/5',
            )}
          >
            <p className="mb-1 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
              <Bot className="size-3" />
              {isPush ? '推送内容' : 'Bot 回复'}
              {turn.outbound?.fromKb ? <Badge variant="info">知识库</Badge> : null}
              {turn.outbound?.sent === false ? <Badge variant="warning">未发送</Badge> : null}
              {turn.traceSource === 'push' ? <Badge variant="outline">push</Badge> : null}
            </p>
            {botText ? (
              <p className="whitespace-pre-wrap break-words text-sm leading-6">{botText}</p>
            ) : (
              <p className="text-xs text-muted-foreground">（没有推送文本）</p>
            )}
            {showReplies ? (
              <div className="mt-2 border-t pt-1.5">
                <p className="text-[11px] text-muted-foreground">连续回复 {replies.length} 条</p>
                <ul className="mt-1 space-y-1">
                  {replies.map((r, i) => (
                    <li
                      key={`${i}-${r.slice(0, 12)}`}
                      className="line-clamp-3 overflow-hidden whitespace-pre-wrap break-words rounded bg-background/60 px-1.5 py-1 text-[11px] leading-5 text-muted-foreground"
                    >
                      {r}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        ) : null}

        {errorText ? (
          <Alert variant="destructive" className="py-2">
            <TriangleAlert />
            <AlertDescription className="break-words">失败：{errorText}</AlertDescription>
          </Alert>
        ) : null}

        {calls.length > 0 || others.length > 0 ? (
          <details className="group/steps rounded-lg border bg-muted/20">
            <summary className="flex cursor-pointer flex-wrap items-center gap-1.5 px-3 py-2 text-xs font-medium">
              <ChevronRight className="size-3.5 transition-transform group-open/steps:rotate-90" />
              <Wrench className="size-3.5 text-muted-foreground" />
              执行过程
              <Badge variant="outline">{calls.length} 工具</Badge>
              <Badge variant="outline">{turn.steps.length} 步骤</Badge>
            </summary>
            <div className="space-y-2 border-t px-3 py-2">
              {calls.map((call, i) => (
                <ToolCallRow key={`${call.name}-${i}`} call={call} />
              ))}
              {others
                .filter((s) => s.kind !== 'assistant')
                .map((step, i) => (
                  <OtherStepRow key={`${step.kind}-${i}`} step={step} />
                ))}
            </div>
          </details>
        ) : null}
      </div>

      {meta.length > 0 ? (
        <footer className="flex flex-wrap gap-x-3 gap-y-1 border-t px-3 py-2 text-[10px] text-muted-foreground">
          {meta.map((m) => (
            <span key={m} className="break-all">
              {m}
            </span>
          ))}
        </footer>
      ) : null}
    </article>
  )
}

/** 回合时间线：用户 → Bot，工具调用按 start/end 配对折叠展示。 */
export function TurnTimeline({ turns, trace }: { turns: SessionTurn[]; trace: SessionTrace }) {
  return (
    <div className="space-y-3">
      {turns.map((turn, i) => (
        <TurnCard key={`${turn.turnId || turn.at}-${i}`} turn={turn} trace={trace} />
      ))}
    </div>
  )
}
