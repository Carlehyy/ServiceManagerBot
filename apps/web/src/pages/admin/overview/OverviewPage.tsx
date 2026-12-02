import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowUpRight, ChevronRight, RefreshCw } from 'lucide-react'
import { botApi } from '@/lib/botApi'
import { ADMIN_PERMISSION_LINKS } from '@/lib/router'
import { PageHead, SectionHead } from '@/components/layout'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { fetchSessions, type SessionsListResp } from '@/pages/admin/sessions/sessionsApi'
import { fetchSchedule, type ScheduleResp } from '@/pages/admin/schedule/api'
import {
  BRAND_NAME, FLOW_STAGES, ROLE_CARDS, displayNameOrFallback,
  type RoleCapability,
} from './overview-flow'

type StatusResp = {
  time?: string
  bot?: { displayName?: string; adminAcct?: string; selfSender?: string; hotReloadEnabled?: boolean }
  ports?: Record<string, boolean>
  scheduler?: { ids?: string[] }
}
type FaqResp = { mode?: 'isolated' | 'shared'; review?: Record<string, unknown>[] }
type RolesResp = { lists?: { admins?: string[]; teamMembers?: string[] } }
type ModelsResp = {
  config?: {
    providers?: Array<{ id?: string; name?: string; models?: Array<{ id?: string }> }>
    defaultModel?: { provider: string; model: string } | null
  }
}
type OverviewData = {
  status?: StatusResp
  sessions?: SessionsListResp
  dm?: SessionsListResp
  group?: SessionsListResp
  schedule?: ScheduleResp
  faq?: FaqResp
  roles?: RolesResp
  models?: ModelsResp
}

const CAP_LABELS: Record<RoleCapability['status'], string> = {
  open: '已开放',
  confirmed: '入口待上线',
  pending: '待归类',
}

function settled<T>(result: PromiseSettledResult<T>): T | undefined {
  return result.status === 'fulfilled' ? result.value : undefined
}

function metric(value: number | undefined, loading = false): string {
  if (loading && value == null) return '…'
  return value == null ? '—' : value.toLocaleString('zh-CN')
}

function short(value: string, length = 15): string {
  return value.length > length ? `${value.slice(0, length - 1)}…` : value
}

/** SVG 动画只在可见且用户未要求减少动态效果时运行。 */
function useSvgMotion() {
  const ref = useRef<SVGSVGElement>(null)
  useEffect(() => {
    const svg = ref.current
    if (!svg) return
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')
    let visible = true
    const sync = () => {
      if (visible && !reduced.matches) svg.unpauseAnimations()
      else svg.pauseAnimations()
    }
    const observer = new IntersectionObserver(([entry]) => { visible = !!entry?.isIntersecting; sync() }, { threshold: 0.05 })
    observer.observe(svg)
    reduced.addEventListener('change', sync)
    sync()
    return () => { observer.disconnect(); reduced.removeEventListener('change', sync) }
  }, [])
  return ref
}

function FlowParticle({ path, begin = '0s', color = '#fb6001', dur = '4.2s' }: {
  path: string; begin?: string; color?: string; dur?: string
}) {
  return <circle r="4" fill={color} className="flow-particle" aria-hidden>
    <animateMotion path={path} begin={begin} dur={dur} repeatCount="indefinite" calcMode="spline" keyTimes="0;1" keySplines=".4 0 .2 1" />
  </circle>
}

