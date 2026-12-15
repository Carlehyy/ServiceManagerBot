import { useState } from 'react'
import { CircleAlert, Link2Off, Plus, X } from 'lucide-react'
import { toast } from 'sonner'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldContent, FieldDescription, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Textarea } from '@/components/ui/textarea'
import {
  ADMIN_ROLE_ID,
  GUEST_ROLE_ID,
  UNASSIGNED_AGENT,
  acpBindingFaults,
  acpBindingFaultText,
  deleteRole,
  newCustomRole,
  normId,
  roleAgentOptions,
  selectableRecipients,
  setRoleAgent,
  type AccessPolicy,
  type AccessPolicyResp,
  type AgentRegistryView,
  type PolicyAgent,
  type RoleCapabilities,
  type RolePush,
} from './policyFlow'
import { RoleMembersSection } from './RoleMembers'

export interface PolicyDraftProps {
  draft: AccessPolicy
  view: AccessPolicyResp
  update: (fn: (p: AccessPolicy) => AccessPolicy) => void
}

function CandidatePicker({ candidates, selected, onToggle }: {
  candidates: string[]
  selected: string[]
  onToggle: (id: string, checked: boolean) => void
}) {
  const [query, setQuery] = useState('')
  const q = normId(query)
  const selectedSet = new Set(selected.map(normId))
  const matched = candidates.filter(id => !q || normId(id).includes(q))
  return <div className="flex flex-col gap-2 rounded-lg border p-4">
    <h3 className="text-sm font-bold">指定其他收件人</h3>
    <p className="text-xs leading-5 text-muted-foreground">
      仅能勾选已保存且仍有效的白名单工号，不能手填。新增人员须先到
      <a href="/users" className="mx-1 font-medium underline underline-offset-3">用户配置</a>
      加入白名单并保存。发起人本人无需勾选。
    </p>
    <div className="flex flex-wrap items-center gap-2">
      <Input className="h-8 max-w-xs" value={query} onChange={e => setQuery(e.target.value)} placeholder="搜索已保存的工号" aria-label="搜索收件人工号" />
      <span className="text-xs text-muted-foreground">已选 {selected.length} 人</span>
    </div>
    {matched.length === 0 ? (
      <p className="text-sm text-muted-foreground">{candidates.length ? '没有匹配的工号。' : '没有可勾选的工号。'}</p>
    ) : <div className="grid max-h-56 gap-2 overflow-y-auto rounded-md bg-muted/30 p-3 sm:grid-cols-2 lg:grid-cols-3">
      {matched.map(id => <Field key={id} orientation="horizontal" className="gap-2 px-1 py-0.5">
        <Checkbox id={`recipient-${id}`} checked={selectedSet.has(normId(id))} onCheckedChange={checked => onToggle(id, checked === true)} aria-label={`收件人 ${id}`} />
        <FieldLabel htmlFor={`recipient-${id}`} className="font-mono text-xs font-normal">{id}</FieldLabel>
      </Field>)}
    </div>}
    {selected.length > 0 && <div className="flex flex-wrap gap-1">
      {selected.map(id => <Badge key={id} variant="info" className="font-mono">
        {id}
        <Button type="button" variant="ghost" size="icon-xs" className="ml-0.5 size-4 hover:bg-transparent" onClick={() => onToggle(id, false)} aria-label={`移除收件人 ${id}`}><X /></Button>
      </Badge>)}
    </div>}
  </div>
}

/** 助手列摘要：优先显示登记名称（缺省回落 ID）；按显式绑定判定，游客一律不可用。 */
function agentCellText(roleId: string, agentId: string | undefined, agents: PolicyAgent[]): string {
  if (roleId === GUEST_ROLE_ID) return '不可用'
  if (!agentId) return '未绑定'
  return agents.find(agent => agent.id === agentId)?.name ?? agentId
}

/**
 * 角色配置弹窗的「Agent 会话」分区：为本角色分配 / 改绑 / 解除 ACP 助手（登记表来自策略快照，
 * 助手本体在助手配置页登记）。存量绑定的问题就地提示并可一键解除；游客不可绑定，
 * 误存的绑定同样就地解除。绑定与解除一并维护 capabilities.agent，保存仍在顶部统一生效。
 */
