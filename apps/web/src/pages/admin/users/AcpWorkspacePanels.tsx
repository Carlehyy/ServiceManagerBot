import { createContext, useContext, useEffect, useRef, useState, type Ref, type ReactNode } from 'react'
import { useDraftExit } from './DraftExit'
import { IconTile } from '@/components/reui/icon-tile'
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { ChevronDown, KeyRound, Monitor, Settings2, Users, CheckCircle2, Ellipsis, Pencil, Plug, Plus, Trash2, XCircle } from 'lucide-react'
import { toast } from 'sonner'
import { ApiError } from '@/lib/api'
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { Spinner } from '@/components/spinner'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogMedia, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { AlertDialogContent } from '@/components/dialog-content'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { EmployeeCatalogContext } from '../digital-employee/useEmployeeCatalog'
import { employeeModels, modelLabel } from '../digital-employee/digitalEmployeeApi'
import { errorText } from './policyView'
import { AcpPairingDialog } from './AcpPairingDialog'
import { AcpSetupDialog, HostConnectionHint } from './AcpSetupDialog'
import { AcpCwdInput } from './AcpCwdInput'
import {
  selectableModels, ACP_NAME_MAX, acpNodeOnline, acpNodeState, acpNodeStatus, hostCwdError, hostsForAssistant,
  presetsForHost, profileFormError, profileFormFrom, putAssistantSharing, putWelinkIdentity, putWorkspace, sanitizeProfile,
  testAcpAgent, testModelsText, testOutcomeText, welinkCredentialsError, welinkCredentialsValue,
  type ProfileFormState, type AcpHostInput, type AcpProfile, type AcpProfileInput, type AcpTestOutcome, type AcpWorkspaceView,
} from './acpWorkspace'

export type AcpSaveResult = 'success' | 'error' | 'conflict'

interface WorkspaceContext {
  workspace: AcpWorkspaceView
  locked: boolean
  saving: boolean
  save: (hosts: AcpHostInput[], profiles: AcpProfileInput[], toggleId?: string, enabled?: boolean) => Promise<AcpSaveResult>
  saveIdentity: (agentId: string, profile: AcpProfileInput, ak: string, sk: string) => Promise<AcpSaveResult>
  saveSharing: (agentId: string, shared: boolean) => Promise<AcpSaveResult>
  reload: () => Promise<void>
}
const Context = createContext<WorkspaceContext | null>(null)

export function AcpWorkspaceProvider({ workspace, disabled, onChange, children }: {
  workspace: AcpWorkspaceView
  disabled: boolean
  onChange: () => Promise<void>
  children: ReactNode
}) {
  const [saving, setSaving] = useState(false)
  const saveLock = useRef(false)
  const locked = disabled || saving || workspace.status === 'invalid' || workspace.agentRegistryStatus === 'invalid'
  const execute = async (request: () => Promise<unknown>): Promise<AcpSaveResult> => {
    if (locked || saveLock.current) return 'error'
    saveLock.current = true
    setSaving(true)
    try {
      await request()
      await onChange()
      return 'success'
    } catch (error) {
      toast.error(errorText(error, '助手登记保存失败'))
      if (error instanceof ApiError && error.status === 409) {
        await onChange()
        return 'conflict'
      }
      return 'error'
    } finally {
      saveLock.current = false
      setSaving(false)
    }
  }
  const save: WorkspaceContext['save'] = (hosts, profiles, toggleId, enabled) =>
    execute(() => putWorkspace(workspace, hosts, profiles, toggleId, enabled))
  const saveIdentity: WorkspaceContext['saveIdentity'] = (agentId, profile, ak, sk) =>
    execute(() => putWelinkIdentity(workspace, agentId, profile, ak, sk))
  const saveSharing: WorkspaceContext['saveSharing'] = (agentId, shared) =>
    execute(() => putAssistantSharing(workspace, agentId, shared))
  return <Context.Provider value={{ workspace, locked, saving, save, saveIdentity, saveSharing, reload: onChange }}>{children}</Context.Provider>
}

export function PairFirstComputer() {
  const ctx = useContext(Context)
  const [open, setOpen] = useState(false)
  if (!ctx) return null
  return <>
    <Button type="button" size="sm" disabled={ctx.locked} onClick={() => setOpen(true)}>
      <Plus data-icon="inline-start" />添加电脑
    </Button>
    {open && <AcpPairingDialog daemon={ctx.workspace.daemon} onClose={() => setOpen(false)} onPaired={ctx.reload} />}
  </>
}