function MapSource({ dm, group, total, mobile = false }: { dm?: number; group?: number; total?: number; mobile?: boolean }) {
  if (mobile) return <a href="/sessions" className="service-map-link" aria-label="查看会话记录">
    <rect x="20" y="4" width="320" height="76" rx="8" fill="#fff" stroke="#dfe1e4" />
    <text x="38" y="30" fontSize="12" fontWeight="700" fill="#6b6d70">WeLink 消息</text>
    <text x="38" y="61" fontSize="25" fontWeight="700" fill="#30a83c" className="font-numeric">{metric(total)}</text>
    <text x="76" y="61" fontSize="12" fill="#6b6d70">场会话</text>
    <text x="212" y="33" fontSize="12" fill="#034eb1">私聊 {metric(dm)}</text>
    <text x="212" y="61" fontSize="12" fill="#30a83c">群聊 {metric(group)}</text>
  </a>
  return <a href="/sessions" className="service-map-link" aria-label="查看会话记录">
    <rect x="30" y="70" width="236" height="148" rx="8" fill="#fff" stroke="#dfe1e4" />
    <text x="52" y="102" fontSize="13" fontWeight="700" fill="#6b6d70">WeLink 消息</text>
    <text x="52" y="147" fontSize="34" fontWeight="700" fill="#30a83c" className="font-numeric">{metric(total)}</text>
    <text x="116" y="146" fontSize="13" fill="#6b6d70">场会话</text>
    <rect x="50" y="170" width="88" height="28" rx="8" fill="#f3f5f7" />
    <rect x="150" y="170" width="88" height="28" rx="8" fill="#defde4" />
    <text x="65" y="189" fontSize="12" fill="#034eb1">私聊 {metric(dm)}</text>
    <text x="165" y="189" fontSize="12" fill="#30a83c">群聊 {metric(group)}</text>
  </a>
}

