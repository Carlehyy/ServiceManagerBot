import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import { ArrowLeft, ChevronRight, MessagesSquare, TriangleAlert, Wrench } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { PageHead, SectionHead } from '@/components/layout'
import { Separator } from '@/components/ui/separator'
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
  return <div className="rounded-lg border bg-card p-3 text-xs">
    <div className="flex flex-wrap items-center gap-2">
      <span className="font-mono text-muted-foreground">{event.ts || '—'}</span>
      <span className="font-mono font-medium">{event.tool || '—'}</span>
      {event.allowed === false ? <Badge variant="destructive">拒绝</Badge> : null}
      {event.run_id ? <span className="break-all text-muted-foreground">run：{event.run_id}</span> : null}
    </div>
    <div className="mt-2 whitespace-pre-wrap break-words leading-5 text-muted-foreground">
      参数：{typeof event.data === 'string' ? event.data : event.data == null ? '（无参数记录）' : JSON.stringify(event.data)}
    </div>
    {event.detail ? <div className="mt-1 whitespace-pre-wrap break-words leading-5 text-muted-foreground">详情：{event.detail}</div> : null}
  </div>
}

function InfoRow({ label, children }: { label: string; children: ReactNode }) {
  return <>
    <dt className="text-muted-foreground">{label}</dt>
    <dd className="min-w-0 break-all">{children}</dd>
  </>
}

/** 底部折叠项：标题行 + 展开后的白卡内容；展开时占满整行，避免在窄列里读长文本。 */
function MoreItem({ label, count, children }: { label: string; count?: number; children: ReactNode }) {
  const bodyId = useId()
  const [open, setOpen] = useState(false)
  // 与原 details 一致：折叠只隐藏、不卸载子树，折叠区内的展开状态与诊断内容都保留。
  return <div className={cn('min-w-0', open && 'col-span-full')}>
    <Button type="button" variant="ghost" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen((value) => !value)}
      className="h-auto w-full justify-between gap-3 rounded-lg px-2 py-1.5 text-[13px] font-medium whitespace-normal hover:bg-transparent hover:text-primary focus-visible:ring-2 focus-visible:ring-ring/25">
      <span>
        {label}
        {count !== undefined ? <span className="ml-1.5 text-muted-foreground">· {count} 条</span> : null}
      </span>
      <ChevronRight aria-hidden data-icon="inline-end" className={cn('size-4 shrink-0 text-muted-foreground transition-transform', open && 'rotate-90')} />
    </Button>
    <div id={bodyId} hidden={!open} className="mt-3 rounded-xl border border-border/80 bg-card p-4">{children}</div>
  </div>
}

