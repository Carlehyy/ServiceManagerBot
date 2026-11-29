import { useEffect, useState } from 'react'
import { Megaphone, MessagesSquare, TriangleAlert, Wrench } from 'lucide-react'
import { toast } from 'sonner'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { DiagnosticsDetails } from './SessionsDiagnostics'
import { MessageList, TraceNotice, TurnTimeline, legacyMessagesOf } from './TurnTimeline'
import {
  fetchSessionDetail,
  fmtMs,
  SessionsApiError,
  type SessionsDiagnostics,
  type SessionDetailResult,
  type ToolEvent,
} from './sessionsApi'
import {
  kindBadgeVariant,
  kindLabel,
  roleBadgeVariant,
  roleLabel,
  sourceBadgeVariant,
  sourceLabel,
  traceBadge,
} from './sessionsFormat'

function ToolEventRow({ e }: { e: ToolEvent }) {
  return (
    <div className="rounded-lg border bg-card p-3 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-muted-foreground">{e.ts || '—'}</span>
        <span className="font-mono font-medium">{e.tool || '—'}</span>
        {e.allowed === false ? <Badge variant="destructive">拒绝</Badge> : <Badge variant="outline">允许</Badge>}
        {e.run_id ? <span className="break-all text-muted-foreground">run：{e.run_id}</span> : null}
      </div>
      <div className="mt-2 whitespace-pre-wrap break-words leading-5 text-muted-foreground">
        参数：{typeof e.data === 'string' ? e.data : e.data === undefined || e.data === null ? '（无参数记录）' : JSON.stringify(e.data)}
      </div>
      {e.detail ? <div className="mt-1 whitespace-pre-wrap break-words leading-5 text-muted-foreground">详情：{e.detail}</div> : null}
    </div>
  )
}

function InfoRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-all">{children}</dd>
    </>
  )
}