function DesktopServiceMap({ data }: { data: OverviewData }) {
  const svgRef = useSvgMotion()
  const displayName = displayNameOrFallback(data.status?.bot?.displayName)
  const tasks = Array.isArray(data.schedule?.system?.tasks) ? data.schedule.system.tasks : []
  const taskCount = data.schedule ? tasks.length : undefined
  const enabledCount = data.schedule ? tasks.filter(t => t.enabled !== false).length : undefined
  const admins = data.roles ? (data.roles.lists?.admins ?? []).length : undefined
  const team = data.roles ? (data.roles.lists?.teamMembers ?? []).length : undefined
  const models = data.models ? (data.models.config?.providers ?? []).reduce((n, p) => n + (p.models ?? []).length, 0) : undefined
  const review = data.faq ? (data.faq.review ?? []).length : undefined
  const paths = {
    source: 'M266 144 C360 144 410 132 484 154',
    roles: 'M266 310 C370 310 418 238 500 207',
    tasks: 'M636 137 C720 103 774 76 850 76',
    knowledge: 'M650 171 C735 171 772 194 850 194',
    models: 'M625 219 C720 263 778 316 850 316',
    reply: 'M560 248 L560 306',
  }
  return <svg ref={svgRef} viewBox="0 0 1120 390" className="block h-auto w-full" role="img" aria-labelledby="desktop-map-title desktop-map-desc">
    <title id="desktop-map-title">服务经理Bot 实时服务图谱</title>
    <desc id="desktop-map-desc">展示 WeLink 会话、旧版角色名单、任务、知识和模型的统计。现行接入范围与角色授权可在权限配置查看。</desc>
    <g fill="none" stroke="#dfe1e4" strokeWidth="1.5" strokeDasharray="4 7" aria-hidden>
      {Object.values(paths).map(path => <path key={path} d={path} />)}
    </g>
    <FlowParticle path={paths.source} />
    <FlowParticle path={paths.knowledge} begin="-2.1s" color="#30a83c" />
    <FlowParticle path={paths.models} begin="-1.2s" color="#034eb1" dur="5s" />
    <FlowParticle path={paths.reply} begin="-2.8s" color="#30a83c" dur="3.4s" />

    <MapSource total={data.sessions?.total} dm={data.dm?.total} group={data.group?.total} />

    <a href={ADMIN_PERMISSION_LINKS.people} className="service-map-link" aria-label="查看权限配置 · 人员与角色">
      <rect x="30" y="264" width="236" height="94" rx="8" fill="#fff" stroke="#dfe1e4" />
      <text x="52" y="294" fontSize="13" fontWeight="700" fill="#6b6d70">权限配置</text>
      <text x="52" y="324" fontSize="15" fontWeight="700" fill="#000000">管理员 {metric(admins)} · 团队 {metric(team)}</text>
      <text x="52" y="345" fontSize="12" fill="#6b6d70">旧版名单统计</text>
    </a>

    <g aria-label={`数字员工 ${displayName}`}>
      <circle cx="560" cy="170" r="96" fill="#30a83c" opacity=".045" />
      <circle cx="560" cy="170" r="76" fill="#defde4" stroke="#30a83c" strokeWidth="1.5" />
      <circle cx="560" cy="170" r="53" fill="#000000" />
      <g transform="translate(560 157)" stroke="#fff" strokeWidth="2" strokeLinecap="round">
        <path d="M0-17V17M-17 0H17M-12-12 12 12M12-12-12 12" />
        <circle r="4" fill="#fff" stroke="none" />
      </g>
      <text x="560" y="270" textAnchor="middle" fontSize="18" fontWeight="700" fill="#000000">{short(displayName)}</text>
      <text x="560" y="291" textAnchor="middle" fontSize="12" fill="#6b6d70">{data.status ? (data.status.bot?.hotReloadEnabled ? '配置热加载已开启' : '配置热加载已关闭') : '运行状态暂无'}</text>
    </g>

    <a href="/schedule" className="service-map-link" aria-label="查看定时任务">
      <rect x="850" y="32" width="238" height="88" rx="8" fill="#fff" stroke="#dfe1e4" />
      <circle cx="875" cy="58" r="5" fill="#fb6001" />
      <text x="890" y="63" fontSize="13" fontWeight="700" fill="#6b6d70">定时任务</text>
      <text x="872" y="96" fontSize="22" fontWeight="700" fill="#30a83c" className="font-numeric">{metric(enabledCount)}<tspan fontSize="12" fontWeight="500" fill="#6b6d70"> / {metric(taskCount)} 启用</tspan></text>
    </a>
    <a href="/knowledge" className="service-map-link" aria-label="查看知识治理">
      <rect x="850" y="150" width="238" height="88" rx="8" fill="#fff" stroke="#dfe1e4" />
      <circle cx="875" cy="176" r="5" fill="#034eb1" />
      <text x="890" y="181" fontSize="13" fontWeight="700" fill="#6b6d70">知识治理</text>
      <text x="872" y="214" fontSize="22" fontWeight="700" fill="#30a83c" className="font-numeric">{metric(review)}<tspan fontSize="12" fontWeight="500" fill="#6b6d70"> 条待检视</tspan></text>
    </a>
    <a href="/models" className="service-map-link" aria-label="查看模型配置">
      <rect x="850" y="272" width="238" height="88" rx="8" fill="#fff" stroke="#dfe1e4" />
      <circle cx="875" cy="298" r="5" fill="#30a83c" />
      <text x="890" y="303" fontSize="13" fontWeight="700" fill="#6b6d70">模型配置</text>
      <text x="872" y="336" fontSize="22" fontWeight="700" fill="#30a83c" className="font-numeric">{metric(models)}<tspan fontSize="12" fontWeight="500" fill="#6b6d70"> 个可用模型</tspan></text>
    </a>

    <g aria-label="原路回复，会话互不串台">
      <rect x="392" y="306" width="336" height="58" rx="8" fill="#f3f5f7" stroke="#dfe1e4" />
      <text x="560" y="331" textAnchor="middle" fontSize="13" fontWeight="700" fill="#034eb1">原路回复</text>
      <text x="560" y="351" textAnchor="middle" fontSize="12" fill="#034eb1">私聊回私聊 · 群聊回原群 · 会话不串台</text>
    </g>
  </svg>
}

