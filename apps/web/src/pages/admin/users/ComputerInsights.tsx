import { AssistantLink, RefreshButton } from './WorkspaceOverview'
import { useContext, useRef } from 'react'
import { Alert, AlertAction, AlertTitle, AlertDescription } from '@/components/reui/alert'
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { ChartNoAxesColumn, Monitor, RotateCcw, ScanLine, Bot, MonitorOff } from 'lucide-react'
import { IconTile } from '@/components/reui/icon-tile'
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

export function matchesInventory(row: Computer, query: string, filter: string) {
  if (query && !matchesComputer(row.host, row.node, query, 'all')) return false
  if (filter === 'affected') return row.affected > 0
  if (filter === 'available') return row.available
  if (filter === 'unused') return !row.members.length
  return filter === 'all' || (row.node?.state ?? 'offline') === filter
}

export function computerAttention(inventory: Computer[]) {
  const affected = inventory.filter(item => item.affected > 0)
  return { computers: affected.length, assistants: affected.reduce((count, item) => count + item.affected, 0) }
}

export function computerConnectionAction(node: Computer['node']) {
  if (node?.state === 'revoked') return 'repair'
  return node?.state === 'online' ? 'inspect' : 'diagnose'
}

export function computerPriority(row: Computer) {
  return row.affected ? 0 : row.node?.state === 'online' ? 2 : 1
}

export function ComputerAttention({ inventory, selected, onFilter }: {
  inventory: Computer[]
  selected: boolean
  onFilter: () => void
}) {
  const { computers, assistants } = computerAttention(inventory)
  if (!computers) return null
  return <Alert variant="warning" role="status">
    <MonitorOff aria-hidden />
    <AlertTitle>{assistants} 个助手受影响，涉及 {computers} 台电脑</AlertTitle>
    <AlertAction>
      <Button type="button" size="sm" variant={selected ? 'secondary' : 'outline'} aria-pressed={selected} onClick={onFilter}>
        {selected ? '查看全部' : '查看受影响电脑'}
      </Button>
    </AlertAction>
  </Alert>
}

export function ComputerDetails({ host, node, members, affected, disabled, inspect, repair, operations, diagnose, refresh }: Computer & {
  disabled: boolean
  inspect: () => void
  repair: () => void
  operations?: Operations
  diagnose?: boolean
  refresh?: () => void | Promise<void>
}) {
  const link = useContext(AssistantLink)
  const title = useRef<HTMLHeadingElement>(null)
  const handoff = useRef<(() => void) | null>(null)
  const status = acpNodeStatus(node)
  const week = operations?.weeks?.get(host.id)
  const revoked = node?.state === 'revoked'
  const online = node?.state === 'online'
  return <Sheet>
    <SheetTrigger asChild>
      <Button size="sm" type="button" variant={diagnose ? 'outline' : 'ghost'} disabled={disabled}
        aria-label={diagnose ? `排查 ${host.name} 的连接` : `查看 ${host.name}，${hostUsageText(members.length)}`}>
        {diagnose ? <><MonitorOff data-icon="inline-start" />排查连接</> : members.length ? `${members.length} 个助手` : '设备详情'}
      </Button>
    </SheetTrigger>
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
          <MonitorOff aria-hidden /><AlertTitle>{affected ? affected + ' 个已启用的助手暂时无法运行' : '电脑未连接'}</AlertTitle>
          <AlertDescription>{revoked ? '重新配对后可继续使用原有绑定。' : node?.lastSeenAt
            ? '确认电脑已开机且网络正常。在目标电脑上检查 Daemon，恢复后刷新连接。'
            : '这台电脑还没有上报过连接。请在目标电脑上完成配对，并启动 Daemon。'}</AlertDescription>
          {diagnose && refresh && <AlertAction><RefreshButton label="刷新连接" disabled={disabled} run={refresh} /></AlertAction>}
        </Alert>}
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>最近通信</span><span className="tabular-nums">{formatLastSeenAt(node?.lastSeenAt)}</span>
        </div>
        <Frame spacing="sm">
          <FrameHeader><FrameTitle>关联助手 · {members.length}</FrameTitle></FrameHeader>
          <FramePanel>
            {members.length ? <ul className="flex flex-col divide-y">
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
            </ul> : <p className="text-sm text-muted-foreground">还没有绑定助手</p>}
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
      </div>
      <SheetFooter className="shrink-0 border-t bg-muted/30">
        <div className="flex flex-wrap justify-end gap-2">
          {operations && <SheetClose asChild>
            <Button type="button" variant="outline" onClick={() => { handoff.current = () => operations.analyze(host.id) }}><ChartNoAxesColumn data-icon="inline-start" />分析在线率</Button>
          </SheetClose>}
          {(revoked || online || !node?.lastSeenAt) && <SheetClose asChild>
            <Button type="button" disabled={disabled} onClick={() => { handoff.current = online ? inspect : repair }}>
              {online ? <ScanLine data-icon="inline-start" /> : <RotateCcw data-icon="inline-start" />}
              {online ? '环境检测' : '重新配对'}
            </Button>
          </SheetClose>}
        </div>
      </SheetFooter>
    </SheetContent>
  </Sheet>
}
