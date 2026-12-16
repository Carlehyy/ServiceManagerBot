import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { CheckCircle2, KeyRound, Plus, Server, Trash2, XCircle } from 'lucide-react'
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
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel, FieldLegend, FieldSet } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { errorText } from './policyView'
import { AcpSetupDialog } from './AcpSetupDialog'
import { AcpSshSetupDialog } from './AcpHostForm'
import {
  ACP_MODEL_MAX, ACP_NAME_MAX, hostCwdError, hostOsLabel, hostsForAssistant, presetsForHost, profileFormError, profileFormFrom,
  putWelinkIdentity, putWorkspace, sanitizeProfile, testAcpAgent, testModelsText, testOutcomeText,
  welinkCredentialsError, welinkCredentialsValue,
  type AcpHostInput, type AcpProfile, type AcpProfileInput, type AcpTestOutcome, type AcpWorkspaceView,
} from './acpWorkspace'

export type AcpSaveResult = 'success' | 'error' | 'conflict'

interface WorkspaceContext {
  workspace: AcpWorkspaceView
  locked: boolean
  saving: boolean
  save: (hosts: AcpHostInput[], profiles: AcpProfileInput[], toggleId?: string, enabled?: boolean) => Promise<AcpSaveResult>
  saveIdentity: (agentId: string, profile: AcpProfileInput, ak: string, sk: string) => Promise<AcpSaveResult>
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
  return <Context.Provider value={{ workspace, locked, saving, save, saveIdentity, reload: onChange }}>{children}</Context.Provider>
}

export function AcpWorkspaceActions({ onCreated }: { onCreated?: () => void }) {
  const ctx = useContext(Context)
  const [mode, setMode] = useState<'hosts' | 'create' | null>(null)
  if (!ctx) return null
  return <div className="flex flex-wrap items-center gap-2">
    <Button type="button" variant="outline" disabled={ctx.locked} onClick={() => setMode('hosts')}>
      <Server data-icon="inline-start" />主机管理 · {ctx.workspace.hosts.length}
    </Button>
    <Button type="button" disabled={ctx.locked} onClick={() => setMode('create')}><Plus data-icon="inline-start" />新增助手</Button>
    {mode && <AcpSetupDialog {...ctx} initialMode={mode} onClose={() => setMode(null)} onCreated={onCreated} />}
  </div>
}

