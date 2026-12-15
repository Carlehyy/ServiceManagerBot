import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import {
  ArrowRight, Bot, CircleAlert, Cpu, Link2, RefreshCw, ShieldCheck, TriangleAlert,
} from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/ui/spinner'
import { PageHead, Spike } from '@/components/layout'
import { cn } from '@/lib/utils'
import { dataModeLabel } from '../sessions/sessionsFormat'
import { RecentActionsCard, RecentSessionsCard } from './OverviewActivityCards'
import { overviewErrorText, readOverview } from './overview-api'
import {
  botDisplayName, formatCheckedAt, overviewArchitecture, overviewModuleCards, overviewStatus,
  type OverviewArchitecture, type OverviewArchitectureNode, type OverviewModuleCard, type OverviewTone,
} from './overview-model'
import { initialOverviewState, overviewReducer } from './overview-state'

function OverviewHead({ busy, onRefresh }: { busy: boolean; onRefresh: () => void }) {
  return <PageHead
    title="运行总览"
    desc="实时掌握接入、内核与助手绑定状态"
    right={<Button
      type="button"
      variant="outline"
      className="h-11 w-full px-6 sm:h-10 sm:w-auto"
      onClick={onRefresh}
      disabled={busy}
    >
      {busy ? <Spinner data-icon="inline-start" /> : <RefreshCw data-icon="inline-start" aria-hidden />}
      {busy ? '刷新中…' : '刷新状态'}
    </Button>}
  />
}

/** 横幅骨架：与真实横幅同尺寸同底色，避免首屏加载时布局跳动。 */
function BotBannerSkeleton() {
  return <div role="status" aria-label="正在检查运行状态" className="rounded-2xl bg-linear-to-r from-banner-from to-banner-to p-5 sm:p-7">
    <div aria-hidden className="flex items-center gap-4 sm:gap-6">
      <Skeleton className="size-16 shrink-0 rounded-[18px] bg-banner-foreground/85" />
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        <Skeleton className="h-7 w-52 bg-banner-foreground/75 sm:h-8 sm:w-64" />
        <Skeleton className="h-4 w-64 bg-banner-foreground/45" />
        <div className="flex gap-2">
          <Skeleton className="h-[26px] w-28 rounded-full bg-banner-foreground/20" />
          <Skeleton className="h-[26px] w-28 rounded-full bg-banner-foreground/20" />
        </div>
        <Skeleton className="h-4 w-40 bg-banner-foreground/45" />
      </div>
      <Skeleton className="hidden h-10 w-52 shrink-0 rounded-[10px] bg-banner-foreground/20 md:block" />
    </div>
  </div>
}

function toneColor(tone: OverviewTone): string {
  if (tone === 'ok') return 'var(--primary)'
  if (tone === 'warning') return 'var(--warning)'
  if (tone === 'error') return 'var(--destructive)'
  return 'var(--muted-foreground)'
}

function ArchitectureNode({ node, x, y, width, height, compact = false }: {
  node: OverviewArchitectureNode
  x: number
  y: number
  width: number
  height: number
  compact?: boolean
}) {
  return <g transform={`translate(${x} ${y})`}>
    <title>{`${node.title}：${node.detail ?? node.subtitle}`}</title>
    <rect width={width} height={height} rx="7" fill="var(--card)" stroke="var(--border)" />
    <circle cx="8" cy={compact ? height / 2 : 15} r="3.5" fill={toneColor(node.tone)} />
    <text x="16" y={compact ? height / 2 + 4 : 16} fontSize="12" fontWeight="700" fill="var(--foreground)">
      {compact ? node.compactTitle ?? node.title : node.title}
    </text>
    {!compact && <text x="8" y={height - 9} fontSize="12" fill="var(--muted-foreground)">{node.subtitle}</text>}
  </g>
}

