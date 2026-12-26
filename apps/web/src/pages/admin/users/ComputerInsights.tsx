import { AssistantLink, RefreshButton } from './WorkspaceOverview'
import { useContext, useRef } from 'react'
import { Alert, AlertTitle, AlertDescription } from '@/components/reui/alert'
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { ChartNoAxesColumn, Monitor, RotateCcw, ScanLine, ArrowUpCircle, Bot, ChevronRight, MonitorOff } from 'lucide-react'
import { Pie, PieChart } from 'recharts'
import { ChartContainer } from '@/components/ui/chart'
import { Card, CardContent } from '@/components/ui/card'
import { IconTile } from '@/components/reui/icon-tile'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { Skeleton } from '@/components/ui/skeleton'
import { metricValue } from './operationsHistory'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
import { TrendChart, type Operations } from './OperationsTrend'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetFooter, SheetClose, SheetTitle, SheetTrigger } from '@/components/ui/sheet'
import {
  acpNodeState, acpNodeStatus, formatLastSeenAt, acpUpgradeSettled, acpUpgradeState, hostUsageText, matchesComputer, profilesUsingHost,
  type AcpUpgradeWait, type AcpWorkspaceView, type OpenBotAssistant,
} from './acpWorkspace'

type Inventory = Pick<AcpWorkspaceView, 'hosts' | 'nodes' | 'profiles' | 'daemon' | 'offlineAgentIds'>

export function computerInventory({ hosts, nodes, profiles, daemon, offlineAgentIds }: Inventory,
  bots: OpenBotAssistant[] = [], wait?: AcpUpgradeWait | null) {
  const disabled = new Set(offlineAgentIds)
  return hosts.map(host => {
    const node = acpNodeState(nodes, host.id)
    const upgradeWait = wait?.hostId === host.id ? wait : null
    const upgrade = acpUpgradeState(daemon, node)
    const busy = upgrade.busy || node?.upgrade?.state === 'applying'
      || !!(upgradeWait && upgradeWait.phase !== 'timeout' && !acpUpgradeSettled(node, upgradeWait))
    const members = [
      ...profilesUsingHost(profiles, host.id).map(p => ({ id: p.id, name: p.name, enabled: !disabled.has(p.id) })),
      ...bots.filter(b => b.hostId === host.id && !b.missing).map(b => ({ id: b.id, name: b.name, enabled: b.enabled && !b.hidden })),
    ]
    return {
      host, node, members, upgradeWait, upgrade, busy,
      affected: node?.state === 'online' ? 0 : members.filter(m => m.enabled).length,
      available: host.os === 'windows' && upgrade.visible && !busy,
    }
  })
}

export type Computer = ReturnType<typeof computerInventory>[number]

const states = {
  online: { label: '在线', color: 'var(--success)' },
  offline: { label: '离线或未连接', color: 'var(--destructive)' },
  revoked: { label: '已撤销', color: 'var(--warning)' },
}
const checks = [
  { key: 'affected', label: '受影响的助手', icon: MonitorOff },
  { key: 'available', label: '可升级 Daemon', icon: ArrowUpCircle },
  { key: 'unused', label: '未关联助手', icon: Bot },
] as const

export function matchesInventory(row: Computer, query: string, filter: string) {
  if (query && !matchesComputer(row.host, row.node, query, 'all')) return false
  if (filter === 'affected') return row.affected > 0
  if (filter === 'available') return row.available
  if (filter === 'unused') return !row.members.length
  return filter === 'all' || (row.node?.state ?? 'offline') === filter
}

