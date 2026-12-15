import { createContext, Children, isValidElement, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Pencil, Plus, Server, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { ApiError } from '@/lib/api'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemMedia, ItemTitle } from '@/components/ui/item'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field'
import { errorText } from './policyView'
import {
  ACP_MODEL_MAX,
  ACP_NAME_MAX,
  hostFormError,
  hostFormFrom,
  hostKindLabel,
  hostTargetText,
  hostUsageText,
  presetsForHost,
  presetOptionText,
  profileFormError,
  profileFormFrom,
  profilesUsingHost,
  putWorkspace,
  sanitizeHost,
  sanitizeProfile,
  suggestAcpId,
  testAcpAgent,
  testModelsText,
  testOutcomeText,
  type AcpHost,
  type AcpProfile,
  type AcpTestOutcome,
  type AcpWorkspaceView,
  type HostFormState,
  type ProfileFormState,
} from './acpWorkspace'

/**
 * 助手工作区的登记交互：新建 / 编辑 / 删除本机、SSH 与 WSL 助手，远程主机增删改，以及逐行测试连接。
 * 登记经 PUT /acp/workspace 保存，立即生效；「哪个角色用哪个助手」仍在助手页分配表里随权限策略草稿另存。
 * 组件由 AcpWorkspaceProvider 供数（workspace 快照经页面 GET 注入）；无 context 时安静返回 null，兼容 SSR 静态渲染。
 */

/** 两步确认（删除）的停留时间：超时未点即回到普通状态，避免误触。与令牌撤销确认一致。 */
const CONFIRM_RESET_MS = 4000

interface AcpWorkspaceContextValue {
  workspace: AcpWorkspaceView
  disabled: boolean
  saving: boolean
  /** 整份替换登记并刷新页面快照；成功返回 true，错误已在这里提示。 */
  save: (hosts: AcpHost[], profiles: AcpProfile[]) => Promise<boolean>
  /** 测试连接：真实握手并新建会话，不发送 prompt；结果（含可选模型）由调用方就地展示。 */
  test: (agentId: string) => Promise<AcpTestOutcome>
}

const AcpWorkspaceContext = createContext<AcpWorkspaceContextValue | null>(null)

export function AcpWorkspaceProvider({ workspace, disabled, onChange, children }: {
  workspace: AcpWorkspaceView
  disabled: boolean
  onChange: () => Promise<void>
  children: ReactNode
}) {
  const [saving, setSaving] = useState(false)
  const saveLock = useRef(false)

  const save = useCallback(async (hosts: AcpHost[], profiles: AcpProfile[]): Promise<boolean> => {
    if (disabled || saveLock.current || workspace.status === 'invalid') return false
    saveLock.current = true
    setSaving(true)
    try {
      await putWorkspace(workspace, hosts, profiles)
      try {
        await onChange()
      } catch (error) {
        toast.error(errorText(error, '登记已保存，但刷新登记表失败，请刷新页面查看。'))
      }
      return true
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        // 登记已被其他会话更新：PUT 被后端按 revision 拒绝，什么都没有写入。
        // 提示后刷新快照，下一次提交自动带上新 revision；重试的整份数组也基于刷新后的
        // hosts / profiles 重新构造（表单只覆盖被编辑的那一条），过期草稿不会静默覆盖新数据。
        toast.error(errorText(error, '助手登记已被其他会话更新，请重试。'))
        void onChange().catch(() => { /* 保持现状，等下次操作再刷新。 */ })
      } else {
        toast.error(errorText(error, '助手登记保存失败'))
      }
      return false
    } finally {
      saveLock.current = false
      setSaving(false)
    }
  }, [workspace, disabled, onChange])

  const test = useCallback((agentId: string) => testAcpAgent(workspace, agentId), [workspace])

  const value = useMemo<AcpWorkspaceContextValue>(() => ({ workspace, disabled, saving, save, test }), [workspace, disabled, saving, save, test])
  return <AcpWorkspaceContext.Provider value={value}>{children}</AcpWorkspaceContext.Provider>
}

