import { useEffect, useRef, useState } from 'react'
import { Check, CircleCheck, CircleDashed, Download, Monitor, Pencil, Plus, RefreshCw, Server, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { ApiError } from '@/lib/api'
import { cn } from '@/lib/utils'
import { CodeWindow, EmptyState } from '@/components/layout'
import { Spinner } from '@/components/spinner'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameDescription, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogMedia, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { AcpHostForm } from './AcpHostForm'
import {
  ACP_NAME_MAX, hostEnvironments, hostKindLabel, hostTargetText, hostUsageText, newAssistantForm,
  profileFormError, profilesUsingHost, sanitizeProfile, type AcpEnvironment, type AcpHost,
  type AcpInspection, type AcpProfile, type AcpWorkspaceView,
} from './acpWorkspace'
import { errorText } from './policyView'

interface SetupProps {
  initialMode: 'hosts' | 'create'
  workspace: AcpWorkspaceView
  locked: boolean
  saving: boolean
  save: (hosts: AcpHost[], profiles: AcpProfile[]) => Promise<boolean>
  reload: () => Promise<void>
  onCreated?: () => void
  onClose: () => void
}

// 空字符串为内置本机，null 表示尚无远程主机。二者不能互相回退。
function HostSelect({ hosts, hostId, onSelect, local, disabled }: {
  hosts: AcpHost[]; hostId: string | null; onSelect: (value: string) => void; local: boolean; disabled: boolean
}) {
  return <Select value={hostId === '' ? '__local' : hostId ?? ''} disabled={disabled} onValueChange={id => onSelect(id === '__local' ? '' : id)}>
    <SelectTrigger className="min-w-0 w-full" aria-label="选择主机"><SelectValue placeholder="请选择远程主机" /></SelectTrigger>
    <SelectContent position="popper" className="max-w-(--radix-select-trigger-width)"><SelectGroup>
      {local && <SelectItem value="__local">本地主机</SelectItem>}
      {hosts.map(host => <SelectItem value={host.id} key={host.id}>{hostKindLabel(host.kind)} · {host.name} · {hostTargetText(host)}</SelectItem>)}
    </SelectGroup></SelectContent>
  </Select>
}

export function EnvironmentChoices({ entries, selected, onSelect }: {
  entries: AcpEnvironment[]; selected: string; onSelect: (id: string) => void
}) {
  const available = entries.filter(entry => entry.installed)
  const missing = entries.filter(entry => !entry.installed)
  return <div className="grid gap-3">
    {available.length > 0 ? <div className="grid grid-cols-2 gap-2 sm:grid-cols-3" role="group" aria-label="已检测到的运行环境">
      {available.map(entry => <Button key={entry.id} type="button" variant={selected === entry.id ? 'secondary' : 'outline'} aria-pressed={selected === entry.id}
        className="min-w-0 justify-between gap-2" onClick={() => onSelect(entry.id)}>
        <span className="min-w-0 flex-1 truncate text-left">{entry.name}</span>
        <Badge variant="success-light">已检测到</Badge>
        {selected === entry.id && <Check data-icon="inline-end" aria-hidden />}
      </Button>)}
    </div> : <EmptyState icon={<CircleDashed />} title="没有可用环境" desc="请先在主机管理中安装。" />}
    {missing.length > 0 && <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
      <span className="inline-flex items-center gap-1"><CircleDashed className="size-4" aria-hidden />未检测到</span>
      {missing.map(item => <Badge key={item.id} variant="outline">{item.name}</Badge>)}
    </div>}
  </div>
}

function EnvironmentList({ entries, locked, installing, onUse, onInstall }: {
  entries: AcpEnvironment[]; locked: boolean; installing: string; onUse: (id: string) => void; onInstall: (entry: AcpEnvironment) => void
}) {
  const sorted = [...entries].sort((a, b) => Number(b.installed) - Number(a.installed))
  if (sorted.length === 0) return <EmptyState icon={<CircleDashed />} title="没有运行环境" desc="请重新检测，或查看主机安装说明。" />
  return <ul className="flex max-h-[48dvh] min-w-0 flex-col gap-3 overflow-y-auto overscroll-contain">
    {sorted.map(item => <li key={item.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 sm:grid-cols-[minmax(0,1fr)_7rem_7rem]">
      <div className="flex min-w-0 flex-col gap-0.5"><p className="font-medium">{item.name}</p><p className="font-mono text-xs text-muted-foreground wrap-anywhere">{item.command}</p></div>
      <Badge className="row-start-2 sm:row-start-auto" variant={item.installed ? 'success-light' : 'warning-light'}>
        {item.installed ? <><CircleCheck />已检测到</> : <><CircleDashed />未检测到</>}
      </Badge>
      <div className="col-start-2 row-start-1 justify-self-end sm:col-start-auto sm:row-start-auto">
        {item.installed ? <Button type="button" size="sm" variant="outline" disabled={locked} onClick={() => onUse(item.id)} aria-label={`用 ${item.name} 新增助手`}>新增助手</Button>
          : <Button type="button" size="sm" variant="ghost" disabled={locked} onClick={() => onInstall(item)} aria-label={`${item.installPackages.length ? '安装' : '查看安装说明'} ${item.name}`}>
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
    {[0, 1, 2].map(item => <Skeleton key={item} className="h-14 w-full" />)}
  </div>
}

export function AcpSetupDialog({ initialMode, workspace, locked, saving, save, reload, onCreated, onClose }: SetupProps) {
  const [mode, setMode] = useState(initialMode)
  const managing = mode === 'hosts'
  const [hostId, setHostId] = useState<string | null>('')
  const [name, setName] = useState('')
  const [preset, setPreset] = useState('')
  const [message, setMessage] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [hostForm, setHostForm] = useState<AcpHost | null | undefined>()
  const [deleting, setDeleting] = useState(false)
  const [install, setInstall] = useState<AcpEnvironment>()
  const [installing, setInstalling] = useState('')
  const [state, setState] = useState<{ key: string; result?: AcpInspection; error?: string }>()
  const { revision, hosts, profiles } = workspace
  const host = hosts.find(item => item.id === hostId)
  const target = host ? `${host.name}（${hostKindLabel(host.kind)} · ${hostTargetText(host)}）` : '本地主机'
  const usage = host ? profilesUsingHost(profiles, host.id).length : profiles.filter(item => !item.hostId).length
  const valid = hostId === '' || Boolean(host)
  const key = JSON.stringify([revision, hostId, refresh])
  const current = state?.key === key ? state : undefined
  const inspection = current?.result
  const disabled = locked || Boolean(installing)
  const busy = saving || Boolean(installing)
  const selected = inspection?.environments.find(item => item.id === preset && item.installed)
  const draft = hostId === null ? null : newAssistantForm(workspace, name, hostId, preset, inspection)
  const installingLock = useRef(false)

  // 每份结果绑定主机和登记版本，切换时立即隐藏上一台主机的检测结果。
  useEffect(() => {
    if (!valid || hostId === null) return
    let cancelled = false
    const timer = setTimeout(() => {
      hostEnvironments(revision, hostId).then(result => {
        if (!cancelled) setState({ key, result })
      }).catch(error => {
        if (cancelled) return
        setState({ key, error: errorText(error, '主机检测失败') })
        if (error instanceof ApiError && error.status === 409) void reload()
      })
    }, 80)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [key, valid, hostId, revision, reload])

  const selectHost = (id: string | null) => {
    setHostId(id)
    setPreset('')
    setMessage('')
    setInstall(undefined)
    setDeleting(false)
  }
  const showHosts = () => {
    setMode('hosts')
    setMessage('')
    if (!valid) setHostForm(null)
  }
  const editHost = async (next: AcpHost) => {
    const updated = hostForm ? hosts.map(item => item.id === hostForm.id ? next : item) : [...hosts, next]
    const ok = await save(updated, profiles)
    if (ok) {
      setHostForm(undefined)
      selectHost(next.id)
      toast.success(`已保存「${next.name}」`)
    }
  }
  const removeHost = async () => {
    if (!host || usage || disabled) return
    if (await save(hosts.filter(item => item.id !== host.id), profiles)) {
      selectHost('')
      toast.success(`已删除「${host.name}」`)
    }
  }
  const installEnvironment = async () => {
    if (!install || !valid || hostId === null || disabled || installingLock.current) return
    installingLock.current = true
    setInstalling(install.id)
    setInstall(undefined)
    setMessage('')
    try {
      const result = await hostEnvironments(revision, hostId, install.id)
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
    if (!draft || !valid || disabled) return
    const error = profileFormError(draft, workspace)
    if (error) return setMessage(error)
    const next = sanitizeProfile(draft)
    if (await save(hosts, [...profiles, next])) {
      toast.success(`已新增「${next.name}」，测试连接后可在列表上线`)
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
  return <Dialog open onOpenChange={open => { if (!open && !busy) onClose() }}>
    <DialogContent showCloseButton={!busy} className={cn('grid-cols-[minmax(0,1fr)] gap-5', managing ? 'sm:max-w-[min(52rem,calc(100%-2rem))]' : 'sm:max-w-[min(44rem,calc(100%-2rem))]')}>
      <DialogHeader>
        <DialogTitle>{managing ? '主机管理' : '新增助手'}</DialogTitle>
        <DialogDescription>{managing ? '选择主机，检测并准备这台主机的 Agent 运行环境。' : '选择已检测到的运行环境。新助手默认下线，可在列表中配置和测试。'}</DialogDescription>
      </DialogHeader>
      {managing ? <div className="grid min-w-0 gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="min-w-0 flex-1 basis-56"><HostSelect hosts={hosts} hostId={hostId} onSelect={selectHost} local disabled={disabled} /></div>
          <Button type="button" variant="outline" disabled={disabled} onClick={() => setHostForm(null)}><Plus data-icon="inline-start" />新增主机</Button>
        </div>
        {valid && <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>{host ? hostUsageText(usage) : `内置主机 · ${usage} 个托管助手`}</span>
          {host && <div className="flex gap-1"><Button type="button" size="xs" variant="ghost" disabled={disabled} onClick={() => setHostForm(host)}><Pencil data-icon="inline-start" />编辑</Button>
            <Button type="button" size="xs" variant="ghost" disabled={disabled || usage > 0} title={usage ? '请先迁移或删除使用此主机的助手' : '删除主机'} onClick={() => setDeleting(true)}><Trash2 data-icon="inline-start" />删除</Button></div>}
        </div>}
      </div> : <>
        <Tabs value={hostId === '' ? 'local' : 'remote'} onValueChange={value => selectHost(value === 'local' ? '' : hosts[0]?.id ?? null)}>
          <TabsList className="w-full" aria-label="助手类型">
            <TabsTrigger value="local" disabled={disabled}><Monitor />本地助手</TabsTrigger>
            <TabsTrigger value="remote" disabled={disabled}><Server />远程助手</TabsTrigger>
          </TabsList>
        </Tabs>
        {hostId !== '' && (hosts.length ? <Field><FieldLabel>远程主机</FieldLabel>
          <HostSelect hosts={hosts} hostId={hostId} onSelect={selectHost} local={false} disabled={disabled} /></Field>
          : <EmptyState icon={<Server />} title="还没有远程主机" desc="请先添加 SSH 主机或 WSL 发行版。"
            action={<Button type="button" variant="outline" disabled={disabled} onClick={showHosts}><Plus data-icon="inline-start" />添加远程主机</Button>} />)}
      </>}
      {valid && <Frame spacing="sm">
        <FrameHeader className="gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <FrameTitle>{managing ? 'Agent 运行环境' : '助手预设'}</FrameTitle>
              {inspection && <Badge variant="outline" className="tabular-nums">已检测到 {inspection.environments.filter(item => item.installed).length} 项</Badge>}
            </div>
            <div className="flex items-center gap-1">
              {!managing && <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={showHosts}>主机管理</Button>}
              <Button type="button" variant="ghost" size="sm" disabled={disabled || !current} onClick={retryInspection}><RefreshCw data-icon="inline-start" />重新检测</Button>
            </div>
          </div>
          <FrameDescription>{managing ? '安装或选择环境后，可继续新增助手。' : '选择一个已检测到的环境作为助手预设。'}</FrameDescription>
        </FrameHeader>
        <FramePanel className="flex min-w-0 flex-col gap-3">
          {!current && <EnvironmentLoading />}
          {current?.error && <Alert variant="destructive">
            <AlertTitle>运行环境检测失败</AlertTitle>
            <AlertDescription>{current.error}</AlertDescription>
            <AlertAction><Button type="button" variant="outline" size="sm" disabled={disabled} onClick={retryInspection}>重试</Button></AlertAction>
          </Alert>}
          {inspection && (managing
            ? <EnvironmentList entries={inspection.environments} locked={disabled} installing={installing} onUse={useEnvironment} onInstall={setInstall} />
            : <EnvironmentChoices entries={inspection.environments} selected={preset} onSelect={useEnvironment} />)}
          {installing && <Alert variant="info" role="status">
            <Spinner />
            <AlertTitle>正在安装</AlertTitle>
            <AlertDescription>完成后将自动重新检测，请保持此页面打开。</AlertDescription>
          </Alert>}
          {host && inspection && !inspection.defaultCwd && <Alert variant="destructive">
            <AlertTitle>未取得工作目录</AlertTitle>
            <AlertDescription>请检查主目录后重新检测。</AlertDescription>
          </Alert>}
        </FramePanel>
      </Frame>}
      {!valid && hostId !== null && <Alert variant="destructive"><AlertTitle>主机已变更</AlertTitle><AlertDescription>请重新选择主机。</AlertDescription></Alert>}
      {!managing && <Field><FieldLabel htmlFor="acp-create-name">助手名称</FieldLabel>
        <Input id="acp-create-name" maxLength={ACP_NAME_MAX} disabled={disabled} placeholder={selected ? `例如：${selected.name} 开发助手` : '例如：代码复核助手'} value={name}
          onChange={event => { setName(event.target.value); setMessage('') }} onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) void create() }} />
      </Field>}
      {message && <Alert variant="destructive"><AlertTitle>操作未完成</AlertTitle><AlertDescription className="wrap-anywhere">{message}</AlertDescription></Alert>}
      <DialogFooter>
        {managing ? <Button type="button" variant="outline" disabled={busy} onClick={() => { if (initialMode === 'create') { setMode('create'); setMessage('') } else onClose() }}>{initialMode === 'create' ? '返回新增助手' : '完成'}</Button> : <>
          <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>取消</Button>
          <Button type="button" disabled={disabled || !valid || !draft || !name.trim()} onClick={() => void create()}>
            {saving && <Spinner data-icon="inline-start" />}{saving ? '创建中…' : '创建助手'}
          </Button>
        </>}
      </DialogFooter>
      {hostForm !== undefined && <AcpHostForm host={hostForm} workspace={workspace} locked={disabled} onSave={next => void editHost(next)} onCancel={() => { setHostForm(undefined); if (!valid) setMode('create') }} />}
      {deleting && host && <AlertDialog open onOpenChange={open => { if (!open && !disabled) setDeleting(false) }}>
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogMedia className="bg-destructive/10 text-destructive"><Trash2 /></AlertDialogMedia>
            <AlertDialogTitle>删除主机？</AlertDialogTitle>
            <AlertDialogDescription className="wrap-anywhere">确定移除「{target}」的登记？已安装的环境会保留。</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel variant="ghost" disabled={disabled}>取消</AlertDialogCancel>
            <AlertDialogAction variant="destructive" disabled={disabled || usage > 0} onClick={event => { event.preventDefault(); void removeHost() }}>
              {saving ? <Spinner data-icon="inline-start" /> : <Trash2 data-icon="inline-start" />}{saving ? '删除中…' : '确认删除'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>}
      {install && <Dialog open onOpenChange={open => { if (!open) setInstall(undefined) }}>
        <DialogContent className="sm:max-w-[min(34rem,calc(100%-2rem))]"><DialogHeader>
          <DialogTitle>{install.installPackages.length ? `安装 ${install.name}` : `${install.name} 安装说明`}</DialogTitle>
          <DialogDescription className="wrap-anywhere">目标主机 · {target}</DialogDescription>
        </DialogHeader>
        {install.installPackages.length > 0 && <div className="grid gap-2"><p>将在该主机使用 npm 全局安装以下软件包，完成后自动复检。</p>
          <CodeWindow><ul className="flex flex-col gap-1">{install.installPackages.map(pkg => <li key={pkg}>{pkg}</li>)}</ul></CodeWindow>
        </div>}
        <p className="text-sm leading-6 wrap-anywhere text-muted-foreground">{install.instructions}</p>
        <DialogFooter><Button type="button" variant="ghost" onClick={() => setInstall(undefined)}>{install.installPackages.length ? '取消' : '知道了'}</Button>
          {install.installPackages.length > 0 && <Button type="button" disabled={disabled} onClick={() => void installEnvironment()}>确认安装</Button>}
        </DialogFooter></DialogContent>
      </Dialog>}
    </DialogContent>
  </Dialog>
}
