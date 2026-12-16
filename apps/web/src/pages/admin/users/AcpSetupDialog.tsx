import { useEffect, useRef, useState } from 'react'
import { CircleCheck, CircleDashed, Download, KeyRound, Pencil, Plus, RefreshCw, Server, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { ApiError } from '@/lib/api'
import { cn } from '@/lib/utils'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { AcpHostForm, AcpSshSetupDialog } from './AcpHostForm'
import {
  ACP_NAME_MAX, fixedAgentEnvironments, hostCwdError, hostEnvironments, hostOsLabel, hostTargetText, hostUsageText,
  newAssistantForm, profileFormError, profilesUsingHost, sanitizeProfile,
  type AcpEnvironment, type AcpHost, type AcpHostInput, type AcpInspection, type AcpProfileInput, type AcpWorkspaceView,
} from './acpWorkspace'
import { errorText } from './policyView'

interface SetupProps {
  initialMode: 'hosts' | 'create'
  workspace: AcpWorkspaceView
  locked: boolean
  saving: boolean
  save: (hosts: AcpHostInput[], profiles: AcpProfileInput[]) => Promise<'success' | 'error' | 'conflict'>
  reload: () => Promise<void>
  onCreated?: () => void
  onClose: () => void
}

function HostSelect({ hosts, hostId, onSelect, disabled }: {
  hosts: AcpHost[]
  hostId: string | null
  onSelect: (value: string) => void
  disabled: boolean
}) {
  return <Select value={hostId ?? ''} disabled={disabled} onValueChange={onSelect}>
    <SelectTrigger className="min-w-0 w-full" aria-label="选择远程主机"><SelectValue placeholder="请选择远程主机" /></SelectTrigger>
    <SelectContent position="popper" className="max-w-(--radix-select-trigger-width)"><SelectGroup>
      {hosts.map(host => <SelectItem value={host.id} key={host.id}>{hostOsLabel(host.os)} · {host.name} · {hostTargetText(host)}</SelectItem>)}
    </SelectGroup></SelectContent>
  </Select>
}

function NoSupportedAgents() {
  return <Empty className="gap-3 rounded-lg bg-muted p-5 md:p-5">
    <EmptyHeader><EmptyTitle>未发现受支持的 Agent</EmptyTitle>
      <EmptyDescription>请安装 ZCode、CodeAgent3.x 或 DeepSeek，然后重新检测。</EmptyDescription></EmptyHeader>
  </Empty>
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
      className="grid w-full grid-cols-1 gap-2 sm:grid-cols-3" aria-label="已检测到的 Agent">
      {available.map(entry => <ToggleGroupItem key={entry.id} value={entry.id} className="h-auto min-w-0 flex-col items-start gap-1 whitespace-normal px-3 py-2.5 text-left">
        <span className="truncate">{entry.name}</span><span className="flex items-center gap-1 text-xs text-muted-foreground"><CircleCheck />已检测到</span>
      </ToggleGroupItem>)}
    </ToggleGroup> : <Alert><AlertTitle>当前主机没有可用 Agent</AlertTitle><AlertDescription>请先在主机管理中安装或查看安装说明。</AlertDescription></Alert>}
    {missing.length > 0 && <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
      <span className="mr-1 inline-flex items-center gap-1"><CircleDashed />未检测到</span>
      {missing.map(item => <Badge key={item.id} variant="secondary">{item.name}</Badge>)}
    </div>}
  </div>
}