export function ComputerInsights({ inventory, selected, onFilter, refresh, disabled }: {
  inventory: Computer[]
  selected: string
  onFilter: (value: string) => void
  refresh: () => void
  disabled: boolean
}) {
  const distribution = Object.entries(states).map(([key, state]) => ({
    ...state, key, count: inventory.filter(item => matchesInventory(item, '', key)).length,
  }))
  const online = distribution[0].count
  return <Card size="sm" aria-label="运行检查">
    <CardContent className="grid min-w-0 items-center gap-3 @min-[50rem]:grid-cols-[minmax(22rem,2fr)_3fr]">
      <div className="flex min-w-0 items-center justify-center gap-3">
        <ChartContainer config={states} aria-hidden className="aspect-square w-14 shrink-0 @min-[24rem]:w-16">
          <PieChart accessibilityLayer={false}>
            <Pie data={distribution.filter(s => s.count).map(s => ({ value: s.count, fill: s.color }))}
              dataKey="value" innerRadius="72%" outerRadius="100%" stroke="var(--card)" strokeWidth={2}
              startAngle={90} endAngle={-270} isAnimationActive={false} />
          </PieChart>
        </ChartContainer>
        <div className="grid min-w-0 items-center gap-1 @min-[50rem]:grid-rows-2">
          <div className="flex items-center justify-center gap-2">
            <span className="font-numeric text-xl font-semibold tabular-nums">{online} / {inventory.length}</span>
            <span className="font-medium">电脑在线</span>
            <RefreshButton label="刷新电脑状态" disabled={disabled} run={refresh} />
          </div>
          <div className="flex flex-wrap items-center justify-center" aria-label="连接概况">
            {distribution.map(({ key, label, color, count }) => <Button key={key} type="button" size="xs"
              variant={selected === key ? 'secondary' : 'ghost'} aria-pressed={selected === key}
              onClick={() => onFilter(key)} disabled={!count && selected !== key}>
              <span className="size-2 rounded-full" style={{ backgroundColor: color }} aria-hidden />
              {label} {count}
            </Button>)}
          </div>
        </div>
      </div>
      <div className="grid grid-cols-3 divide-x border-t pt-3 @min-[50rem]:border-t-0 @min-[50rem]:border-l @min-[50rem]:pt-0">
        {checks.map(({ key, label, icon: Icon }) => {
          const count = key === 'affected' ? inventory.reduce((n, row) => n + row.affected, 0)
            : inventory.filter(item => matchesInventory(item, '', key)).length
          const tone = key === 'affected' ? 'destructive' : key === 'available' ? 'info' : 'warning'
          return <div key={key} className="relative grid min-w-0 grid-rows-2 place-items-center gap-1">
            <div className="flex items-center justify-center gap-1 text-xs text-muted-foreground">
              <Icon className="hidden size-4 @min-[27rem]:block" aria-hidden
                style={{ color: count ? 'var(--' + tone + ')' : 'var(--muted-foreground)' }} />
              <span className="text-center">{label}</span>
            </div>
            <Button type="button" variant={selected === key ? 'secondary' : 'ghost'} size="sm"
              className="after:absolute after:inset-0" aria-pressed={selected === key} aria-label={label + '，' + count + (selected === key ? '，取消筛选' : '，筛选')}
              onClick={() => onFilter(key)} disabled={!count && selected !== key}>
              <span className="font-numeric text-lg font-semibold tabular-nums">{count}</span>
              <span className="text-xs text-muted-foreground">{key === 'affected' ? '个' : '台'}</span>
            </Button>
          </div>
        })}
      </div>
    </CardContent>
  </Card>
}

export function ComputerWeek({ host, operations }: { host: Computer['host']; operations: Operations }) {
  const week = operations.weeks?.get(host.id)
  if (operations.error && !week) return <span className="text-xs text-muted-foreground">未获取</span>
  if (!week) return <Skeleton className="h-8 w-24" />
  if (!week.observed) return <span className="text-xs text-muted-foreground">暂无采样</span>
  const value = metricValue('uptime', week.totals.uptime)
  return <div className="relative flex flex-col items-center gap-1">
    <div className="flex gap-1" aria-hidden>
      {week.series.map(d => <span key={d.date} className="flex h-5 w-2.5 flex-col justify-end overflow-hidden rounded-full bg-muted">
        {d.uptime !== null && <>
          <span style={{ height: (100 - d.uptime) + '%', backgroundColor: 'var(--destructive)' }} />
          <span style={{ height: d.uptime + '%', backgroundColor: 'var(--success)' }} />
        </>}
      </span>)}
    </div>
    <Tooltip>
      <TooltipTrigger asChild>
        <Button type="button" variant="ghost" size="xs" className="after:absolute after:inset-0"
          aria-label={`${host.name} 近七天在线率 ${value}，查看趋势`} onClick={() => operations.analyze(host.id)}>
          {value}<ChevronRight data-icon="inline-end" />
        </Button>
      </TooltipTrigger>
      <TooltipContent>
        <div className="flex flex-col gap-1 tabular-nums">
          <span className="font-medium">近七天在线率</span>
          {week.series.map(d => <div key={d.date} className="flex justify-between gap-4">
            <span>{d.label}</span><span>{d.uptime === null ? '未采样' : metricValue('uptime', d.uptime)}</span>
          </div>)}
        </div>
      </TooltipContent>
    </Tooltip>
  </div>
}