function ArrowDefs({ id }: { id: string }) {
  return <defs>
    <marker id={id} markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto">
      <path d="M0 0L6 3L0 6Z" fill="var(--muted-foreground)" />
    </marker>
  </defs>
}

/**
 * 架构图（桌面 / 移动两版）：WeLink → 接入与权限编排 → 角色绑定 ACP 内核 → 原路回复；
 * 助手登记表作为内核的依赖，会话与执行记录侧向写入。FAQ、模型与定时任务节点已退役。
 */
function ArchitectureDiagram({ architecture, idSuffix = 'responsive' }: { architecture: OverviewArchitecture; idSuffix?: string }) {
  const byId = Object.fromEntries(architecture.nodes.map((node) => [node.id, node])) as Record<OverviewArchitectureNode['id'], OverviewArchitectureNode>
  const desktopArrowId = `overview-architecture-desktop-${idSuffix}`
  const mobileArrowId = `overview-architecture-mobile-${idSuffix}`
  return <>
    <svg viewBox="0 0 540 206" className="mx-auto mt-2 hidden h-auto w-full max-w-[700px] xl:block" role="img" aria-label={architecture.ariaLabel}>
      <ArrowDefs id={desktopArrowId} />
      <rect x="108" y="22" width="420" height="140" rx="10" fill="var(--muted)" opacity="0.24" stroke="var(--border)" />
      <text x="120" y="37" fontSize="12" fontWeight="700" fill="var(--muted-foreground)">Bot 主进程</text>
      <g fill="none" stroke="var(--muted-foreground)" strokeWidth="1.15" markerEnd={`url(#${desktopArrowId})`}>
        <path d="M96 88L120 68" /><path d="M232 68H264" /><path d="M376 68L416 88" />
        <path d="M320 94V112" />
      </g>
      <g fill="none" stroke="var(--muted-foreground)" strokeWidth="1.15" strokeDasharray="4 3" markerEnd={`url(#${desktopArrowId})`} opacity="0.75">
        <path d="M176 94V112" />
      </g>
      <ArchitectureNode node={byId.gateway} x={0} y={62} width={96} height={52} />
      <ArchitectureNode node={byId.core} x={120} y={42} width={112} height={52} />
      <ArchitectureNode node={byId.agent} x={264} y={42} width={112} height={52} />
      <ArchitectureNode node={byId.delivery} x={416} y={62} width={100} height={52} />
      <ArchitectureNode node={byId.assistants} x={264} y={112} width={112} height={40} />
      <ArchitectureNode node={byId.records} x={120} y={112} width={112} height={40} />
      <text x="120" y="196" fontSize="12" fill="var(--muted-foreground)">权限未通过：静默 / 固定提示</text>
    </svg>
    <svg viewBox="0 0 340 182" className="mx-auto mt-0 block h-auto w-full max-w-[340px] xl:hidden" role="img" aria-label={architecture.ariaLabel}>
      <ArrowDefs id={mobileArrowId} />
      <rect x="76" y="40" width="264" height="136" rx="10" fill="var(--muted)" opacity="0.24" stroke="var(--border)" />
      <text x="76" y="34" fontSize="12" fontWeight="700" fill="var(--muted-foreground)">Bot 主进程</text>
      <g fill="none" stroke="var(--muted-foreground)" strokeWidth="1.15" markerEnd={`url(#${mobileArrowId})`}>
        <path d="M72 118L84 70" /><path d="M168 70H176" /><path d="M252 70H258" />
        <path d="M214 92V144" />
      </g>
      <g fill="none" stroke="var(--muted-foreground)" strokeWidth="1.15" strokeDasharray="4 3" markerEnd={`url(#${mobileArrowId})`} opacity="0.75">
        <path d="M122 92V144" />
      </g>
      <ArchitectureNode node={byId.gateway} x={0} y={96} width={72} height={44} compact />
      <ArchitectureNode node={byId.core} x={84} y={48} width={84} height={44} compact />
      <ArchitectureNode node={byId.agent} x={176} y={48} width={76} height={44} compact />
      <ArchitectureNode node={byId.delivery} x={258} y={48} width={78} height={44} compact />
      <ArchitectureNode node={byId.records} x={84} y={144} width={76} height={30} compact />
      <ArchitectureNode node={byId.assistants} x={168} y={144} width={76} height={30} compact />
      <text x="76" y="181" fontSize="12" fill="var(--muted-foreground)">权限未通过：静默 / 固定提示</text>
    </svg>
  </>
}