function ConfigureDialog({ agent, profile, ctx, close }: {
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
  const availableHosts = hostsForAssistant(workspace.hosts, profile)
  const selectedHost = workspace.hosts.find(host => host.id === form.hostId)
  const cwdError = selectedHost ? hostCwdError(selectedHost, form.cwd) : null
  const credentialsUnavailable = workspace.secretsStatus === 'unavailable' || profile.welinkConfigured === null
  const credentialsError = credentialsUnavailable ? null : welinkCredentialsError(ak, sk)
  const options = presetsForHost(workspace.presets, form.hostId)
  useEffect(() => {
    if (credentialsUnavailable) { setAk(''); setSk('') }
  }, [credentialsUnavailable])
  const changeHost = (hostId: string) => {
    const preset = presetsForHost(workspace.presets, hostId).some(item => item.id === form.preset) ? form.preset : ''
    const original = profile.hostId === hostId
    setForm({ ...form, hostId, preset, cwd: original ? profile.cwd : '', model: original ? profile.model ?? '' : '' })
    setError('')
  }
  const submit = async () => {
    const profileError = profileFormError(form, workspace, agent.id)
    if (profileError) return setError(profileError)
    if (credentialsError) {
      setError('')
      const missingInput = ak.trim() ? skInput : akInput
      missingInput.current?.focus()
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
  return <Dialog open onOpenChange={open => { if (!open && !saving) close() }}>
    <DialogContent showCloseButton={!saving} className="flex max-h-[calc(100dvh-2rem)] flex-col overflow-hidden sm:max-w-[min(44rem,calc(100%-2rem))]">
      <DialogHeader className="shrink-0"><DialogTitle>助手配置</DialogTitle>
        <DialogDescription className="wrap-anywhere">ID · {agent.id}　一个助手绑定一台远程主机和一个 Agent，保存后立即生效。</DialogDescription>
      </DialogHeader>
      <form className="flex min-h-0 min-w-0 flex-1 flex-col gap-5" onSubmit={event => { event.preventDefault(); void submit() }} onChange={() => setError('')}>
        {/* 表单正文单独滚动：手机上整张表单比屏幕高，标题与保存按钮要一直够得着。 */}
        <FieldGroup className="-my-1 min-h-0 flex-1 gap-5 overflow-y-auto py-1 overscroll-contain">
          <FieldSet>
            <FieldLegend>基本信息</FieldLegend>
            <Field data-disabled={saving || undefined}><FieldLabel htmlFor="assistant-name">助手名称</FieldLabel>
              <Input id="assistant-name" maxLength={ACP_NAME_MAX} disabled={saving} value={form.name} onChange={event => setForm({ ...form, name: event.target.value })} />
            </Field>
          </FieldSet>
          <FieldSet>
            <FieldLegend>运行环境</FieldLegend>
            <FieldGroup>
              <div className="grid min-w-0 gap-4 sm:grid-cols-2">
                <Field data-disabled={saving || undefined}><FieldLabel htmlFor="assistant-location">远程主机</FieldLabel>
                  <Select value={form.hostId} disabled={saving} onValueChange={changeHost}>
                    <SelectTrigger id="assistant-location" className="w-full min-w-0"><SelectValue placeholder="选择远程主机" /></SelectTrigger>
                    <SelectContent position="popper"><SelectGroup>
                      {availableHosts.map(host => <SelectItem key={host.id} value={host.id}>{hostOsLabel(host.os)} · {host.name}</SelectItem>)}
                    </SelectGroup></SelectContent>
                  </Select>
                  <FieldDescription>仅显示与助手归属相同的主机，改绑不会转移所有权。</FieldDescription>
                  {!availableHosts.length && <FieldDescription>该归属账号没有可用主机，请先新增 SSH 主机。</FieldDescription>}
                </Field>
                <Field data-disabled={saving || undefined}><FieldLabel htmlFor="assistant-preset">Agent</FieldLabel>
                  <Select value={form.preset} disabled={saving} onValueChange={preset => { setForm({ ...form, preset, model: '' }); setError('') }}>
                    <SelectTrigger id="assistant-preset" className="w-full"><SelectValue placeholder="选择 Agent" /></SelectTrigger>
                    <SelectContent position="popper"><SelectGroup>{options.map(item => <SelectItem key={item.id} value={item.id}>{item.name}</SelectItem>)}</SelectGroup></SelectContent>
                  </Select>
                </Field>
              </div>
              <Field data-disabled={saving || undefined} data-invalid={Boolean(form.cwd.trim() && cwdError) || undefined}><FieldLabel htmlFor="assistant-cwd">工作目录</FieldLabel>
                <Input id="assistant-cwd" value={form.cwd} disabled={saving} className="font-mono" spellCheck={false}
                  aria-invalid={Boolean(form.cwd.trim() && cwdError) || undefined} aria-describedby={form.cwd.trim() && cwdError ? 'assistant-cwd-description assistant-cwd-error' : 'assistant-cwd-description'}
                  placeholder={selectedHost?.os === 'linux' ? '/home/user/project' : 'C:\\work\\project'} onChange={event => setForm({ ...form, cwd: event.target.value })} />
                <FieldDescription id="assistant-cwd-description">使用目标主机上的绝对路径；更换主机后需重新填写。</FieldDescription>
                {form.cwd.trim() && cwdError && <FieldError id="assistant-cwd-error">{cwdError}</FieldError>}
              </Field>
              <Field data-disabled={saving || undefined}><FieldLabel htmlFor="assistant-model">模型 ID（可选）</FieldLabel>
                <Input id="assistant-model" maxLength={ACP_MODEL_MAX} disabled={saving} value={form.model} placeholder="留空使用默认模型" onChange={event => setForm({ ...form, model: event.target.value })} />
              </Field>
            </FieldGroup>
          </FieldSet>
          <FieldSet>
            <FieldLegend className="flex items-center gap-2">WeLink 身份
              <Badge variant={credentialsUnavailable ? 'warning-light' : profile.welinkConfigured ? 'success-light' : 'outline'}>{credentialsUnavailable ? '状态不可读' : profile.welinkConfigured ? '已配置' : '未配置'}</Badge>
            </FieldLegend>
            {credentialsUnavailable && <Alert variant="warning"><AlertTitle>WeLink 凭据状态不可读</AlertTitle>
              <AlertDescription>服务端暂时无法确认凭据状态，因此不能更换 AK/SK。主机、Agent、普通配置保存和测试连接仍可使用。请保留凭据文件并联系管理员从备份恢复，不要删除或移走，否则已保存的 WeLink 凭据会丢失。</AlertDescription></Alert>}
            <FieldGroup>
              <div className="grid min-w-0 gap-4 sm:grid-cols-2">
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
          </FieldSet>
          {error && <FieldError>{error}</FieldError>}
        </FieldGroup>
        <DialogFooter><Button type="button" variant="ghost" disabled={saving} onClick={close}>取消</Button>
          <Button type="submit" disabled={locked}>{saving && <Spinner data-icon="inline-start" />}{saving ? '保存中…' : '保存配置'}</Button></DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
}

export function AcpEnableControl({ agentId }: { agentId: string }) {
  const ctx = useContext(Context)
  const [pendingEnabled, setPendingEnabled] = useState<boolean | null>(null)
  const [notice, setNotice] = useState('')
  if (!ctx) return null
  const { workspace, locked, save, saving } = ctx
  const agent = workspace.agents.find(item => item.id === agentId)
  const name = agent?.name ?? agentId
  const offline = workspace.offlineAgentIds.includes(agentId)
  const close = () => {
    if (saving) return
    setPendingEnabled(null)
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
    <Switch size="sm" checked={!offline} disabled={locked} aria-label={`${offline ? '启用' : '停用'}助手 ${name}`} onCheckedChange={enabled => { setPendingEnabled(enabled); setNotice('') }} />
    <Badge variant={offline ? 'destructive-light' : 'outline'}>{offline ? '已停用' : '已启用'}</Badge>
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

export function TestConnectionActions({ testing, outcome, onClose, onRetry, onSshSetup }: {
  testing: boolean
  outcome?: AcpTestOutcome
  onClose: () => void
  onRetry: () => void
  onSshSetup?: () => void
}) {
  return <>
    <Button type="button" variant="ghost" onClick={onClose}>关闭</Button>
    {!testing && outcome && !outcome.ok && onSshSetup && <Button type="button" variant="outline" onClick={onSshSetup}>
      <KeyRound data-icon="inline-start" />SSH 设置
    </Button>}
    {!testing && outcome && <Button type="button" onClick={onRetry}>重新测试</Button>}
  </>
}

export function AcpRowActions({ agentId }: { agentId: string }) {
  const ctx = useContext(Context)
  const [dialog, setDialog] = useState<'config' | 'delete' | null>(null)
  const [testOpen, setTestOpen] = useState(false)
  const [testing, setTesting] = useState(false)
  const [outcome, setOutcome] = useState<AcpTestOutcome>()
  const [sshHost, setSshHost] = useState<AcpHostInput | null>(null)
  const [message, setMessage] = useState('')
  const testSequence = useRef(0)
  useEffect(() => () => { testSequence.current++ }, [])
  if (!ctx) return null
  const { workspace, locked, save, saving } = ctx
  const agent = workspace.agents.find(item => item.id === agentId) ?? { id: agentId, name: agentId }
  const name = agent.name
  const profile = workspace.profiles.find(item => item.id === agentId)
  const boundHost = profile ? workspace.hosts.find(host => host.id === profile.hostId) : undefined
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
  const openSshSetup = () => {
    if (!boundHost) return
    closeTest()
    setSshHost(boundHost)
  }
  const remove = async () => {
    if (!profile) return
    const result = await save(workspace.hosts, workspace.profiles.filter(item => item.id !== agentId))
    if (result === 'success') {
      toast.success(`已删除「${name}」`)
      setDialog(null)
    } else if (result === 'conflict') setMessage('工作区已刷新，请核对后重新确认删除。')
  }
  return <div className="flex min-w-0 flex-wrap items-center justify-center gap-1">
    {profile && <Button type="button" size="sm" variant="ghost" disabled={locked} onClick={() => setDialog('config')}>配置</Button>}
    <Button type="button" size="sm" variant="ghost" disabled={locked} onClick={() => void connect()}>
      {testing && <Spinner data-icon="inline-start" />}{testing ? '测试中…' : '测试连接'}
    </Button>
    {profile && <Button type="button" size="sm" variant="ghost" disabled={locked} onClick={() => { setMessage(''); setDialog('delete') }}><Trash2 data-icon="inline-start" />删除</Button>}
    {profile && dialog === 'config' && <ConfigureDialog agent={agent} profile={profile} ctx={ctx} close={() => setDialog(null)} />}
    <Dialog open={testOpen} onOpenChange={open => { if (!open) closeTest() }}>
      <DialogContent className="sm:max-w-[min(34rem,calc(100%-2rem))]">
        <DialogHeader><DialogTitle>测试「{name}」连接</DialogTitle>
          <DialogDescription>测试会实际建立 ACP 会话，不发送任务。结果仅在此窗口展示，不修改列表状态。</DialogDescription>
        </DialogHeader>
        {testing && <div role="status" className="flex min-h-24 items-center justify-center gap-2 text-muted-foreground"><Spinner />正在建立连接并读取模型…</div>}
        {!testing && outcome?.ok && <Alert variant="success"><CheckCircle2 /><AlertTitle>{testOutcomeText(outcome.models)}</AlertTitle>
          <AlertDescription>{outcome.models.length > 0 ? <p className="font-mono text-xs leading-5 wrap-anywhere">{testModelsText(outcome.models)}</p> : '可继续使用默认模型，或稍后重新测试。'}</AlertDescription></Alert>}
        {!testing && outcome && !outcome.ok && <Alert variant="destructive"><XCircle /><AlertTitle>连接失败</AlertTitle>
          <AlertDescription className="wrap-anywhere">{outcome.error}</AlertDescription></Alert>}
        <DialogFooter><TestConnectionActions testing={testing} outcome={outcome} onClose={closeTest}
          onRetry={() => void connect()} onSshSetup={boundHost ? openSshSetup : undefined} /></DialogFooter>
      </DialogContent>
    </Dialog>
    {sshHost && <AcpSshSetupDialog key={`${sshHost.id}:${workspace.revision}`} host={sshHost} workspaceRevision={workspace.revision}
      completeLabel="完成" onClose={() => setSshHost(null)} onReady={() => setSshHost(null)} />}
    <AlertDialog open={dialog === 'delete'} onOpenChange={open => { if (!open && !saving) setDialog(null) }}>
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogMedia className="bg-destructive/10 text-destructive"><Trash2 /></AlertDialogMedia>
          <AlertDialogTitle>删除助手</AlertDialogTitle>
          <AlertDialogDescription className="wrap-anywhere">确定删除「{name}」？助手登记会移除，主机和运行环境会保留。</AlertDialogDescription>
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
