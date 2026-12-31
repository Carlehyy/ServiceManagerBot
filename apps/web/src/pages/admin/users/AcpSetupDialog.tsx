import { useDraftExit } from './DraftExit'
import { AvatarField, saveAvatar, type AvatarDraft } from '../digital-employee/EmployeeAvatar'
import { supportsLocalConfig } from '../../../../../smbot/src/agent/acp/presets'
import { OpenBotContext, OpenBotHost } from './OpenBotControls'
import { useTable, type ColumnDef } from '@tanstack/react-table'
import { DataGrid, dataGridFeatures, type DataGridFeatures } from '@/components/reui/data-grid/data-grid'
import { DataGridScrollArea } from '@/components/reui/data-grid/data-grid-scroll-area'
import { DataGridTable } from '@/components/reui/data-grid/data-grid-table'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { useContext, useEffect, useId, useRef, useState, type Ref } from 'react'
import { createPortal } from 'react-dom'
import {
  Bot, ArrowUpCircle, CircleCheck, CircleDashed, Download, Ellipsis, Monitor, MonitorOff, Pencil, ScanLine, Plus, RefreshCw, RotateCcw, Search, Server, ShieldOff, Star, StarOff, Trash2,
} from 'lucide-react'
import { toast } from 'sonner'
import { ApiError } from '@/lib/api'
import { cn } from '@/lib/utils'
import { CodeWindow, EmptyState } from '@/components/layout'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { HostFocus, RowActionTooltip, useResultList, WorkspaceActionButton } from './WorkspaceOverview'
import { IconTile } from '@/components/reui/icon-tile'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameDescription, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Spinner } from '@/components/spinner'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogMedia, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { AlertDialogContent } from '@/components/dialog-content'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Skeleton } from '@/components/ui/skeleton'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { OperationsTrend, useOperations, type Operations } from './OperationsTrend'
import { ComputerAttention, ComputerDetails, computerInventory, computerPriority, matchesInventory, type Computer } from './ComputerInsights'
import { AcpPairingDialog } from './AcpPairingDialog'
import { ComputerPolicy, useComputerHosts } from '@/components/computer-actions'
import { AcpHostEditDialog } from './AcpHostEditDialog'
import { requestId } from '@/lib/request-id'
import { AcpCwdInput } from './AcpCwdInput'
import { AcpAgentConfigDialog } from './AcpAgentConfigDialog'
import {
  ACP_AGENT_PRESETS, agentNames, ACP_DESCRIPTION_MAX, ACP_NAME_MAX, acpNodeOnline, acpNodeState, acpNodeStatus, acpUpgradeNotice,
  acpUpgradeSettled, assistantHostId, daemonErrorText, fixedAgentEnvironments,
  hostCwdError, hostEnvironments, newAssistantForm, runtimeDescription, profileFormError, profilesUsingHost, revokeAcpHost,
  sanitizeProfile, selectedAssistantEnvironment, setAcpDefaultHost, suggestedAssistantDirectory, upgradeAcpHost, UPGRADE_POLL_INTERVAL_MS, UPGRADE_POLL_TIMEOUT_MS,
  type AcpDaemonInfo, type AcpEnvironment, type AcpHost, type AcpHostInput, type AcpInspection, type AcpNodeState,
  type AcpProfile, type AcpProfileInput, type AcpUpgradeNotice, type AcpUpgradeWait, type AcpWorkspaceView,
} from './acpWorkspace'

/** 升级结果按语义令牌着色；success / warning 用浅色 foreground + 深色裸色的成对写法。 */
const UPGRADE_NOTICE_CLASS: Record<AcpUpgradeNotice['tone'], string> = {
  progress: 'text-muted-foreground',
  success: 'text-success-foreground dark:text-success',
  failed: 'text-destructive',
  warning: 'text-warning-foreground dark:text-warning',
}

interface SetupProps {
  inline?: boolean
  active?: boolean
  toolbarHost?: HTMLElement | null
  initialMode: 'hosts' | 'create'
  workspace: AcpWorkspaceView
  locked: boolean
  saving: boolean
  save: (hosts: AcpHostInput[], profiles: AcpProfileInput[]) => Promise<'success' | 'error' | 'conflict'>
  reload: () => Promise<void>
  onCreated?: () => void
  onClose: () => void
}

/** 主机下拉只列 Daemon 电脑；每一项带在线 / 离线小标记，选中后仍是同一个绑定关系。 */
export function AssistantHostSelect({ hosts, nodes, hostId, onSelect, disabled }: {
  hosts: AcpHost[]
  nodes: Record<string, AcpNodeState>
  hostId: string | null
  onSelect: (value: string) => void
  disabled: boolean
}) {
  return <Select value={hostId ?? ''} disabled={disabled} onValueChange={onSelect}>
    <SelectTrigger className="min-w-0 w-full" aria-label="选择电脑"><SelectValue placeholder="请选择电脑" /></SelectTrigger>
    <SelectContent position="popper" className="max-w-(--radix-select-trigger-width)"><SelectGroup>
      {hosts.map(host => {
        const status = acpNodeStatus(acpNodeState(nodes, host.id))
        return <SelectItem value={host.id} key={host.id}>
          <span className="flex min-w-0 items-center gap-2">
            <span className="truncate">{host.name}</span>
            <Badge variant={status.variant}>{status.label}</Badge>
          </span>
        </SelectItem>
      })}
    </SelectGroup></SelectContent>
  </Select>
}

function NoSupportedAgents() {
  return <EmptyState icon={<CircleDashed />} title="未发现受支持的 Agent" desc={`请从 ${agentNames} 中任选一个安装，然后重新检测。`} />
}

export function EnvironmentChoices({ entries, selected, onSelect, disabled, unverified }: {
  entries: AcpEnvironment[]
  selected: string
  onSelect: (id: string) => void
  disabled?: boolean
  unverified?: boolean
}) {
  const id = useId()
  const available = entries.some(entry => entry.installed)
  if (!entries.length) return <NoSupportedAgents />
  return <div className="flex min-w-0 flex-col gap-3">
    {!available && <Alert variant="warning"><AlertTitle>当前电脑没有可用 Agent</AlertTitle><AlertDescription>在「我的电脑」查看安装说明，安装后重新检测。</AlertDescription></Alert>}
    <RadioGroup value={selected} onValueChange={onSelect} disabled={disabled} aria-label="Agent" className="gap-0 divide-y">
      {entries.map(entry => {
        const optionId = `${id}-${entry.id}`
        const detail = !entry.installed && entry.missing
        const disconnected = entry.installed && entry.runtime?.connected === false
        return <div key={entry.id} className="flex min-w-0 flex-col gap-1 py-2">
          <FieldLabel htmlFor={optionId} className="w-full min-w-0 items-center gap-2">
            <RadioGroupItem id={optionId} value={entry.id} disabled={!entry.installed} aria-describedby={detail ? `${optionId}-description` : undefined} />
            <span className={cn('min-w-0 flex-1', !entry.installed && 'text-muted-foreground')}>{entry.name}</span>
            <Badge variant={unverified || !entry.installed ? 'outline' : disconnected ? 'warning-light' : 'success-light'}>
              {unverified ? '待确认' : disconnected ? '桌面未连接' : entry.installed ? '连接正常' : '未检测到'}
            </Badge>
          </FieldLabel>
          {detail && <p id={`${optionId}-description`} className="break-words text-xs text-muted-foreground">{detail}</p>}
        </div>
      })}
    </RadioGroup>
  </div>
}