function MobileServiceMap({ data }: { data: OverviewData }) {
  const svgRef = useSvgMotion()
  const displayName = displayNameOrFallback(data.status?.bot?.displayName)
  const tasks = Array.isArray(data.schedule?.system?.tasks) ? data.schedule.system.tasks : []
  const enabledCount = data.schedule ? tasks.filter(t => t.enabled !== false).length : undefined
  const models = data.models ? (data.models.config?.providers ?? []).reduce((n, p) => n + (p.models ?? []).length, 0) : undefined
  const review = data.faq ? (data.faq.review ?? []).length : undefined
  const admins = data.roles ? (data.roles.lists?.admins ?? []).length : undefined
  const team = data.roles ? (data.roles.lists?.teamMembers ?? []).length : undefined
  return <svg ref={svgRef} viewBox="0 0 360 410" className="block h-auto w-full" role="img" aria-labelledby="mobile-map-title mobile-map-desc">
    <title id="mobile-map-title">服务经理Bot 实时服务图谱</title>
    <desc id="mobile-map-desc">会话、旧版角色名单、任务、知识和模型的服务流转图。现行接入与角色授权可在权限配置查看。</desc>
    <g fill="none" stroke="#dfe1e4" strokeWidth="1.4" strokeDasharray="4 6">
      <path d="M180 80 L180 88" />
      <path d="M133 185 C105 202 96 210 96 230" />
      <path d="M227 185 C255 202 264 210 264 230" />
      <path d="M180 214 L180 318 M70 318 H290 M70 318 V330 M180 318 V330 M290 318 V330" />
    </g>
    <FlowParticle path="M180 80 L180 88" dur="2.8s" />
    <FlowParticle path="M227 185 C255 202 264 210 264 230" begin="-1.4s" color="#30a83c" dur="3.4s" />
    <MapSource mobile total={data.sessions?.total} dm={data.dm?.total} group={data.group?.total} />
    <g>
      <circle cx="180" cy="140" r="52" fill="#30a83c" opacity=".06" />
      <circle cx="180" cy="140" r="44" fill="#defde4" stroke="#30a83c" />
      <circle cx="180" cy="140" r="30" fill="#000000" />
      <g transform="translate(180 136) scale(.65)" stroke="#fff" strokeWidth="2.4" strokeLinecap="round">
        <path d="M0-17V17M-17 0H17M-12-12 12 12M12-12-12 12" /><circle r="4" fill="#fff" stroke="none" />
      </g>
      <text x="180" y="209" textAnchor="middle" fontSize="15" fontWeight="700" fill="#000000">{short(displayName, 13)}</text>
    </g>
    <a href={ADMIN_PERMISSION_LINKS.people} className="service-map-link" aria-label="查看权限配置 · 人员与角色">
      <rect x="20" y="230" width="154" height="72" rx="8" fill="#fff" stroke="#dfe1e4" />
      <text x="36" y="252" fontSize="12" fontWeight="700" fill="#6b6d70">权限配置</text>
      <text x="36" y="275" fontSize="13" fontWeight="700" fill="#000000">旧版管理员 {metric(admins)}</text>
      <text x="36" y="293" fontSize="12" fill="#6b6d70">旧版团队 {metric(team)}</text>
    </a>
    <a href="/sessions" className="service-map-link">
      <rect x="186" y="230" width="154" height="72" rx="8" fill="#f3f5f7" stroke="#dfe1e4" />
      <text x="202" y="252" fontSize="12" fontWeight="700" fill="#034eb1">原路回复</text>
      <text x="202" y="275" fontSize="12" fill="#034eb1">私聊回私聊</text>
      <text x="202" y="293" fontSize="12" fill="#034eb1">群聊回原群</text>
    </a>
    <a href="/schedule" className="service-map-link">
      <rect x="20" y="330" width="100" height="72" rx="8" fill="#fff" stroke="#dfe1e4" />
      <text x="70" y="352" textAnchor="middle" fontSize="12" fontWeight="700" fill="#6b6d70">定时任务</text>
      <text x="70" y="380" textAnchor="middle" fontSize="20" fontWeight="700" fill="#30a83c" className="font-numeric">{metric(enabledCount)}</text>
      <text x="70" y="394" textAnchor="middle" fontSize="12" fill="#6b6d70">项启用</text>
    </a>
    <a href="/knowledge" className="service-map-link">
      <rect x="130" y="330" width="100" height="72" rx="8" fill="#fff" stroke="#dfe1e4" />
      <text x="180" y="352" textAnchor="middle" fontSize="12" fontWeight="700" fill="#6b6d70">知识治理</text>
      <text x="180" y="380" textAnchor="middle" fontSize="20" fontWeight="700" fill="#30a83c" className="font-numeric">{metric(review)}</text>
      <text x="180" y="394" textAnchor="middle" fontSize="12" fill="#6b6d70">条待检视</text>
    </a>
    <a href="/models" className="service-map-link">
      <rect x="240" y="330" width="100" height="72" rx="8" fill="#fff" stroke="#dfe1e4" />
      <text x="290" y="352" textAnchor="middle" fontSize="12" fontWeight="700" fill="#6b6d70">模型配置</text>
      <text x="290" y="380" textAnchor="middle" fontSize="20" fontWeight="700" fill="#30a83c" className="font-numeric">{metric(models)}</text>
      <text x="290" y="394" textAnchor="middle" fontSize="12" fill="#6b6d70">个模型</text>
    </a>
  </svg>
}