/**
 * 红色 Bot 横幅：品牌图标、身份说明、两个状态胶囊（服务状态 / 数据模式，均取自真实检查结果）、
 * 检查时间，以及展开 / 收起现有架构图的入口。刷新失败时保留上次结果并明确提示。
 */
function BotBanner({ name, mode, status, checkedAt, stale, error, busy, architectureOpen, onToggleArchitecture }: {
  name: string
  mode: string
  status: ReturnType<typeof overviewStatus>
  checkedAt: string
  stale: boolean
  error?: string
  busy: boolean
  architectureOpen: boolean
  onToggleArchitecture: () => void
}) {
  // 正常时胶囊只显示文案；异常或未知时补一个提示图标，便于在横幅上快速定位。
  const StatusIcon = status.tone === 'error' ? CircleAlert : status.tone === 'ok' ? null : TriangleAlert
  return <section
    aria-label="数字员工介绍"
    aria-busy={busy}
    className="relative isolate overflow-hidden rounded-2xl bg-linear-to-r from-banner-from to-banner-to text-banner-foreground"
  >
    {/* 装饰圆：只做视觉层次，对辅助技术隐藏。 */}
    <div aria-hidden className="pointer-events-none absolute inset-0 -z-10">
      <div className="absolute -top-44 right-40 size-80 rounded-full bg-banner-foreground/5" />
      <div className="absolute -right-24 top-10 size-72 rounded-full bg-banner-foreground/5" />
    </div>
    <div className="flex flex-col gap-5 p-5 sm:p-7 md:flex-row md:items-center md:justify-between">
      <div className="flex min-w-0 items-center gap-4 sm:gap-6">
        <span className="flex shrink-0" title={name}>
          <span className="sr-only">{name}</span>
          <Spike size={64} onBrand />
        </span>
        <div className="min-w-0">
          <h2 className="text-xl font-bold leading-7 text-banner-foreground sm:text-2xl sm:leading-8">服务经理团队数字员工</h2>
          <p className="mt-1 text-[13px] leading-5 text-banner-foreground/85">连接 WeLink 与本机 ACP 助手，让服务持续在线</p>
          <div className="mt-3.5 flex flex-wrap items-center gap-2">
            <span
              title={status.detail}
              className="inline-flex h-[26px] max-w-full items-center gap-1 rounded-full bg-banner-chip px-3 text-xs font-medium text-banner-foreground"
            >
              {StatusIcon && <StatusIcon className="size-3.5 shrink-0" aria-hidden />}{status.label}
            </span>
            <span className="inline-flex h-[26px] max-w-full items-center rounded-full bg-banner-chip px-3 text-xs font-medium text-banner-foreground">{mode}</span>
          </div>
          <p className="mt-3 flex min-h-5 flex-wrap items-center gap-x-2 gap-y-1 text-xs leading-5 text-banner-foreground/80">
            <span>检查于 {checkedAt}</span>
            {stale && <span
              title={error}
              className="inline-flex items-center gap-1 rounded-full bg-card px-2 py-0.5 font-medium text-destructive"
            >
              <TriangleAlert className="size-3 shrink-0" aria-hidden />刷新失败，保留上次结果
            </span>}
          </p>
        </div>
      </div>
      <Button
        type="button"
        aria-expanded={architectureOpen}
        aria-controls="overview-architecture"
        onClick={onToggleArchitecture}
        className="w-full bg-surface-dark px-6 text-surface-dark-foreground hover:bg-surface-dark-chip-hover focus-visible:border-banner-foreground/70 focus-visible:ring-banner-foreground/40 md:w-auto"
      >
        {architectureOpen ? '收起 Bot 架构与数据流' : '查看 Bot 架构与数据流'}
      </Button>
    </div>
  </section>
}