export function RoleAgentSection({ draft, view, update, roleId }: PolicyDraftProps & { roleId: string }) {
  const role = draft.roles[roleId]
  if (!role) return null
  const registry: AgentRegistryView = { agents: view.agents, agentRegistryStatus: view.agentRegistryStatus }
  const faults = role.agentId ? acpBindingFaults(draft, registry, roleId) : []
  const unbind = () => update(p => setRoleAgent(p, roleId, null))

  if (roleId === GUEST_ROLE_ID) return <>
    <Alert><AlertDescription>游客不绑定助手，也不开放 Agent 会话与主动推送。</AlertDescription></Alert>
    {/* 游客不能绑定助手；只有存量数据里误存了绑定时才提示并就地解除。 */}
    {role.agentId && <Alert variant="destructive">
      <AlertDescription className="flex flex-wrap items-center gap-2">
        <span>该游客角色带着存量绑定「{role.agentId}」，保存会被拒绝。</span>
        <Button type="button" variant="outline" size="xs" onClick={unbind}><Link2Off data-icon="inline-start" />解除绑定</Button>
      </AlertDescription>
    </Alert>}
  </>

  return <div className="flex flex-col gap-3">
    <Field className="gap-1.5">
      <FieldLabel htmlFor="permission-role-agent">绑定助手</FieldLabel>
      <Select
        value={role.agentId ?? UNASSIGNED_AGENT}
        onValueChange={next => update(p => setRoleAgent(p, roleId, next === UNASSIGNED_AGENT ? null : next))}
      >
        <SelectTrigger id="permission-role-agent" className="w-full sm:w-72" aria-label={`角色 ${role.name || roleId} 的绑定助手`}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            {roleAgentOptions(draft, registry, roleId).map(option => (
              <SelectItem key={option.value} value={option.value} disabled={option.disabled}>{option.label}</SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
      <FieldDescription className="text-xs leading-5">
        {view.agentRegistryStatus === 'invalid'
          ? 'ACP 登记配置无效：暂无可选助手，也无法核对新绑定。请到助手配置检查登记文件后重新加载策略；已保存的绑定保留，可先解除。'
          : view.agents.length === 0
            ? <>尚未登记 ACP 助手，暂无可绑定。先到<a href="/assistants" className="mx-1 font-medium underline underline-offset-3">助手配置</a>登记本机、SSH 或 WSL 助手。</>
            : '保存权限策略且助手上线后，本角色即可使用 Agent 会话。改选即改绑，原助手随之释放。已被其他角色绑定的助手不可选，请先在对应角色中解绑。'}
      </FieldDescription>
    </Field>
    {faults.length > 0 && <Alert variant="destructive">
      <AlertDescription className="flex flex-wrap items-center gap-2">
        <span className="flex items-start gap-1.5">
          <CircleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          {faults.map(fault => acpBindingFaultText(fault, roleId, role.agentId!)).join('；')}。
        </span>
        <Button type="button" variant="outline" size="xs" onClick={unbind}><Link2Off data-icon="inline-start" />解除绑定</Button>
      </AlertDescription>
    </Alert>}
  </div>
}

function pushScopeLabel(p: RolePush): string {
  if (p.scope === 'reply_only') return '仅原路回复'
  return p.scope === 'self' ? '仅本人' : '指定成员'
}

/** 主动推送列：通道用彩色徽标，范围用灰字补充，替换原来的纯文本摘要。 */
function PushCell({ push }: { push: RolePush }) {
  // 「仅原路回复」是默认状态，用中性文字；只有真正开了主动推送的才用彩色徽标提示。
  if (push.scope === 'reply_only') return <span className="text-xs text-muted-foreground">仅原路回复</span>
  const scope = <p className="text-xs text-muted-foreground">{pushScopeLabel(push)}</p>
  if (!push.immediate) return <div className="flex flex-col gap-1"><Badge variant="secondary">未开启</Badge>{scope}</div>
  return <div className="flex flex-col gap-1"><Badge variant="info">即时</Badge>{scope}</div>
}

const ROLE_TONES = ['bg-cold/10 text-cold', 'bg-warning-surface text-warning', 'bg-success/10 text-success', 'bg-premium/10 text-premium']

/** 角色头像配色：管理员固定品牌红、游客固定灰，其余自定义角色按 id 稳定散列。 */
function roleTone(id: string): string {
  if (id === ADMIN_ROLE_ID) return 'bg-accent text-accent-foreground'
  if (id === GUEST_ROLE_ID) return 'bg-muted text-muted-foreground'
  let hash = 0
  for (const ch of id) hash = (hash * 31 + ch.charCodeAt(0)) % 997
  return ROLE_TONES[hash % ROLE_TONES.length]
}

/** 角色配置：表格列出全部角色，点「配置」在弹窗中绑定助手、编辑行为提示与推送范围，编辑同一份策略草稿。 */
export function PolicyRolesCard({ draft, view, update, roleId, onRoleChange }: PolicyDraftProps & {
  roleId: string
  onRoleChange: (id: string) => void
}) {
  const [newName, setNewName] = useState('')
  const [creating, setCreating] = useState(false)
  const [editing, setEditing] = useState(false)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const roleIds = [GUEST_ROLE_ID, ADMIN_ROLE_ID, ...Object.keys(draft.roles).filter(id => id !== GUEST_ROLE_ID && id !== ADMIN_ROLE_ID).sort()]
  const role = draft.roles[roleId]
  const isGuest = roleId === GUEST_ROLE_ID

  const patchRole = (patch: (current: AccessPolicy['roles'][string]) => Partial<AccessPolicy['roles'][string]>) => update(p => {
    const current = p.roles[roleId]
    if (!current) return p
    return { ...p, roles: { ...p.roles, [roleId]: { ...current, ...patch(current) } } }
  })
  const patchPush = (patch: Partial<RolePush>) => patchRole(current => ({ push: { ...current.push, ...patch } }))
  const patchCaps = (patch: Partial<RoleCapabilities>) => patchRole(current => ({ capabilities: { ...current.capabilities, ...patch } }))

  const openConfig = (id: string) => { onRoleChange(id); setConfirmDeleteId(null); setEditing(true) }
  const create = () => {
    const name = newName.trim()
    if (!name) return
    const { id, role: created } = newCustomRole(name, roleIds)
    update(p => ({ ...p, roles: { ...p.roles, [id]: created } }))
    setNewName('')
    setCreating(false)
    onRoleChange(id)
    setEditing(true)
    toast.success(`已加入角色「${name}」的草稿，推送默认关闭`)
  }
  const remove = (id: string) => {
    const name = draft.roles[id]?.name || id
    update(p => deleteRole(p, id))
    if (roleId === id) setEditing(false)
    setConfirmDeleteId(null)
    toast.warning(`已从草稿删除角色「${name}」，其成员改为游客`)
  }

  return <>
    <Card className="gap-4">
      <CardHeader>
        <CardTitle asChild className="text-base"><h2>角色配置</h2></CardTitle>
        <CardDescription className="leading-6">每个角色定义一类人能主动收到什么。点「配置」绑定助手、维护成员、编辑行为提示与推送，保存仍在顶部「保存权限策略」统一生效。</CardDescription>
        <CardAction><Button type="button" size="sm" variant="accent" onClick={() => setCreating(true)}><Plus data-icon="inline-start" />新建角色</Button></CardAction>
      </CardHeader>
      <CardContent>
        <Table>
          <TableHeader><TableRow>
            <TableHead>角色</TableHead>
            <TableHead className="w-16">成员</TableHead>
            <TableHead className="w-32">助手</TableHead>
            <TableHead>主动推送</TableHead>
            <TableHead className="w-44">操作</TableHead>
          </TableRow></TableHeader>
          <TableBody className="[&_tr:nth-child(even)]:bg-secondary/60">
            {roleIds.map(id => {
              const r = draft.roles[id]!
              const built = id === GUEST_ROLE_ID || id === ADMIN_ROLE_ID
              const count = Object.values(draft.people).filter(x => x === id).length
              const faulty = r.agentId ? acpBindingFaults(draft, { agents: view.agents, agentRegistryStatus: view.agentRegistryStatus }, id).length > 0 : false
              const agentText = agentCellText(id, r.agentId, view.agents)
              return <TableRow key={id}>
                <TableCell>
                  <div className="flex items-center gap-3">
                    <Avatar className={`size-9 text-xs font-bold ${roleTone(id)}`} aria-hidden>
                      <AvatarFallback className="bg-transparent text-xs font-bold">{(r.name || id).trim().charAt(0)}</AvatarFallback>
                    </Avatar>
                    <div className="min-w-0">
                      <p className="font-medium">{r.name || id}</p>
                      <p className="mt-0.5 text-xs text-muted-foreground">{built ? '内置' : '自定义'}</p>
                    </div>
                  </div>
                </TableCell>
                <TableCell className="font-numeric">{count}</TableCell>
                <TableCell className="whitespace-normal text-xs text-muted-foreground" title={r.agentId ?? undefined}>
                  {faulty
                    ? <span className="flex items-center gap-1 text-destructive"><CircleAlert className="size-3.5 shrink-0" aria-hidden />{agentText}（需处理）</span>
                    : agentText}
                </TableCell>
                <TableCell><PushCell push={r.push} /></TableCell>
                <TableCell>
                  <div className="flex flex-wrap items-center gap-3">
                    <Button type="button" variant="link" size="xs" className="h-auto p-0 text-primary" onClick={() => openConfig(id)} aria-label={`配置 ${r.name || id}`}>配置</Button>
                    {!built && (confirmDeleteId === id ? <>
                      <Button type="button" variant="destructive" size="xs" onClick={() => remove(id)}>确认删除</Button>
                      <Button type="button" variant="ghost" size="xs" onClick={() => setConfirmDeleteId(null)}>取消</Button>
                    </> : <Button type="button" variant="ghost" size="xs" className="h-auto p-0 text-destructive hover:bg-transparent hover:text-destructive" onClick={() => setConfirmDeleteId(id)} aria-label={`删除 ${r.name || id}`}>删除</Button>)}
                  </div>
                </TableCell>
              </TableRow>
            })}
          </TableBody>
        </Table>
      </CardContent>
    </Card>

    <Dialog open={creating} onOpenChange={setCreating}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>新建角色</DialogTitle>
          <DialogDescription>创建后立即打开配置；主动推送默认关闭，保存仍在顶部「保存权限策略」统一生效。</DialogDescription>
        </DialogHeader>
        <Field>
          <FieldLabel htmlFor="permission-new-role-name">角色名称</FieldLabel>
          <Input id="permission-new-role-name" value={newName} onChange={e => setNewName(e.target.value)} placeholder="请输入角色名称" autoFocus onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); create() } }} />
        </Field>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={() => setCreating(false)}>取消</Button>
          <Button type="button" onClick={create} disabled={!newName.trim()}>创建并配置</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <Dialog open={editing} onOpenChange={setEditing}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>配置角色{role ? `：${role.name || roleId}` : ''}</DialogTitle>
          <DialogDescription>维护该角色的成员、绑定该角色的 ACP 助手、编辑行为提示与主动推送范围。修改先进入草稿，点页面顶部「保存权限策略」后统一生效。</DialogDescription>
        </DialogHeader>
        {role && <div className="flex flex-col gap-5">
          <Field className="gap-1.5">
            <FieldLabel htmlFor="permission-role-name">角色名称</FieldLabel>
            <Input id="permission-role-name" value={role.name} onChange={e => patchRole(() => ({ name: e.target.value }))} placeholder="角色名称" />
          </Field>

          <RoleMembersSection key={roleId} draft={draft} update={update} roleId={roleId} savedWhitelist={view.candidates} />

          <div className="flex flex-col gap-3 border-t pt-4">
            <h3 className="text-sm font-bold">Agent 会话</h3>
            <RoleAgentSection draft={draft} view={view} update={update} roleId={roleId} />
            {!isGuest && <Field className="gap-1.5">
              <FieldLabel htmlFor="permission-behavior-prompt">行为提示</FieldLabel>
              <Textarea id="permission-behavior-prompt" className="min-h-20" value={role.capabilities.behaviorPrompt} onChange={e => patchCaps({ behaviorPrompt: e.target.value })} placeholder="描述该角色绑定助手后应遵守的行为约束（不授予额外权限）" />
              <FieldDescription className="text-xs leading-5">行为提示在角色绑定助手后随会话生效，是否可用以助手的显式绑定为准。</FieldDescription>
            </Field>}
          </div>

          <div className="flex flex-col gap-3 border-t pt-4">
            <h3 className="text-sm font-bold">主动推送</h3>
            <p className="text-xs leading-5 text-muted-foreground">不影响正常的原路回复。即时派发只发私聊，收件人限白名单内。不提供「推送给任何人」。</p>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field orientation="horizontal" className="rounded-lg border p-3">
                <FieldContent className="gap-0">
                  <FieldLabel htmlFor="permission-push-immediate" className="font-bold">即时派发</FieldLabel>
                  <FieldDescription className="text-xs">发起时立即发送</FieldDescription>
                </FieldContent>
                <Switch id="permission-push-immediate" checked={role.push.immediate} disabled={role.push.scope === 'reply_only'} onCheckedChange={checked => patchPush({ immediate: checked })} aria-label="即时派发" />
              </Field>
              {isGuest && <span className="self-center text-xs text-muted-foreground">游客不可主动推送。</span>}
            </div>
            {!isGuest && <Field>
              <FieldLabel htmlFor="permission-push-scope">推送范围</FieldLabel>
              <Select value={role.push.scope} onValueChange={value => {
                const scope = value as RolePush['scope']
                patchPush({ scope, recipients: scope === 'selected' ? role.push.recipients : [], ...(scope === 'reply_only' ? { immediate: false } : {}) })
              }}>
                <SelectTrigger id="permission-push-scope" className="w-full sm:w-72"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value="reply_only">仅原路回复</SelectItem>
                    <SelectItem value="self">仅私聊本人</SelectItem>
                    <SelectItem value="selected">私聊本人及指定白名单成员</SelectItem>
                  </SelectGroup>
                </SelectContent>
              </Select>
            </Field>}
            {!isGuest && role.push.scope === 'selected' && <CandidatePicker
              key={roleId}
              candidates={selectableRecipients(view.candidates, draft)}
              selected={role.push.recipients}
              onToggle={(id, on) => patchPush({
                recipients: on
                  ? [...role.push.recipients.filter(x => normId(x) !== normId(id)), id]
                  : role.push.recipients.filter(x => normId(x) !== normId(id)),
              })}
            />}
          </div>
        </div>}
        <DialogFooter showCloseButton />
      </DialogContent>
    </Dialog>
  </>
}