function SessionChart({ data }: { data: OverviewData }) {
  const dm = data.dm?.total
  const group = data.group?.total
  const known = dm != null && group != null
  const sum = known ? (dm ?? 0) + (group ?? 0) : 0
  const dmPct = sum ? ((dm ?? 0) / sum) * 100 : 0
  return <Card className="shadow-none">
    <CardContent>
      <SectionHead title="会话构成" action={<a href="/sessions" className="inline-flex items-center gap-1 text-xs font-medium text-green-strong hover:underline">查看记录<ArrowUpRight className="size-3" /></a>} />
      <div className="mt-4 flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:gap-6 lg:mt-5">
        <div className="relative size-20 shrink-0 sm:size-28">
          <svg viewBox="0 0 112 112" className="size-full -rotate-90" role="img" aria-label={`私聊 ${metric(dm)}，群聊 ${metric(group)}`}>
            <circle cx="56" cy="56" r="43" fill="none" stroke="#f3f5f7" strokeWidth="12" />
            {sum > 0 && <>
              <circle cx="56" cy="56" r="43" fill="none" stroke="#034eb1" strokeWidth="12" pathLength="100" strokeDasharray={`${dmPct} ${100 - dmPct}`} />
              <circle cx="56" cy="56" r="43" fill="none" stroke="#30a83c" strokeWidth="12" pathLength="100" strokeDasharray={`${100 - dmPct} ${dmPct}`} strokeDashoffset={-dmPct} />
            </>}
          </svg>
          <div className="absolute inset-0 flex flex-col items-center justify-center"><span className="font-numeric text-2xl font-bold text-primary">{metric(data.sessions?.total)}</span><span className="text-xs text-muted-foreground">总会话</span></div>
        </div>
        <div className="w-full min-w-0 space-y-2 sm:w-auto sm:flex-1 sm:space-y-3">
          <div className="flex items-center gap-2"><span className="size-2 rounded-full bg-cold" /><span className="text-xs text-muted-foreground">私聊</span><span className="ml-auto font-numeric text-sm font-bold">{metric(dm)}</span></div>
          <div className="flex items-center gap-2"><span className="size-2 rounded-full bg-primary" /><span className="text-xs text-muted-foreground">群聊</span><span className="ml-auto font-numeric text-sm font-bold">{metric(group)}</span></div>
          {!known && <p className="text-xs text-muted-foreground">暂无分布数据</p>}
        </div>
      </div>
    </CardContent>
  </Card>
}