export function EnvironmentList({ entries, locked, installing, onUse, onInstall }: {
  entries: AcpEnvironment[]
  locked: boolean
  installing: string
  onUse: (id: string) => void
  onInstall: (entry: AcpEnvironment) => void
}) {
  if (!entries.length) return <NoSupportedAgents />
  const sorted = [...entries].sort((a, b) => Number(b.installed) - Number(a.installed))
  return <div className="max-h-[48dvh] min-w-0 divide-y overflow-y-auto overscroll-contain rounded-lg border">
    {sorted.map(item => <div key={item.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 px-3 py-2.5 sm:grid-cols-[minmax(0,1fr)_7rem_7rem] sm:px-4">
      <div className="min-w-0"><p className="font-medium">{item.name}</p><p className="mt-0.5 font-mono text-xs text-muted-foreground wrap-anywhere">{item.command}</p>
        {!item.installed && item.missing && <p className="mt-1 text-xs leading-5 text-muted-foreground wrap-anywhere">{item.missing}</p>}
      </div>
      <Badge className="row-start-2 sm:row-start-auto" variant={item.installed ? 'default' : 'secondary'}>
        {item.installed ? <><CircleCheck />已检测到</> : <><CircleDashed />未检测到</>}
      </Badge>
      <div className="col-start-2 row-start-1 justify-self-end sm:col-start-auto sm:row-start-auto">
        {item.installed ? <Button type="button" size="sm" variant="outline" disabled={locked} onClick={() => onUse(item.id)} aria-label={`用 ${item.name} 新增助手`}>新增助手</Button>
          : <Button type="button" size="sm" variant="ghost" disabled={locked} onClick={() => onInstall(item)} aria-label={`${item.installPackages.length ? '安装' : '查看安装说明'} ${item.name}`}>
            {item.installPackages.length ? <><Download />{installing === item.id ? '安装中…' : '安装'}</> : '安装说明'}
          </Button>}
      </div>
    </div>)}
  </div>
}

export function AcpSetupDialog({ initialMode, workspace, locked, saving, save, reload, onCreated, onClose }: SetupProps) {
  const [mode, setMode] = useState(initialMode)
  const managing = mode === 'hosts'
  const [hostId, setHostId] = useState<string | null>(() => workspace.hosts[0]?.id ?? null)
  const [name, setName] = useState('')
  const [cwd, setCwd] = useState('')
  const [preset, setPreset] = useState('')
  const [message, setMessage] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [hostForm, setHostForm] = useState<AcpHost | null | undefined>()
  const [sshHost, setSshHost] = useState<AcpHostInput | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [install, setInstall] = useState<AcpEnvironment>()
  const [installing, setInstalling] = useState('')
  const [state, setState] = useState<{ key: string; result?: AcpInspection; error?: string }>()
  const { revision, hosts, profiles } = workspace
  const host = hosts.find(item => item.id === hostId)
  const target = host ? `${host.name}（${hostOsLabel(host.os)} · ${hostTargetText(host)}）` : '未选择主机'
  const usage = host ? profilesUsingHost(profiles, host.id).length : 0
  const valid = Boolean(host)
  const key = host ? JSON.stringify([revision, host.id, refresh]) : ''
  const current = key && state?.key === key ? state : undefined
  const inspection = current?.result
  const environments = fixedAgentEnvironments(inspection?.environments ?? [])
  const disabled = locked || Boolean(installing)
  const busy = saving || Boolean(installing)
  const selected = environments.find(item => item.id === preset && item.installed)
  const cwdError = host ? hostCwdError(host, cwd) : null
  const draft = host && !sshHost ? newAssistantForm(workspace, name, host.id, preset, cwd, inspection) : null
  const installingLock = useRef(false)

  useEffect(() => {
    if (!host || sshHost) return
    let cancelled = false
    const timer = setTimeout(() => {
      hostEnvironments(revision, host.id).then(result => {
        if (!cancelled) setState({ key, result })
      }).catch(error => {
        if (cancelled) return
        setState({ key, error: errorText(error, '主机检测失败') })
        if (error instanceof ApiError && error.status === 409) void reload()
      })
    }, 80)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [key, host, sshHost, revision, reload])

  const selectHost = (id: string | null) => {
    setHostId(id)
    setPreset('')
    setCwd('')
    setMessage('')
    setInstall(undefined)
    setDeleting(false)
  }
  const showHosts = () => {
    setMode('hosts')
    setMessage('')
  }
  const addHost = () => {
    setMode('hosts')
    setHostForm(null)
    setMessage('')
  }
  const editHost = async (next: AcpHostInput) => {
    const updated = hostForm ? hosts.map(item => item.id === hostForm.id ? next : item) : [...hosts, next]
    const result = await save(updated, profiles)
    if (result === 'success') {
      setHostForm(undefined)
      setSshHost(next)
      toast.success(hostForm ? `已保存「${next.name}」，请重新验证 SSH` : `已保存「${next.name}」，继续设置 SSH`)
    }
  }
  const finishSsh = () => {
    if (!sshHost) return
    const id = sshHost.id
    setSshHost(null)
    selectHost(id)
  }
  const removeHost = async () => {
    if (!host || usage || disabled) return
    const result = await save(hosts.filter(item => item.id !== host.id), profiles)
    if (result === 'success') {
      const remaining = hosts.find(item => item.id !== host.id)
      selectHost(remaining?.id ?? null)
      toast.success(`已删除「${host.name}」`)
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
      toast.success(`${target} 已检测到 ${install.name}`)
    } catch (error) {
      setMessage(errorText(error, '安装失败，请重新检测'))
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
      onCreated?.()
      onClose()
    }
  }
  const useEnvironment = (id: string) => {
    setMode('create')
    setPreset(id)
    setMessage('')
  }

  return <Dialog open onOpenChange={open => { if (!open && !busy) onClose() }}>
    <DialogContent showCloseButton={!busy} className={cn('grid-cols-[minmax(0,1fr)] gap-5', managing ? 'sm:max-w-[min(52rem,calc(100%-2rem))]' : 'sm:max-w-[min(44rem,calc(100%-2rem))]')}>
      <DialogHeader className="pr-7">
        <DialogTitle>{managing ? '远程主机管理' : '新增远程助手'}</DialogTitle>
        <DialogDescription>{managing ? '管理 Windows / Linux SSH 主机，并准备固定三种 Agent 的运行环境。' : '一个助手绑定一台 SSH 主机和一个 Agent。新助手默认停用。'}</DialogDescription>
      </DialogHeader>
      {managing ? <div className="flex min-w-0 flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="min-w-0 flex-1 basis-56"><HostSelect hosts={hosts} hostId={hostId} onSelect={selectHost} disabled={disabled} /></div>
          <Button size="sm" variant="outline" disabled={disabled} onClick={() => setHostForm(null)}><Plus data-icon="inline-start" />新增主机</Button>
        </div>
        {host && <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>{hostUsageText(usage)} · {hostTargetText(host)}</span>
          <div className="flex flex-wrap gap-1">
            <Button size="sm" variant="ghost" disabled={disabled} onClick={() => setSshHost(host)}><KeyRound data-icon="inline-start" />SSH 设置</Button>
            <Button size="sm" variant="ghost" disabled={disabled} onClick={() => setHostForm(host)}><Pencil data-icon="inline-start" />编辑</Button>
            <Button size="sm" variant="ghost" disabled={disabled || usage > 0} title={usage ? '请先迁移或删除使用此主机的助手' : '删除主机'} onClick={() => setDeleting(true)}><Trash2 data-icon="inline-start" />删除</Button>
          </div>
        </div>}
      </div> : hosts.length ? <Field><FieldLabel>远程主机</FieldLabel>
        <HostSelect hosts={hosts} hostId={hostId} onSelect={selectHost} disabled={disabled} />
        <FieldDescription>新助手的归属由服务端设为当前创建者，不能借用其他成员的主机。</FieldDescription>
      </Field> : <Empty className="gap-3 rounded-lg bg-muted p-5 md:p-5">
        <EmptyHeader><EmptyMedia variant="icon"><Server /></EmptyMedia><EmptyTitle>先添加一台 SSH 主机</EmptyTitle>
          <EmptyDescription>Windows 为主要目标，也兼容 Linux；不提供本机或 WSL 入口。</EmptyDescription></EmptyHeader>
        <EmptyContent><Button size="sm" disabled={disabled} onClick={addHost}><Plus data-icon="inline-start" />添加远程主机</Button></EmptyContent>
      </Empty>}
      {host && !sshHost && <section className="flex min-w-0 flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-1">
          <h3 className="font-medium">{managing ? 'Agent 运行环境' : '选择 Agent'}{inspection && <span className="ml-2 text-xs font-normal text-muted-foreground">已检测到 {environments.filter(item => item.installed).length} 项</span>}</h3>
          <div className="flex items-center gap-1">
            {!managing && <Button type="button" size="sm" variant="link" disabled={disabled} onClick={showHosts}>主机管理</Button>}
            <Button type="button" variant="ghost" size="sm" disabled={disabled || !current} onClick={() => { setRefresh(value => value + 1); setMessage('') }}><RefreshCw data-icon="inline-start" />重新检测</Button>
          </div>
        </div>
        {!current && <div role="status" className="flex flex-col gap-2" aria-label="正在检测运行环境"><Skeleton className="h-16 w-full" /><Skeleton className="h-16 w-full" /></div>}
        {current?.error && <Alert variant="destructive"><AlertTitle>主机检测失败</AlertTitle><AlertDescription>{current.error}</AlertDescription></Alert>}
        {inspection && (managing
          ? <EnvironmentList entries={environments} locked={disabled} installing={installing} onUse={useEnvironment} onInstall={setInstall} />
          : <EnvironmentChoices entries={environments} selected={preset} onSelect={useEnvironment} />)}
        {installing && <p role="status" className="text-muted-foreground">正在安装，完成后将自动重新检测。请保持此页面打开。</p>}
      </section>}
      {/* SSH 设置或主机表单打开期间（如刚保存新主机、尚未选中）不提示，避免流程中途出现“列表可能已更新”的误导。 */}
      {!valid && hosts.length > 0 && !sshHost && hostForm === undefined && <Alert><AlertTitle>请选择远程主机</AlertTitle><AlertDescription>主机列表可能已更新，请重新选择后再检测。</AlertDescription></Alert>}
      {!managing && <FieldGroup>
        <Field><FieldLabel htmlFor="acp-create-name">助手名称</FieldLabel>
          <Input id="acp-create-name" maxLength={ACP_NAME_MAX} disabled={disabled || !host} placeholder={selected ? `例如：${selected.name} 开发助手` : '例如：代码复核助手'} value={name}
            onChange={event => { setName(event.target.value); setMessage('') }} onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) void create() }} />
        </Field>
        <Field data-invalid={Boolean(cwd.trim() && cwdError) || undefined}><FieldLabel htmlFor="acp-create-cwd">远程工作目录</FieldLabel>
          <Input id="acp-create-cwd" value={cwd} disabled={disabled || !host} className="font-mono" spellCheck={false}
            aria-invalid={Boolean(cwd.trim() && cwdError) || undefined} aria-describedby={cwd.trim() && cwdError ? 'acp-create-cwd-description acp-create-cwd-error' : 'acp-create-cwd-description'}
            placeholder={host?.os === 'linux' ? '/home/user/project' : 'C:\\work\\project'}
            onChange={event => { setCwd(event.target.value); setMessage('') }} onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) void create() }} />
          <FieldDescription id="acp-create-cwd-description">请输入目标主机上的绝对目录，创建前会按主机系统校验。</FieldDescription>
          {cwd.trim() && cwdError && <FieldError id="acp-create-cwd-error">{cwdError}</FieldError>}
        </Field>
      </FieldGroup>}
      {message && <FieldError>{message}</FieldError>}
      <DialogFooter>
        {managing ? <Button size="sm" variant="outline" disabled={busy} onClick={() => { if (initialMode === 'create') { setMode('create'); setMessage('') } else onClose() }}>{initialMode === 'create' ? '返回新增助手' : '完成'}</Button> : <>
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onClose}>取消</Button>
          <Button type="button" size="sm" disabled={disabled || !valid || !selected || !name.trim()} onClick={() => void create()}>{saving ? '创建中…' : '创建助手'}</Button>
        </>}
      </DialogFooter>
      {hostForm !== undefined && <AcpHostForm host={hostForm} workspace={workspace} locked={disabled} onSave={next => void editHost(next)} onCancel={() => setHostForm(undefined)} />}
      {sshHost && <AcpSshSetupDialog key={`${sshHost.id}:${revision}`} host={sshHost} workspaceRevision={revision} onClose={finishSsh} onReady={finishSsh} />}
      {deleting && host && <Dialog open onOpenChange={open => { if (!open) setDeleting(false) }}>
        <DialogContent><DialogHeader><DialogTitle>删除主机</DialogTitle>
          <DialogDescription className="wrap-anywhere">确定移除「{target}」的登记？已安装的环境会保留。</DialogDescription></DialogHeader>
          <DialogFooter><Button size="sm" variant="outline" onClick={() => setDeleting(false)}>取消</Button><Button size="sm" variant="destructive-solid" disabled={disabled || usage > 0} onClick={() => void removeHost()}>确认删除</Button></DialogFooter>
        </DialogContent>
      </Dialog>}
      {install && <Dialog open onOpenChange={open => { if (!open) setInstall(undefined) }}>
        <DialogContent className="sm:max-w-[min(34rem,calc(100%-2rem))]"><DialogHeader>
          <DialogTitle>{install.installPackages.length ? `安装 ${install.name}` : `${install.name} 安装说明`}</DialogTitle>
          <DialogDescription className="wrap-anywhere">目标主机 · {target}</DialogDescription>
        </DialogHeader>
        {install.installPackages.length > 0 && <div className="flex flex-col gap-2"><p>将在该主机使用 npm 全局安装以下软件包，完成后自动复检。</p>
          <ul className="rounded-lg bg-muted p-3 font-mono text-xs leading-5 wrap-anywhere">{install.installPackages.map(pkg => <li key={pkg}>{pkg}</li>)}</ul>
        </div>}
        {install.missing && <p className="text-sm leading-6 wrap-anywhere text-muted-foreground">{install.missing}</p>}
        <p className="text-sm leading-6 wrap-anywhere text-muted-foreground">{install.instructions}</p>
        <DialogFooter><Button size="sm" variant="outline" onClick={() => setInstall(undefined)}>{install.installPackages.length ? '取消' : '知道了'}</Button>
          {install.installPackages.length > 0 && <Button size="sm" disabled={disabled} onClick={() => void installEnvironment()}>确认安装</Button>}
        </DialogFooter></DialogContent>
      </Dialog>}
    </DialogContent>
  </Dialog>
}
