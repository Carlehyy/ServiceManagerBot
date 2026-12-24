import { AvatarField, saveAvatar, type AvatarDraft } from '../digital-employee/EmployeeAvatar'
import { supportsLocalConfig } from '../../../../../smbot/src/agent/acp/presets'
import { OpenBotContext, OpenBotHost } from './OpenBotControls'
import { useTable, type ColumnDef } from '@tanstack/react-table'
import { DataGrid, dataGridFeatures, type DataGridFeatures } from '@/components/reui/data-grid/data-grid'
import { DataGridScrollArea } from '@/components/reui/data-grid/data-grid-scroll-area'
import { DataGridTable } from '@/components/reui/data-grid/data-grid-table'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { useContext, useEffect, useRef, useState } from 'react'
import {
  ArrowUpCircle, CircleCheck, CircleDashed, Download, Plus, RefreshCw, RotateCcw, Search, Server, ShieldOff, Star, StarOff, Trash2,
} from 'lucide-react'
import { toast } from 'sonner'
import { ApiError } from '@/lib/api'
import { cn } from '@/lib/utils'
import { CodeWindow, EmptyState } from '@/components/layout'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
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
import { Skeleton } from '@/components/ui/skeleton'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { AcpPairingDialog } from './AcpPairingDialog'
import { AcpCwdInput } from './AcpCwdInput'
import { AcpAgentConfigDialog } from './AcpAgentConfigDialog'
import {
  ACP_AGENT_PRESETS, agentNames, ACP_NAME_MAX, acpHostComputerText, matchesComputer, recentContact, acpNodeOnline, acpNodeState, acpNodeStatus, acpUpgradeNotice,
  acpUpgradeSettled, acpUpgradeState, assistantHostId, daemonErrorText, fixedAgentEnvironments, formatLastSeenAt,
  hostCwdError, hostEnvironments, hostUsageText, newAssistantForm, profileFormError, profilesUsingHost, revokeAcpHost,
  sanitizeProfile, setAcpDefaultHost, upgradeAcpHost, UPGRADE_POLL_INTERVAL_MS, UPGRADE_POLL_TIMEOUT_MS,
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

export function EnvironmentChoices({ entries, selected, onSelect }: {
  entries: AcpEnvironment[]
  selected: string
  onSelect: (id: string) => void
}) {
  const available = entries.filter(entry => entry.installed)
  const missing = entries.filter(entry => !entry.installed)
  if (!entries.length) return <NoSupportedAgents />
  return <div className="flex min-w-0 flex-col gap-3">
    {available.length > 0 ? <ToggleGroup type="single" variant="outline" value={selected} onValueChange={value => { if (value) onSelect(value) }}
      className="grid w-full grid-cols-1 gap-2 sm:grid-cols-2" aria-label="已检测到的 Agent">
      {available.map(entry => <ToggleGroupItem key={entry.id} value={entry.id}>
        <span className="flex min-w-0 items-center gap-2"><span className="truncate">{entry.name}</span><Badge variant="outline">已检测到</Badge></span>
      </ToggleGroupItem>)}
    </ToggleGroup> : <Alert variant="warning"><AlertTitle>当前电脑没有可用 Agent</AlertTitle><AlertDescription>请点「我的电脑」，在这台电脑上安装或查看安装说明。</AlertDescription></Alert>}
    {missing.length > 0 && <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
      <span className="inline-flex items-center gap-1"><CircleDashed aria-hidden />未检测到</span>
      {missing.map(item => <Badge key={item.id} variant="outline">{item.name}</Badge>)}
    </div>}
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
  return <ul className="flex max-h-[48dvh] min-w-0 flex-col gap-3 overflow-y-auto overscroll-contain">
    {sorted.map(item => <li key={item.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 sm:grid-cols-[minmax(0,1fr)_7rem_auto]">
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex min-w-0 flex-col gap-0.5"><p className="font-medium">{item.name}</p><p className="font-mono text-xs text-muted-foreground wrap-anywhere">{item.command}</p></div>
        {!item.installed && item.missing && <p className="text-xs leading-5 text-muted-foreground wrap-anywhere">{item.missing}</p>}
      </div>
      <Badge className="row-start-2 sm:row-start-auto" variant={item.installed ? 'outline' : 'warning-light'}>
        {item.installed ? <><CircleCheck aria-hidden />已检测到</> : <><CircleDashed aria-hidden />未检测到</>}
      </Badge>
      {/* 已检测到的行有两个动作：动作列按内容撑开，窄屏下允许换行，不把「新增助手」挤掉。 */}
      <div className="col-start-2 row-start-1 flex flex-wrap items-center justify-end gap-1 sm:col-start-auto sm:row-start-auto">
        {item.installed ? <>
          <Button type="button" size="sm" variant="outline" disabled={locked} onClick={() => onUse(item.id)} aria-label={`用 ${item.name} 新增助手`}>新增助手</Button>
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

export type AcpHostPendingAction = 'default' | 'upgrade' | 'revoke'

/** 「我的电脑」里的一行：名称、默认标记、状态徽标、计算机名、系统与最近在线时间，以及行内操作。 */
function hostCells({ host, node, daemon, disabled, pending, usage, upgradeWait, now, onInspect, onSetDefault, onUpgrade, onRepair, onRevoke, onDelete }: {
  host: AcpHost
  node?: AcpNodeState
  daemon: AcpDaemonInfo
  disabled: boolean
  /** 正在执行的默认 / 升级 / 撤销动作；同一台电脑上的其他动作临时不可用。 */
  pending: AcpHostPendingAction | null
  usage: number
  now: number
  /** 这台电脑点击升级后的本地等待状态；其他电脑的等待状态不传进来。 */
  upgradeWait?: AcpUpgradeWait | null
  onInspect: () => void
  onSetDefault: () => void
  onUpgrade: () => void
  onRepair: () => void
  onRevoke: () => void
  onDelete: () => void
}) {
  const status = acpNodeStatus(node)
  const upgrade = acpUpgradeState(daemon, node)
  const notice = acpUpgradeNotice(node, upgradeWait)
  const upgradePending = Boolean(upgradeWait && upgradeWait.phase !== 'timeout' && !acpUpgradeSettled(node, upgradeWait))
  const upgradeBusy = upgrade.busy || node?.upgrade?.state === 'applying' || upgradePending
  const os = node?.os || { windows: 'Windows', linux: 'Linux', macos: 'macOS' }[host.os]
  return {
    id: host.id,
    name: <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-2"><span className="font-medium">{host.name}</span>
        {host.default && <Badge variant="outline">默认</Badge>}
      </div>
      <span className="text-xs text-muted-foreground">{acpHostComputerText(node)} · {os}</span>
    </div>,
    status: <div className="flex flex-col items-center gap-1">
      <Badge variant={node?.state === 'online' ? 'success-light' : status.variant}>{status.label}</Badge>
      {node?.state === 'offline' && <span className="text-xs text-muted-foreground">未连接，请确认这台电脑上的 Daemon 正在运行</span>}
      {node?.state === 'revoked' && <span className="text-xs text-muted-foreground">已撤销连接，需重新配对后才能运行助手。</span>}
    </div>,
    seen: <span title={formatLastSeenAt(node?.lastSeenAt)}>{recentContact(node?.lastSeenAt, now)}</span>,
    version: <div className="flex flex-col items-center gap-1">
      <span>{node?.daemonVersion ? `Daemon ${node.daemonVersion}` : '尚未上报 Daemon 版本'}</span>
      {host.os === 'windows' && upgrade.visible && !upgradeBusy && <Badge variant="info-light">可更新至 {daemon.release?.version}</Badge>}
      {upgrade.busy && !notice && <p className="text-xs text-muted-foreground">升级中…{node?.update?.version ? `（${node.update.version}）` : ''}</p>}
      {notice && <p role="status" aria-live="polite" className={cn('text-xs', UPGRADE_NOTICE_CLASS[notice.tone])}>{notice.text}</p>}
    </div>,
    usage: hostUsageText(usage),
    actions: <div className="flex flex-wrap items-center justify-center gap-1">
      <Button type="button" size="sm" variant="ghost" aria-haspopup="dialog" disabled={disabled} onClick={onInspect}>环境检测</Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button type="button" size="sm" variant="ghost" disabled={disabled} aria-label={`${host.name} 的更多操作`}>
            更多
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem disabled={disabled || pending === 'default'} onSelect={onSetDefault}>
            {host.default ? <StarOff /> : <Star />}{host.default ? '取消默认' : '设为默认'}
          </DropdownMenuItem>
          {host.os === 'windows' && upgrade.visible && <DropdownMenuItem disabled={disabled || upgradeBusy || pending === 'upgrade'} onSelect={onUpgrade}>
            <ArrowUpCircle />{upgradeBusy ? '升级中…' : upgrade.label}
          </DropdownMenuItem>}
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
  { id: 'name', header: '电脑名称 / 系统', cell: ({ row }) => row.original.name, meta: { cellClassName: 'min-w-44 max-w-60 whitespace-normal wrap-anywhere' } },
  { id: 'status', header: '连接状态', cell: ({ row }) => row.original.status, meta: { headerClassName: 'text-center', cellClassName: 'text-center min-w-28 max-w-44 whitespace-normal' } },
  { id: 'seen', header: '最近通信', cell: ({ row }) => row.original.seen, meta: { headerClassName: 'text-center', cellClassName: 'text-center' } },
  { id: 'version', header: 'Daemon 版本', cell: ({ row }) => row.original.version, meta: { headerClassName: 'text-center', cellClassName: 'text-center min-w-40 max-w-56 whitespace-normal wrap-anywhere' } },
  { id: 'usage', header: '关联助手', cell: ({ row }) => row.original.usage, meta: { headerClassName: 'text-center', cellClassName: 'text-center' } },
  { id: 'actions', header: '操作', cell: ({ row }) => row.original.actions, meta: { headerClassName: 'text-center', cellClassName: 'text-center min-w-44' } },
]

export function AcpHostPanel({ hosts, nodes, daemon, profiles, disabled, pending, upgradeWait, onAdd, onInspect, onSetDefault, onUpgrade, onRepair, onRevoke, onDelete }: {
  hosts: AcpHost[]
  nodes: Record<string, AcpNodeState>
  daemon: AcpDaemonInfo
  profiles: AcpProfile[]
  disabled: boolean
  pending: { kind: AcpHostPendingAction; hostId: string } | null
  /** 点击升级后的等待状态；面板只把它交给对应电脑的行。 */
  upgradeWait?: AcpUpgradeWait | null
  onAdd: () => void
  onInspect: (host: AcpHost) => void
  onSetDefault: (host: AcpHost) => void
  onUpgrade: (host: AcpHost) => void
  onRepair: (host: AcpHost) => void
  onRevoke: (host: AcpHost) => void
  onDelete: (host: AcpHost) => void
}) {
  const [query, setQuery] = useState('')
  const [status, setStatus] = useState('all')
  const [now, setNow] = useState(Date.now)
  useEffect(() => setNow(Date.now()), [nodes])
  const bots = useContext(OpenBotContext)?.catalog?.bots
  const rows = hosts.filter(host => matchesComputer(host, acpNodeState(nodes, host.id), query, status))
    .map(host => hostCells({
      host, node: acpNodeState(nodes, host.id), daemon, disabled, now,
      pending: pending?.hostId === host.id ? pending.kind : null,
      upgradeWait: upgradeWait?.hostId === host.id ? upgradeWait : null,
      usage: profilesUsingHost(profiles, host.id).length + (bots?.filter(bot => bot.hostId === host.id && !bot.missing).length ?? 0),
      onInspect: () => onInspect(host), onSetDefault: () => onSetDefault(host), onUpgrade: () => onUpgrade(host),
      onRepair: () => onRepair(host), onRevoke: () => onRevoke(host), onDelete: () => onDelete(host),
    }))
  const table = useTable({ features: dataGridFeatures, data: rows, columns: hostColumns, getRowId: row => row.id,
    enableSorting: false, manualPagination: true, autoResetPageIndex: false, rowCount: rows.length })
  return <Frame spacing="sm">
    <div className="py-2">
      <div className="flex flex-wrap items-center justify-end gap-3">
        <div className="flex min-w-0 flex-1 basis-80 flex-wrap items-center gap-2 sm:flex-nowrap">
        <InputGroup className="min-w-0 max-w-sm flex-1 basis-48">
          <InputGroupAddon><Search aria-hidden /></InputGroupAddon>
          <InputGroupInput type="search" aria-label="搜索电脑" placeholder="搜索电脑名称、系统或版本" value={query} onChange={e => setQuery(e.target.value)} />
        </InputGroup>
        <Select value={status} onValueChange={setStatus}>
          <SelectTrigger aria-label="连接状态"><SelectValue /></SelectTrigger>
          <SelectContent position="popper"><SelectGroup>
            <SelectItem value="all">全部状态</SelectItem><SelectItem value="online">在线</SelectItem>
            <SelectItem value="offline">离线</SelectItem><SelectItem value="revoked">已撤销</SelectItem>
          </SelectGroup></SelectContent>
        </Select>
        </div>
        <Button type="button" disabled={disabled} onClick={onAdd}><Plus data-icon="inline-start" />添加电脑</Button>
      </div>
    </div>
    <FramePanel className="p-0">
      {rows.length > 0 && <p className="px-4 py-2 text-xs text-muted-foreground lg:hidden">左右滑动查看版本、关联助手和操作</p>}
      <DataGrid table={table} recordCount={rows.length}
        tableClassNames={rows.length ? { base: 'min-w-[54rem]' } : { header: 'hidden' }} tableLayout={{ width: 'auto' }}
        emptyMessage={hosts.length ? <EmptyState icon={<Search />} title="没有匹配的电脑" desc="调整搜索词或连接状态后再试。"
          action={<Button size="sm" variant="outline" onClick={() => { setQuery(''); setStatus('all') }}>清除筛选</Button>} />
          : <EmptyState icon={<Server />} title="还没有电脑" desc="添加电脑后，助手就可以在这台电脑上运行。" />}>
        <DataGridScrollArea orientation="horizontal" role="region" aria-label="电脑列表"><DataGridTable /></DataGridScrollArea>
      </DataGrid>
    </FramePanel>
  </Frame>
}

/** 选中离线 / 已撤销电脑时的轻提示；在线或未选择时不渲染。 */
export function HostConnectionHint({ node }: { node?: AcpNodeState }) {
  if (!node || acpNodeOnline(node)) return null
  return <FieldDescription>{node.state === 'revoked'
    ? '这台电脑已撤销连接，需要重新配对后助手才能运行。'
    : '未连接，请确认这台电脑上的 Daemon 正在运行。仍可保存绑定。'}</FieldDescription>
}

/** 撤销连接确认：不可逆，但电脑与助手绑定都会保留，可以随时重新配对。 */
export function AcpRevokeConfirm({ name, pending, onCancel, onConfirm }: {
  name: string
  pending: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  return <>
    <AlertDialogHeader>
      <AlertDialogMedia className="bg-destructive/10 text-destructive"><ShieldOff /></AlertDialogMedia>
      <AlertDialogTitle>撤销连接？</AlertDialogTitle>
      <AlertDialogDescription className="wrap-anywhere">撤销后「{name}」上的 Daemon 会立即断开，助手绑定保留；重新配对后可以继续使用。</AlertDialogDescription>
    </AlertDialogHeader>
    <AlertDialogFooter>
      <AlertDialogCancel variant="ghost" disabled={pending} onClick={onCancel}>取消</AlertDialogCancel>
      <AlertDialogAction variant="destructive" disabled={pending} onClick={event => { event.preventDefault(); onConfirm() }}>
        {pending ? <Spinner data-icon="inline-start" /> : <ShieldOff data-icon="inline-start" />}{pending ? '撤销中…' : '确认撤销'}
      </AlertDialogAction>
    </AlertDialogFooter>
  </>
}

export function AcpRevokeDialog({ name, pending, onCancel, onConfirm }: {
  name: string
  pending: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  return <AlertDialog open onOpenChange={open => { if (!open && !pending) onCancel() }}>
    <AlertDialogContent size="sm">
      <AcpRevokeConfirm name={name} pending={pending} onCancel={onCancel} onConfirm={onConfirm} />
    </AlertDialogContent>
  </AlertDialog>
}

export function AcpSetupDialog({ inline, initialMode, workspace, locked, saving, save, reload, onCreated, onClose }: SetupProps) {
  const [mode, setMode] = useState<SetupProps['initialMode'] | 'inspect'>(initialMode)
  const [avatar,setAvatar] = useState<AvatarDraft>()
  const managing = mode !== 'create'
  const inspecting = mode === 'inspect'
  const needsEnvironment = mode !== 'hosts'
  const [hostId, setHostId] = useState<string | null>(() => initialMode === 'create' ? assistantHostId(workspace.hosts) || null : null)
  const [name, setName] = useState('')
  const [cwd, setCwd] = useState('')
  const [preset, setPreset] = useState('')
  const [message, setMessage] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [pairing, setPairing] = useState<'new' | AcpHost | null>(null)
  const [deleting, setDeleting] = useState<AcpHost | null>(null)
  const [revoking, setRevoking] = useState<AcpHost | null>(null)
  const [pending, setPending] = useState<{ kind: AcpHostPendingAction; hostId: string } | null>(null)
  const [upgradeWait, setUpgradeWait] = useState<AcpUpgradeWait | null>(null)
  const [install, setInstall] = useState<AcpEnvironment>()
  const [installing, setInstalling] = useState('')
  /** 正在查看配置的 Agent；null 表示没有打开「查看配置」。 */
  const [viewing, setViewing] = useState<AcpEnvironment>()
  const [state, setState] = useState<{ key: string; result?: AcpInspection; error?: string }>()
  const { revision, hosts, profiles, nodes, daemon } = workspace
  const host = hosts.find(item => item.id === hostId)
  const node = host ? acpNodeState(nodes, host.id) : undefined
  const usage = host ? profilesUsingHost(profiles, host.id).length : 0
  const valid = Boolean(host)
  const key = host ? JSON.stringify([revision, host.id, refresh]) : ''
  const current = key && state?.key === key ? state : undefined
  const inspection = current?.result
  const environments = fixedAgentEnvironments(inspection?.environments ?? [])
  const disabled = locked || Boolean(installing)
  const busy = saving || Boolean(installing)
  /** 环境检测 / 安装正在占用这台电脑：目录浏览要等它结束，避免与检测争同一个 Daemon 请求通道。 */
  const daemonBusy = Boolean(host) && (!current || Boolean(installing))
  const selected = environments.find(item => item.id === preset && item.installed)
  const cwdError = host ? hostCwdError(cwd, host.os) : null
  const draft = host ? newAssistantForm(workspace, name, host.id, preset, cwd, inspection) : null
  const installingLock = useRef(false)

  useEffect(() => {
    if (!needsEnvironment || !hostId || !valid) return
    let cancelled = false
    const timer = window.setTimeout(() => {
      hostEnvironments(revision, hostId).then(result => {
        if (!cancelled) setState({ key, result })
      }).catch(error => {
        if (cancelled) return
        setState({ key, error: daemonErrorText(error, '电脑检测失败') })
        if (error instanceof ApiError && error.status === 409) void reload()
      })
    }, 80)
    return () => { cancelled = true; window.clearTimeout(timer) }
  }, [key, hostId, valid, revision, reload, needsEnvironment])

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
    setPreset('')
    setCwd('')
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
    selectHost(target.id)
    setRefresh(value => value + 1)
  }
  const toggleDefault = async (target: AcpHost) => {
    if (disabled || pending) return
    setPending({ kind: 'default', hostId: target.id })
    setMessage('')
    try {
      await setAcpDefaultHost(target.id, revision, !target.default)
      toast.success(target.default ? `已取消「${target.name}」的默认电脑` : `已将「${target.name}」设为默认电脑`)
      await reload()
    } catch (error) {
      setMessage(daemonErrorText(error, '设置默认电脑失败'))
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
      setUpgradeWait(current => current && current.hostId === target.id
        ? { ...current, phase: 'waiting', waitingSince: Date.now() }
        : current)
      toast.info(`已向「${target.name}」推送新版本，安装完成后它会自动重新连接平台`)
      await reload()
    } catch (error) {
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
    if (disabled) return
    const result = await save(hosts.filter(item => item.id !== target.id), profiles)
    if (result === 'success') {
      setDeleting(null)
      if (hostId === target.id) selectHost(null)
      toast.success(`已删除「${target.name}」`)
    }
  }
  const installEnvironment = async () => {
    if (!install || !host || disabled || installingLock.current) return
    installingLock.current = true
    setInstalling(install.id)
    setInstall(undefined)
    setMessage('')
    try {
      const result = await hostEnvironments(revision, host.id, install.id)
      setState({ key, result })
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
    if (!host || !selected || disabled) return
    if (!draft) return setMessage(cwdError ?? '请选择已检测到的 Agent。')
    const error = profileFormError(draft, workspace)
    if (error) return setMessage(error)
    const next = sanitizeProfile(draft)
    const result = await save(hosts, [...profiles, next])
    if (result === 'success') {
      toast.success(`已新增「${next.name}」，默认停用，测试连接后可启用`)
      await saveAvatar(next.id,avatar)
      onCreated?.()
      onClose()
    }
  }
  const useEnvironment = (id: string) => {
    setMode('create')
    setPreset(id)
    setMessage('')
  }
  const retryInspection = () => {
    setRefresh(value => value + 1)
    setMessage('')
  }

  const embedded = inline && managing
  const closeDialog = () => {
    if (busy) return
    if (inline) {
      selectHost(null)
      setMode('hosts')
    }
    else onClose()
  }
  useEffect(() => {
    if (!embedded || inspecting || pending || pairing || deleting || revoking || viewing || install || busy || upgradeWait?.phase === 'waiting') return
    const timer = window.setInterval(() => {
      if (!document.hidden) void reload()
    }, 15000)
    return () => window.clearInterval(timer)
  }, [embedded, inspecting, pending, pairing, deleting, revoking, viewing, install, busy, upgradeWait, reload])

  const closeInspection = () => {
    if (busy) return
    selectHost(null)
    setMode('hosts')
  }
  const environment = host && (
    <Frame spacing="sm">
      <FrameHeader className="gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <FrameTitle role="heading" aria-level={2}>{managing ? 'Agent 运行环境' : '选择 Agent'}</FrameTitle>
            {inspection && <Badge variant="outline" className="tabular-nums">已检测到 {environments.filter(item => item.installed).length} 项</Badge>}
          </div>
          <div className="flex items-center gap-1">
            {!managing && <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={() => setMode('hosts')}>我的电脑</Button>}
            <Button type="button" size="sm" variant="ghost" disabled={disabled || !current} onClick={retryInspection}><RefreshCw data-icon="inline-start" />重新检测</Button>
          </div>
        </div>
        {!managing && <FrameDescription>{host.name} · 选择一个已检测到的 Agent 作为助手预设。{!acpNodeOnline(node) && ' 这台电脑当前未连接。'}</FrameDescription>}
      </FrameHeader>
      <FramePanel className="flex min-w-0 flex-col gap-3">
        {!current && <EnvironmentLoading />}
        {current?.error && <Alert variant="destructive">
          <AlertTitle>电脑检测失败</AlertTitle>
          <AlertDescription>{current.error}</AlertDescription>
          <AlertAction><Button type="button" variant="outline" size="sm" disabled={disabled} onClick={retryInspection}>重试</Button></AlertAction>
        </Alert>}
        {inspection && (managing
          ? <EnvironmentList entries={environments} locked={disabled} installing={installing} onUse={useEnvironment} onViewConfig={setViewing} onInstall={setInstall} />
          : <EnvironmentChoices entries={environments} selected={preset} onSelect={useEnvironment} />)}
        {installing && <Alert variant="info" role="status">
          <Spinner />
          <AlertTitle>正在安装</AlertTitle>
          <AlertDescription>完成后将自动重新检测，请保持此页面打开。</AlertDescription>
        </Alert>}
      </FramePanel>
    </Frame>
  )

  const content = <>
      {managing ? <AcpHostPanel hosts={hosts} nodes={nodes} daemon={daemon} profiles={profiles} disabled={disabled} pending={pending}
        upgradeWait={upgradeWait}
        onAdd={addComputer} onInspect={inspect} onSetDefault={host => void toggleDefault(host)}
        onUpgrade={host => void upgrade(host)} onRepair={host => { setMessage(''); setPairing(host) }}
        onRevoke={host => { setMessage(''); setRevoking(host) }} onDelete={setDeleting} /> : hosts.length ? <Field>
        <FieldLabel>电脑</FieldLabel>
        <AssistantHostSelect hosts={hosts} nodes={nodes} hostId={hostId} onSelect={selectHost} disabled={disabled} />
        <FieldDescription>新助手的归属由服务端设为当前创建者，不能借用其他成员的电脑。</FieldDescription>
        {host && <HostConnectionHint node={node} />}
      </Field> : <EmptyState icon={<Server />} title="先添加一台电脑" desc="在要运行的电脑上安装 Daemon，配对后即可创建助手。"
        action={<Button type="button" disabled={disabled} onClick={addComputer}><Plus data-icon="inline-start" />添加电脑</Button>} />}
      {mode === 'create' && environment}
      {inspecting && <Dialog open onOpenChange={open => { if (!open) closeInspection() }}>
        <DialogContent showCloseButton={!busy} className="grid-cols-[minmax(0,1fr)] gap-5 sm:max-w-[min(44rem,calc(100%-2rem))]">
          <DialogHeader>
            <DialogTitle>环境检测</DialogTitle>
            <DialogDescription className="wrap-anywhere">
              {host ? `${host.name} · ${acpNodeOnline(node) ? '在线' : '当前未连接'}` : '这台电脑已不在列表中，请关闭后重新选择。'}
            </DialogDescription>
          </DialogHeader>
          {environment}
          {host && <OpenBotHost key={host.id} host={host} online={acpNodeOnline(node)} locked={disabled} />}
          {message && <FieldError>{message}</FieldError>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={closeInspection}>完成</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>}
      {/* 配对或安装对话框打开期间不提示，避免流程中途出现“列表可能已更新”的误导。 */}
      {!managing && !valid && hosts.length > 0 && !pairing && <Alert variant="warning"><AlertTitle>请选择电脑</AlertTitle><AlertDescription>电脑列表可能已更新，请重新选择后再检测。</AlertDescription></Alert>}
      {!managing && <FieldGroup>
        <AvatarField value={avatar} change={setAvatar} disabled={disabled} />
        <Field><FieldLabel htmlFor="acp-create-name">助手名称</FieldLabel>
          <Input id="acp-create-name" maxLength={ACP_NAME_MAX} disabled={disabled || !host} placeholder={selected ? `例如：${selected.name} 开发助手` : '例如：代码复核助手'} value={name}
            onChange={event => { setName(event.target.value); setMessage('') }} onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) void create() }} />
        </Field>
        <Field data-invalid={Boolean(cwd.trim() && cwdError) || undefined}><FieldLabel htmlFor="acp-create-cwd">远程工作目录</FieldLabel>
          <AcpCwdInput posix={Boolean(host && host.os !== 'windows')} id="acp-create-cwd" value={cwd} hostId={host?.id ?? ''} online={acpNodeOnline(node)}
            busy={daemonBusy} disabled={disabled || !host}
            className="font-mono" spellCheck={false} placeholder="C:\\work\\project"
            aria-invalid={Boolean(cwd.trim() && cwdError) || undefined} aria-describedby={cwd.trim() && cwdError ? 'acp-create-cwd-description acp-create-cwd-error' : 'acp-create-cwd-description'}
            onChange={value => { setCwd(value); setMessage('') }} onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) void create() }} />
          <FieldDescription id="acp-create-cwd-description">{host && host.os !== 'windows' ? '浏览目录或输入以 / 开头的绝对路径。' : '从这台电脑的目录里逐级选择，或直接输入绝对路径。'}</FieldDescription>
          {cwd.trim() && cwdError && <FieldError id="acp-create-cwd-error">{cwdError}</FieldError>}
        </Field>
      </FieldGroup>}
      {!inspecting && message && <FieldError>{message}</FieldError>}
      {pairing && <AcpPairingDialog host={pairing === 'new' ? null : pairing} daemon={daemon}
        onClose={() => setPairing(null)} onPaired={async () => { await reload() }} />}
      {revoking && <AcpRevokeDialog name={revoking.name} pending={pending?.kind === 'revoke'}
        onCancel={() => setRevoking(null)} onConfirm={() => void revoke(revoking)} />}
      {deleting && <AlertDialog open onOpenChange={open => { if (!open && !disabled) setDeleting(null) }}>
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogMedia className="bg-destructive/10 text-destructive"><Trash2 /></AlertDialogMedia>
            <AlertDialogTitle>删除电脑？</AlertDialogTitle>
            <AlertDialogDescription className="wrap-anywhere">确定移除「{deleting.name}」的登记？助手绑定会一并解除，已安装的环境会保留。</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel variant="ghost" disabled={disabled} onClick={() => setDeleting(null)}>取消</AlertDialogCancel>
            <AlertDialogAction variant="destructive" disabled={disabled || profilesUsingHost(profiles, deleting.id).length > 0}
              title={profilesUsingHost(profiles, deleting.id).length > 0 ? '请先迁移或删除使用此电脑的助手' : '删除电脑'}
              onClick={event => { event.preventDefault(); void removeHost(deleting) }}>
              {saving ? <Spinner data-icon="inline-start" /> : <Trash2 data-icon="inline-start" />}{saving ? '删除中…' : '确认删除'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>}
      {viewing && host && <AcpAgentConfigDialog revision={revision} hostId={host.id} hostName={host.name}
        presetId={viewing.id} presetName={viewing.name} onClose={() => setViewing(undefined)} />}
      {install && <Dialog open onOpenChange={open => { if (!open) setInstall(undefined) }}>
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
  return <Dialog open onOpenChange={open => { if (!open) closeDialog() }}>
    <DialogContent showCloseButton={!busy} className={cn('flex flex-col gap-4 overflow-clip', managing ? 'sm:max-w-[min(52rem,calc(100%-2rem))]' : 'sm:max-w-[min(44rem,calc(100%-2rem))]')}>
      <DialogHeader>
        <DialogTitle>{managing ? '我的电脑' : '新增远程助手'}</DialogTitle>
        <DialogDescription>{managing ? '管理通过 Daemon 接入的电脑，并准备 Agent 运行环境。' : '一个助手绑定一台电脑和一个 Agent。新助手默认停用。'}</DialogDescription>
      </DialogHeader>
      <div className="flex min-h-0 flex-col gap-5 overflow-y-auto overscroll-contain -mx-1 px-1 py-1">{content}</div>
      <DialogFooter>
        {managing ? <Button type="button" variant="outline" disabled={busy} onClick={() => { if (initialMode === 'create') { setMode('create'); setMessage('') } else onClose() }}>{initialMode === 'create' ? '返回新增助手' : '完成'}</Button> : <>
          <Button type="button" variant="ghost" disabled={busy} onClick={closeDialog}>取消</Button>
          <Button type="button" disabled={disabled || !valid || !selected || !name.trim()} onClick={() => void create()}>
            {saving && <Spinner data-icon="inline-start" />}{saving ? '创建中…' : '创建助手'}
          </Button>
        </>}
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