function TaskChart({ data }: { data: OverviewData }) {
  const tasks = Array.isArray(data.schedule?.system?.tasks) ? data.schedule.system.tasks : []
  const loaded = !!data.schedule
  const enabled = tasks.filter(t => t.enabled !== false).length
  const disabled = tasks.length - enabled
  const enabledPct = tasks.length ? (enabled / tasks.length) * 100 : 0
  return <Card className="shadow-none">
    <CardContent>
      <SectionHead title="任务状态" action={<a href="/schedule" className="inline-flex items-center gap-1 text-xs font-medium text-green-strong hover:underline">管理任务<ArrowUpRight className="size-3" /></a>} />
      <div className="mt-4 flex h-24 flex-col justify-center lg:mt-5 lg:h-28">
        <div className="flex items-end justify-between gap-2 sm:gap-4">
          <div><span className="font-numeric text-2xl font-bold text-primary sm:text-3xl">{loaded ? enabled : '—'}</span><span className="ml-2 text-xs text-muted-foreground">项启用</span></div>
          <span className="text-xs text-muted-foreground">共 {loaded ? tasks.length : '—'} 项</span>
        </div>
        <div className="mt-3 flex h-2.5 overflow-hidden rounded-full bg-muted lg:mt-4" role="img" aria-label={`启用 ${enabled}，停用 ${disabled}`}>
          {tasks.length > 0 && <><span className="bg-primary" style={{ width: `${enabledPct}%` }} /><span className="bg-warm/70" style={{ width: `${100 - enabledPct}%` }} /></>}
        </div>
        <div className="mt-3 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground sm:gap-5"><span className="flex items-center gap-1.5"><i className="size-2 rounded-full bg-primary" />启用 {loaded ? enabled : '—'}</span><span className="flex items-center gap-1.5"><i className="size-2 rounded-full bg-warm/70" />停用 {loaded ? disabled : '—'}</span></div>
      </div>
    </CardContent>
  </Card>
}

function FlowDetails() {
  return <details className="group rounded-lg bg-card px-4 py-3 shadow-none">
    <summary className="flex cursor-pointer list-none items-center gap-3 text-sm font-medium">
      <span>链路规则与角色说明</span><Badge variant="secondary">5 个环节</Badge><ChevronRight className="ml-auto size-4 transition-transform group-open:rotate-90" />
    </summary>
    <div className="mt-5 border-t pt-5">
      <ol className="grid gap-6 md:grid-cols-2 xl:grid-cols-5">
        {FLOW_STAGES.map(stage => <li key={stage.id}>
          <div className="mb-2 flex items-center gap-2"><span className="font-numeric text-xs font-bold text-green-strong">0{stage.step}</span><h3 className="text-sm font-bold">{stage.title}</h3></div>
          <p className="text-xs leading-5 text-muted-foreground">{stage.summary}</p>
          <ul className="mt-3 space-y-2">{stage.points.map(point => <li key={point} className="flex gap-2 text-xs leading-5 text-muted-foreground"><span className="mt-2 size-1 shrink-0 rounded-full bg-border" />{point}</li>)}</ul>
          {stage.links?.map(link => <a key={link.path} href={link.path} className="mt-3 inline-flex items-center gap-1 text-xs font-medium text-green-strong hover:underline">{link.label}<ArrowUpRight className="size-3" /></a>)}
        </li>)}
      </ol>
      <div className="mt-7 grid gap-6 border-t pt-6 lg:grid-cols-3">
        <h3 className="text-sm font-bold lg:col-span-3">旧版角色参考</h3>
        {ROLE_CARDS.map(role => <section key={role.key}>
          <div className="flex items-center gap-2"><h3 className="text-sm font-bold">{role.name}</h3><Badge variant="outline">{role.key === 'admin' ? '优先认定' : role.key === 'guest' ? '默认身份' : '名单认定'}</Badge></div>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">{role.rule}</p>
          <ul className="mt-3 space-y-3">{role.capabilities.map(cap => <li key={cap.name}><div className="flex items-start justify-between gap-2"><span className="text-xs font-medium">{cap.name}</span><Badge variant={cap.status === 'open' ? 'default' : cap.status === 'confirmed' ? 'info' : 'warning'}>{CAP_LABELS[cap.status]}</Badge></div><p className="mt-1 text-xs leading-5 text-muted-foreground">{cap.note}</p></li>)}</ul>
        </section>)}
      </div>
    </div>
  </details>
}