/** 现有架构图的容器：由横幅按钮展开 / 收起；收起时保留在 DOM 中，保证 aria-controls 指向有效。 */
function ArchitecturePanel({ architecture, open }: { architecture: OverviewArchitecture; open: boolean }) {
  return <Card
    id="overview-architecture"
    role="region"
    aria-label="Bot 架构与数据流"
    className={cn('gap-3 p-3 sm:p-5', !open && 'hidden')}
  >
    <CardHeader className="flex flex-wrap items-center justify-between gap-3 px-0 sm:flex-row">
      <CardTitle asChild className="text-[15px] leading-6"><h2>Bot 架构与数据流</h2></CardTitle>
      <CardDescription className="text-xs">实线：消息与依赖 · 虚线：记录</CardDescription>
    </CardHeader>
    <CardContent className="px-0">
      <ArchitectureDiagram architecture={architecture} />
    </CardContent>
  </Card>
}

/** 模块卡配色：图标块浅底、文字链接与悬停描边同色，取自设计规范的功能色。 */
const CARD_ACCENTS: Record<OverviewModuleCard['id'], { tile: string; icon: string; link: string; hover: string }> = {
  access: { tile: 'bg-success/10', icon: 'text-success', link: 'text-success', hover: 'hover:border-success/50' },
  policy: { tile: 'bg-cold/10', icon: 'text-cold', link: 'text-cold', hover: 'hover:border-cold/50' },
  agent: { tile: 'bg-warning-surface', icon: 'text-warm', link: 'text-warm', hover: 'hover:border-warm/70' },
  assistants: { tile: 'bg-accent', icon: 'text-primary', link: 'text-primary', hover: 'hover:border-primary/50' },
}

const CARD_ICONS = { access: Link2, policy: ShieldCheck, agent: Cpu, assistants: Bot }

function ModuleCard({ card }: { card: OverviewModuleCard }) {
  const Icon = CARD_ICONS[card.id]
  const accent = CARD_ACCENTS[card.id]
  return <a
    href={card.href}
    aria-label={`${card.title}：${card.value}，${card.detail}${card.note ? `，${card.note}` : ''}，${card.actionLabel}`}
    className={cn(
      'group flex min-h-[190px] min-w-0 flex-col rounded-2xl border border-border/80 bg-card p-5 text-current shadow-card transition-[border-color,box-shadow] hover:shadow-lift focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2',
      accent.hover,
    )}
  >
    <div className="flex items-center gap-3">
      <span className={cn('flex size-10 shrink-0 items-center justify-center rounded-xl', accent.tile)}>
        <Icon className={cn('size-[18px]', accent.icon)} aria-hidden />
      </span>
      <h2 className="truncate text-[15px] font-bold leading-6">{card.title}</h2>
    </div>
    <p
      className={cn('mt-5 truncate text-lg leading-6', card.empty ? 'font-medium text-muted-foreground' : 'font-bold')}
      title={card.value}
    >
      {card.value}
    </p>
    <p className="mt-2.5 truncate text-[13px] leading-5 text-muted-foreground" title={card.detail}>{card.detail}</p>
    {card.note && <p className="mt-1 text-xs leading-4 text-destructive">{card.note}</p>}
    <span className={cn('mt-auto inline-flex items-center gap-1 pt-4 text-[13px] font-medium', accent.link)}>
      {card.actionLabel}<ArrowRight className="size-3.5 transition-transform group-hover:translate-x-0.5" aria-hidden />
    </span>
  </a>
}

