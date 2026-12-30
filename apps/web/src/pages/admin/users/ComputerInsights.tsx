import { DaemonTelemetry, useDaemonTelemetry } from './DaemonTelemetry'
import { AssistantLink, RefreshButton } from './WorkspaceOverview'
import { useContext, useRef, useState } from 'react'
import { Alert, AlertAction, AlertTitle, AlertDescription } from '@/components/reui/alert'
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { ChartNoAxesColumn, Monitor, RotateCcw, ScanLine, MonitorOff } from 'lucide-react'
import { IconTile } from '@/components/reui/icon-tile'
import { Skeleton } from '@/components/ui/skeleton'
import { metricValue } from './operationsHistory'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@/components/ui/hover-card'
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
      available: upgrade.visible && !busy,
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

function ComputerAssistants({ members, online, linked = false }: Pick<Computer, 'members'> & { online: boolean; linked?: boolean }) {
  const link = useContext(AssistantLink)
  if (!members.length) return <p className="text-sm text-muted-foreground">未关联助手</p>
  return <ul className="flex min-w-0 flex-col divide-y">
    {[...members].sort((a, b) => Number(b.enabled) - Number(a.enabled)).map(member => <li key={member.id}
      className="flex min-w-0 items-center justify-between gap-3 py-2 first:pt-0 last:pb-0">
      <div className="min-w-0 wrap-anywhere">
        {linked && link ? link(member.id, member.name) : <span>{member.name}</span>}
      </div>
      <Badge className="shrink-0" variant={!member.enabled ? 'outline' : online ? 'success-light' : 'destructive-light'}>
        {!member.enabled ? '已停用' : online ? '已启用' : '受影响'}
      </Badge>
    </li>)}
  </ul>
}

export function ComputerDetails({ host, node: listed, members, disabled, inspect, repair, operations, diagnose, refresh }: Computer & {
  disabled: boolean
  inspect: () => void
  repair: () => void
  operations?: Operations
  diagnose?: boolean
  refresh?: () => void | Promise<void>
}) {
  const [open, setOpen] = useState(false)
  const [preview, setPreview] = useState(false)
  const title = useRef<HTMLHeadingElement>(null)
  const diagnosticTrigger = useRef<HTMLButtonElement>(null)
  const handoff = useRef<(() => void) | null>(null)
  const revoked = listed?.state === 'revoked'
  const telemetry = useDaemonTelemetry(host.id, open && !revoked)
  const live = telemetry.error ? undefined : telemetry.data
  // The list polls more slowly. Keep the sheet's header, actions and metrics on the same snapshot.
  const node = !listed || !live ? listed : {
    ...listed, state: live.state === 'offline' ? 'offline' as const : 'online' as const,
    transport: live.connection?.transport, lastSeenAt: live.connection?.lastSeenAt ?? listed.lastSeenAt,
    load: live.state === 'unsupported' ? listed.load : undefined,
  }
  const affected = members.filter(member => member.enabled).length
  const status = acpNodeStatus(node)
  const week = operations?.weeks?.get(host.id)
  const online = node?.state === 'online'
  const associationTrigger = <SheetTrigger asChild>
    <Button size="sm" type="button" variant="ghost" data-host-association aria-label={`查看 ${host.name} 的关联助手，${hostUsageText(members.length)}`}>
      {members.length} 个助手
    </Button>
  </SheetTrigger>
  return <Sheet open={open} onOpenChange={next => { setOpen(next); setPreview(false) }}>
    {diagnose ? <SheetTrigger asChild>
      <Button ref={diagnosticTrigger} hidden={online} size="sm" type="button" variant="ghost" aria-label={`排查 ${host.name} 的连接`}>
        <MonitorOff data-icon="inline-start" />排查连接
      </Button>
    </SheetTrigger> : <HoverCard open={preview && !open} onOpenChange={setPreview} openDelay={250} closeDelay={100}>
      <HoverCardTrigger asChild>{associationTrigger}</HoverCardTrigger>
      <HoverCardContent className="flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-3">
        <p className="font-medium">关联助手</p>
        <div className="max-h-52 overflow-y-auto overscroll-contain">
          <ComputerAssistants members={members} online={online} />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-1 border-t pt-2 text-xs text-muted-foreground">
          <span>电脑最近通信</span><span className="tabular-nums">{formatLastSeenAt(node?.lastSeenAt)}</span>
        </div>
      </HoverCardContent>
    </HoverCard>}
    <SheetContent onOpenAutoFocus={event => { event.preventDefault(); title.current?.focus() }}
      onCloseAutoFocus={event => {
        if (diagnose && online) {
          const association = diagnosticTrigger.current?.closest('tr')?.querySelector<HTMLButtonElement>('[data-host-association]')
          if (association) { event.preventDefault(); association.focus({ preventScroll: true }) }
        }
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
            <SheetDescription className="wrap-anywhere">{[node?.computerName, node?.os, node?.daemonVersion && 'Daemon ' + node.daemonVersion,
              online && node?.transport && (node.transport === 'http' ? 'HTTP 长轮询' : 'WebSocket'),
              online && node?.load && `执行中 ${node.load.running}，排队 ${node.load.queued}`].filter(Boolean).join(' · ') || '尚未上报设备信息'}</SheetDescription>
          </div>
        </div>
      </SheetHeader>
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain px-4 py-1">
        {!online && <Alert variant={affected ? 'destructive' : 'warning'}>
          <MonitorOff aria-hidden /><AlertTitle>{affected ? affected + ' 个已启用的助手暂时无法运行' : '电脑未连接'}</AlertTitle>
          <AlertDescription>{revoked ? '重新配对后可继续使用原有绑定。' : node?.lastSeenAt
            ? '确认电脑已开机且网络正常。在目标电脑上检查 Daemon，恢复后刷新连接。'
            : '这台电脑还没有上报过连接。请在目标电脑上完成配对，并启动 Daemon。'}</AlertDescription>
          {!revoked && refresh && <AlertAction><RefreshButton label="刷新连接" disabled={disabled} run={refresh} /></AlertAction>}
        </Alert>}
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>最近通信</span><span className="tabular-nums">{formatLastSeenAt(node?.lastSeenAt)}</span>
        </div>
        {open && !revoked && <DaemonTelemetry {...telemetry} />}
        <Frame spacing="sm">
          <FrameHeader><FrameTitle>关联助手 · {members.length}</FrameTitle></FrameHeader>
          <FramePanel>
            <ComputerAssistants members={members} online={online} linked={!!operations} />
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
