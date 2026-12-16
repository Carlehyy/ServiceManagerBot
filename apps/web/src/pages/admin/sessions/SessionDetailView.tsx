import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import { ArrowLeft, ChevronRight, MessagesSquare, TriangleAlert, Wrench } from 'lucide-react'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { EmptyState, PageHead, SectionHead } from '@/components/layout'
import { Button } from '@/components/ui/button'
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import { DiagnosticsDetails } from './SessionsDiagnostics'
import { ExecutionTimeline } from './ExecutionTimeline'
import { PersonAvatar } from './PersonAvatar'
import { MessageList, TraceNotice, TurnTimeline, legacyMessagesOf } from './TurnTimeline'
import {
  fetchSessionDetail,
  fmtMs,
  SessionsApiError,
  type SessionDetailResult,
  type SessionsDiagnostics,
  type DetailMessage,
  type ToolEvent,
} from './sessionsApi'
import { backendLabel, kindLabel, roleSourceLabel } from './sessionsFormat'
import {
  acpSlotRowsOf,
  agentSessionLabelOf,
  executionBadgeOf,
  executionTotalsOf,
  executionTurnsOf,
  fmtDayTime,
  isAcpItem,
  latestDialogueMs,
  mappingStateOf,
  roleDisplayOf,
  sessionDescriptionOf,
  sessionTitleOf,
} from './sessionsFlow'
import { scrollParentOf } from './sessionsDom'

function ToolEventRow({ event }: { event: ToolEvent }) {
  return (
    <div className="flex flex-col gap-2 border-b pb-3 text-xs last:border-b-0 last:pb-0">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-muted-foreground">{event.ts || '—'}</span>
        <span className="font-mono font-medium">{event.tool || '—'}</span>
        {event.allowed === false ? <Badge variant="destructive-light">拒绝</Badge> : null}
        {event.run_id ? <span className="break-all text-muted-foreground">run：{event.run_id}</span> : null}
      </div>
      <div className="whitespace-pre-wrap break-words leading-5 text-muted-foreground">
        参数：{typeof event.data === 'string' ? event.data : event.data == null ? '（无参数记录）' : JSON.stringify(event.data)}
      </div>
      {event.detail ? <div className="whitespace-pre-wrap break-words leading-5 text-muted-foreground">详情：{event.detail}</div> : null}
    </div>
  )
}

function InfoRow({ label, children }: { label: string; children: ReactNode }) {
  return <><dt className="text-muted-foreground">{label}</dt><dd className="min-w-0 break-all">{children}</dd></>
}