/** 模块卡骨架：与真实卡片同尺寸，只用于首屏加载。 */
function ModuleCardSkeleton() {
  return <div aria-hidden className="flex min-h-[190px] min-w-0 flex-col rounded-2xl border border-border/80 bg-card p-5">
    <div className="flex items-center gap-3">
      <Skeleton className="size-10 rounded-xl" />
      <Skeleton className="h-5 w-24" />
    </div>
    <Skeleton className="mt-5 h-6 w-32" />
    <Skeleton className="mt-2.5 h-4 w-40" />
    <Skeleton className="mt-auto h-4 w-24" />
  </div>
}

export function OverviewPage() {
  const [state, dispatch] = useReducer(overviewReducer, initialOverviewState)
  const seq = useRef(0)
  const [architectureOpen, setArchitectureOpen] = useState(false)
  // 「刷新状态」同时刷新两张活动卡片；首次加载由卡片自己完成，这里不重复触发。
  const [activityRefresh, setActivityRefresh] = useState(0)

  const load = useCallback(async () => {
    const current = ++seq.current
    dispatch({ type: 'start', seq: current })
    try {
      const response = await readOverview()
      dispatch({ type: 'success', seq: current, response, updatedAt: Date.now() })
    } catch (error) {
      dispatch({ type: 'failure', seq: current, error: overviewErrorText(error) })
    }
  }, [])

  useEffect(() => {
    void load()
    return () => { seq.current += 1 }
  }, [load])

  const refresh = () => {
    void load()
    setActivityRefresh((value) => value + 1)
  }

  const response = state.response
  const cards = useMemo(() => overviewModuleCards(response), [response])
  const architecture = useMemo(() => response ? overviewArchitecture(response) : null, [response])
  const busy = state.phase === 'loading' || state.phase === 'refreshing'
  // 首屏尚未拿到检查结果：横幅与模块卡显示骨架；检查失败后模块卡改为空态。
  const loading = !response && state.phase !== 'error'

  return <div className="flex min-w-0 flex-col gap-4 sm:gap-6">
    <OverviewHead busy={busy} onRefresh={refresh} />
    {state.phase === 'error' && <Alert variant="destructive">
      <TriangleAlert />
      <AlertTitle>无法完成运行检查</AlertTitle>
      <AlertDescription>
        <span className="block">{state.error || '检查请求失败，请稍后重试。'}</span>
        <Button type="button" variant="outline" className="mt-3 h-10 px-4" onClick={() => void load()}>重试</Button>
      </AlertDescription>
    </Alert>}
    {response
      ? <BotBanner
        name={botDisplayName(response)}
        mode={dataModeLabel(response.meta.dataMode)}
        status={overviewStatus(response)}
        checkedAt={formatCheckedAt(response.meta.generatedAt)}
        stale={state.phase === 'stale'}
        error={state.error}
        busy={busy}
        architectureOpen={architectureOpen}
        onToggleArchitecture={() => setArchitectureOpen((value) => !value)}
      />
      : loading ? <BotBannerSkeleton /> : null}
    {architecture && <ArchitecturePanel architecture={architecture} open={architectureOpen} />}
    {loading
      ? <div role="status" aria-label="正在加载模块状态" className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <ModuleCardSkeleton />
        <ModuleCardSkeleton />
        <ModuleCardSkeleton />
        <ModuleCardSkeleton />
      </div>
      : <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {cards.map((card) => <ModuleCard key={card.id} card={card} />)}
      </div>}
    {/* 两张活动卡片各自加载与容错：一张失败不影响另一张，也不影响上方内容。 */}
    <div className="grid gap-4 xl:grid-cols-[minmax(0,1.9fr)_minmax(0,1fr)]">
      <RecentSessionsCard refreshToken={activityRefresh} />
      <RecentActionsCard refreshToken={activityRefresh} />
    </div>
  </div>
}