/** 此前的问答（旧消息）：默认折叠，折叠时仍保留消息子树，便于读屏与静态检查。 */
function LegacyMessages({ messages }: { messages: DetailMessage[] }) {
  const bodyId = useId()
  const [open, setOpen] = useState(false)
  return <div className="min-w-0 rounded-xl border border-border/80 p-3">
    <Button type="button" variant="ghost" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen((value) => !value)}
      className="h-auto w-full justify-between gap-3 p-0 text-xs font-normal whitespace-normal text-muted-foreground hover:bg-transparent hover:text-muted-foreground">
      <span>此前的问答 · {messages.length} 条</span>
      <span className="inline-flex items-center gap-1">展开查看<ChevronRight aria-hidden className={cn('size-4 transition-transform', open && 'rotate-90')} /></span>
    </Button>
    <div id={bodyId} hidden={!open} className="mt-3"><MessageList messages={messages} /></div>
  </div>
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

  return <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_420px]">
    {/* 左栏：对话 */}
    <Card className="min-w-0 gap-0"><CardContent className="flex min-w-0 flex-col gap-4">
      <div className="flex items-center justify-between gap-4">
        <div className="flex min-w-0 items-center gap-3">
          <PersonAvatar name={title} className="size-9" />
          <div className="min-w-0">
            <p className="truncate text-base font-bold leading-6">{title}</p>
            <p className="truncate text-xs leading-5 text-muted-foreground" title={roleView.title || metaLine}>{metaLine}</p>
          </div>
        </div>
        {badge ? <Badge variant={badge.variant} className="shrink-0">{badge.label}</Badge> : null}
      </div>

      <Separator />

      <section aria-labelledby="turn-timeline" className="min-w-0">
        <SectionHead
          id="turn-timeline"
          title={hasTurns ? `对话记录（${detail.turns.length} 回合）` : `问答记录（${detail.messages.length} 条消息）`}
          action={latest > 0 ? <span className="text-xs text-muted-foreground">{fmtDayTime(latest)}</span> : undefined}
        />
        <div className="mt-4 flex min-w-0 flex-col gap-4">
          {hasTurns ? <>
            {/* 最新回合在前；失败回合默认展开，执行过程见右栏（窄屏在下方）。 */}
            <TurnTimeline turns={detail.turns} onShowExecution={onShowExecution} />
            {legacyMessages.length > 0 ? <LegacyMessages messages={legacyMessages} /> : null}
          </> : detail.messages.length > 0 ? <MessageList messages={detail.messages} /> : <Empty className="gap-0 rounded-xl border border-dashed px-4 py-12 md:px-4 md:py-12">
            <EmptyHeader className="gap-0">
              <EmptyMedia className="mb-2 text-muted-foreground"><MessagesSquare className="size-6" /></EmptyMedia>
              <EmptyTitle>暂无可显示的消息</EmptyTitle>
              <EmptyDescription className="mt-1 text-xs">可能没有往来记录，或记录已超出保留范围。</EmptyDescription>
            </EmptyHeader>
          </Empty>}
        </div>
      </section>

      {/* 底部折叠区：原始问答、权限审计与技术信息并排，展开后占满整行。 */}
      <div className="rounded-2xl bg-secondary p-4">
        <div className="grid gap-x-10 gap-y-3 sm:grid-cols-3">
          {hasTurns && detail.messages.length > 0 ? <MoreItem label="原始问答记录" count={detail.messages.length}>
            <MessageList messages={detail.messages} />
          </MoreItem> : null}
          {detail.toolEvents.length > 0 ? <MoreItem label="权限审计" count={detail.toolEvents.length}>
            <div className="flex flex-col gap-2">
              {detail.toolEvents.map((event, index) => <ToolEventRow key={`${event.ts}-${index}`} event={event} />)}
            </div>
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
                {/* ACP 没有可展示的会话标识：远端会话 id 不进界面，如实说明而不是显示成「未记录」。 */}
                <InfoRow label="Agent 会话">
                  {isAcpItem(item)
                    ? <span className="text-muted-foreground">{agentSessionLabelOf(item)}</span>
                    : <span className="font-mono">{item.agentSessionId || '未记录'}</span>}
                </InfoRow>
                {item.agentBackend ? <InfoRow label="执行后端">{backendLabel(item.agentBackend)}</InfoRow> : null}
                {item.agentId ? <InfoRow label="ACP Agent"><span className="font-mono">{item.agentId}</span></InfoRow> : null}
                {acpSlotRowsOf(item).map((row) => (
                  <InfoRow key={row.key} label="ACP 会话槽">
                    <span className="font-mono">{row.slot}</span>
                    <span className="block text-muted-foreground">{row.detail}</span>
                  </InfoRow>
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
        <p className="mt-3 truncate font-mono text-xs text-muted-foreground" title={detail.key || undefined}>session_key: {detail.key || '—'}</p>
      </div>
    </CardContent></Card>

    {/* 右栏：执行过程 */}
    <section ref={executionRef} tabIndex={-1} aria-labelledby="session-execution" className="min-w-0 scroll-mt-4 outline-none">
      <Card className="gap-0"><CardContent className="flex flex-col gap-5">
        <SectionHead
          id="session-execution"
          title="执行过程"
          desc={`工具数 ${totals.tools} · 步骤数 ${totals.steps}`}
          action={badge ? <Badge variant={badge.variant}>{badge.short}</Badge> : undefined}
        />
        <div className="flex flex-col gap-4">
          <TraceNotice trace={detail.trace} />
          {executionTurns.length > 0 ? <ExecutionTimeline turns={executionTurns} /> : detail.trace.available ? <Empty className="gap-0 rounded-xl border border-dashed px-4 py-10 md:px-4 md:py-10">
            <EmptyHeader className="gap-0">
              <EmptyMedia variant="icon" className="size-10 rounded-full bg-secondary text-muted-foreground"><Wrench /></EmptyMedia>
              <EmptyTitle className="font-semibold">暂无执行过程</EmptyTitle>
              <EmptyDescription className="mt-1 text-xs leading-5">这场会话的回合没有记录执行步骤。</EmptyDescription>
            </EmptyHeader>
          </Empty> : null}
        </div>
        <div className="rounded-xl bg-secondary p-4">
          <p className="text-[13px] font-semibold">技术信息</p>
          <dl className="mt-3 grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-4 gap-y-2 text-xs">
            <dt className="text-muted-foreground">Pi session_id</dt>
            <dd className="min-w-0 break-all font-medium">{item.sessionId || '未记录'}</dd>
            {item.agentSessionId ? <>
              <dt className="text-muted-foreground">Agent 会话</dt>
              <dd className="min-w-0 break-all font-medium">{item.agentSessionId}</dd>
            </> : null}
            {item.agentBackend ? <>
              <dt className="text-muted-foreground">执行后端</dt>
              <dd className="min-w-0 break-all font-medium">{backendLabel(item.agentBackend)}</dd>
            </> : null}
            {item.agentId ? <>
              <dt className="text-muted-foreground">ACP Agent</dt>
              <dd className="min-w-0 break-all font-medium">{item.agentId}</dd>
            </> : null}
            <dt className="text-muted-foreground">最近活动</dt>
            <dd className="min-w-0 font-medium">{fmtMs(item.lastActiveAt)}</dd>
          </dl>
        </div>
      </CardContent></Card>
    </section>
  </div>
}

/**
 * 会话详情：列表页内的全页视图（不再使用侧边抽屉）。
 * 负责取数、滚动复位、焦点与键盘返回；具体版面见 SessionDetailBody。
 */
export function SessionDetailView({ sessionKey, onBack }: { sessionKey: string; onBack: () => void }) {
  const [detail, setDetail] = useState<SessionDetailResult | null>(null)
  // 进入详情必然先取数：初始即加载态，避免首帧先闪一下空内容。
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [errorDiagnostics, setErrorDiagnostics] = useState<SessionsDiagnostics | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  const rootRef = useRef<HTMLDivElement>(null)
  const backRef = useRef<HTMLButtonElement>(null)
  const executionRef = useRef<HTMLElement>(null)

  // 读取逻辑与原详情弹窗一致：按键取详情，切换或卸载时中止未完成的请求。
  useEffect(() => {
    if (!sessionKey) return
    const controller = new AbortController()
    let active = true
    setDetail(null)
    setError(null)
    setErrorDiagnostics(null)
    setLoading(true)
    fetchSessionDetail(sessionKey, controller.signal)
      .then((result) => {
        if (active) setDetail(result)
      })
      .catch((e: unknown) => {
        if (!active || controller.signal.aborted) return
        setError(e instanceof Error ? e.message : String(e))
        setErrorDiagnostics(e instanceof SessionsApiError ? e.diagnostics : null)
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
      controller.abort()
    }
  }, [reloadKey, sessionKey])

  // 进入详情：把内容区滚到顶部，并把焦点交给「返回」按钮（滚动收在 App 壳层的内容区，window 不滚动）。
  useLayoutEffect(() => {
    const scroller = scrollParentOf(rootRef.current)
    if (scroller) scroller.scrollTop = 0
    else window.scrollTo(0, 0)
    backRef.current?.focus({ preventScroll: true })
  }, [])

  // 沿用弹窗时期的键盘习惯：在详情内按 Esc 返回列表（焦点回到触发行）。
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape' || event.defaultPrevented) return
    event.preventDefault()
    onBack()
  }

  // 窄屏下执行过程排在对话下方：从失败回合跳过去，并把焦点移到执行过程卡片。
  const showExecution = () => {
    const target = executionRef.current
    if (!target) return
    target.scrollIntoView({ block: 'start' })
    target.focus({ preventScroll: true })
  }

  return <div ref={rootRef} onKeyDown={onKeyDown} className="admin-page-enter min-w-0">
    <PageHead
      title="会话详情"
      desc={detail ? sessionDescriptionOf(detail) : '正在读取会话记录'}
      right={<Button ref={backRef} variant="outline" onClick={onBack}>
        <ArrowLeft data-icon="inline-start" />返回会话记录
      </Button>}
    />

    {detail && (detail.degraded || detail.diagnostics?.db?.error) ? <Alert variant="warning" className="mb-4">
      <TriangleAlert />
      <AlertTitle>详情可能不完整</AlertTitle>
      <AlertDescription>部分记录读取失败；可查看的技术信息中保留了具体原因。</AlertDescription>
    </Alert> : null}

    {loading ? <div aria-busy="true" aria-label="正在加载会话详情" className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_420px]">
      <Card className="gap-0"><CardContent className="flex flex-col gap-5">
        <div className="flex items-center gap-3">
          <Skeleton className="size-9 rounded-full" />
          <div className="flex flex-1 flex-col gap-2"><Skeleton className="h-4 w-36" /><Skeleton className="h-3 w-52" /></div>
          <Skeleton className="h-6 w-20 rounded-full" />
        </div>
        <Skeleton className="h-px" />
        <div className="flex flex-col gap-3">
          <Skeleton className="ml-auto h-20 w-2/3 rounded-2xl" />
          <Skeleton className="h-28 rounded-2xl" />
          <Skeleton className="h-14 rounded-xl" />
        </div>
      </CardContent></Card>
      <Card className="gap-0"><CardContent className="flex flex-col gap-6">
        <div className="flex items-center justify-between"><Skeleton className="h-5 w-24" /><Skeleton className="h-6 w-16 rounded-full" /></div>
        <div className="flex flex-col gap-6">
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-20 w-full" />
          <Skeleton className="h-36 w-full" />
        </div>
      </CardContent></Card>
    </div> : null}

    {!loading && error ? <Card className="gap-0"><CardContent className="flex flex-col items-start gap-3">
      <Alert variant="destructive">
        <TriangleAlert />
        <AlertTitle>无法加载这场会话</AlertTitle>
        <AlertDescription className="break-words">{error}</AlertDescription>
      </Alert>
      <Button size="sm" variant="outline" onClick={() => setReloadKey((value) => value + 1)}>重试详情</Button>
      {errorDiagnostics ? <Collapsible className="w-full rounded-lg border bg-card px-4 py-3 text-xs">
        <CollapsibleTrigger asChild>
          <Button type="button" variant="ghost" className="group/error h-auto w-full justify-between p-0 text-xs font-medium hover:bg-transparent">
            技术详情<ChevronRight aria-hidden data-icon="inline-end" className="size-3.5 text-muted-foreground transition-transform group-data-[state=open]/error:rotate-90" />
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent className="mt-4 border-t pt-4"><DiagnosticsDetails diagnostics={errorDiagnostics} /></CollapsibleContent>
      </Collapsible> : null}
    </CardContent></Card> : null}

    {!loading && !error && detail
      ? <SessionDetailBody detail={detail} executionRef={executionRef} onShowExecution={showExecution} />
      : null}
  </div>
}