/** 页面风格的下拉：沿用原 FieldSelect 的 option 入口，内部渲染为 shadcn Select。 */
function FieldSelect({ id, value, onChange, disabled, children }: {
  id: string
  value: string
  onChange: (value: string) => void
  disabled?: boolean
  children: ReactNode
}) {
  // Radix Select 的 item value 不允许为空串：空值选项用哨兵值往返。
  const EMPTY = '__none__'
  const options = Children.toArray(children).flatMap(child => {
    if (!isValidElement<{ value?: string; disabled?: boolean; children?: ReactNode }>(child) || child.type !== 'option') return []
    const optionValue = String(child.props.value ?? '')
    return [{
      value: optionValue === '' ? EMPTY : optionValue,
      label: child.props.children,
      disabled: Boolean(child.props.disabled),
    }]
  })
  return <Select value={value === '' ? EMPTY : value} disabled={disabled} onValueChange={next => onChange(next === EMPTY ? '' : next)}>
    <SelectTrigger id={id} className="h-9 w-full text-sm">
      <SelectValue />
    </SelectTrigger>
    <SelectContent position="popper" className="w-(--radix-select-trigger-width)">
      <SelectGroup>
        {options.map(option => <SelectItem key={option.value} value={option.value} disabled={option.disabled}>{option.label}</SelectItem>)}
      </SelectGroup>
    </SelectContent>
  </Select>
}

/** 通用确认弹窗：编辑已绑定 / 已被引用的条目前说明影响。 */
function ConfirmDialog({ open, onOpenChange, title, description, action, onConfirm, busy }: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  description: ReactNode
  action: string
  onConfirm: () => void
  busy?: boolean
}) {
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button type="button" variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>取消</Button>
        <Button type="button" disabled={busy} onClick={() => { onOpenChange(false); onConfirm() }}>{action}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}

