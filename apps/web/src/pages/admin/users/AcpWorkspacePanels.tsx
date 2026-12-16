import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { ChevronDown, CircleAlert, Plus, Server, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { ApiError } from '@/lib/api'
import { Spinner } from '@/components/spinner'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogMedia, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { errorText } from './policyView'
import { AcpSetupDialog } from './AcpSetupDialog'
import {
  ACP_MODEL_MAX, ACP_NAME_MAX, hostKindLabel, presetsForHost, profileFormError, profileFormFrom,
  putWorkspace, sanitizeProfile, testAcpAgent, testModelsText, testOutcomeText,
  type AcpHost, type AcpProfile, type AcpTestOutcome, type AcpWorkspaceView,
} from './acpWorkspace'

interface WorkspaceContext {
  workspace: AcpWorkspaceView
  locked: boolean
  saving: boolean
  save: (hosts: AcpHost[], profiles: AcpProfile[], toggleId?: string) => Promise<boolean>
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
  const save: WorkspaceContext['save'] = async (hosts, profiles, toggleId) => {
    if (locked || saveLock.current) return false
    saveLock.current = true
    setSaving(true)
    try {
      await putWorkspace(workspace, hosts, profiles, toggleId)
      await onChange()
      return true
    } catch (error) {
      toast.error(errorText(error, '助手登记保存失败'))
      if (error instanceof ApiError && error.status === 409) await onChange()
      return false
    } finally {
      saveLock.current = false
      setSaving(false)
    }
  }
  return <Context.Provider value={{ workspace, locked, saving, save, reload: onChange }}>{children}</Context.Provider>
}

export function AcpWorkspaceActions({ onCreated }: { onCreated?: () => void }) {
  const ctx = useContext(Context)
  const [mode, setMode] = useState<'hosts' | 'create' | null>(null)
  if (!ctx) return null
  return <div className="flex flex-wrap items-center gap-2">
    <Button type="button" variant="outline" size="sm" disabled={ctx.locked} onClick={() => setMode('hosts')}>
      <Server data-icon="inline-start" />主机管理 · {ctx.workspace.hosts.length + 1}
    </Button>
    <Button type="button" size="sm" disabled={ctx.locked} onClick={() => setMode('create')}><Plus data-icon="inline-start" />新增助手</Button>
    {mode && <AcpSetupDialog {...ctx} initialMode={mode} onClose={() => setMode(null)} onCreated={onCreated} />}
  </div>
}

/** 已登记的助手允许在环境暂时无法连接时修正参数。 */
function ConfigureDialog({ profile, ctx, close }: { profile: AcpProfile; ctx: WorkspaceContext; close: () => void }) {
  const { workspace, locked, saving, save } = ctx
  const [form, setForm] = useState(() => profileFormFrom(profile))
  const [error, setError] = useState('')
  const options = presetsForHost(workspace.presets, form.hostId)
  const changeHost = (value: string) => {
    const hostId = value === '__local' ? '' : value
    const preset = presetsForHost(workspace.presets, hostId).some(p => p.id === form.preset) ? form.preset : ''
    const original = (profile.hostId ?? '') === hostId
    setForm({ ...form, hostId, preset, cwd: original ? profile.cwd : hostId ? '' : workspace.defaultCwd, model: original ? profile.model ?? '' : '' })
    setError('')
  }
  const submit = async () => {
    const message = profileFormError(form, workspace, profile.id)
    if (message) return setError(message)
    const next = sanitizeProfile(form)
    if (await save(workspace.hosts, workspace.profiles.map(p => p.id === profile.id ? next : p))) {
      toast.success(`「${next.name}」配置已保存`)
      close()
    }
  }
  return <Dialog open onOpenChange={open => { if (!open && !saving) close() }}>
    <DialogContent className="sm:max-w-[min(40rem,calc(100%-2rem))]">
      <DialogHeader><DialogTitle>配置助手</DialogTitle>
        <DialogDescription className="wrap-anywhere">ID · {profile.id}　保存后立即生效。更换主机或预设后，请重新测试连接。</DialogDescription>
      </DialogHeader>
      <form className="grid min-w-0 gap-5" onSubmit={event => { event.preventDefault(); void submit() }} onChange={() => setError('')}>
        <FieldGroup className="gap-4">
          <Field><FieldLabel htmlFor="assistant-name">助手名称</FieldLabel>
            <Input id="assistant-name" maxLength={ACP_NAME_MAX} value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} />
          </Field>
          <div className="grid min-w-0 gap-4 sm:grid-cols-2">
            <Field><FieldLabel htmlFor="assistant-location">运行位置</FieldLabel>
              <Select value={form.hostId || '__local'} onValueChange={changeHost}>
                <SelectTrigger id="assistant-location" className="w-full min-w-0"><SelectValue /></SelectTrigger>
                <SelectContent position="popper"><SelectGroup><SelectItem value="__local">本地主机</SelectItem>
                  {workspace.hosts.map(host => <SelectItem key={host.id} value={host.id}>{hostKindLabel(host.kind)} · {host.name}</SelectItem>)}
                </SelectGroup></SelectContent>
              </Select>
            </Field>
            <Field><FieldLabel htmlFor="assistant-preset">Agent 预设</FieldLabel>
              <Select value={form.preset} onValueChange={preset => { setForm({ ...form, preset, model: '' }); setError('') }}>
                <SelectTrigger id="assistant-preset" className="w-full"><SelectValue placeholder="选择预设" /></SelectTrigger>
                <SelectContent position="popper"><SelectGroup>{options.map(p => <SelectItem key={p.id} value={p.id}>{p.name}</SelectItem>)}</SelectGroup></SelectContent>
              </Select>
            </Field>
          </div>
          <Field><FieldLabel htmlFor="assistant-cwd">工作目录</FieldLabel>
            <Input id="assistant-cwd" value={form.cwd} className="font-mono" placeholder={form.hostId ? '/home/user/project' : workspace.defaultCwd} onChange={e => setForm({ ...form, cwd: e.target.value })} />
          </Field>
          <Field><FieldLabel htmlFor="assistant-model">模型 ID（可选）</FieldLabel>
            <Input id="assistant-model" maxLength={ACP_MODEL_MAX} value={form.model} placeholder="留空使用默认模型" onChange={e => setForm({ ...form, model: e.target.value })} />
          </Field>
        </FieldGroup>
        {error && <FieldError>{error}</FieldError>}
        <DialogFooter><Button type="button" variant="ghost" disabled={saving} onClick={close}>取消</Button>
          <Button type="submit" disabled={locked}>{saving && <Spinner data-icon="inline-start" />}{saving ? '保存中…' : '保存配置'}</Button></DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
}