export function ComputerMembers({ host, node, members, affected, disabled, inspect, repair, operations }: Computer & {
  disabled: boolean
  inspect: () => void
  repair: () => void
  operations?: Operations
}) {
  const link = useContext(AssistantLink)
  const title = useRef<HTMLHeadingElement>(null)
  const handoff = useRef<(() => void) | null>(null)
  const status = acpNodeStatus(node)
  const week = operations?.weeks?.get(host.id)
  const revoked = node?.state === 'revoked'
  const online = node?.state === 'online'
  if (!members.length) return <span className="text-muted-foreground">未关联</span>
  return <Sheet>
    <div className="flex flex-col items-center gap-1">
      <SheetTrigger asChild>
        <Button size="sm" type="button" variant="outline" aria-label={host.name + ' 的关联助手，' + hostUsageText(members.length)}>
          <Bot data-icon="inline-start" />{members.length} 个助手
        </Button>
      </SheetTrigger>
      {affected > 0 && <Badge variant="destructive-light">{affected} 个受影响</Badge>}
    </div>
    <SheetContent onOpenAutoFocus={event => { event.preventDefault(); title.current?.focus() }}
      onCloseAutoFocus={() => {
        // 等抽屉解除焦点锁并恢复触发按钮后再打开检测弹窗或定位趋势。
        const next = handoff.current
        handoff.current = null
        if (next) queueMicrotask(next)
      }}
      className="overflow-hidden data-[side=right]:w-full data-[side=right]:sm:max-w-md">
      <SheetHeader className="shrink-0 border-b">
        <div className="flex items-center gap-3 pe-7">
          <IconTile size="sm" variant="frame">{online ? <Monitor /> : <MonitorOff />}</IconTile>
          <div className="flex min-w-0 flex-col gap-1">
            <div className="flex flex-wrap items-center gap-2">
              <SheetTitle ref={title} tabIndex={-1} className="wrap-anywhere outline-none">{host.name}</SheetTitle>
              <Badge variant={online ? 'success-light' : status.variant}>{status.label}</Badge>
            </div>
            <SheetDescription className="wrap-anywhere">{[node?.computerName, node?.os, node?.daemonVersion && 'Daemon ' + node.daemonVersion].filter(Boolean).join(' · ') || '尚未上报设备信息'}</SheetDescription>
          </div>
        </div>
      </SheetHeader>
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain px-4 py-1">
        {!online && <Alert variant={affected ? 'destructive' : 'warning'}>
          <MonitorOff /><AlertTitle>{affected ? affected + ' 个已启用的助手暂时无法运行' : '电脑未连接'}</AlertTitle>
          <AlertDescription>{revoked ? '重新配对后可继续使用原有绑定。' : '请确认电脑已开机、网络正常，并检查 Daemon 是否正在运行。'}</AlertDescription>
        </Alert>}
        <Frame spacing="sm">
          <FrameHeader><FrameTitle>关联助手 · {members.length}</FrameTitle></FrameHeader>
          <FramePanel>
            <ul className="flex flex-col divide-y">
              {[...members].sort((a, b) => Number(b.enabled) - Number(a.enabled)).map(m => <li key={m.id} className="flex items-center gap-3 py-3 first:pt-0 last:pb-0">
                <IconTile variant="elevated" size="sm"><Bot /></IconTile>
                <div className="flex min-w-0 flex-1 flex-col gap-1 wrap-anywhere">
                  <div className="flex min-w-0">{operations && link ? link(m.id, m.name) : <span className="font-medium">{m.name}</span>}</div>
                  <span className="font-mono text-xs text-muted-foreground">{m.id}</span>
                </div>
                <Badge variant={!m.enabled ? 'outline' : affected ? 'destructive-light' : 'success-light'}>
                  {!m.enabled ? '已停用' : affected ? '受影响' : '已启用'}
                </Badge>
              </li>)}
            </ul>
          </FramePanel>
        </Frame>
        {operations && <Frame spacing="sm">
          <FrameHeader>
            <div className="flex items-center justify-between gap-2">
              <FrameTitle>近七天在线率</FrameTitle>
              {!!week?.observed && <span className="font-semibold tabular-nums">{metricValue('uptime', week.totals.uptime)}</span>}
            </div>
          </FrameHeader>
          <FramePanel>
            {operations.error && <div className="flex items-center justify-between gap-2">
              {week ? '刷新失败，显示上次统计' : operations.error}
              <Button type="button" size="sm" variant="outline" disabled={operations.busy} onClick={operations.reload}>重试</Button>
            </div>}
            {!week ? !operations.error && <Skeleton className="h-24" role="status" aria-label="加载在线率" />
              : week.observed ? <TrendChart metric="uptime" series={week.series} />
              : <span className="text-muted-foreground">暂无采样</span>}
          </FramePanel>
        </Frame>}
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>最近联系</span><span className="tabular-nums">{formatLastSeenAt(node?.lastSeenAt)}</span>
        </div>
      </div>
      <SheetFooter className="shrink-0 border-t bg-muted/30">
        <div className="flex flex-wrap justify-end gap-2">
          {operations && <SheetClose asChild>
            <Button type="button" variant="outline" onClick={() => { handoff.current = () => operations.analyze(host.id) }}><ChartNoAxesColumn data-icon="inline-start" />分析在线率</Button>
          </SheetClose>}
          <SheetClose asChild>
            <Button type="button" disabled={disabled} onClick={() => { handoff.current = revoked ? repair : inspect }}>
              {revoked ? <RotateCcw data-icon="inline-start" /> : <ScanLine data-icon="inline-start" />}{revoked ? '重新配对' : '环境检测'}
            </Button>
          </SheetClose>
        </div>
      </SheetFooter>
    </SheetContent>
  </Sheet>
}