/** 新建 / 编辑助手：名称、自动生成可改的唯一 ID、运行位置、按位置过滤的预设、工作目录与可选模型 ID。 */
function AssistantFormDialog({ open, onOpenChange, profile }: {
  open: boolean
  onOpenChange: (open: boolean) => void
  profile?: AcpProfile
}) {
  const ctx = useContext(AcpWorkspaceContext)
  const [form, setForm] = useState<ProfileFormState>(() => profileFormFrom(profile ?? null))
  const [idEdited, setIdEdited] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const workspace = ctx?.workspace
  const editing = Boolean(profile)
  useEffect(() => {
    if (!open) return
    const base = profileFormFrom(profile ?? null, workspace?.defaultCwd ?? '')
    setForm({ ...base, id: profile ? base.id : suggestAcpId(base.name, workspace?.profiles.map(item => item.id) ?? []) })
    setIdEdited(false)
    setError(null)
    // 表单只在打开时重置；workspace 引用每次刷新都会变化，不作为重置触发条件。
  }, [open, profile?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  if (!ctx) return null
  const { workspace: current, save, saving } = ctx
  const locked = ctx.disabled || current.status === 'invalid'
  const onHost = form.hostId.trim() !== ''
  const presetOptions = presetsForHost(current.presets, onHost ? form.hostId.trim() : undefined)
  const presetMissing = form.preset !== '' && !presetOptions.some(preset => preset.id === form.preset)

  /** 修改任意字段即清除上一次的校验错误；校验失败只提示，不清空已填字段。 */
  const edit = (patch: (previous: ProfileFormState) => ProfileFormState) => {
    setForm(patch)
    setError(null)
  }

  const setName = (name: string) => edit(previous => ({
    ...previous,
    name,
    // 用户没手动改过 ID 时跟随名称自动生成，保证唯一。
    id: editing || idEdited ? previous.id : suggestAcpId(name, current.profiles.map(item => item.id)),
  }))

  const setHostId = (hostId: string) => edit(previous => {
    const options = presetsForHost(current.presets, hostId.trim() || undefined)
    return { ...previous, hostId, cwd: hostId ? '' : current.defaultCwd, model: '',
      preset: options.some(preset => preset.id === previous.preset) ? previous.preset : '' }
  })

  const submit = async () => {
    const invalid = profile && !current.profiles.some(item => item.id === profile.id)
      ? '该助手已被其他会话删除，请关闭表单后重新新增。'
      : profileFormError(form, current, profile?.id)
    if (invalid) {
      setError(invalid)
      return
    }
    setError(null)
    const next = sanitizeProfile(form)
    const profiles = profile
      ? current.profiles.map(item => item.id === profile.id ? next : item)
      : [...current.profiles, next]
    const ok = await save(current.hosts, profiles)
    if (ok) {
      onOpenChange(false)
      toast.success(profile ? `助手「${next.name}」登记已更新，立即生效` : `助手「${next.name}」已登记，立即生效`)
    }
  }

  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-md">
      <DialogHeader>
        <DialogTitle>{editing ? `编辑助手「${profile!.name}」` : '新增助手'}</DialogTitle>
        <DialogDescription>
          保存后立即登记。回到列表分配角色，再点击「保存权限策略」。
        </DialogDescription>
      </DialogHeader>
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="acp-assistant-name">名称</FieldLabel>
          <Input
            id="acp-assistant-name"
            value={form.name}
            maxLength={ACP_NAME_MAX}
            placeholder="助手名称，例如「代码复核」"
            onChange={event => setName(event.target.value)}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="acp-assistant-id">助手 ID</FieldLabel>
          {editing
            ? <p id="acp-assistant-id" className="flex h-10 items-center rounded-[10px] border border-input bg-secondary px-3.5 font-mono text-sm text-muted-foreground">{form.id}</p>
            : <Input
              id="acp-assistant-id"
              className="font-mono"
              value={form.id}
              onChange={event => { setIdEdited(true); edit(previous => ({ ...previous, id: event.target.value })) }}
            />}
          <p className="text-xs leading-5 text-muted-foreground">小写字母开头，可用数字、下划线、连字符；按名称自动生成，可修改。</p>
        </Field>
        <Field>
          <FieldLabel htmlFor="acp-assistant-location">运行位置</FieldLabel>
          <FieldSelect id="acp-assistant-location" value={form.hostId} onChange={setHostId} disabled={locked}>
            <option value="">本机</option>
            {current.hosts.map(host => <option key={host.id} value={host.id}>{host.name}（{hostKindLabel(host.kind)} · {hostTargetText(host)}）</option>)}
          </FieldSelect>
        </Field>
        <Field>
          <FieldLabel htmlFor="acp-assistant-preset">助手预设</FieldLabel>
          <FieldSelect id="acp-assistant-preset" value={form.preset} onChange={preset => edit(previous => ({ ...previous, preset, model: '' }))} disabled={locked}>
            <option value="">选择预设…</option>
            {presetOptions.map(preset => <option key={preset.id} value={preset.id}>{presetOptionText(preset, onHost)}</option>)}
            {presetMissing && <option value={form.preset}>{form.preset}（预设已不可选）</option>}
          </FieldSelect>
        </Field>
        <Field>
          <FieldLabel htmlFor="acp-assistant-cwd">工作目录</FieldLabel>
          <Input
            id="acp-assistant-cwd"
            value={form.cwd}
            placeholder={onHost ? '/home/user/workspace' : current.defaultCwd}
            onChange={event => edit(previous => ({ ...previous, cwd: event.target.value }))}
          />
          {onHost && <p className="text-xs leading-5 text-muted-foreground">远程助手填主机上的绝对 POSIX 路径（以 / 开头），不带 ssh:// 或 wsl:// 前缀。</p>}
        </Field>
        <Field>
          <FieldLabel htmlFor="acp-assistant-model">模型 ID</FieldLabel>
          <Input
            id="acp-assistant-model"
            value={form.model}
            maxLength={ACP_MODEL_MAX}
            placeholder="留空使用默认模型"
            onChange={event => edit(previous => ({ ...previous, model: event.target.value }))}
          />
        </Field>
        {error && <p role="alert" className="text-xs leading-5 text-destructive">{error}</p>}
      </FieldGroup>
      <DialogFooter>
        <Button type="button" variant="outline" disabled={saving} onClick={() => onOpenChange(false)}>取消</Button>
        <Button type="button" disabled={saving || locked} onClick={() => void submit()}>{saving ? '保存中…' : '保存'}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}

/** 新建 / 编辑远程主机：SSH 目标（别名或 user@host，可选端口）或 WSL 发行版名称；不带工作目录。 */
function HostFormDialog({ open, host, onClose }: {
  open: boolean
  host: AcpHost | null
  onClose: () => void
}) {
  const ctx = useContext(AcpWorkspaceContext)
  const [form, setForm] = useState<HostFormState>(() => hostFormFrom(host))
  const [idEdited, setIdEdited] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const editing = Boolean(host)
  const hosts = ctx?.workspace.hosts
  useEffect(() => {
    if (!open) return
    const base = hostFormFrom(host)
    setForm({ ...base, id: host ? base.id : suggestAcpId(base.name, hosts?.map(item => item.id) ?? []) })
    setIdEdited(false)
    setError(null)
    // 表单只在打开时重置；workspace 引用每次刷新都会变化，不作为重置触发条件。
  }, [open, host?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  if (!ctx) return null
  const { workspace, save, saving } = ctx
  const locked = ctx.disabled || workspace.status === 'invalid'

  /** 修改任意字段即清除上一次的校验错误；校验失败只提示，不清空已填字段。 */
  const edit = (patch: (previous: HostFormState) => HostFormState) => {
    setForm(patch)
    setError(null)
  }

  const setName = (name: string) => edit(previous => ({
    ...previous,
    name,
    id: editing || idEdited ? previous.id : suggestAcpId(name, workspace.hosts.map(item => item.id)),
  }))

  const setKind = (kind: HostFormState['kind']) => edit(previous => ({ ...previous, kind, port: kind === 'wsl' ? '' : previous.port }))

  const submit = async () => {
    const invalid = host && !workspace.hosts.some(item => item.id === host.id)
      ? '该主机已被其他会话删除，请关闭表单后重新新增。'
      : hostFormError(form, workspace.hosts, host?.id)
    if (invalid) {
      setError(invalid)
      return
    }
    setError(null)
    const next = sanitizeHost(form)
    const hostsNext = host
      ? workspace.hosts.map(item => item.id === host.id ? next : item)
      : [...workspace.hosts, next]
    const ok = await save(hostsNext, workspace.profiles)
    if (ok) {
      onClose()
      toast.success(host ? `主机「${next.name}」已更新，立即生效` : `主机「${next.name}」已登记，立即生效`)
    }
  }

  return <Dialog open={open} onOpenChange={(next) => { if (!next) onClose() }}>
    <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-md">
      <DialogHeader>
        <DialogTitle>{host ? `编辑主机「${host.name}」` : '新增远程主机'}</DialogTitle>
        <DialogDescription>
          SSH 只使用机主已信任的连接配置（别名或 user@host），这里不填写密码、密钥或命令；WSL 填发行版名称。主机不带工作目录。
        </DialogDescription>
      </DialogHeader>
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="acp-host-name">名称</FieldLabel>
          <Input
            id="acp-host-name"
            value={form.name}
            maxLength={ACP_NAME_MAX}
            placeholder="主机名称，例如「开发机」"
            onChange={event => setName(event.target.value)}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="acp-host-id">主机 ID</FieldLabel>
          {host
            ? <p id="acp-host-id" className="flex h-10 items-center rounded-[10px] border border-input bg-secondary px-3.5 font-mono text-sm text-muted-foreground">{form.id}</p>
            : <Input
              id="acp-host-id"
              className="font-mono"
              value={form.id}
              onChange={event => { setIdEdited(true); edit(previous => ({ ...previous, id: event.target.value })) }}
            />}
        </Field>
        <Field>
          <FieldLabel htmlFor="acp-host-kind">类型</FieldLabel>
          <FieldSelect id="acp-host-kind" value={form.kind} onChange={kind => setKind(kind === 'wsl' ? 'wsl' : 'ssh')} disabled={locked}>
            <option value="ssh">SSH</option>
            <option value="wsl">WSL</option>
          </FieldSelect>
        </Field>
        <Field>
          <FieldLabel htmlFor="acp-host-target">{form.kind === 'ssh' ? 'SSH 连接目标' : 'WSL 发行版名称'}</FieldLabel>
          <Input
            id="acp-host-target"
            value={form.target}
            placeholder={form.kind === 'ssh' ? 'dev 或 user@host' : 'Ubuntu-22.04'}
            onChange={event => edit(previous => ({ ...previous, target: event.target.value }))}
          />
        </Field>
        {form.kind === 'ssh' && <Field>
          <FieldLabel htmlFor="acp-host-port">端口（可不填）</FieldLabel>
          <Input
            id="acp-host-port"
            inputMode="numeric"
            value={form.port}
            placeholder="22"
            onChange={event => edit(previous => ({ ...previous, port: event.target.value.replace(/[^\d]/g, '') }))}
          />
        </Field>}
        {error && <p role="alert" className="text-xs leading-5 text-destructive">{error}</p>}
      </FieldGroup>
      <DialogFooter>
        <Button type="button" variant="outline" disabled={saving} onClick={onClose}>取消</Button>
        <Button type="button" disabled={saving || locked} onClick={() => void submit()}>{saving ? '保存中…' : '保存'}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}

/** 远程主机管理：列表 + 新增 / 编辑 / 删除；删除有引用防护，编辑被引用主机前确认。 */
function HostManagerDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const ctx = useContext(AcpWorkspaceContext)
  const [formTarget, setFormTarget] = useState<{ open: boolean; host: AcpHost | null }>({ open: false, host: null })
  const [confirmEdit, setConfirmEdit] = useState<AcpHost | null>(null)
  const [pendingDelete, setPendingDelete] = useState<string | null>(null)

  useEffect(() => {
    if (!pendingDelete) return
    const timer = setTimeout(() => setPendingDelete(null), CONFIRM_RESET_MS)
    return () => clearTimeout(timer)
  }, [pendingDelete])

  if (!ctx) return null
  const { workspace, save, saving } = ctx
  const locked = ctx.disabled || workspace.status === 'invalid'

  const remove = async (host: AcpHost) => {
    setPendingDelete(null)
    const ok = await save(workspace.hosts.filter(item => item.id !== host.id), workspace.profiles)
    if (ok) toast.success(`已删除主机「${host.name}」`)
  }

  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
      <DialogHeader>
        <DialogTitle>远程主机</DialogTitle>
        <DialogDescription>供远程助手连接的 SSH / WSL 主机登记，保存后立即生效。</DialogDescription>
      </DialogHeader>
      {workspace.hosts.length === 0
        ? <p className="rounded-xl bg-muted/40 px-4 py-5 text-center text-sm text-muted-foreground">还没有登记远程主机</p>
        : <ItemGroup className="gap-0 divide-y divide-border rounded-xl border border-border">
          {workspace.hosts.map(host => {
            const usedBy = profilesUsingHost(workspace.profiles, host.id)
            const confirming = pendingDelete === host.id
            return <Item key={host.id} className="flex-wrap gap-x-4 gap-y-2 rounded-none px-4 py-3">
              <ItemMedia aria-hidden className="size-4 text-muted-foreground"><Server /></ItemMedia>
              <ItemContent className="basis-48 gap-0">
                <ItemTitle className="flex items-center gap-2 text-[13px] leading-5">
                  {host.name}
                  <Badge variant="secondary">{hostKindLabel(host.kind)}</Badge>
                </ItemTitle>
                <ItemDescription className="mt-0.5 line-clamp-none truncate font-mono text-xs leading-5" title={hostTargetText(host)}>{hostTargetText(host)} · {host.id}</ItemDescription>
              </ItemContent>
              <ItemActions className="gap-1.5">
                <span className="text-xs leading-5 text-muted-foreground">{hostUsageText(usedBy.length)}</span>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={locked || saving}
                  onClick={() => usedBy.length > 0 ? setConfirmEdit(host) : setFormTarget({ open: true, host })}
                ><Pencil data-icon="inline-start" />编辑</Button>
                <Button
                  type="button"
                  size="xs"
                  variant={confirming ? 'destructive' : 'outline'}
                  disabled={locked || saving || usedBy.length > 0}
                  title={usedBy.length > 0 ? `有 ${usedBy.length} 个助手正在使用该主机，请先在助手表单里改换位置` : undefined}
                  onClick={() => confirming ? void remove(host) : setPendingDelete(host.id)}
                ><Trash2 data-icon="inline-start" />{confirming ? '确认删除' : '删除'}</Button>
              </ItemActions>
            </Item>
          })}
        </ItemGroup>}
      <div className="flex justify-end">
        <Button type="button" size="sm" disabled={locked || saving} onClick={() => setFormTarget({ open: true, host: null })}>
          <Plus data-icon="inline-start" />新增主机
        </Button>
      </div>
      <HostFormDialog open={formTarget.open} host={formTarget.host} onClose={() => setFormTarget({ open: false, host: null })} />
      <ConfirmDialog
        open={confirmEdit !== null}
        onOpenChange={(next) => { if (!next) setConfirmEdit(null) }}
        title="编辑正在使用中的主机？"
        description={confirmEdit ? `「${confirmEdit.name}」正被 ${profilesUsingHost(workspace.profiles, confirmEdit.id).length} 个助手使用。保存修改会立即生效，这些助手的下次连接将按新配置进行。` : ''}
        action="继续编辑"
        busy={saving}
        onConfirm={() => setFormTarget({ open: true, host: confirmEdit })}
      />
    </DialogContent>
  </Dialog>
}

/** 操作入口行：「新增助手」与「远程主机」（含主机数）。工作区无效或被禁用时锁定修改。 */
export function AcpWorkspaceActions() {
  const ctx = useContext(AcpWorkspaceContext)
  const [assistantOpen, setAssistantOpen] = useState(false)
  const [hostsOpen, setHostsOpen] = useState(false)
  if (!ctx) return null
  const invalid = ctx.workspace.status === 'invalid'
  const locked = ctx.disabled || ctx.saving || invalid
  return <div className="flex flex-wrap items-center gap-2">
    <Button type="button" size="sm" disabled={locked} onClick={() => setAssistantOpen(true)}>
      <Plus />新增助手
    </Button>
    <Button type="button" size="sm" variant="outline" disabled={locked} onClick={() => setHostsOpen(true)}>
      <Server />远程主机 · {ctx.workspace.hosts.length}
    </Button>
    {invalid && <span className="text-xs leading-5 text-muted-foreground">登记配置无效，暂不能修改</span>}
    <AssistantFormDialog open={assistantOpen} onOpenChange={setAssistantOpen} />
    <HostManagerDialog open={hostsOpen} onOpenChange={setHostsOpen} />
  </div>
}

/** 已登记助手行内操作：测试连接（结果就地展示，含可选模型）；受管理的助手可编辑、删除，已绑定的不允许删除。 */
export function AcpRowActions({ agentId, bound }: { agentId: string; bound: boolean }) {
  const ctx = useContext(AcpWorkspaceContext)
  const [outcome, setOutcome] = useState<AcpTestOutcome | null>(null)
  const [testing, setTesting] = useState(false)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [confirmEdit, setConfirmEdit] = useState(false)
  const [editing, setEditing] = useState(false)
  const testSequence = useRef(0)

  useEffect(() => {
    testSequence.current++
    setOutcome(null)
    setTesting(false)
    return () => { testSequence.current++ }
  }, [ctx?.workspace.revision])

  useEffect(() => {
    if (!confirmingDelete) return
    const timer = setTimeout(() => setConfirmingDelete(false), CONFIRM_RESET_MS)
    return () => clearTimeout(timer)
  }, [confirmingDelete])

  if (!ctx) return null
  const { workspace, disabled, saving, save, test } = ctx
  const locked = disabled || workspace.status === 'invalid'
  // 受管理判定：出现在工作区 profiles 里的助手才提供编辑 / 删除；机主旧登记项只保留测试。
  const profile = workspace.profiles.find(item => item.id === agentId)

  const runTest = async () => {
    const request = ++testSequence.current
    setTesting(true)
    setOutcome(null)
    const result = await test(agentId)
    if (request !== testSequence.current) return
    setOutcome(result)
    setTesting(false)
  }

  const remove = async () => {
    setConfirmingDelete(false)
    const ok = await save(workspace.hosts, workspace.profiles.filter(item => item.id !== agentId))
    if (ok) toast.success(`已删除助手「${profile?.name ?? agentId}」`)
  }

  return <div className="flex flex-wrap items-center gap-1.5">
    <Button type="button" size="xs" variant="outline" disabled={testing} onClick={() => void runTest()}>
      {testing ? '测试中…' : '测试'}
    </Button>
    {profile && <>
      <Button
        type="button"
        size="xs"
        variant="outline"
        disabled={locked || saving}
        onClick={() => bound ? setConfirmEdit(true) : setEditing(true)}
      ><Pencil />编辑</Button>
      <Button
        type="button"
        size="xs"
        variant={confirmingDelete ? 'destructive' : 'outline'}
        disabled={locked || saving || bound}
        title={bound ? '该助手已绑定角色。请先在本行选择「未分配」，再点击「保存权限策略」后删除' : undefined}
        onClick={() => confirmingDelete ? void remove() : setConfirmingDelete(true)}
      ><Trash2 />{confirmingDelete ? '确认删除' : '删除'}</Button>
    </>}
    {outcome && (outcome.ok
      ? <span role="status" className="flex min-w-0 max-w-[420px] flex-col gap-0.5">
        <span className="text-xs leading-5 text-success">{testOutcomeText(outcome.models)}</span>
        {outcome.models.length > 0 && <span className="break-all font-mono text-xs leading-5 text-muted-foreground">{testModelsText(outcome.models)}</span>}
      </span>
      : <span role="alert" className="max-w-[420px] text-xs leading-5 text-destructive">
        连接失败：<span className="break-all">{outcome.error}</span>
      </span>)}
    {profile && <AssistantFormDialog open={editing} onOpenChange={setEditing} profile={profile} />}
    {profile && <ConfirmDialog
      open={confirmEdit}
      onOpenChange={setConfirmEdit}
      title="编辑已绑定的助手？"
      description={`「${profile.name}」已绑定角色。保存修改会立即改写登记，现有 Agent 会话将按新登记重新建立；角色绑定不受影响。`}
      action="继续编辑"
      busy={saving}
      onConfirm={() => setEditing(true)}
    />}
  </div>
}