export function AcpRowActions({ agentId }: { agentId: string }) {
  const ctx = useContext(Context)
  const [dialog, setDialog] = useState<'config' | 'delete' | 'offline' | null>(null)
  const [testing, setTesting] = useState(false)
  const [outcome, setOutcome] = useState<AcpTestOutcome>()
  const testSequence = useRef(0)
  useEffect(() => () => { testSequence.current++ }, [])
  if (!ctx) return null
  const { workspace, locked, save, saving } = ctx
  const name = workspace.agents.find(item => item.id === agentId)?.name ?? agentId
  const profile = workspace.profiles.find(item => item.id === agentId)
  const offline = workspace.offlineAgentIds.includes(agentId)
  const connect = async () => {
    const request = ++testSequence.current
    setTesting(true)
    setOutcome(undefined)
    const result = await testAcpAgent(workspace, agentId)
    if (request !== testSequence.current) return
    setOutcome(result)
    setTesting(false)
  }
  const toggle = async () => {
    if (await save(workspace.hosts, workspace.profiles, agentId)) toast.success(`「${name}」已${offline ? '上线' : '下线'}`)
    setDialog(null)
  }
  const remove = async () => {
    if (profile && await save(workspace.hosts, workspace.profiles.filter(item => item.id !== agentId))) toast.success(`已删除「${name}」`)
    setDialog(null)
  }
  const deleting = dialog === 'delete'
  return <div className="flex min-w-max flex-col items-end gap-1.5">
    <div className="flex items-center justify-end gap-1">
      {profile && <Button type="button" size="sm" variant="ghost" disabled={locked || testing} onClick={() => setDialog('config')}>配置</Button>}
      <Button type="button" size="sm" variant="ghost" disabled={locked || testing} onClick={() => void connect()}>
        {testing && <Spinner data-icon="inline-start" />}{testing ? '测试中…' : '测试连接'}
      </Button>
      <Button type="button" size="sm" variant="ghost" disabled={locked || testing} onClick={() => offline ? void toggle() : setDialog('offline')}>{offline ? '上线' : '下线'}</Button>
      {profile && <Button type="button" size="icon-sm" variant="ghost" className="text-muted-foreground hover:text-destructive" aria-label={`删除助手 ${name}`} title="删除助手" disabled={locked || testing} onClick={() => setDialog('delete')}><Trash2 /></Button>}
    </div>
    {outcome && <div role="status" className="max-w-64 text-right text-xs leading-5 wrap-anywhere">
      {outcome.ok ? <><p className="text-success-foreground dark:text-success">{testOutcomeText(outcome.models)}</p>
        {outcome.models.length > 0 && <Collapsible className="group text-muted-foreground">
          <CollapsibleTrigger asChild>
            <Button type="button" variant="ghost" size="xs">查看模型<ChevronDown aria-hidden data-icon="inline-end" className="transition-transform group-data-[state=open]:rotate-180" /></Button>
          </CollapsibleTrigger>
          <CollapsibleContent>{testModelsText(outcome.models)}</CollapsibleContent>
        </Collapsible>}</>
        : <p className="text-destructive">{outcome.error}</p>}
    </div>}
    {profile && dialog === 'config' && <ConfigureDialog ctx={ctx} profile={profile} close={() => setDialog(null)} />}
    {(deleting || dialog === 'offline') && <AlertDialog open onOpenChange={open => { if (!open && !saving) setDialog(null) }}>
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogMedia className="bg-destructive/10 text-destructive">{deleting ? <Trash2 /> : <CircleAlert />}</AlertDialogMedia>
          <AlertDialogTitle>{deleting ? '删除助手？' : '下线助手？'}</AlertDialogTitle>
          <AlertDialogDescription className="wrap-anywhere">{deleting ? `确定删除「${name}」？该助手将被移除，主机和运行环境会保留。` : `「${name}」将停止接收请求。配置会保留，重新上线后从新会话开始。`}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel variant="ghost" disabled={saving}>取消</AlertDialogCancel>
          <AlertDialogAction variant={deleting ? 'destructive' : 'default'} disabled={locked} onClick={event => { event.preventDefault(); void (deleting ? remove() : toggle()) }}>
            {saving ? <Spinner data-icon="inline-start" /> : deleting ? <Trash2 data-icon="inline-start" /> : <CircleAlert data-icon="inline-start" />}
            {saving ? (deleting ? '删除中…' : '下线中…') : deleting ? '确认删除' : '确认下线'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>}
  </div>
}