export function EnvironmentList({ entries, locked, installing, onUse, onViewConfig, onInstall }: {
  entries: AcpEnvironment[]
  locked: boolean
  installing: string
  onUse: (id: string) => void
  onViewConfig: (entry: AcpEnvironment) => void
  onInstall: (entry: AcpEnvironment) => void
}) {
  if (!entries.length) return <NoSupportedAgents />
  const sorted = [...entries].sort((a, b) => Number(b.installed) - Number(a.installed))
  return <ul className="flex min-w-0 flex-col divide-y">
    {sorted.map(item => <li key={item.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 py-3 first:pt-0 last:pb-0 sm:grid-cols-[minmax(0,1fr)_7rem_11rem]">
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex min-w-0 flex-col gap-0.5"><p className="font-medium">{item.name}</p><p className="text-xs text-muted-foreground wrap-anywhere">{runtimeDescription(item)}</p></div>
        {!item.installed && item.missing && <p className="text-xs leading-5 text-muted-foreground wrap-anywhere">{item.missing}</p>}
      </div>
      <Badge className="row-start-2 sm:row-start-auto" variant={item.installed ? 'success-light' : 'warning-light'}>
        {item.installed ? <><CircleCheck aria-hidden />已检测到</> : <><CircleDashed aria-hidden />未检测到</>}
      </Badge>
      {/* 窄屏时右侧操作纵向排列，左侧保留命令和状态。 */}
      <div className="col-start-2 row-span-2 row-start-1 flex flex-col items-end justify-end gap-1 sm:col-start-auto sm:row-span-1 sm:row-start-auto sm:flex-row sm:items-center">
        {item.installed ? <>
          <Button type="button" size="sm" variant="outline" disabled={locked} onClick={() => onUse(item.id)} aria-label={`用 ${item.name} 添加助手`}>添加助手</Button>
          {supportsLocalConfig(item.id) && <Button type="button" size="sm" variant="ghost" disabled={locked} onClick={() => onViewConfig(item)} aria-label={`查看 ${item.name} 的配置`}>查看配置</Button>}
        </> : <Button type="button" size="sm" variant="ghost" disabled={locked} onClick={() => onInstall(item)} aria-label={`${item.installPackages.length ? '安装' : '查看安装说明'} ${item.name}`}>
            {item.installPackages.length ? <>
              {installing === item.id ? <Spinner data-icon="inline-start" /> : <Download data-icon="inline-start" />}
              {installing === item.id ? '安装中…' : '安装'}
            </> : '安装说明'}
          </Button>}
      </div>
    </li>)}
  </ul>
}

function EnvironmentLoading() {
  return <div role="status" className="flex flex-col gap-3" aria-live="polite">
    <span className="sr-only">正在检测运行环境…</span>
    {ACP_AGENT_PRESETS.map(item => <Skeleton key={item.id} className="h-14 w-full" />)}
  </div>
}

export type AcpHostPendingAction = 'default' | 'autoUpgrade' | 'upgrade' | 'revoke'

/** 「我的电脑」里的一行：名称、连接、自动升级、关联助手和管理动作。 */
function hostCells({ onPolicy, item, operations, daemon, compact, disabled, pending, refresh, onInspect, onEdit, onSetDefault, onAutoUpgrade, onUpgrade, onRepair, onRevoke, onDelete }: {
  item: Computer
  operations?: Operations
  daemon: AcpDaemonInfo
  compact: boolean
  disabled: boolean
  /** 正在执行的默认 / 升级 / 撤销动作；同一台电脑上的其他动作临时不可用。 */
  pending: AcpHostPendingAction | null
  refresh?: () => void | Promise<void>
  onInspect: () => void
  onEdit: () => void
  onAutoUpgrade?: (() => void) | undefined
  onPolicy: (() => void) | undefined
  onSetDefault: () => void
  onUpgrade: () => void
  onRepair: () => void
  onRevoke: () => void
  onDelete: () => void
}) {
  const { host, node, upgrade, upgradeWait, busy: upgradeBusy } = item
  const status = acpNodeStatus(node)
  const details = { ...item, operations, disabled, inspect: onInspect, repair: onRepair, refresh }
  const latest = node?.latestVersion === undefined ? daemon.release?.version : node.latestVersion
  const notice = host.autoUpgrade !== false && node?.upgrade?.reason === 'busy' && !upgradeWait ? null : acpUpgradeNotice(node, upgradeWait)
  const os = { windows: 'Windows', linux: 'Linux', macos: 'macOS' }[host.os]
  return {
    id: host.id,
    name: <div className="flex min-w-0 flex-1 items-center gap-3">
      <IconTile size="sm" variant="elevated" aria-hidden>
        {node?.state === 'online' ? <Monitor className="text-foreground" /> : <MonitorOff className="text-muted-foreground" />}
      </IconTile>
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2"><span className="font-medium">{host.name}</span>
          {host.default && <Badge variant="warning-light"><Star aria-hidden />默认</Badge>}
        </div>
        <span className="text-xs text-muted-foreground">{os} · Daemon {node?.daemonVersion ?? '版本未知'}{latest && ` · 平台 ${latest}`}</span>
      </div>
    </div>,
    status: <div className="flex flex-col items-center gap-1">
      <Badge variant={node?.state === 'online' ? 'success-light' : status.variant}>
        <span aria-hidden className="size-1.5 rounded-full bg-current" />{status.label}
      </Badge>
      {item.affected > 0 && <Badge variant="destructive-light">{item.affected} 个助手受影响</Badge>}
      <ComputerDetails {...details} diagnose />
    </div>,
    autoUpgrade: <div className={cn('flex min-w-0 flex-col gap-1', compact ? 'items-start' : 'items-center')}>
      {node?.state === 'revoked'
        ? <span className="text-xs text-muted-foreground">{compact ? '自动升级不可用' : '不可用'}</span>
        : <FieldLabel className="items-center">
          {compact && '自动升级'}
          <Switch size="sm" aria-label={`${host.name} 自动升级`} checked={host.autoUpgrade !== false}
            disabled={disabled || !!pending || upgradeBusy} onCheckedChange={onAutoUpgrade} />
        </FieldLabel>}
      {node?.state === 'online' && node.upgradeSupported === false &&
        <span className="text-xs text-muted-foreground">此安装不支持推送，请先在本机更新 Daemon。</span>}
      {item.available && !notice && <span className="text-xs text-muted-foreground">{host.autoUpgrade === false ? `可更新至 ${latest}` : '空闲时自动升级'}</span>}
      {upgrade.busy && !notice && <p className="text-xs text-muted-foreground">升级中…{node?.update?.version ? `（${node.update.version}）` : ''}</p>}
      {notice && <p role="status" aria-live="polite" className={cn('text-xs', UPGRADE_NOTICE_CLASS[notice.tone])}>{notice.text}</p>}
    </div>,
    usage: <ComputerDetails {...details} />,
    actions: <div className="flex flex-wrap items-center justify-center gap-1">
      <WorkspaceActionButton label="环境检测" icon={ScanLine} aria-haspopup="dialog" disabled={disabled} onClick={onInspect} />
      <WorkspaceActionButton label="编辑信息" icon={Pencil} aria-haspopup="dialog" disabled={disabled} onClick={onEdit} />
      <DropdownMenu>
        <RowActionTooltip label="更多操作" disabled={disabled}>
          <DropdownMenuTrigger asChild>
            <Button type="button" size="icon-sm" variant="ghost" disabled={disabled} aria-label={`${host.name} 的更多操作`}>
              <Ellipsis aria-hidden />
            </Button>
          </DropdownMenuTrigger>
        </RowActionTooltip>
        <DropdownMenuContent align="end">
          <DropdownMenuItem disabled={disabled || pending === 'default'} onSelect={onSetDefault}>
            {host.default ? <StarOff /> : <Star />}{host.default ? '取消默认' : '设为默认'}
          </DropdownMenuItem>
          {upgrade.visible && <DropdownMenuItem disabled={disabled || upgradeBusy || pending === 'upgrade'} onSelect={onUpgrade}>
            <ArrowUpCircle />{upgradeBusy ? '升级中…' : upgrade.label}
          </DropdownMenuItem>}
          {onPolicy && <DropdownMenuItem disabled={disabled || node?.state === 'revoked'} onSelect={onPolicy}>超级助理权限</DropdownMenuItem>}
          <DropdownMenuItem disabled={disabled} onSelect={onRepair}><RotateCcw />重新配对</DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={disabled || pending === 'revoke'} onSelect={onRevoke}><ShieldOff />撤销连接</DropdownMenuItem>
          <DropdownMenuItem variant="destructive" disabled={disabled} onSelect={onDelete}><Trash2 />删除</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  }
}

type ComputerRow = ReturnType<typeof hostCells>
const hostColumns: ColumnDef<DataGridFeatures, ComputerRow>[] = [
  { id: 'name', header: '电脑名称', cell: ({ row }) => row.original.name, meta: { cellClassName: 'min-w-44 max-w-60 whitespace-normal wrap-anywhere' } },
  { id: 'status', header: '连接状态', cell: ({ row }) => row.original.status, meta: { headerClassName: 'text-center', cellClassName: 'text-center min-w-28 max-w-44 whitespace-normal' } },
  { id: 'autoUpgrade', header: '自动升级', cell: ({ row }) => row.original.autoUpgrade, meta: { headerClassName: 'text-center', cellClassName: 'min-w-28 max-w-44 whitespace-normal wrap-anywhere text-center' } },
  { id: 'usage', header: '关联助手', cell: ({ row }) => row.original.usage, meta: { headerClassName: 'text-center', cellClassName: 'text-center' } },
  { id: 'actions', header: '操作总览', cell: ({ row }) => row.original.actions, meta: { headerClassName: 'text-center', cellClassName: 'text-center' } },
]

const compactHostColumns: ColumnDef<DataGridFeatures, ComputerRow>[] = [
  { id: 'computer', header: '电脑与操作', meta: { cellClassName: 'whitespace-normal wrap-anywhere' }, cell: ({ row: { original: item } }) =>
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex items-start justify-between gap-2">
        {item.name}
        <div className="shrink-0">{item.status}</div>
      </div>
      <div className="flex min-w-0 flex-col items-start gap-1">{item.autoUpgrade}{item.usage}</div>
      {item.actions}
    </div> },
]

export function AcpHostPanel({ hosts, nodes, daemon, profiles, offlineAgentIds = [], refresh, active = true, disabled, pending, upgradeWait, searchRef, toolbarHost, onAdd, onInspect, onEdit, onSetDefault, onAutoUpgrade, onUpgrade, onRepair, onRevoke, onDelete }: {
  hosts: AcpHost[]
  nodes: Record<string, AcpNodeState>
  daemon: AcpDaemonInfo
  profiles: AcpProfile[]
  offlineAgentIds?: string[]
  refresh?: () => void
  active?: boolean
  disabled: boolean
  pending: { kind: AcpHostPendingAction; hostId: string } | null
  /** 点击升级后的等待状态；面板只把它交给对应电脑的行。 */
  upgradeWait?: AcpUpgradeWait | null
  searchRef?: Ref<HTMLInputElement>
  toolbarHost?: HTMLElement | null
  onAdd: () => void
  onInspect: (host: AcpHost) => void
  onEdit: (host: AcpHost) => void
  onAutoUpgrade?: (host: AcpHost) => void
  onSetDefault: (host: AcpHost) => void
  onUpgrade: (host: AcpHost) => void
  onRepair: (host: AcpHost) => void
  onRevoke: (host: AcpHost) => void
  onDelete: (host: AcpHost) => void
}) {
  const policyHosts = useComputerHosts(active, hosts.map(h => h.id).join(','))
  const [policyHost, setPolicyHost] = useState<AcpHost>()
  const [query, setQuery] = useState('')
  const list = useResultList()
  const [status, setStatus] = useState('all')
  const bots = useContext(OpenBotContext)?.catalog?.bots
  const container = useRef<HTMLDivElement>(null)
  const [compact, setCompact] = useState(false)
  useEffect(() => {
    if (!active || !container.current || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => setCompact(entry.contentRect.width < 880))
    observer.observe(container.current)
    return () => observer.disconnect()
  }, [active])
  const operations = useOperations('hosts', refresh ? hosts : [], active)
  const focus = useContext(HostFocus)
  const target = refresh ? focus?.id : undefined
  const targetHost = hosts.find(item => item.id === target)
  const clearTarget = () => {
    if (target) { focus?.clear(); operations.setId('') }
  }
  const reset = () => {
    clearTarget()
    setQuery('')
    setStatus('all')
  }
  useEffect(() => {
    if (!active || !target) return
    operations.setId(target)
    list.reveal()
  }, [target, active])
  const inventory = computerInventory({ hosts, nodes, daemon, profiles, offlineAgentIds }, bots, upgradeWait)
    .sort((a, b) => computerPriority(a) - computerPriority(b))
  const searched = inventory.filter(item => matchesInventory(item, query, 'all'))
  const rows = (target ? inventory.filter(item => item.host.id === target) : searched.filter(item => matchesInventory(item, '', status)))
    .map(item => {
      const { host } = item
      return hostCells({
        item, operations: refresh ? operations : undefined, daemon, compact, disabled, refresh,
        pending: pending?.hostId === host.id ? pending.kind : null,
        onAutoUpgrade: () => onAutoUpgrade?.(host), onInspect: () => onInspect(host), onEdit: () => onEdit(host), onSetDefault: () => onSetDefault(host),
        // 升级开始后该电脑不再符合「可升级」，清除筛选以保留进度和结果。
        onUpgrade: () => { if (status === 'available') setStatus('all'); onUpgrade(host) },
        onPolicy: policyHosts.includes(host.id) ? () => setPolicyHost(host) : undefined,
        onRepair: () => onRepair(host), onRevoke: () => onRevoke(host), onDelete: () => onDelete(host),
      })
    })
  const table = useTable({ features: dataGridFeatures, data: rows, columns: compact ? compactHostColumns : hostColumns, getRowId: row => row.id,
    enableSorting: false, manualPagination: true, autoResetPageIndex: false, rowCount: rows.length })
  if (!active) return null
  const add = <Button type="button" className="ms-auto" disabled={disabled} onClick={onAdd}>
    <Plus data-icon="inline-start" aria-hidden />添加电脑
  </Button>
  return <div className="flex min-w-0 flex-col gap-4" ref={container}>
    {policyHost && <ComputerPolicy name={policyHost.name} host={policyHost.id} close={() => setPolicyHost(undefined)} />}
    {toolbarHost && createPortal(add, toolbarHost)}
    {refresh && !target && <ComputerAttention inventory={searched} selected={status === 'affected'}
      onFilter={() => { setStatus(status === 'affected' ? 'all' : 'affected'); list.reveal() }} />}
    <Frame spacing="sm" dense ref={list.target} tabIndex={-1} aria-label={`电脑列表，显示 ${rows.length} 台电脑`}>
      <div className="p-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="contents @min-[40rem]:flex @min-[40rem]:min-w-0 @min-[40rem]:flex-1 @min-[40rem]:flex-wrap @min-[40rem]:items-center @min-[40rem]:gap-2">
            {target && <Button type="button" size="sm" variant="outline" className="max-w-full" onClick={reset}>
              <span className="truncate">{targetHost?.name ?? '关联电脑'}</span> · 查看全部
            </Button>}
            {target && focus?.back && <Button type="button" size="sm" variant="ghost" onClick={focus.back}>返回原助手</Button>}
            <InputGroup className="min-w-0 basis-full @min-[40rem]:w-64 @min-[40rem]:basis-auto">
              <InputGroupAddon><Search aria-hidden /></InputGroupAddon>
              <InputGroupInput ref={searchRef} type="search" aria-label="搜索电脑" placeholder="搜索电脑名称、系统或版本" value={query} onChange={e => { if (target) reset(); setQuery(e.target.value) }} />
            </InputGroup>
            <Select value={status} onValueChange={value => { if (target) reset(); setStatus(value) }}>
              <SelectTrigger aria-label="连接状态"><SelectValue /></SelectTrigger>
              <SelectContent position="popper"><SelectGroup>
                <SelectItem value="all">全部状态</SelectItem><SelectItem value="online">在线</SelectItem>
                <SelectItem value="offline">离线或未连接</SelectItem><SelectItem value="revoked">已撤销</SelectItem>
                <SelectItem value="affected">助手受影响</SelectItem><SelectItem value="available">可升级 Daemon</SelectItem>
                <SelectItem value="unused">未关联助手</SelectItem>
              </SelectGroup></SelectContent>
            </Select>
          </div>
          {toolbarHost === undefined && add}
        </div>
      </div>
      <FramePanel className="p-0">
        <div key={status} className="motion-safe:animate-in motion-safe:fade-in duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]">
          <DataGrid table={table} recordCount={rows.length}
            tableClassNames={rows.length ? {} : { header: 'hidden' }} tableLayout={{ width: compact ? 'fixed' : 'auto' }}
            emptyMessage={hosts.length || target ? <EmptyState icon={<Search />} title={target ? '关联电脑已不可用' : '没有匹配的电脑'} desc={target ? '请查看全部电脑，并核对助手配置。' : '调整搜索词或连接状态后再试。'}
              action={<Button size="sm" variant="outline" onClick={reset}>清除筛选</Button>} />
              : <EmptyState icon={<Server />} title="还没有电脑" desc="为电脑命名，生成安装命令，在目标电脑执行。连接成功后即可检测运行环境。"
                  action={<Button type="button" size="sm" variant="outline" disabled={disabled} onClick={onAdd}>开始配对</Button>} />}>
            <DataGridScrollArea orientation="horizontal" role="region" aria-label="电脑列表"><DataGridTable /></DataGridScrollArea>
          </DataGrid>
        </div>
      </FramePanel>
    </Frame>
    {refresh && inventory.length > 0 && <OperationsTrend operations={operations} />}
  </div>
}

/** 选中离线 / 已撤销电脑时的轻提示；在线或未选择时不渲染。 */
export function HostConnectionHint({ node }: { node?: AcpNodeState }) {
  if (!node || acpNodeOnline(node)) return null
  return <FieldDescription>{node.state === 'revoked'
    ? '这台电脑已撤销连接，需要重新配对后助手才能运行。'
    : '未连接，请确认这台电脑上的 Daemon 正在运行。仍可保存绑定。'}</FieldDescription>
}

/** 撤销连接确认：不可逆，但电脑与助手绑定都会保留，可以随时重新配对。 */
export function AcpRevokeConfirm({ name, count, error, pending, onCancel, onConfirm }: {
  count?: number
  error?: string
  name: string
  pending: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  return <>
    <AlertDialogHeader>
      <AlertDialogMedia className="bg-destructive/10 text-destructive"><ShieldOff /></AlertDialogMedia>
      <AlertDialogTitle>撤销连接？</AlertDialogTitle>
      <AlertDialogDescription className="wrap-anywhere">撤销后「{name}」上的 Daemon 会立即断开，助手绑定保留；重新配对后可以继续使用。{count ? `涉及 ${count} 个已启用的 ACP 助手。` : null}</AlertDialogDescription>
    </AlertDialogHeader>
    {error && <FieldError>{error}</FieldError>}
    <AlertDialogFooter>
      <AlertDialogCancel variant="ghost" disabled={pending} onClick={onCancel}>取消</AlertDialogCancel>
      <AlertDialogAction variant="destructive" disabled={pending} onClick={event => { event.preventDefault(); onConfirm() }}>
        {pending ? <Spinner data-icon="inline-start" /> : <ShieldOff data-icon="inline-start" />}{pending ? '撤销中…' : '确认撤销'}
      </AlertDialogAction>
    </AlertDialogFooter>
  </>
}

export function AcpRevokeDialog({ name, count, error, pending, onCancel, onConfirm }: {
  count?: number
  error?: string
  name: string
  pending: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  return <AlertDialog open onOpenChange={open => { if (!open && !pending) onCancel() }}>
    <AlertDialogContent size="sm">
      <AcpRevokeConfirm name={name} count={count} error={error} pending={pending} onCancel={onCancel} onConfirm={onConfirm} />
    </AlertDialogContent>
  </AlertDialog>
}

export function AcpSetupDialog({ inline, active = true, toolbarHost, initialMode, workspace, locked, saving, save, reload, onCreated, onClose }: SetupProps) {
  const [mode, setMode] = useState<SetupProps['initialMode'] | 'inspect'>(initialMode)
  const [avatar,setAvatar] = useState<AvatarDraft>()
  const managing = mode !== 'create'
  const inspecting = mode === 'inspect'
  const needsEnvironment = mode !== 'hosts'
  const [inspectionHost, setInspectionHost] = useState<string | null>(null)
  const [draftHost, setHostId] = useState<string | null>(() => initialMode === 'create' ? assistantHostId(workspace.hosts) || null : null)
  const initialHost = useRef(draftHost)
  // 检测其他电脑时保留新增表单，只有在检测结果中选择 Agent 才改绑。
  const hostId = inspecting ? inspectionHost : draftHost
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [workspaceChild] = useState(() => 'assistant-' + requestId().replaceAll('-', ''))
  const [customCwd, setCustomCwd] = useState<string | null>(null)
  const [preset, setPreset] = useState('')
  const [message, setMessage] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [pairing, setPairing] = useState<'new' | AcpHost | null>(null)
  const [editing, setEditing] = useState<AcpHost | null>(null)
  const hostSearch = useRef<HTMLInputElement>(null)
  const [deleting, setDeleting] = useState<AcpHost | null>(null)
  const [revoking, setRevoking] = useState<AcpHost | null>(null)
  const [pending, setPending] = useState<{ kind: AcpHostPendingAction; hostId: string } | null>(null)
  const [upgradeWait, setUpgradeWait] = useState<AcpUpgradeWait | null>(null)
  const [install, setInstall] = useState<AcpEnvironment>()
  const [installing, setInstalling] = useState('')
  /** 正在查看配置的 Agent；null 表示没有打开「查看配置」。 */
  const [viewing, setViewing] = useState<AcpEnvironment>()
  const [state, setState] = useState<{ key: string; refresh: number; result?: AcpInspection; error?: string }>()
  const { revision, hosts, profiles, nodes, daemon } = workspace
  const host = hosts.find(item => item.id === hostId)
  const node = host ? acpNodeState(nodes, host.id) : undefined
  const blockers = deleting ? profilesUsingHost(profiles, deleting.id) : []
  const revokingCount = revoking ? profilesUsingHost(profiles, revoking.id).filter(p => !workspace.offlineAgentIds.includes(p.id)).length : 0
  const valid = Boolean(host)
  const key = host ? JSON.stringify([revision, host.id]) : ''
  const current = key && state?.key === key ? state : undefined
  const inspection = current?.result
  const detecting = !!host && current?.refresh !== refresh
  const detectionError = detecting ? undefined : current?.error
  const environments = fixedAgentEnvironments(inspection?.environments ?? [])
  const disabled = locked || Boolean(installing)
  const busy = saving || Boolean(installing)
  /** 环境检测 / 安装正在占用这台电脑：目录浏览要等它结束，避免与检测争同一个 Daemon 请求通道。 */
  const daemonBusy = detecting || Boolean(installing)
  const selected = selectedAssistantEnvironment(environments, preset, acpNodeOnline(node))
  const suggested = suggestedAssistantDirectory(inspection?.workspace, workspaceChild, host?.os)
  const cwd = customCwd ?? suggested
  const cwdError = host ? hostCwdError(cwd, host.os) : null
  const installingLock = useRef(false)

  useEffect(() => {
    if (!active || !needsEnvironment || !hostId || !valid) return
    let cancelled = false
    const timer = window.setTimeout(() => {
      hostEnvironments(revision, hostId).then(result => {
        if (!cancelled) setState({ key, refresh, result })
      }).catch(error => {
        if (cancelled) return
        setState(previous => ({ key, refresh, result: previous?.key === key ? previous.result : undefined,
          error: daemonErrorText(error, '电脑检测失败') }))
        if (error instanceof ApiError && error.status === 409) void reload()
      })
    }, 80)
    return () => { cancelled = true; window.clearTimeout(timer) }
  }, [active, key, hostId, valid, revision, refresh, reload, needsEnvironment])

  // 新版本装好后还没连回平台：复用工作区刷新轮询该电脑的视图，3 秒一次、最多 60 秒；对话框关闭时随卸载停止。
  const upgradeWaitNode = upgradeWait ? acpNodeState(nodes, upgradeWait.hostId) : undefined
  const upgradeWaitSettled = acpUpgradeSettled(upgradeWaitNode, upgradeWait)
  useEffect(() => {
    if (upgradeWait && upgradeWaitSettled) setUpgradeWait(null)
  }, [upgradeWait, upgradeWaitSettled])
  useEffect(() => {
    if (!upgradeWait || upgradeWait.phase !== 'waiting' || upgradeWaitSettled) return
    const deadline = (upgradeWait.waitingSince ?? upgradeWait.since) + UPGRADE_POLL_TIMEOUT_MS
    const timer = window.setInterval(() => {
      if (Date.now() >= deadline) {
        setUpgradeWait(current => current && current.hostId === upgradeWait.hostId && current.phase === 'waiting'
          ? { ...current, phase: 'timeout' }
          : current)
        return
      }
      void reload()
    }, UPGRADE_POLL_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [reload, upgradeWait, upgradeWaitSettled])

  const selectHost = (id: string | null) => {
    setHostId(id)
    if (id !== draftHost) {
      setPreset('')
      setCustomCwd(null)
    }
    setMessage('')
    setInstall(undefined)
    setViewing(undefined)
  }
  const addComputer = () => {
    setMessage('')
    setPairing('new')
  }
  const inspect = (target: AcpHost) => {
    setMode('inspect')
    setInspectionHost(target.id)
    setMessage('')
    setRefresh(value => value + 1)
  }
  const toggleDefault = async (target: AcpHost, kind: 'default' | 'autoUpgrade' = 'default') => {
    if (disabled || pending) return
    setPending({ kind, hostId: target.id })
    setMessage('')
    try {
      const next = kind === 'autoUpgrade' ? target.autoUpgrade === false : !target.default
      await setAcpDefaultHost(target.id, revision, next, kind)
      if (kind === 'autoUpgrade') toast.success(`已${next ? '开启' : '关闭'}「${target.name}」的自动升级`)
      else toast.success(target.default ? `已取消「${target.name}」的默认电脑` : `已将「${target.name}」设为默认电脑`)
      await reload()
    } catch (error) {
      setMessage(daemonErrorText(error, '保存电脑设置失败'))
      if (error instanceof ApiError && error.status === 409) await reload()
    } finally {
      setPending(null)
    }
  }
  const upgrade = async (target: AcpHost) => {
    if (disabled || pending) return
    setPending({ kind: 'upgrade', hostId: target.id })
    setMessage('')
    // 点击即视为开始新一轮升级：早于此刻的失败结果不再显示。
    setUpgradeWait({ hostId: target.id, since: Date.now(), phase: 'requesting' })
    try {
      await upgradeAcpHost(target.id, revision)
      const waitingSince = Date.now()
      setUpgradeWait(current => current && current.hostId === target.id
        ? { ...current, phase: 'waiting', waitingSince }
        : current)
      toast.info(`已向「${target.name}」推送新版本，安装完成后它会自动重新连接平台`)
      await reload()
    } catch (error) {
      setUpgradeWait(null)
      setMessage(daemonErrorText(error, '升级 Daemon 失败'))
      if (error instanceof ApiError && error.status === 409) await reload()
    } finally {
      setPending(null)
    }
  }
  const revoke = async (target: AcpHost) => {
    if (disabled || pending) return
    setPending({ kind: 'revoke', hostId: target.id })
    setMessage('')
    try {
      await revokeAcpHost(target.id, revision)
      setRevoking(null)
      toast.success(`已撤销「${target.name}」的连接，可随时重新配对`)
      await reload()
    } catch (error) {
      setMessage(daemonErrorText(error, '撤销连接失败'))
      if (error instanceof ApiError && error.status === 409) await reload()
    } finally {
      setPending(null)
    }
  }
  const removeHost = async (target: AcpHost) => {
    if (disabled || profilesUsingHost(profiles, target.id).length) return
    const result = await save(hosts.filter(item => item.id !== target.id), profiles)
    if (result === 'success') {
      setDeleting(null)
      if (hostId === target.id) selectHost(null)
      toast.success(`已删除「${target.name}」`)
    }
  }
  const renameHost = async (id: string, nextName: string) => {
    if (disabled || !hosts.some(item => item.id === id)) return 'error'
    const result = await save(hosts.map(item => item.id === id ? { ...item, name: nextName } : item), profiles)
    if (result === 'success') {
      setEditing(null)
      toast.success('电脑名称已保存')
    }
    return result
  }
  const installEnvironment = async () => {
    if (!install || !host || disabled || installingLock.current) return
    installingLock.current = true
    setInstalling(install.id)
    setInstall(undefined)
    setMessage('')
    try {
      const result = await hostEnvironments(revision, host.id, install.id)
      setState({ key, refresh, result })
      toast.success(`${host.name} 已检测到 ${install.name}`)
    } catch (error) {
      setMessage(daemonErrorText(error, '安装失败，请重新检测'))
      if (error instanceof ApiError && error.status === 409) await reload()
    } finally {
      installingLock.current = false
      setInstalling('')
    }
  }
  const create = async () => {
    if (!host || !selected || disabled || detecting || detectionError) return
    const draft = newAssistantForm(workspace, name, host.id, selected.id, cwd, inspection)
    if (!draft) return setMessage(cwdError ?? '请选择已检测到的 Agent。')
    const form = { ...draft, description }
    const error = profileFormError(form, workspace)
    if (error) return setMessage(error)
    const next = sanitizeProfile(form)
    const result = await save(hosts, [...profiles, next])
    if (result === 'success') {
      toast.success(`已新增「${next.name}」，默认停用，测试连接后可启用`)
      await saveAvatar(next.id,avatar)
      onCreated?.()
      onClose()
    }
  }
  const useEnvironment = (id: string) => {
    if (inspecting) {
      selectHost(inspectionHost)
      setInspectionHost(null)
    }
    setMode('create')
    setPreset(id)
    setMessage('')
  }
  const retryInspection = () => {
    setRefresh(value => value + 1)
    setMessage('')
  }

  const embedded = inline && managing
  const upgrading = Object.values(nodes).some(n => n.update && ['offering', 'transferring', 'applying'].includes(n.update.state) || n.upgrade?.state === 'applying')
  const closeDialog = () => {
    if (busy) return
    if (inline) {
      selectHost(null)
      setMode('hosts')
    }
    else onClose()
  }
  useEffect(() => {
    if (!active || !embedded || inspecting || pending || pairing || editing || deleting || revoking || viewing || install || busy || upgradeWait?.phase === 'waiting') return
    const timer = window.setInterval(() => {
      if (!document.hidden) void reload()
    }, upgrading ? 2500 : 15000)
    return () => window.clearInterval(timer)
  }, [upgrading, active, embedded, inspecting, pending, pairing, editing, deleting, revoking, viewing, install, busy, upgradeWait, reload])

  const exit = useDraftExit(() => {
    setAvatar(undefined)
    setName('')
    setDescription('')
    setCustomCwd(null)
    closeDialog()
  }, Boolean(name || description || customCwd || preset || avatar || draftHost !== initialHost.current))
  const closeInspection = () => {
    if (busy) return
    setInspectionHost(null)
    setMessage('')
    setMode('hosts')
  }
  const environment = host && (
    <Frame spacing="sm">
      <FrameHeader className="gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <FrameTitle role="heading" aria-level={2}>{managing ? 'Agent 运行环境' : '选择 Agent'}</FrameTitle>
            {managing && inspection && <Badge variant="outline" className="tabular-nums">已检测到 {environments.filter(item => item.installed).length} 项</Badge>}
          </div>
          <div className="flex items-center gap-1">
            {!managing && <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={() => setMode('hosts')}>我的电脑</Button>}
            <Button type="button" size="sm" variant="ghost" disabled={disabled || detecting} aria-busy={detecting} onClick={retryInspection}>
              {detecting ? <Spinner data-icon="inline-start" aria-hidden /> : <RefreshCw data-icon="inline-start" aria-hidden />}重新检测
            </Button>
          </div>
        </div>
        {!managing && !acpNodeOnline(node) && <FrameDescription>这台电脑当前未连接。</FrameDescription>}
      </FrameHeader>
      <FramePanel className="flex min-w-0 flex-col gap-3" aria-busy={detecting}>
        {!inspection && detecting && <EnvironmentLoading />}
        {detectionError && <Alert variant="destructive" role="status">
          <AlertTitle>电脑检测失败</AlertTitle>
          <AlertDescription>{detectionError}</AlertDescription>
          <AlertAction><Button type="button" variant="outline" size="sm" disabled={disabled} onClick={retryInspection}>重试</Button></AlertAction>
        </Alert>}
        {inspection && (managing
          ? <EnvironmentList entries={environments} locked={disabled} installing={installing} onUse={useEnvironment} onViewConfig={setViewing} onInstall={setInstall} />
          : <EnvironmentChoices entries={environments} selected={selected?.id ?? ''} onSelect={useEnvironment}
              disabled={disabled || detecting || !!detectionError} unverified={detecting || !!detectionError} />)}
        {installing && <Alert variant="info" role="status">
          <Spinner />
          <AlertTitle>正在安装</AlertTitle>
          <AlertDescription>完成后将自动重新检测，请保持此页面打开。</AlertDescription>
        </Alert>}
      </FramePanel>
    </Frame>
  )

  const content = <>
      {managing ? <AcpHostPanel hosts={hosts} nodes={nodes} daemon={daemon} profiles={profiles} disabled={disabled} pending={pending} active={active}
        upgradeWait={upgradeWait} offlineAgentIds={workspace.offlineAgentIds} refresh={embedded ? reload : undefined} searchRef={hostSearch} toolbarHost={toolbarHost}
        onAdd={addComputer} onInspect={inspect} onEdit={setEditing} onSetDefault={host => void toggleDefault(host)}
        onAutoUpgrade={host => void toggleDefault(host, 'autoUpgrade')} onUpgrade={host => void upgrade(host)} onRepair={host => { setMessage(''); setPairing(host) }}
        onRevoke={host => { setMessage(''); setRevoking(host) }} onDelete={setDeleting} /> : hosts.length ? <Field>
        <FieldLabel>电脑</FieldLabel>
        <AssistantHostSelect hosts={hosts} nodes={nodes} hostId={hostId} onSelect={selectHost} disabled={disabled} />
        {host && <HostConnectionHint node={node} />}
      </Field> : <EmptyState icon={<Server />} title="先添加一台电脑" desc="在要运行的电脑上安装 Daemon，配对后即可创建助手。"
        action={<Button type="button" disabled={disabled} onClick={addComputer}><Plus data-icon="inline-start" />添加电脑</Button>} />}
      {mode === 'create' && environment}
      {active && inspecting && <Dialog open onOpenChange={open => { if (!open) closeInspection() }}>
        <DialogContent showCloseButton={!busy} className="flex flex-col overflow-hidden sm:max-w-[min(44rem,calc(100%-2rem))]">
          <DialogHeader className="shrink-0">
            <div className="flex items-center gap-3 pe-6 text-start">
              <IconTile size="sm" variant="frame"><ScanLine /></IconTile>
              <div className="flex min-w-0 flex-col gap-1">
                <div className="flex flex-wrap items-center gap-2">
                  <DialogTitle className="wrap-anywhere">{host?.name} · 环境检测</DialogTitle>
                  {host && <Badge variant={acpNodeOnline(node) ? 'success-light' : acpNodeStatus(node).variant}>{acpNodeStatus(node).label}</Badge>}
                </div>
                <DialogDescription className="wrap-anywhere">{host
                  ? [node?.computerName, node?.os, node?.daemonVersion && 'Daemon ' + node.daemonVersion].filter(Boolean).join(' · ') || '尚未上报设备信息'
                  : '这台电脑已不在列表中，请关闭后重新选择。'}</DialogDescription>
              </div>
            </div>
          </DialogHeader>
          <div className="-mx-1 flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain px-1 py-1">
            {environment}
            {host && <OpenBotHost key={host.id} host={host} online={acpNodeOnline(node)} locked={disabled} />}
            {message && <FieldError>{message}</FieldError>}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={closeInspection}>完成</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>}
      {/* 配对或安装对话框打开期间不提示，避免流程中途出现“列表可能已更新”的误导。 */}
      {!managing && !valid && hosts.length > 0 && !pairing && <Alert variant="warning"><AlertTitle>请选择电脑</AlertTitle><AlertDescription>电脑列表可能已更新，请重新选择后再检测。</AlertDescription></Alert>}
      {!managing && <FieldGroup className="gap-4">
        <div className="grid min-w-0 gap-4 sm:grid-cols-2">
          <Field><FieldLabel htmlFor="acp-create-name">助手名称</FieldLabel>
            <Input id="acp-create-name" maxLength={ACP_NAME_MAX} disabled={disabled || !host} placeholder={selected ? `例如：${selected.name} 开发助手` : '例如：代码复核助手'} value={name}
              onChange={event => { setName(event.target.value); setMessage('') }} />
          </Field>
          <Field><FieldLabel htmlFor="acp-create-description">助手描述 <span className="text-muted-foreground">（选填）</span></FieldLabel>
            <Input id="acp-create-description" maxLength={ACP_DESCRIPTION_MAX} disabled={disabled || !host} placeholder="例如：复核代码改动"
              value={description} onChange={event => { setDescription(event.target.value); setMessage('') }} />
          </Field>
        </div>
        <Field data-invalid={Boolean(cwd.trim() && cwdError) || undefined}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <FieldLabel htmlFor="acp-create-cwd">远程工作目录</FieldLabel>
            {suggested && (customCwd === null ? <Badge variant="outline">推荐目录</Badge>
              : <Button type="button" variant="ghost" size="xs" disabled={disabled} onClick={() => { setCustomCwd(null); setMessage('') }}>用推荐目录</Button>)}
          </div>
          <AcpCwdInput posix={Boolean(host && host.os !== 'windows')} id="acp-create-cwd" value={cwd} hostId={host?.id ?? ''} online={acpNodeOnline(node)}
            busy={daemonBusy} disabled={disabled || !host}
            className="font-mono" spellCheck={false} placeholder="C:\\work\\project"
            aria-invalid={Boolean(cwd.trim() && cwdError) || undefined} aria-describedby={cwd.trim() && cwdError ? 'acp-create-cwd-description acp-create-cwd-error' : 'acp-create-cwd-description'}
            onChange={value => { setCustomCwd(value); setMessage('') }} />
          <FieldDescription id="acp-create-cwd-description">
            {suggested && customCwd === null ? '首次使用时自动创建。'
              : detecting && customCwd === null ? '正在查找这台电脑的推荐目录…' : '可浏览已有目录或粘贴绝对路径。'}
          </FieldDescription>
          {cwd.trim() && cwdError && <FieldError id="acp-create-cwd-error">{cwdError}</FieldError>}
        </Field>
        <AvatarField value={avatar} change={setAvatar} disabled={disabled} />
      </FieldGroup>}
      {managing && !inspecting && !revoking && message && <FieldError>{message}</FieldError>}
      {active && pairing && <AcpPairingDialog host={pairing === 'new' ? null : pairing} daemon={daemon}
        onClose={() => setPairing(null)} onPaired={async () => { await reload() }} />}
      {active && editing && <AcpHostEditDialog key={editing.id} initial={editing} current={hosts.find(item => item.id === editing.id)}
        saving={saving} locked={disabled} close={() => setEditing(null)} save={nextName => renameHost(editing.id, nextName)}
        returnFocusTo={() => hostSearch.current} />}
      {active && revoking && <AcpRevokeDialog name={revoking.name} count={revokingCount} error={message} pending={pending?.kind === 'revoke'}
        onCancel={() => setRevoking(null)} onConfirm={() => void revoke(revoking)} />}
      {active && deleting && <AlertDialog open onOpenChange={open => { if (!open && !disabled) setDeleting(null) }}>
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogMedia className="bg-destructive/10 text-destructive"><Trash2 /></AlertDialogMedia>
            <AlertDialogTitle>{blockers.length ? '请先迁移关联助手' : '删除电脑？'}</AlertDialogTitle>
            <AlertDialogDescription className="wrap-anywhere">{blockers.length
              ? `「${deleting.name}」仍绑定 ${blockers.length} 个 ACP 助手。请在「我的助手」中为它们改绑电脑，或删除不再使用的助手。`
              : `确定移除「${deleting.name}」的登记？电脑上已安装的环境会保留。`}</AlertDialogDescription>
          </AlertDialogHeader>
          {!!blockers.length && <ul className="flex flex-col gap-2">
            {blockers.map(item => <li key={item.id} className="flex items-center gap-2 wrap-anywhere"><Bot aria-hidden className="size-4 shrink-0" />{item.name}</li>)}
          </ul>}
          <AlertDialogFooter>
            <AlertDialogCancel variant="ghost" disabled={disabled} onClick={() => setDeleting(null)}>{blockers.length ? '知道了' : '取消'}</AlertDialogCancel>
            {!blockers.length && <AlertDialogAction variant="destructive" disabled={disabled}
              onClick={event => { event.preventDefault(); void removeHost(deleting) }}>
              {saving ? <Spinner data-icon="inline-start" /> : <Trash2 data-icon="inline-start" />}{saving ? '删除中…' : '确认删除'}
            </AlertDialogAction>}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>}
      {active && viewing && host && <AcpAgentConfigDialog revision={revision} hostId={host.id} hostName={host.name}
        presetId={viewing.id} presetName={viewing.name} onClose={() => setViewing(undefined)} />}
      {active && install && <Dialog open onOpenChange={open => { if (!open) setInstall(undefined) }}>
        <DialogContent className="sm:max-w-[min(34rem,calc(100%-2rem))]"><DialogHeader>
          <DialogTitle>{install.installPackages.length ? `安装 ${install.name}` : `${install.name} 安装说明`}</DialogTitle>
          <DialogDescription className="wrap-anywhere">目标电脑 · {host?.name ?? ''}</DialogDescription>
        </DialogHeader>
        {install.installPackages.length > 0 && <div className="flex flex-col gap-2"><p>将在这台电脑使用 npm 全局安装以下软件包，完成后自动复检。</p>
          <CodeWindow><ul className="flex flex-col gap-1">{install.installPackages.map(pkg => <li key={pkg}>{pkg}</li>)}</ul></CodeWindow>
        </div>}
        {install.missing && <p className="text-sm leading-6 wrap-anywhere text-muted-foreground">{install.missing}</p>}
        <p className="text-sm leading-6 wrap-anywhere text-muted-foreground">{install.instructions}</p>
        <DialogFooter><Button type="button" variant="ghost" onClick={() => setInstall(undefined)}>{install.installPackages.length ? '取消' : '知道了'}</Button>
          {install.installPackages.length > 0 && <Button type="button" disabled={disabled} onClick={() => void installEnvironment()}>确认安装</Button>}
        </DialogFooter></DialogContent>
      </Dialog>}
  </>
  if (embedded) return <div className="flex min-w-0 flex-col gap-4">{content}</div>
  if (!active) return null
  return <Dialog open onOpenChange={open => { if (!open && !busy) exit.requestClose() }}>
    <DialogContent showCloseButton={!busy} className={cn('flex flex-col gap-4 overflow-hidden', managing
      ? 'sm:max-w-[min(52rem,calc(100%-2rem))]' : 'h-[min(44rem,calc(100dvh-2rem))] sm:max-w-[min(44rem,calc(100%-2rem))]')}>
      <DialogHeader className="shrink-0">
        <div className="flex items-center gap-3 pe-7 text-start">
          <IconTile variant="frame" size="sm">{managing ? <Monitor /> : <Bot />}</IconTile>
          <div>
            <DialogTitle>{managing ? '我的电脑' : '添加助手'}</DialogTitle>
            <DialogDescription>{managing ? '管理电脑并准备 Agent 运行环境。' : '新助手默认停用，测试连接后即可启用。'}</DialogDescription>
          </div>
        </div>
      </DialogHeader>
      <div className={cn('no-scrollbar! -mx-1 flex min-h-0 flex-col gap-5 overflow-y-auto overscroll-contain px-1 py-1', !managing && 'flex-1')}>{content}</div>
      {exit.confirmation}
      {!managing && message && <FieldError>{message}</FieldError>}
      <DialogFooter className="shrink-0">
        {managing ? <Button type="button" variant="outline" disabled={busy} onClick={() => { if (initialMode === 'create') { setMode('create'); setMessage('') } else onClose() }}>{initialMode === 'create' ? '返回添加助手' : '完成'}</Button> : <>
          <Button type="button" variant="ghost" disabled={busy} onClick={exit.requestClose}>取消</Button>
          <Button type="button" disabled={disabled || !valid || !selected || detecting || !!detectionError || !!cwdError || !name.trim()} onClick={() => void create()}>
            {saving && <Spinner data-icon="inline-start" />}{saving ? '创建中…' : '创建助手'}
          </Button>
        </>}
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