function StatusDetails({ data }: { data: OverviewData }) {
  const ports = Object.entries(data.status?.ports ?? {})
  const online = ports.filter(([, ok]) => ok).length
  return <details className="group rounded-lg bg-card px-4 py-3 shadow-none">
    <summary className="flex cursor-pointer list-none items-center gap-3 text-sm font-medium">
      <span>服务身份与端口</span><Badge variant="secondary">{data.status ? `${online} / ${ports.length} 在听` : '暂无'}</Badge><ChevronRight className="ml-auto size-4 transition-transform group-open:rotate-90" />
    </summary>
    <div className="mt-4 grid gap-5 border-t pt-4 text-xs lg:grid-cols-[1fr_1.4fr]">
      <dl className="grid grid-cols-[96px_1fr] gap-y-2"><dt className="text-muted-foreground">显示名</dt><dd>{data.status?.bot?.displayName || BRAND_NAME}</dd><dt className="text-muted-foreground">企业账号</dt><dd className="break-all font-mono">{data.status?.bot?.selfSender || '—'}</dd><dt className="text-muted-foreground">配置热加载</dt><dd>{data.status ? (data.status.bot?.hotReloadEnabled ? '已开启' : '已关闭') : '—'}</dd><dt className="text-muted-foreground">调度记录</dt><dd>{data.status?.scheduler?.ids?.length ?? '—'} 项</dd></dl>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">{ports.map(([port, ok]) => <div key={port} className="flex items-center justify-between rounded-lg bg-muted/45 px-3 py-2"><span className="font-mono">:{port}</span><span className={ok ? 'text-green-strong' : 'text-muted-foreground'}>{ok ? '在听' : '未听'}</span></div>)}</div>
    </div>
  </details>
}

export function OverviewPage() {
  const [data, setData] = useState<OverviewData>({})
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(0)
  const [updatedAt, setUpdatedAt] = useState<number | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    const results = await Promise.allSettled([
      botApi<StatusResp>('GET', '/status'),
      fetchSessions({ page: 1, pageSize: 20, kind: '', person: '' }),
      fetchSessions({ page: 1, pageSize: 1, kind: 'dm', person: '' }),
      fetchSessions({ page: 1, pageSize: 1, kind: 'group', person: '' }),
      fetchSchedule(),
      botApi<FaqResp>('GET', '/faq'),
      botApi<RolesResp>('GET', '/roles'),
      botApi<ModelsResp>('GET', '/models'),
    ] as const)
    setData({
      status: settled(results[0]), sessions: settled(results[1]), dm: settled(results[2]), group: settled(results[3]),
      schedule: settled(results[4]), faq: settled(results[5]), roles: settled(results[6]), models: settled(results[7]),
    })
    setFailed(results.filter(r => r.status === 'rejected').length)
    setUpdatedAt(Date.now())
    setLoading(false)
  }, [])
  useEffect(() => { load() }, [load])

  return <>
    <PageHead title="运行总览" right={<>
      {failed > 0 && <span className="text-xs text-warning">{failed} 项数据暂不可用</span>}
      {updatedAt && <span className="hidden text-xs text-muted-foreground sm:inline">更新于 {new Date(updatedAt).toLocaleTimeString('zh-CN', { hour12: false })}</span>}
      <Button variant="outline" size="sm" onClick={load} disabled={loading}><RefreshCw className={loading ? 'animate-spin' : ''} />{loading ? '刷新中…' : '刷新状态'}</Button>
    </>} />

    <section aria-label="实时服务图谱" className="overview-surface overflow-hidden rounded-lg p-2 shadow-none sm:p-4">
      <div className="hidden md:block"><DesktopServiceMap data={data} /></div>
      <div className="md:hidden"><MobileServiceMap data={data} /></div>
    </section>

    <section aria-label="运行数据分布" className="mt-4 grid grid-cols-2 gap-3 sm:gap-4">
      <SessionChart data={data} /><TaskChart data={data} />
    </section>

    <section aria-label="总览详情" className="mt-4 space-y-3">
      <FlowDetails /><StatusDetails data={data} />
    </section>
  </>
}