/** 底部折叠项：展开时占满整行，避免在窄列里读长文本。 */
function MoreItem({ label, count, children }: { label: string; count?: number; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  // 与原 details 一致：折叠只隐藏、不卸载子树，折叠区内的展开状态与诊断内容都保留。
  return (
    <Collapsible open={open} onOpenChange={setOpen} className={cn('flex min-w-0 flex-col gap-3', open && 'col-span-full')}>
      <CollapsibleTrigger asChild>
        <Button type="button" variant="ghost" size="sm" className="w-full justify-between gap-3">
          <span className="flex items-center gap-1.5">
            <span>{label}</span>{count !== undefined ? <span className="text-muted-foreground">{count} 条</span> : null}
          </span>
          <ChevronRight aria-hidden data-icon="inline-end" className={cn('shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} />
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent forceMount hidden={!open} className="min-w-0">{children}</CollapsibleContent>
    </Collapsible>
  )
}

/** 此前的问答（旧消息）：默认折叠，折叠时仍保留消息子树，便于读屏与静态检查。 */
function LegacyMessages({ messages }: { messages: DetailMessage[] }) {
  const [open, setOpen] = useState(false)
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="flex min-w-0 flex-col gap-3 border-t pt-3">
      <CollapsibleTrigger asChild>
        <Button type="button" variant="ghost" size="sm" className="w-full justify-between gap-3 text-muted-foreground">
          <span>此前的问答 · {messages.length} 条</span>
          <span className="inline-flex items-center gap-1">展开查看<ChevronRight aria-hidden className={cn('transition-transform', open && 'rotate-90')} /></span>
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent forceMount hidden={!open}><MessageList messages={messages} /></CollapsibleContent>
    </Collapsible>
  )
}

/**
 * 详情正文（纯展示）：给定接口数据渲染「对话 / 执行」双栏。
 * 桌面端（xl 及以上）并排，窄屏自动落成单栏且不重叠；不访问网络与滚动容器，便于静态渲染测试。
 */
export function SessionDetailBody({ detail, executionRef, onShowExecution }: {
  detail: SessionDetailResult
  executionRef: RefObject<HTMLElement | null>
  onShowExecution: () => void
}) {
  const item = detail.item
  const hasTurns = detail.turns.length > 0
  const legacyMessages = hasTurns ? legacyMessagesOf(detail.turns, detail.messages) : []
  const executionTurns = executionTurnsOf(detail.turns)
  const totals = executionTotalsOf(detail.turns)
  const badge = executionBadgeOf(detail.item)
  const title = sessionTitleOf(detail)
  const roleView = roleDisplayOf(detail.item)
  const metaLine = [
    kindLabel(detail.kind),
    detail.kind === 'group' && detail.groupId ? `群 ${detail.groupId}` : '',
    roleView.label,
    roleView.note,
  ].filter(Boolean).join(' · ')
  const latest = latestDialogueMs(detail)

  return (
    <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_420px]">
      <Card className="min-w-0">
        <CardHeader>
          <div className="flex min-w-0 items-center gap-3">
            <PersonAvatar name={title} size="lg" />
            <div className="min-w-0">
              <CardTitle className="truncate">{title}</CardTitle>
              <CardDescription className="truncate" title={roleView.title || metaLine}>{metaLine}</CardDescription>
            </div>
          </div>
        </CardHeader>
        <CardContent className="flex min-w-0 flex-col gap-4">
          <section aria-labelledby="turn-timeline" className="flex min-w-0 flex-col gap-4">
            <SectionHead
              id="turn-timeline"
              title={hasTurns ? `对话记录（${detail.turns.length} 回合）` : `问答记录（${detail.messages.length} 条消息）`}
              action={latest > 0 ? <span className="text-xs text-muted-foreground">{fmtDayTime(latest)}</span> : undefined}
            />
            {hasTurns ? <>
              <TurnTimeline turns={detail.turns} onShowExecution={onShowExecution} />
              {legacyMessages.length > 0 ? <LegacyMessages messages={legacyMessages} /> : null}
            </> : detail.messages.length > 0 ? <MessageList messages={detail.messages} /> : (
              <EmptyState title="暂无可显示的消息" desc="可能没有往来记录，或记录已超出保留范围。" icon={<MessagesSquare aria-hidden />} />
            )}
          </section>

          <div className="flex flex-col gap-3 border-t pt-4">
            <div className="grid gap-x-6 gap-y-3 sm:grid-cols-3">
              {hasTurns && detail.messages.length > 0 ? <MoreItem label="原始问答记录" count={detail.messages.length}><MessageList messages={detail.messages} /></MoreItem> : null}
              {detail.toolEvents.length > 0 ? <MoreItem label="权限审计" count={detail.toolEvents.length}>
                <div className="flex flex-col gap-3">{detail.toolEvents.map((event, index) => <ToolEventRow key={`${event.ts}-${index}`} event={event} />)}</div>
              </MoreItem> : null}
              <MoreItem label="技术信息">
                <div className="flex flex-col gap-5">
                  <dl className="grid gap-x-6 gap-y-3 text-xs sm:grid-cols-[120px_1fr]">
                    <InfoRow label="会话键"><span className="font-mono">{detail.key || '—'}</span></InfoRow>
                    {detail.convKey && detail.convKey !== detail.key ? <InfoRow label="归一化键"><span className="font-mono">{detail.convKey}</span></InfoRow> : null}
                    <InfoRow label="角色">
                      {roleView.label || '—'}
                      {item.roleId ? <span className="font-mono text-muted-foreground">（{item.roleId}）</span> : null}
                      <span className="block text-muted-foreground">{[roleSourceLabel(item.roleSource), roleView.note].filter(Boolean).join(' · ') || '仅展示口径，不构成授权'}</span>
                    </InfoRow>
                    <InfoRow label="运行态映射">{mappingStateOf(detail.session)}</InfoRow>
                    <InfoRow label="Pi session_id"><span className="font-mono">{item.sessionId || '未记录'}</span></InfoRow>
                    <InfoRow label="Agent 会话">
                      {isAcpItem(item) ? <span className="text-muted-foreground">{agentSessionLabelOf(item)}</span> : <span className="font-mono">{item.agentSessionId || '未记录'}</span>}
                    </InfoRow>
                    {item.agentBackend ? <InfoRow label="执行后端">{backendLabel(item.agentBackend)}</InfoRow> : null}
                    {item.agentId ? <InfoRow label="ACP Agent"><span className="font-mono">{item.agentId}</span></InfoRow> : null}
                    {acpSlotRowsOf(item).map((row) => (
                      <InfoRow key={row.key} label="ACP 会话槽"><span className="font-mono">{row.slot}</span><span className="block text-muted-foreground">{row.detail}</span></InfoRow>
                    ))}
                    <InfoRow label="首次出现">{fmtMs(item.createdAt)}</InfoRow>
                    <InfoRow label="最后活动">{fmtMs(item.lastActiveAt)}</InfoRow>
                  </dl>
                  <div className="flex flex-col gap-1.5 text-xs leading-5 text-muted-foreground">
                    {detail.limitations.map((line, index) => <p key={index} className="break-words">{line}</p>)}
                  </div>
                  {detail.diagnostics ? <DiagnosticsDetails diagnostics={detail.diagnostics} recordsDirLabel={detail.recordsDir.label} note={detail.note} /> : null}
                </div>
              </MoreItem>
            </div>
            <p className="truncate font-mono text-xs text-muted-foreground" title={detail.key || undefined}>session_key: {detail.key || '—'}</p>
          </div>
        </CardContent>
      </Card>

      <section ref={executionRef} tabIndex={-1} aria-label="执行与技术信息" className="flex min-w-0 scroll-mt-4 flex-col gap-4 outline-none">
        <Card size="sm" aria-labelledby="session-execution">
          <CardHeader>
            <CardTitle id="session-execution">执行过程</CardTitle>
            <CardDescription>工具数 {totals.tools} · 步骤数 {totals.steps}</CardDescription>
            {badge ? <CardAction><Badge variant={badge.variant}>{badge.label}</Badge></CardAction> : null}
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <TraceNotice trace={detail.trace} />
            {executionTurns.length > 0 ? <ExecutionTimeline turns={executionTurns} /> : detail.trace.available ? (
              <EmptyState title="暂无执行过程" desc="这场会话的回合没有记录执行步骤。" icon={<Wrench aria-hidden />} />
            ) : null}
          </CardContent>
        </Card>

        <Card size="sm">
          <CardHeader><CardTitle>技术信息</CardTitle></CardHeader>
          <CardContent>
            <dl className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-4 gap-y-2 text-xs">
              <dt className="text-muted-foreground">Pi session_id</dt><dd className="min-w-0 break-all font-medium">{item.sessionId || '未记录'}</dd>
              {item.agentSessionId ? <><dt className="text-muted-foreground">Agent 会话</dt><dd className="min-w-0 break-all font-medium">{item.agentSessionId}</dd></> : null}
              {item.agentBackend ? <><dt className="text-muted-foreground">执行后端</dt><dd className="min-w-0 break-all font-medium">{backendLabel(item.agentBackend)}</dd></> : null}
              {item.agentId ? <><dt className="text-muted-foreground">ACP Agent</dt><dd className="min-w-0 break-all font-medium">{item.agentId}</dd></> : null}
              <dt className="text-muted-foreground">最近活动</dt><dd className="min-w-0 font-medium">{fmtMs(item.lastActiveAt)}</dd>
            </dl>
          </CardContent>
        </Card>
      </section>
    </div>
  )
}

/** 会话详情：列表页内的全页视图，负责取数、滚动复位、焦点与键盘返回。 */
export function SessionDetailView({ sessionKey, onBack }: { sessionKey: string; onBack: () => void }) {
  const [detail, setDetail] = useState<SessionDetailResult | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [errorDiagnostics, setErrorDiagnostics] = useState<SessionsDiagnostics | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  const rootRef = useRef<HTMLDivElement>(null)
  const backRef = useRef<HTMLButtonElement>(null)
  const executionRef = useRef<HTMLElement>(null)

  useEffect(() => {
    if (!sessionKey) return
    const controller = new AbortController()
    let active = true
    setDetail(null)
    setError(null)
    setErrorDiagnostics(null)
    setLoading(true)
    fetchSessionDetail(sessionKey, controller.signal)
      .then((result) => { if (active) setDetail(result) })
      .catch((e: unknown) => {
        if (!active || controller.signal.aborted) return
        setError(e instanceof Error ? e.message : String(e))
        setErrorDiagnostics(e instanceof SessionsApiError ? e.diagnostics : null)
      })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false; controller.abort() }
  }, [reloadKey, sessionKey])

  useLayoutEffect(() => {
    const scroller = scrollParentOf(rootRef.current)
    if (scroller) scroller.scrollTop = 0
    else window.scrollTo(0, 0)
    backRef.current?.focus({ preventScroll: true })
  }, [])

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape' || event.defaultPrevented) return
    event.preventDefault()
    onBack()
  }

  const showExecution = () => {
    const target = executionRef.current
    if (!target) return
    target.scrollIntoView({ block: 'start' })
    target.focus({ preventScroll: true })
  }
  const badge = detail ? executionBadgeOf(detail.item) : null

  return (
    <div ref={rootRef} onKeyDown={onKeyDown} className="flex min-w-0 flex-col gap-4">
      <PageHead
        title="会话详情"
        desc={detail ? sessionDescriptionOf(detail) : '正在读取会话记录'}
        right={<>
          {badge ? <Badge variant={badge.variant}>{badge.short}</Badge> : null}
          <Button ref={backRef} type="button" variant="outline" onClick={onBack}><ArrowLeft data-icon="inline-start" />返回会话记录</Button>
        </>}
      />

      {detail && (detail.degraded || detail.diagnostics?.db?.error) ? (
        <Alert variant="warning"><TriangleAlert /><AlertTitle>详情可能不完整</AlertTitle><AlertDescription>部分记录读取失败；可查看的技术信息中保留了具体原因。</AlertDescription></Alert>
      ) : null}

      {loading ? (
        <div role="status" aria-busy="true" aria-label="正在加载会话详情" className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_420px]">
          <Card><CardContent className="flex flex-col gap-5">
            <div className="flex items-center gap-3"><Skeleton className="size-10 rounded-full" /><div className="flex flex-1 flex-col gap-2"><Skeleton className="h-4 w-36" /><Skeleton className="h-3 w-52" /></div><Skeleton className="h-5 w-20" /></div>
            <div className="flex flex-col gap-3"><Skeleton className="ml-auto h-20 w-2/3 rounded-2xl" /><Skeleton className="h-28 rounded-2xl" /><Skeleton className="h-14" /></div>
          </CardContent></Card>
          <div className="flex flex-col gap-4">
            <Card size="sm"><CardContent className="flex flex-col gap-6"><div className="flex items-center justify-between"><Skeleton className="h-5 w-24" /><Skeleton className="h-5 w-16" /></div><div className="flex flex-col gap-6"><Skeleton className="h-20 w-full" /><Skeleton className="h-20 w-full" /><Skeleton className="h-36 w-full" /></div></CardContent></Card>
            <Card size="sm"><CardContent className="flex flex-col gap-3"><Skeleton className="h-5 w-24" /><Skeleton className="h-3 w-full" /><Skeleton className="h-3 w-full" /><Skeleton className="h-3 w-2/3" /></CardContent></Card>
          </div>
        </div>
      ) : null}

      {!loading && error ? (
        <div className="flex flex-col gap-3">
          <Alert variant="destructive">
            <TriangleAlert /><AlertTitle>无法加载这场会话</AlertTitle><AlertDescription className="break-words">{error}</AlertDescription>
            <AlertAction><Button type="button" size="sm" variant="outline" onClick={() => setReloadKey((value) => value + 1)}>重试</Button></AlertAction>
          </Alert>
          {errorDiagnostics ? (
            <Collapsible className="group/error flex w-full flex-col gap-3">
              <CollapsibleTrigger asChild><Button type="button" variant="ghost" size="sm" className="self-start">技术详情<ChevronRight aria-hidden data-icon="inline-end" className="text-muted-foreground transition-transform group-data-[state=open]/error:rotate-90" /></Button></CollapsibleTrigger>
              <CollapsibleContent className="border-t pt-3"><DiagnosticsDetails diagnostics={errorDiagnostics} /></CollapsibleContent>
            </Collapsible>
          ) : null}
        </div>
      ) : null}

      {!loading && !error && detail ? <SessionDetailBody detail={detail} executionRef={executionRef} onShowExecution={showExecution} /> : null}
    </div>
  )
}