/** 会话详情：回合时间线为主体；旧数据回退到问答记录，映射/诊断/审计按需展开。 */
export function SessionDetailSheet({
  sessionKey,
  open,
  onOpenChange,
}: {
  sessionKey: string
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const [detail, setDetail] = useState<SessionDetailResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [errorDiagnostics, setErrorDiagnostics] = useState<SessionsDiagnostics | null>(null)
  const [showTools, setShowTools] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)

  useEffect(() => {
    if (!open || !sessionKey) return
    setDetail(null)
    setError(null)
    setErrorDiagnostics(null)
    setShowTools(false)
    setLoading(true)
    fetchSessionDetail(sessionKey)
      .then(setDetail)
      .catch((e: unknown) => {
        const msg = e instanceof Error ? e.message : String(e)
        setError(msg)
        setErrorDiagnostics(e instanceof SessionsApiError ? e.diagnostics : null)
        toast.error(`加载会话详情失败：${msg}`)
      })
      .finally(() => setLoading(false))
  }, [open, sessionKey, reloadKey])

  const item = detail?.item
  const sources = item ? [...new Set([...item.sources, item.source].filter(Boolean))] : []
  const traceInfo = detail ? traceBadge(detail.trace) : null
  const dbError = detail?.diagnostics?.db?.error ?? ''
  const hasTurns = (detail?.turns.length ?? 0) > 0
  // 详情同时返回 turns 与 messages 时，旧问答（升级前、未被轨迹覆盖）也要在时间线里可见。
  const legacyMessages = detail && hasTurns ? legacyMessagesOf(detail.turns, detail.messages) : []

  const description = detail
    ? [
        kindLabel(detail.kind),
        detail.person || '人员未识别',
        detail.kind === 'group' && detail.groupId ? `群 ${detail.groupId}` : '',
        detail.legacy ? '含旧键时期记录' : '',
      ]
        .filter(Boolean)
        .join(' · ')
    : '正在读取落盘会话记录'

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="w-[92vw] gap-0 overflow-hidden bg-background p-0 sm:max-w-3xl">
        <SheetHeader className="shrink-0 border-b bg-background/95 px-5 py-4">
          <SheetTitle className="text-base">会话详情</SheetTitle>
          <SheetDescription className="text-xs">{description}</SheetDescription>
        </SheetHeader>

        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain p-5 sm:p-6">
          {loading ? (
            <div className="space-y-3 pt-2">
              <Skeleton className="h-16" />
              <Skeleton className="h-28" />
              <Skeleton className="h-20" />
            </div>
          ) : null}

          {!loading && error ? (
            <div className="space-y-3">
              <Alert variant="destructive">
                <TriangleAlert />
                <AlertTitle>加载会话详情失败</AlertTitle>
                <AlertDescription className="break-words">{error}。请确认登录状态后重试。</AlertDescription>
              </Alert>
              <Button size="sm" variant="outline" onClick={() => setReloadKey((k) => k + 1)}>
                重试
              </Button>
              <div className="rounded-lg border bg-card p-4">
                <p className="mb-2 text-sm font-semibold">数据诊断</p>
                <DiagnosticsDetails diagnostics={errorDiagnostics} />
              </div>
            </div>
          ) : null}

          {!loading && !error && detail ? (
            <>
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant={kindBadgeVariant(detail.kind)}>{kindLabel(detail.kind)}</Badge>
                <Badge variant={roleBadgeVariant(detail.role)}>{roleLabel(detail.role)}</Badge>
                {sources.map((s) => (
                  <Badge key={s} variant={sourceBadgeVariant(s)}>
                    来源：{sourceLabel(s)}
                  </Badge>
                ))}
                {traceInfo ? (
                  <Badge variant={traceInfo.variant} title={traceInfo.title}>
                    {traceInfo.label}
                  </Badge>
                ) : null}
                {item?.counts ? (
                  <>
                    <Badge variant="secondary">{item.counts.turns} 回合</Badge>
                    <Badge variant="outline">{item.counts.tools} 工具</Badge>
                    {item.counts.errors > 0 ? <Badge variant="destructive">{item.counts.errors} 错误</Badge> : null}
                    {item.counts.approx ? <Badge variant="ghost">近似</Badge> : null}
                  </>
                ) : null}
                <span className="text-xs text-muted-foreground">最后活跃 {fmtMs(item?.lastActiveAt ?? 0)}</span>
              </div>

              {dbError ? (
                <Alert variant="destructive">
                  <TriangleAlert />
                  <AlertTitle>会话库读取失败</AlertTitle>
                  <AlertDescription className="break-words">{dbError}</AlertDescription>
                </Alert>
              ) : null}

              <section aria-labelledby="turn-timeline">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <h2 id="turn-timeline" className="text-sm font-bold">
                    {hasTurns ? '回合时间线' : '问答记录'}
                  </h2>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {hasTurns ? (
                      <>
                        <Badge variant="secondary">{detail.turns.length} 回合</Badge>
                        <Badge variant="outline">{detail.trace.steps} 步骤</Badge>
                        {legacyMessages.length > 0 ? (
                          <Badge variant="warning">{legacyMessages.length} 条历史问答</Badge>
                        ) : null}
                      </>
                    ) : (
                      <Badge variant="secondary">{detail.messages.length} 条消息</Badge>
                    )}
                  </div>
                </div>
                <div className="space-y-3">
                  <TraceNotice trace={detail.trace} />
                  {hasTurns ? (
                    <div className="space-y-3">
                      {legacyMessages.length > 0 ? (
                        <section
                          aria-label="升级前的历史问答"
                          className="space-y-2 rounded-lg border border-dashed bg-muted/20 p-3"
                        >
                          <p className="text-[11px] text-muted-foreground">
                            升级前的历史问答（没有执行过程记录）· {legacyMessages.length} 条 · 来自
                            chat.jsonl / questions.jsonl
                          </p>
                          <MessageList messages={legacyMessages} />
                        </section>
                      ) : null}
                      <TurnTimeline turns={detail.turns} trace={detail.trace} />
                    </div>
                  ) : detail.messages.length > 0 ? (
                    <MessageList messages={detail.messages} />
                  ) : (
                    <div className="rounded-lg border border-dashed py-12 text-center">
                      <MessagesSquare className="mx-auto size-6 text-muted-foreground" />
                      <p className="mt-2 text-sm font-medium">暂无可显示的消息</p>
                      <p className="mt-1 text-xs text-muted-foreground">
                        可能没有往来记录，或记录已超出尾部读取窗口；也可能是只包含工具过程的会话。
                      </p>
                    </div>
                  )}
                </div>
              </section>

              {hasTurns && detail.messages.length > 0 ? (
                <details className="group rounded-lg border bg-card px-4 py-3">
                  <summary className="cursor-pointer list-none text-xs font-medium text-muted-foreground">
                    原始问答记录（chat.jsonl / questions.jsonl）
                    <Badge variant="secondary" className="ml-2">
                      {detail.messages.length}
                    </Badge>
                    <span className="ml-1 inline-block transition-transform group-open:rotate-90">›</span>
                  </summary>
                  <div className="mt-4 border-t pt-4">
                    <MessageList messages={detail.messages} />
                  </div>
                </details>
              ) : null}

              <section className="rounded-xl border bg-card p-4">
                <div className="flex items-center justify-between gap-4">
                  <div className="flex items-center gap-2">
                    <Wrench className="size-4 text-muted-foreground" />
                    <div>
                      <Label htmlFor="session-show-tools" className="text-sm">
                        权限审计事件（tool-audit）
                      </Label>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        {detail.toolEvents.length} 条审计记录；只记录工具名/是否允许，不等同于执行轨迹，默认隐藏
                      </p>
                    </div>
                  </div>
                  <Switch id="session-show-tools" checked={showTools} onCheckedChange={setShowTools} />
                </div>
                {showTools ? (
                  <div className="mt-4 border-t pt-4">
                    {detail.toolEvents.length === 0 ? (
                      <p className="text-xs text-muted-foreground">审计尾部无该会话的工具事件记录。</p>
                    ) : (
                      <div className="space-y-2">
                        {detail.toolEvents.map((e, i) => (
                          <ToolEventRow key={`${e.ts}-${i}`} e={e} />
                        ))}
                      </div>
                    )}
                  </div>
                ) : null}
              </section>

              <details className="group rounded-lg border bg-card px-4 py-3">
                <summary className="cursor-pointer list-none text-xs font-medium text-muted-foreground">
                  会话与记录信息 <span className="ml-1 inline-block transition-transform group-open:rotate-90">›</span>
                </summary>
                <dl className="mt-4 grid gap-x-6 gap-y-3 border-t pt-4 text-xs sm:grid-cols-[120px_1fr]">
                  <InfoRow label="会话键">
                    <span className="font-mono">{detail.key || '—'}</span>
                  </InfoRow>
                  {detail.convKey && detail.convKey !== detail.key ? (
                    <InfoRow label="归一化键">
                      <span className="font-mono">{detail.convKey}</span>
                    </InfoRow>
                  ) : null}
                  <InfoRow label="会话映射">
                    {detail.session?.hasSession ? '有会话映射' : '无映射'}
                    {sources.length > 0 ? ` · 来源 ${sources.map(sourceLabel).join(' / ')}` : ''}
                  </InfoRow>
                  <InfoRow label="Pi session_id">
                    <span className="font-mono">
                      {item?.sessionId || '—（重启后内存会话已丢，仅剩落盘记录）'}
                    </span>
                  </InfoRow>
                  <InfoRow label="Agent 会话">
                    <span className="font-mono">{item?.agentSessionId || '—'}</span>
                    {item?.agentBackend ? <span className="ml-2 text-muted-foreground">后端 {item.agentBackend}</span> : null}
                  </InfoRow>
                  <InfoRow label="槽位 / 场景">
                    <span className="font-mono">{item?.agentSlot || '—'}</span>
                    {item?.sceneKey ? <span className="ml-2 break-all font-mono text-muted-foreground">{item.sceneKey}</span> : null}
                  </InfoRow>
                  <InfoRow label="角色">{roleLabel(detail.role)}</InfoRow>
                  <InfoRow label="首次出现">{fmtMs(item?.createdAt ?? 0)}</InfoRow>
                  <InfoRow label="最后活动">{fmtMs(item?.lastActiveAt ?? 0)}</InfoRow>
                  <InfoRow label="数据目录">
                    <span className="font-mono">{detail.recordsDir.path || detail.recordsDir.label || '—'}</span>
                    {detail.recordsDir.mode ? (
                      <span className="ml-2 text-muted-foreground">模式 {detail.recordsDir.mode}</span>
                    ) : null}
                  </InfoRow>
                </dl>
              </details>

              <details className="group rounded-lg border bg-card px-4 py-3">
                <summary className="cursor-pointer list-none text-xs font-medium text-muted-foreground">
                  数据诊断
                  <span className="ml-2 inline-block transition-transform group-open:rotate-90">›</span>
                </summary>
                <div className="mt-4 border-t pt-4">
                  <DiagnosticsDetails
                    diagnostics={detail.diagnostics}
                    recordsDirLabel={detail.recordsDir.label}
                    note={detail.note}
                  />
                </div>
              </details>

              <details className="text-xs text-muted-foreground">
                <summary className="cursor-pointer font-medium">数据范围说明</summary>
                <div className="mt-2 space-y-1.5 leading-5">
                  {detail.limitations.map((line, i) => (
                    <p key={i} className="break-words">
                      {line}
                    </p>
                  ))}
                </div>
              </details>
            </>
          ) : null}
        </div>
      </SheetContent>
    </Sheet>
  )
}