export function ComputersTab({ onCreated, active }: { onCreated: () => void; active: boolean }) {
  const ctx = useContext(Context)
  return ctx && <AcpSetupDialog {...ctx} initialMode="hosts" inline active={active} onClose={onCreated} />
}

export function AcpWorkspaceActions({ onCreated, initialMode, onInitialModeHandled }: {
  onCreated?: () => void
  initialMode?: 'create' | null
  onInitialModeHandled?: () => void
}) {
  const ctx = useContext(Context)
  const [mode, setMode] = useState<'create' | null>(null)
  useEffect(() => {
    if (!initialMode) return
    setMode(initialMode)
    onInitialModeHandled?.()
  }, [initialMode, onInitialModeHandled])
  if (!ctx) return null
  return <div className="flex flex-wrap items-center gap-2">
    <Button type="button" disabled={ctx.locked} onClick={() => setMode('create')}><Plus data-icon="inline-start" />新增助手</Button>
    {mode && <AcpSetupDialog {...ctx} initialMode={mode} onClose={() => setMode(null)} onCreated={onCreated} />}
  </div>
}

function AssistantModelSelect({ compact, offline, profile, workspace, changed, saving, value, onChange }: {
  compact: boolean; offline: boolean; profile: AcpProfile; workspace: AcpWorkspaceView; changed: boolean; saving: boolean
  value: string; onChange: (model: string) => void
}) {
  const catalog = useContext(EmployeeCatalogContext)
  const disabledAgent = workspace.offlineAgentIds.includes(profile.id)
  const useCatalog = compact && !!catalog?.state && !disabledAgent
  const [models, setModels] = useState<string[]>()
  const [failed, setFailed] = useState(false)
  const [attempt, retry] = useState(0)
  // 停用助手要通过连接测试取模型。打开侧栏时只读配置，避免与能力清单争用电脑。
  const deferred = compact && disabledAgent && attempt === 0
  useEffect(() => {
    if (useCatalog || offline || deferred) return
    const controller = new AbortController()
    const load = async () => {
      // 停用的助手不开放聊天接口，使用配置页已有的连接测试读取清单。
      if (disabledAgent) {
        const result = await testAcpAgent(workspace, profile.id)
        if (!result.ok) throw Error()
        return result.models
      }
      return employeeModels(profile.id, controller.signal)
    }
    setFailed(false)
    setModels(undefined)
    void load().then(ids => {
      if (!controller.signal.aborted) setModels(selectableModels(ids))
    }).catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [workspace, profile.id, attempt, useCatalog, offline, deferred, disabledAgent])
  const available = useCatalog ? catalog.state?.ids && selectableModels(catalog.state.ids) : models
  const options = changed || offline ? [] : available ?? []
  const loadFailed = useCatalog ? !!catalog.state?.error : failed
  return <Field data-disabled={saving || undefined}>
    <FieldLabel htmlFor="assistant-model">{compact ? '默认模型' : '模型（可选）'}</FieldLabel>
    <Select value={value || '__default__'} disabled={saving || changed}
      onOpenChange={open => { if (open && deferred && !offline) retry(1) }}
      onValueChange={id => onChange(id === '__default__' ? '' : id)}>
      <SelectTrigger id="assistant-model" className="w-full"><SelectValue /></SelectTrigger>
      <SelectContent position="popper"><SelectGroup>
        <SelectItem value="__default__">助手默认</SelectItem>
        {compact && !offline && !available && !loadFailed && !deferred && <SelectLabel>正在读取模型…</SelectLabel>}
        {value && !options.includes(value) && <SelectItem value={value}>{value}（已配置）</SelectItem>}
        {options.map(id => <SelectItem key={id} value={id}>{modelLabel(id)}</SelectItem>)}
      </SelectGroup></SelectContent>
    </Select>
    {changed ? <FieldDescription>{compact ? '保存运行环境后可选择模型。' : '保存电脑或 Agent 的更改后，重新打开配置选择模型。'}</FieldDescription>
      : offline ? <FieldDescription>电脑离线，连接后可读取模型。</FieldDescription>
      : deferred ? null
      : loadFailed ? <div className="flex items-center gap-2"><FieldError>无法读取模型列表</FieldError>
        <Button type="button" variant="outline" size="sm" onClick={() => useCatalog ? catalog.refresh() : retry(n => n + 1)}>重试</Button></div>
      : !available ? <FieldDescription role="status">正在读取模型…</FieldDescription>
      : !available.length && <FieldDescription>助手未报告可选模型。</FieldDescription>}
  </Field>
}

/** 助手管理弹窗与数字员工侧栏共用字段、电脑联动和凭据校验。 */
export function assistantFields({ workspace, profile, saving, form, setForm, ak, sk, setAk, setSk, akInput, skInput, compact = false }: {
  workspace: AcpWorkspaceView; profile: AcpProfile; saving: boolean
  form: ProfileFormState; setForm: (form: ProfileFormState) => void
  ak: string; sk: string; setAk: (value: string) => void; setSk: (value: string) => void
  akInput: Ref<HTMLInputElement>; skInput: Ref<HTMLInputElement>; compact?: boolean
}) {
  const availableHosts = hostsForAssistant(workspace.hosts, profile)
  const selectedNode = acpNodeState(workspace.nodes, form.hostId)
  const connected = acpNodeOnline(acpNodeState(workspace.nodes, profile.hostId))
  const os = availableHosts.find(item => item.id === form.hostId)?.os ?? 'windows'
  const cwdError = hostCwdError(form.cwd, os)
  const credentialsUnavailable = workspace.secretsStatus === 'unavailable' || profile.welinkConfigured === null
  const credentialsError = credentialsUnavailable ? null : welinkCredentialsError(ak, sk)
  const options = presetsForHost(workspace.presets, form.hostId)
  const changeHost = (hostId: string) => {
    const preset = presetsForHost(workspace.presets, hostId).some(item => item.id === form.preset) ? form.preset : ''
    const original = profile.hostId === hostId
    setForm({ ...form, hostId, preset, cwd: original ? profile.cwd : '', model: original ? profile.model ?? '' : '' })
  }
  const environment = <div className={compact ? 'grid min-w-0 gap-3' : 'grid min-w-0 gap-4 sm:grid-cols-2'}>
    <Field data-disabled={saving || undefined}><FieldLabel htmlFor="assistant-location">电脑</FieldLabel>
      <Select value={form.hostId} disabled={saving} onValueChange={changeHost}>
        <SelectTrigger id="assistant-location" className="w-full min-w-0"><SelectValue placeholder="选择电脑" /></SelectTrigger>
        <SelectContent position="popper"><SelectGroup>
          {availableHosts.map(host => {
            const status = acpNodeStatus(acpNodeState(workspace.nodes, host.id))
            return <SelectItem key={host.id} value={host.id}>
              <span className="flex min-w-0 items-center gap-2">
                <span className="truncate">{host.name}</span>
                <Badge variant={status.variant}>{status.label}</Badge>
              </span>
            </SelectItem>
          })}
        </SelectGroup></SelectContent>
      </Select>
      {form.hostId !== profile.hostId && <FieldDescription>改绑不改变归属，请重新选择工作目录和模型。</FieldDescription>}
      {!availableHosts.length && <FieldDescription>该归属账号没有可用电脑，请先添加电脑。</FieldDescription>}
      {form.hostId && <HostConnectionHint node={selectedNode} />}
    </Field>
    <Field data-disabled={saving || undefined}><FieldLabel htmlFor="assistant-preset">Agent</FieldLabel>
      <Select value={form.preset} disabled={saving} onValueChange={preset => setForm({ ...form, preset, model: '' })}>
        <SelectTrigger id="assistant-preset" className="w-full"><SelectValue placeholder="选择 Agent" /></SelectTrigger>
        <SelectContent position="popper"><SelectGroup>{options.map(item => <SelectItem key={item.id} value={item.id}>{item.name}</SelectItem>)}</SelectGroup></SelectContent>
      </Select>
    </Field>
  </div>
  const directory = <Field data-disabled={saving || undefined} data-invalid={Boolean(form.cwd.trim() && cwdError) || undefined}><FieldLabel htmlFor="assistant-cwd">{compact ? '默认工作目录' : '工作目录'}</FieldLabel>
    <AcpCwdInput posix={os !== 'windows'} id="assistant-cwd" value={form.cwd} hostId={form.hostId} online={acpNodeOnline(selectedNode)} disabled={saving}
      className="font-mono" spellCheck={false} placeholder="C:\\work\\project"
      aria-invalid={Boolean(form.cwd.trim() && cwdError) || undefined} aria-describedby={form.cwd.trim() && cwdError ? 'assistant-cwd-description assistant-cwd-error' : 'assistant-cwd-description'}
      onChange={value => setForm({ ...form, cwd: value })} />
    <FieldDescription id="assistant-cwd-description" className={compact ? 'sr-only' : undefined}>{os === 'windows' ? '从这台电脑的目录里逐级选择，或直接输入绝对路径' : '浏览目录或输入以 / 开头的绝对路径'}；更换电脑后需重新填写。</FieldDescription>
    {form.cwd.trim() && cwdError && <FieldError id="assistant-cwd-error">{cwdError}</FieldError>}
  </Field>
  const model = <AssistantModelSelect compact={compact} offline={compact && !connected} profile={profile} workspace={workspace} saving={saving}
    changed={form.hostId !== profile.hostId || form.preset !== profile.preset}
    value={form.model} onChange={model => setForm({ ...form, model })} />
  const identity = <>
    {credentialsUnavailable && <Alert variant="warning"><AlertTitle>WeLink 凭据状态不可读</AlertTitle>
      <AlertDescription>服务端暂时无法确认凭据状态，因此不能更换 AK/SK。电脑、Agent、普通配置保存和测试连接仍可使用。请保留凭据文件并联系管理员从备份恢复，不要删除或移走，否则已保存的 WeLink 凭据会丢失。</AlertDescription></Alert>}
    <FieldGroup>
      <div className={compact ? 'grid min-w-0 gap-3' : 'grid min-w-0 gap-4 sm:grid-cols-2'}>
        <Field data-disabled={saving || credentialsUnavailable || undefined} data-invalid={Boolean(sk.trim() && !ak.trim()) || undefined}><FieldLabel htmlFor="assistant-welink-ak">Access Key</FieldLabel>
          <Input ref={akInput} id="assistant-welink-ak" type="password" autoComplete="off" spellCheck={false} disabled={saving || credentialsUnavailable} value={ak}
            aria-invalid={Boolean(sk.trim() && !ak.trim()) || undefined} aria-describedby={credentialsError ? 'assistant-welink-description assistant-welink-error' : 'assistant-welink-description'}
            onChange={event => setAk(event.target.value)} placeholder={credentialsUnavailable ? '凭据状态不可读' : profile.welinkConfigured ? '留空保留现有 AK' : '输入 AK'} />
        </Field>
        <Field data-disabled={saving || credentialsUnavailable || undefined} data-invalid={Boolean(ak.trim() && !sk.trim()) || undefined}><FieldLabel htmlFor="assistant-welink-sk">Secret Key</FieldLabel>
          <Input ref={skInput} id="assistant-welink-sk" type="password" autoComplete="new-password" spellCheck={false} disabled={saving || credentialsUnavailable} value={sk}
            aria-invalid={Boolean(ak.trim() && !sk.trim()) || undefined} aria-describedby={credentialsError ? 'assistant-welink-description assistant-welink-error' : 'assistant-welink-description'}
            onChange={event => setSk(event.target.value)} placeholder={credentialsUnavailable ? '凭据状态不可读' : profile.welinkConfigured ? '留空保留现有 SK' : '输入 SK'} />
        </Field>
      </div>
      <FieldDescription id="assistant-welink-description">凭据不会回显。两项都留空则不修改；更换时必须同时填写，并与上述配置一次性保存。</FieldDescription>
      {credentialsError && <FieldError id="assistant-welink-error">{credentialsError}</FieldError>}
    </FieldGroup>
  </>
  return { environment, directory, model, identity, credentialsUnavailable, credentialsError, connected }
}

/** 助手配置对话框：导出供静态渲染测试直接断言表单文案与字段。 */
export function ConfigureDialog({ agent, profile, ctx, close, returnFocusTo }: {
  returnFocusTo?: () => HTMLElement | null
  agent: { id: string; name: string }
  profile: AcpProfile
  ctx: WorkspaceContext
  close: () => void
}) {
  const { workspace, locked, saving, save, saveIdentity } = ctx
  const [form, setForm] = useState(() => profileFormFrom(profile))
  const [ak, setAk] = useState('')
  const [sk, setSk] = useState('')
  const akInput = useRef<HTMLInputElement>(null)
  const skInput = useRef<HTMLInputElement>(null)
  const [error, setError] = useState('')
  const [identityOpen, setIdentityOpen] = useState(false)
  const original = profileFormFrom(profile)
  const dirty = Boolean(ak || sk || (Object.keys(form) as (keyof typeof form)[]).some(key => form[key] !== original[key]))
  const exit = useDraftExit(close, dirty)
  const fields = assistantFields({ workspace, profile, saving, form, setForm: next => { setForm(next); setError('') }, ak, sk, setAk, setSk, akInput, skInput })
  const { credentialsUnavailable, credentialsError } = fields
  useEffect(() => {
    if (credentialsUnavailable) { setAk(''); setSk('') }
  }, [credentialsUnavailable])
  const submit = async () => {
    const profileError = profileFormError(form, workspace, agent.id)
    if (profileError) return setError(profileError)
    if (credentialsError) {
      setError('')
      const missingInput = ak.trim() ? skInput : akInput
      setIdentityOpen(true)
      requestAnimationFrame(() => missingInput.current?.focus())
      return
    }
    const next = sanitizeProfile(form)
    const credentials = welinkCredentialsValue(ak, sk)
    if (credentials && credentialsUnavailable) return setError('WeLink 凭据状态不可读，暂不能更换凭据；其他配置仍可保存。')
    const result = credentials
      ? await saveIdentity(agent.id, next, credentials.ak, credentials.sk)
      : await save(workspace.hosts, workspace.profiles.map(item => item.id === agent.id ? next : item))
    if (result === 'success') {
      toast.success(`「${next.name}」配置已保存`)
      close()
    } else if (result === 'conflict') {
      setError('工作区已刷新。请核对最新配置，再重新保存；WeLink 凭据需重新填写。')
      setAk('')
      setSk('')
    }
  }
  return <Dialog open onOpenChange={open => { if (!open && !saving) exit.requestClose() }}>
    <DialogContent returnFocusTo={returnFocusTo} showCloseButton={!saving} className="flex max-h-[calc(100dvh-2rem)] flex-col overflow-hidden sm:max-w-[min(44rem,calc(100%-2rem))]">
      <DialogHeader className="shrink-0">
        <div className="flex items-center gap-3 pe-7">
          <IconTile variant="frame" size="sm"><Settings2 /></IconTile>
          <div className="min-w-0 text-start">
            <DialogTitle className="wrap-anywhere">助手配置 · {agent.name}</DialogTitle>
            <DialogDescription className="truncate" title={agent.id}>{agent.id}</DialogDescription>
          </div>
        </div>
      </DialogHeader>
      <form className="flex min-h-0 min-w-0 flex-1 flex-col gap-5" onSubmit={event => { event.preventDefault(); void submit() }} onChange={() => setError('')}>
        {/* 表单正文单独滚动：手机上整张表单比屏幕高，标题与保存按钮要一直够得着。 */}
        <FieldGroup className="-mx-1 -my-1 min-h-0 w-auto flex-1 gap-5 overflow-y-auto overscroll-contain px-1 py-1">
          <div className="flex flex-col gap-3">
            <Field data-disabled={saving || undefined}><FieldLabel htmlFor="assistant-name">助手名称</FieldLabel>
              <Input id="assistant-name" maxLength={ACP_NAME_MAX} disabled={saving} value={form.name} onChange={event => setForm({ ...form, name: event.target.value })} />
            </Field>
          </div>
          <Frame spacing="sm">
            <FrameHeader><FrameTitle className="flex items-center gap-2"><Monitor aria-hidden className="size-4" />运行环境</FrameTitle></FrameHeader>
            <FramePanel>
              <FieldGroup className="gap-4">
                {fields.environment}
                {fields.directory}
                {fields.model}
              </FieldGroup>
            </FramePanel>
          </Frame>
          <Collapsible open={identityOpen || credentialsUnavailable} onOpenChange={setIdentityOpen}>
            <div className="flex flex-wrap items-center gap-2">
              <KeyRound aria-hidden className="size-4 text-muted-foreground" />
              <span className="font-medium">WeLink 身份</span>
              <Badge variant={credentialsUnavailable ? 'warning-light' : profile.welinkConfigured ? 'success-light' : 'outline'}>{credentialsUnavailable ? '状态不可读' : profile.welinkConfigured ? '已配置' : '未配置'}</Badge>
              {!credentialsUnavailable && <CollapsibleTrigger asChild>
                <Button type="button" size="sm" variant="ghost" className="ml-auto">
                  {identityOpen ? '收起' : ak || sk ? '继续填写' : profile.welinkConfigured ? '更换凭据' : '填写凭据'}<ChevronDown data-icon="inline-end" />
                </Button>
              </CollapsibleTrigger>}
            </div>
            <CollapsibleContent><div className="flex flex-col gap-3 pt-3">
              {fields.identity}
            </div></CollapsibleContent>
          </Collapsible>
        </FieldGroup>
        {error && <FieldError>{error}</FieldError>}
        <DialogFooter>
          {dirty && <div className="mr-auto flex items-center"><Badge variant="warning-light">尚未保存</Badge></div>}
          <Button type="button" variant="ghost" disabled={saving} onClick={exit.requestClose}>取消</Button>
          <Button type="submit" disabled={locked}>{saving && <Spinner data-icon="inline-start" />}{saving ? '保存中…' : '保存配置'}</Button></DialogFooter>
      </form>
      {exit.confirmation}
    </DialogContent>
  </Dialog>
}

export function AcpEnableControl({ agentId, readOnly = false, initialEnabled, onDismiss }: { agentId: string; readOnly?: boolean; initialEnabled?: boolean; onDismiss?: () => void }) {
  const ctx = useContext(Context)
  const [pendingEnabled, setPendingEnabled] = useState<boolean | null>(initialEnabled ?? null)
  const [notice, setNotice] = useState('')
  if (!ctx) return null
  const { workspace, locked, save, saving } = ctx
  const agent = workspace.agents.find(item => item.id === agentId)
  const name = agent?.name ?? agentId
  const offline = workspace.sharedProfiles?.find(item => item.id === agentId)?.offline ?? workspace.offlineAgentIds.includes(agentId)
  if (readOnly) return <Badge variant={offline ? 'outline' : 'success-light'}>{offline ? '已停用' : '已启用'}</Badge>
  const close = () => {
    if (saving) return
    setPendingEnabled(null)
    onDismiss?.()
    setNotice('')
  }
  const confirm = async () => {
    if (pendingEnabled === null) return
    const enabled = pendingEnabled
    const result = await save(workspace.hosts, workspace.profiles, agentId, enabled)
    if (result === 'success') {
      toast.success(`「${name}」已${enabled ? '启用' : '停用'}`)
      setPendingEnabled(null)
      setNotice('')
    } else if (result === 'conflict') {
      setNotice('工作区已刷新，请核对最新状态后再次确认。')
    }
  }
  return <div className="inline-flex items-center justify-center gap-2">
    {!onDismiss && <><Switch size="sm" checked={!offline} disabled={locked} aria-label={`${offline ? '启用' : '停用'}助手 ${name}`} onCheckedChange={enabled => { setPendingEnabled(enabled); setNotice('') }} />
    <Badge variant={offline ? 'outline' : 'success-light'}>{offline ? '已停用' : '已启用'}</Badge></>}
    <AlertDialog open={pendingEnabled !== null} onOpenChange={open => { if (!open) close() }}>
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogMedia className={pendingEnabled ? undefined : 'bg-destructive/10 text-destructive'}>{pendingEnabled ? <CheckCircle2 /> : <XCircle />}</AlertDialogMedia>
          <AlertDialogTitle>{pendingEnabled ? '启用助手' : '停用助手'}</AlertDialogTitle>
          <AlertDialogDescription className="wrap-anywhere">{pendingEnabled
            ? `确定启用「${name}」？启用后助手将开始接收请求。`
            : `确定停用「${name}」？配置会保留，停用后不再接收请求。`}</AlertDialogDescription>
        </AlertDialogHeader>
        {notice && <Alert variant="warning"><AlertDescription>{notice}</AlertDescription></Alert>}
        <AlertDialogFooter>
          <AlertDialogCancel variant="ghost" disabled={saving} onClick={close}>取消</AlertDialogCancel>
          <AlertDialogAction variant={pendingEnabled ? 'default' : 'destructive'} disabled={locked} onClick={event => { event.preventDefault(); void confirm() }}>
            {saving && <Spinner data-icon="inline-start" />}{saving ? '提交中…' : pendingEnabled ? '确认启用' : '确认停用'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </div>
}

export function sharingImpact(enable: boolean) {
  return enable
    ? '全体成员可以在「数字员工」里和这个助手对话。助手仍运行在你的电脑上，使用你的 Agent 登录，需要授权的操作一律自动拒绝。'
    : '其他成员将不能再通过共享使用这个助手，你仍可继续使用。'
}

export function AcpShareControl({ agentId }: { agentId: string }) {
  const ctx = useContext(Context)
  const [pending, setPending] = useState<boolean | null>(null)
  const [notice, setNotice] = useState('')
  if (!ctx) return null
  const { workspace, locked, saving, saveSharing } = ctx
  const profile = workspace.profiles.find(item => item.id === agentId)
  if (!profile) return <Badge variant="outline">未共享</Badge>
  if (workspace.sharingEnabled !== true && profile.canShare !== true) return <Badge variant="outline">仅所有者可共享</Badge>
  const confirm = async () => {
    if (pending === null || locked) return
    const shared = pending
    const result = await saveSharing(agentId, shared)
    if (result === 'success') {
      toast.success(`「${profile.name}」已${shared ? '开启' : '关闭'}共享`)
      setPending(null)
      setNotice('')
    } else if (result === 'conflict') setNotice('助手配置已更新，请核对最新状态后重试。')
  }
  return <div className="inline-flex flex-col items-center gap-1">
    <div className="inline-flex items-center justify-center gap-2">
      <Switch size="sm" checked={profile.shared === true} disabled={locked} aria-label={`${profile.shared ? '关闭' : '开启'}共享 ${profile.name}`} onCheckedChange={checked => { setPending(checked); setNotice('') }} />
      <Badge variant={profile.shared ? 'info-light' : 'outline'}>{profile.shared ? '我共享的' : '未共享'}</Badge>
    </div>
    <AlertDialog open={pending !== null} onOpenChange={open => { if (!open && !saving) setPending(null) }}>
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogMedia><Users /></AlertDialogMedia>
          <AlertDialogTitle className="wrap-anywhere">{pending ? '共享' : '停止共享'}「{profile.name}」？</AlertDialogTitle>
          <AlertDialogDescription>{sharingImpact(pending === true)}</AlertDialogDescription>
        </AlertDialogHeader>
        {notice && <Alert variant="warning"><AlertDescription>{notice}</AlertDescription></Alert>}
        <AlertDialogFooter>
          <AlertDialogCancel variant="ghost" disabled={saving}>取消</AlertDialogCancel>
          <AlertDialogAction disabled={locked} onClick={event => { event.preventDefault(); void confirm() }}>
            {saving && <Spinner data-icon="inline-start" />}{pending ? '确认共享' : '停止共享'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </div>
}

export function TestConnectionActions({ testing, outcome, onClose, onRetry }: {
  testing: boolean
  outcome?: AcpTestOutcome
  onClose: () => void
  onRetry: () => void
}) {
  return <>
    <Button type="button" variant="ghost" onClick={onClose}>关闭</Button>
    {!testing && outcome && <Button type="button" onClick={onRetry}>重新测试</Button>}
  </>
}

export function AcpRowActions({ agentId, onDismiss, labeled }: { agentId: string; onDismiss?: () => void; labeled?: boolean }) {
  const ctx = useContext(Context)
  const [dialog, setDialog] = useState<'config' | 'delete' | null>(onDismiss ? 'delete' : null)
  const [testOpen, setTestOpen] = useState(false)
  const [testing, setTesting] = useState(false)
  const [outcome, setOutcome] = useState<AcpTestOutcome>()
  const [message, setMessage] = useState('')
  const testSequence = useRef(0)
  const trigger = useRef<HTMLButtonElement>(null)
  const returnFocusTo = () => trigger.current
  useEffect(() => () => { testSequence.current++ }, [])
  if (!ctx) return null
  const { workspace, locked, save, saving } = ctx
  const agent = workspace.agents.find(item => item.id === agentId) ?? { id: agentId, name: agentId }
  const name = agent.name
  const profile = workspace.profiles.find(item => item.id === agentId)
  const readOnlyShared = workspace.sharedProfiles?.some(item => item.id === agentId) === true
  const connect = async () => {
    const request = ++testSequence.current
    setTestOpen(true)
    setTesting(true)
    setOutcome(undefined)
    const result = await testAcpAgent(workspace, agentId)
    if (request !== testSequence.current) return
    setOutcome(result)
    setTesting(false)
  }
  const closeTest = () => {
    testSequence.current++
    setTestOpen(false)
    setTesting(false)
    setOutcome(undefined)
  }
  const remove = async () => {
    if (!profile) return
    const result = await save(workspace.hosts, workspace.profiles.filter(item => item.id !== agentId))
    if (result === 'success') {
      toast.success(`已删除「${name}」`)
      setDialog(null)
      onDismiss?.()
    } else if (result === 'conflict') setMessage('工作区已刷新，请核对后重新确认删除。')
  }
  return <div className="flex min-w-0 flex-wrap items-center justify-center gap-1">
    {labeled && profile && !readOnlyShared && <Button type="button" size="sm" variant="outline" disabled={locked} onClick={() => setDialog('config')}>
      <Pencil data-icon="inline-start" />配置
    </Button>}
    {!onDismiss && !readOnlyShared && <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button ref={trigger} type="button" size={labeled ? 'sm' : 'icon-sm'} variant={labeled ? 'outline' : 'ghost'}
          disabled={locked} title="管理助手" aria-label={`管理 ${name}`}>{labeled && '更多'}<Ellipsis /></Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {profile && !labeled && <DropdownMenuItem onSelect={() => setDialog('config')}><Pencil />配置</DropdownMenuItem>}
        <DropdownMenuItem onSelect={() => void connect()}><Plug />测试连接</DropdownMenuItem>
        {profile && <>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onSelect={() => { setMessage(''); setDialog('delete') }}><Trash2 />删除</DropdownMenuItem>
        </>}
      </DropdownMenuContent>
    </DropdownMenu>}
    {profile && dialog === 'config' && <ConfigureDialog returnFocusTo={returnFocusTo} agent={agent} profile={profile} ctx={ctx} close={() => setDialog(null)} />}
    <Dialog open={testOpen} onOpenChange={open => { if (!open) closeTest() }}>
      <DialogContent returnFocusTo={returnFocusTo} className="sm:max-w-[min(34rem,calc(100%-2rem))]">
        <DialogHeader><DialogTitle className="wrap-anywhere">测试「{name}」连接</DialogTitle>
          <DialogDescription>建立 ACP 会话并检查模型设置，不发送任务，也不改变启用状态。</DialogDescription>
        </DialogHeader>
        {testing && <div role="status" className="flex min-h-24 items-center justify-center gap-2 text-muted-foreground"><Spinner />正在建立连接并读取模型…</div>}
        {!testing && outcome?.ok && <Alert variant="success"><CheckCircle2 /><AlertTitle>{testOutcomeText(outcome.models, outcome.verified)}</AlertTitle>
          <AlertDescription>{outcome.models.length > 0 ? <p className="font-mono text-xs leading-5 wrap-anywhere">{testModelsText(outcome.models)}</p> : '可继续使用默认模型，或稍后重新测试。'}</AlertDescription></Alert>}
        {!testing && outcome && !outcome.ok && <Alert variant="destructive"><XCircle /><AlertTitle>连接失败</AlertTitle>
          <AlertDescription className="wrap-anywhere">{outcome.error}</AlertDescription></Alert>}
        <DialogFooter>
          {!testing && outcome && !outcome.ok && profile && !readOnlyShared &&
            <Button type="button" variant="outline" disabled={locked} onClick={() => { closeTest(); setDialog('config') }}>检查配置</Button>}
          <TestConnectionActions testing={testing} outcome={outcome} onClose={closeTest} onRetry={() => void connect()} /></DialogFooter>
      </DialogContent>
    </Dialog>
    <AlertDialog open={dialog === 'delete'} onOpenChange={open => { if (!open && !saving) { setDialog(null); onDismiss?.() } }}>
      <AlertDialogContent returnFocusTo={returnFocusTo} size="sm">
        <AlertDialogHeader>
          <AlertDialogMedia className="bg-destructive/10 text-destructive"><Trash2 /></AlertDialogMedia>
          <AlertDialogTitle>删除助手</AlertDialogTitle>
          <AlertDialogDescription className="wrap-anywhere">确定删除「{name}」？助手登记会移除，电脑和运行环境会保留。
            {profile?.shared && ' 同事将无法再使用这个共享助手。'}
            {profile?.welinkConfigured && ' 此助手的 WeLink 身份配置也会删除。'}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {message && <Alert variant="warning"><AlertDescription>{message}</AlertDescription></Alert>}
        <AlertDialogFooter>
          <AlertDialogCancel variant="ghost" disabled={saving}>取消</AlertDialogCancel>
          <AlertDialogAction variant="destructive" disabled={locked} onClick={event => { event.preventDefault(); void remove() }}>
            {saving ? <Spinner data-icon="inline-start" /> : <Trash2 data-icon="inline-start" />}{saving ? '删除中…' : '确认删除'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </div>
}

/** 数字员工复用管理页的新增和启停、删除确认。 */
export function AssistantShortcut({ agentId, action, close }: {
  agentId: string; action: 'enable' | 'disable' | 'delete' | 'create'; close: () => void
}) {
  const ctx = useContext(Context)
  const profile = ctx?.workspace.profiles.find(p => p.id === agentId)
  const agent = ctx?.workspace.agents.find(a => a.id === agentId)
  if (ctx && action === 'create') return <AcpSetupDialog {...ctx} initialMode="create" onClose={close} />
  if (!ctx || !profile || !agent) return null
  if (action === 'delete') return <AcpRowActions agentId={agentId} onDismiss={close} />
  return <AcpEnableControl agentId={agentId} initialEnabled={action === 'enable'} onDismiss={close} />
}
