import { useState } from 'react'
import { Ban, Plus, Trash2, UserPlus, X } from 'lucide-react'
import { toast } from 'sonner'
import { ADMIN_PERMISSION_HASHES } from '@/lib/router'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Textarea } from '@/components/ui/textarea'
import {
  ADMIN_ROLE_ID,
  GUEST_ROLE_ID,
  POLICY_TOOLS,
  assignPersonRole,
  blockPerson,
  deleteRole,
  newCustomRole,
  normId,
  removePerson,
  selectableRecipients,
  unblockPerson,
  type AccessPolicy,
  type AccessPolicyResp,
  type PolicyTool,
  type RoleCapabilities,
  type RolePush,
} from './policyFlow'

export interface PolicyDraftProps {
  draft: AccessPolicy
  view: AccessPolicyResp
  update: (fn: (p: AccessPolicy) => AccessPolicy) => void
}

const TOOL_LABELS: Record<PolicyTool, string> = {
  read: '读取文件',
  grep: '搜索内容',
  find: '查找文件',
  ls: '列目录',
  glob: '通配查找',
  write: '写文件',
  edit: '编辑文件',
  webfetch: '网页抓取',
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
  return <div className="space-y-2 rounded-lg border p-4">
    <h3 className="text-sm font-bold">指定其他收件人</h3>
    <p className="text-xs leading-5 text-muted-foreground">
      仅能勾选已保存且仍有效的白名单工号，不能手填。新增人员须先到
      <a href={ADMIN_PERMISSION_HASHES.people} className="mx-1 font-medium underline underline-offset-3">用户配置</a>
      加入白名单并保存。发起人本人无需勾选。
    </p>
    <div className="flex flex-wrap items-center gap-2">
      <Input className="h-8 max-w-xs" value={query} onChange={e => setQuery(e.target.value)} placeholder="搜索已保存的工号" aria-label="搜索收件人工号" />
      <span className="text-xs text-muted-foreground">已选 {selected.length} 人</span>
    </div>
    {matched.length === 0 ? (
      <p className="text-sm text-muted-foreground">{candidates.length ? '没有匹配的工号。' : '没有可勾选的工号。'}</p>
    ) : <div className="grid max-h-56 gap-2 overflow-y-auto rounded-md bg-muted/30 p-3 sm:grid-cols-2 lg:grid-cols-3">
      {matched.map(id => <label key={id} className="flex items-center gap-2 px-1 py-0.5">
        <Checkbox checked={selectedSet.has(normId(id))} onCheckedChange={checked => onToggle(id, checked === true)} aria-label={`收件人 ${id}`} />
        <span className="font-mono text-xs">{id}</span>
      </label>)}
    </div>}
    {selected.length > 0 && <div className="flex flex-wrap gap-1">
      {selected.map(id => <Badge key={id} variant="info" className="font-mono">
        {id}
        <button type="button" className="ml-0.5" onClick={() => onToggle(id, false)} aria-label={`移除收件人 ${id}`}><X className="size-3" /></button>
      </Badge>)}
    </div>}
  </div>
}

/** 角色配置：自定义角色 + 角色能力 + 推送范围，编辑同一份策略草稿。 */
export function PolicyRolesCard({ draft, view, update, roleId, onRoleChange }: PolicyDraftProps & {
  roleId: string
  onRoleChange: (id: string) => void
}) {
  const [newName, setNewName] = useState('')
  const [confirmRoleId, setConfirmRoleId] = useState<string | null>(null)
  const role = draft.roles[roleId]!
  const roleIds = [GUEST_ROLE_ID, ADMIN_ROLE_ID, ...Object.keys(draft.roles).filter(id => id !== GUEST_ROLE_ID && id !== ADMIN_ROLE_ID).sort()]
  const isGuest = roleId === GUEST_ROLE_ID
  const builtIn = isGuest || roleId === ADMIN_ROLE_ID
  const memberCount = Object.values(draft.people).filter(id => id === roleId).length
  const agentOn = !isGuest && role.capabilities.agent
  const patchRole = (patch: (current: typeof role) => Partial<typeof role>) => update(p => {
    const current = p.roles[roleId]
    if (!current) return p
    return { ...p, roles: { ...p.roles, [roleId]: { ...current, ...patch(current) } } }
  })
  const patchPush = (patch: Partial<RolePush>) => patchRole(current => ({ push: { ...current.push, ...patch } }))
  const patchCaps = (patch: Partial<RoleCapabilities>) => patchRole(current => ({ capabilities: { ...current.capabilities, ...patch } }))
  const toggleTool = (tool: PolicyTool, on: boolean) => patchCaps({
    tools: on ? [...role.capabilities.tools.filter(x => x !== tool), tool] : role.capabilities.tools.filter(x => x !== tool),
  })

  const create = () => {
    const name = newName.trim()
    if (!name) return
    const { id, role: created } = newCustomRole(name, roleIds)
    update(p => ({ ...p, roles: { ...p.roles, [id]: created } }))
    onRoleChange(id)
    setNewName('')
    toast.success(`已加入角色「${name}」的草稿，能力与推送默认关闭`)
  }
  const remove = () => {
    update(p => deleteRole(p, roleId))
    onRoleChange(GUEST_ROLE_ID)
    setConfirmRoleId(null)
    toast.warning(`已从草稿删除角色「${role.name}」${memberCount ? `，${memberCount} 名成员改为游客` : ''}`)
  }

  return <Card className="gap-0">
    <CardContent className="space-y-5">
      <div>
        <h2 className="text-base font-bold">角色配置</h2>
        <p className="mt-1 text-sm leading-6 text-muted-foreground">自定义角色并配置其能力与主动推送范围。能力决定能做什么，推送范围决定能主动发给谁；两者独立，默认都从最严开始。</p>
      </div>
      <div className="flex flex-wrap items-center gap-3 rounded-md bg-muted/40 p-3">
        <Label htmlFor="permission-role">编辑角色</Label>
        <Select value={roleId} onValueChange={id => { setConfirmRoleId(null); onRoleChange(id) }}>
          <SelectTrigger id="permission-role" className="w-full sm:w-56"><SelectValue /></SelectTrigger>
          <SelectContent>
            {roleIds.map(id => <SelectItem key={id} value={id}>{draft.roles[id]!.name || id}</SelectItem>)}
          </SelectContent>
        </Select>
        <Badge variant={builtIn ? 'secondary' : 'outline'}>{builtIn ? '内置角色' : '自定义角色'}</Badge>
        <span className="text-xs text-muted-foreground">草稿中 {memberCount} 名成员</span>
      </div>

      <div className="space-y-4 border-t pt-4">
        <h3 className="text-sm font-bold">角色能力</h3>
        <p className="text-xs leading-5 text-muted-foreground">消息获准接入后，按人员的归属角色决定可用能力。执行定时任务需要 Agent 和定时任务能力，不等于能推送结果。</p>
        {isGuest ? <Alert><AlertDescription>游客可使用已发布的 FAQ，不开放 Agent、定时任务、工作区或工具。</AlertDescription></Alert> : <div className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="flex items-center justify-between gap-3 rounded-lg border p-3">
              <span className="text-sm font-bold">Agent 会话</span>
              <Switch checked={agentOn} onCheckedChange={checked => patchCaps({ agent: checked })} aria-label="Agent 会话" />
            </label>
            <label className="flex items-center justify-between gap-3 rounded-lg border p-3">
              <span className="text-sm font-bold">定时任务执行</span>
              <Switch checked={role.capabilities.schedule} onCheckedChange={checked => patchCaps({ schedule: checked })} aria-label="定时任务执行" />
            </label>
          </div>
          <div className="space-y-3 rounded-lg border p-4">
            <h3 className="text-sm font-bold">Agent 的工作区与工具</h3>
            <div className="space-y-1.5">
              <Label htmlFor="permission-workspace">个人工作区</Label>
              <Select value={role.capabilities.workspace} onValueChange={value => patchCaps({ workspace: value as RoleCapabilities['workspace'] })}>
                <SelectTrigger id="permission-workspace" className="w-full sm:w-56"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">无工作区</SelectItem>
                  <SelectItem value="read">只读</SelectItem>
                  <SelectItem value="write">读写</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <p className="text-sm font-medium">文件与网络工具</p>
            <div className="flex flex-wrap gap-x-4 gap-y-2">
              {POLICY_TOOLS.map(tool => <label key={tool} className="flex items-center gap-2 text-sm">
                <Checkbox checked={role.capabilities.tools.includes(tool)} onCheckedChange={checked => toggleTool(tool, checked === true)} aria-label={TOOL_LABELS[tool]} />
                <span>{TOOL_LABELS[tool]}</span>
              </label>)}
            </div>
            <p className="text-xs leading-5 text-muted-foreground">本机命令、邮件、Skill 和 MCP 不在此开放。{!agentOn && '未启用 Agent 时，不使用此处的工具与工作区。'}</p>
          </div>
          {agentOn && <div className="space-y-1.5">
            <Label htmlFor="permission-behavior-prompt">行为提示</Label>
            <Textarea id="permission-behavior-prompt" className="min-h-20" value={role.capabilities.behaviorPrompt} onChange={e => patchCaps({ behaviorPrompt: e.target.value })} placeholder="描述该角色的 Agent 应遵守的行为约束（不授予额外权限）" />
          </div>}
        </div>}
      </div>

      <div className="space-y-4 border-t pt-4">
        <h3 className="text-sm font-bold">主动推送</h3>
        <p className="text-xs leading-5 text-muted-foreground">这是角色的主动发送授权，不影响正常的原路回复。即时派发和定时推送分别开启，均只发私聊，收件人限白名单内。不提供「推送给任何人」。</p>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="flex items-center justify-between gap-3 rounded-lg border p-3">
            <span><span className="block text-sm font-bold">即时派发</span><span className="text-xs text-muted-foreground">发起时立即发送</span></span>
            <Switch checked={role.push.immediate} disabled={role.push.scope === 'reply_only'} onCheckedChange={checked => patchPush({ immediate: checked })} aria-label="即时派发" />
          </label>
          <label className="flex items-center justify-between gap-3 rounded-lg border p-3">
            <span><span className="block text-sm font-bold">定时推送</span><span className="text-xs text-muted-foreground">定时任务的结果通知</span></span>
            <Switch checked={role.push.scheduled} disabled={role.push.scope === 'reply_only'} onCheckedChange={checked => patchPush({ scheduled: checked })} aria-label="定时推送" />
          </label>
        </div>
        <div className="space-y-2">
          <Label htmlFor="permission-push-scope">推送范围</Label>
          <Select value={role.push.scope} onValueChange={value => {
            const scope = value as RolePush['scope']
            patchPush({
              scope,
              recipients: scope === 'selected' ? role.push.recipients : [],
              ...(scope === 'reply_only' ? { immediate: false, scheduled: false } : {}),
            })
          }}>
            <SelectTrigger id="permission-push-scope" className="w-full sm:w-72"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="reply_only">仅原路回复</SelectItem>
              <SelectItem value="self">仅私聊本人</SelectItem>
              <SelectItem value="selected">私聊本人及指定白名单成员</SelectItem>
            </SelectContent>
          </Select>
          <p className="text-xs leading-5 text-muted-foreground">{role.push.scope === 'reply_only'
            ? '此范围不允许主动发送。选定私聊范围后，再分别开启即时或定时推送。'
            : '本人是发起人的 WeLink 工号，定时通知本人也算主动推送。'}</p>
        </div>
        {role.push.scope === 'selected' && <CandidatePicker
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

      <div className="space-y-3 border-t pt-4">
        <h3 className="text-sm font-bold">管理角色</h3>
        <p className="text-xs leading-5 text-muted-foreground">仅游客和管理员是内置角色，不可删除。自定义角色的能力和推送默认关闭；删除后，该角色的成员回到游客。</p>
        <div className="flex flex-wrap items-center gap-2">
          <Input className="w-full sm:w-56" value={role.name} onChange={e => patchRole(() => ({ name: e.target.value }))} aria-label="当前角色名称" placeholder="当前角色名称" />
          {!builtIn && (confirmRoleId === roleId ? <>
            <Button type="button" variant="destructive" size="sm" onClick={remove}>确认删除角色</Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => setConfirmRoleId(null)}>取消</Button>
          </> : <Button type="button" variant="ghost" size="sm" className="text-destructive hover:text-destructive" onClick={() => setConfirmRoleId(roleId)}><Trash2 className="size-4" />删除角色</Button>)}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Input className="w-full sm:w-56" value={newName} onChange={e => setNewName(e.target.value)} placeholder="新角色名称" aria-label="新角色名称" onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); create() } }} />
          <Button type="button" variant="outline" size="sm" onClick={create} disabled={!newName.trim()}><Plus className="size-4" />新建自定义角色</Button>
        </div>
      </div>
    </CardContent>
  </Card>
}

export function PolicyPeopleCard({ draft, view, update }: PolicyDraftProps) {
  const [query, setQuery] = useState('')
  const [only, setOnly] = useState<'all' | 'assigned'>('all')
  const [newPerson, setNewPerson] = useState('')
  const blockedSet = new Set(draft.blocked.map(normId))
  const savedPeople = new Set(view.candidates.map(normId))
  const roleEntries = Object.entries(draft.roles)

  const addPerson = () => {
    const id = newPerson.trim()
    if (!id) return
    if (blockedSet.has(normId(id))) {
      toast.warning(`${id} 在黑名单中：请先解除拉黑再加入白名单`)
      return
    }
    if (Object.keys(draft.people).some(key => normId(key) === normId(id))) {
      toast.message(`${id} 已在人员白名单中`)
      setNewPerson('')
      return
    }
    update(p => ({ ...p, people: { ...p.people, [id]: GUEST_ROLE_ID } }))
    setNewPerson('')
    toast.success(`已将 ${id} 加入草稿（游客），保存后生效`)
  }

  const revoke = (id: string, blocked: boolean) => {
    update(p => blocked ? blockPerson(p, id) : removePerson(p, id))
    toast.warning(`已在草稿中${blocked ? '拉黑' : '移除'} ${id}，并清除关联的角色、收件人和账号绑定`)
  }

  const q = normId(query)
  const rows = Object.keys(draft.people).filter(id => (!q || normId(id).includes(q)) && (only === 'all' || draft.people[id] !== GUEST_ROLE_ID))

  return <div className="space-y-4">
    <details className="rounded-lg border bg-card">
      <summary className="cursor-pointer list-none px-4 py-2.5 text-sm font-medium text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">来源通过后如何按工号判断？（黑名单 / 白名单 / 名单外）</summary>
      <div className="border-t p-4">
        <p className="text-sm leading-6 text-muted-foreground">可信私聊和通过群门禁的消息共用这份人员名单。以下结果以权限策略有效为前提，管理员也不例外。</p>
        <dl className="mt-3 grid gap-3 md:grid-cols-3">
          <div className="rounded-md bg-destructive/7 p-3"><dt className="text-sm font-bold">黑名单 · 静默</dt><dd className="mt-1 text-xs leading-5 text-muted-foreground">优先拒绝。不回复，不进入会话。</dd></div>
          <div className="rounded-md bg-mint/65 p-3"><dt className="text-sm font-bold">白名单 · 可对话</dt><dd className="mt-1 text-xs leading-5 text-muted-foreground">允许建立会话，再按该人的归属角色处理。</dd></div>
          <div className="rounded-md bg-muted/40 p-3"><dt className="text-sm font-bold">名单外 · 仅提示</dt><dd className="mt-1 text-xs leading-5 text-muted-foreground">只回固定开通提示，不建会话、不查 FAQ、不调用 Agent。</dd></div>
        </dl>
      </div>
    </details>
    <Card className="gap-0">
      <CardContent className="space-y-4">
        <div className="space-y-1">
          <h2 className="text-base font-bold">人员白名单 <Badge variant="secondary">{Object.keys(draft.people).length} 人</Badge></h2>
          <p className="text-sm leading-6 text-muted-foreground">新增默认游客，保存后才能改角色或被勾为收件人。白名单里的人必须归属一个角色。拉黑或移除会同时撤销角色、收件人引用和后台绑定；重新加入不会恢复旧授权。</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Input className="w-full sm:w-56" value={newPerson} onChange={e => setNewPerson(e.target.value)} placeholder="新增工号（默认游客）" aria-label="新增工号" onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addPerson() } }} />
          <Button type="button" variant="outline" size="sm" onClick={addPerson} disabled={!newPerson.trim()}><UserPlus className="size-4" />新增人员</Button>
        </div>
        <div className="flex flex-wrap items-center gap-2 border-t pt-3">
          <Input className="h-8 w-full sm:w-56" value={query} onChange={e => setQuery(e.target.value)} placeholder="搜索工号" aria-label="搜索工号" />
          <div className="flex gap-1">
            {([['all', '全部'], ['assigned', '非游客']] as const).map(([value, label]) => <Button key={value} type="button" size="xs" aria-pressed={only === value} variant={only === value ? 'default' : 'outline'} onClick={() => setOnly(value)}>{label}</Button>)}
          </div>
          <span className="text-xs text-muted-foreground">已保存的收件人候选 {view.candidates.length} 人</span>
        </div>
        <Table>
          <TableHeader><TableRow><TableHead>工号</TableHead><TableHead className="w-56">归属角色（必选）</TableHead><TableHead className="w-40">操作</TableHead></TableRow></TableHeader>
          <TableBody>
            {rows.length === 0 && <TableRow><TableCell colSpan={3} className="text-sm text-muted-foreground">{Object.keys(draft.people).length ? '没有匹配的人员' : '白名单暂无人员，点上方「新增人员」输入工号添加'}</TableCell></TableRow>}
            {rows.map(id => {
              const roleId = draft.people[id]!
              const saved = savedPeople.has(normId(id))
              const blocked = blockedSet.has(normId(id))
              return <TableRow key={id}>
                <TableCell className="whitespace-nowrap font-mono text-xs">{id} {!saved && <Badge variant="outline" className="ml-1 font-sans">待保存</Badge>}</TableCell>
                <TableCell>
                  <Select value={roleId} onValueChange={value => update(p => assignPersonRole(p, id, value))} disabled={blocked || !saved}>
                    <SelectTrigger className="w-full min-w-24" aria-label={`${id} 的角色`}><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {!draft.roles[roleId] && <SelectItem value={roleId} disabled>未知角色 {roleId}</SelectItem>}
                      {roleEntries.map(([rid, role]) => <SelectItem key={rid} value={rid}>{role.name || rid}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </TableCell>
                <TableCell>
                  <div className="flex items-center gap-1">
                    {blocked ? <Button type="button" variant="outline" size="xs" onClick={() => update(p => unblockPerson(p, id))}>解除拉黑</Button> : <>
                      <Button type="button" variant="outline" size="xs" onClick={() => revoke(id, true)} aria-label={`拉黑 ${id}`}><Ban className="size-3.5" />拉黑</Button>
                      <Button type="button" variant="ghost" size="xs" className="text-destructive hover:text-destructive" onClick={() => revoke(id, false)} aria-label={`移除 ${id}`}><Trash2 className="size-3.5" />移除</Button>
                    </>}
                  </div>
                </TableCell>
              </TableRow>
            })}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
    <Card className="gap-0">
      <CardContent className="space-y-2">
        <h2 className="text-base font-bold">人员黑名单 <Badge variant="outline">{draft.blocked.length} 人</Badge></h2>
        <p className="text-sm leading-6 text-muted-foreground">黑名单优先。解除拉黑不会自动加入白名单；如需恢复，请重新添加。</p>
        {draft.blocked.length === 0 ? <p className="text-sm text-muted-foreground">黑名单暂无人员。</p> : <div className="flex flex-wrap gap-2">
          {draft.blocked.map(id => <Badge key={id} variant="destructive" className="font-mono">
            {id}<button type="button" className="ml-0.5" onClick={() => update(p => unblockPerson(p, id))} aria-label={`解除拉黑 ${id}`}><X className="size-3" /></button>
          </Badge>)}
        </div>}
      </CardContent>
    </Card>
  </div>
}

export function PolicyBindingsCard({ draft, view, update }: PolicyDraftProps) {
  const blockedSet = new Set(draft.blocked.map(normId))
  const bindable = Object.keys(draft.people).filter(id => !blockedSet.has(normId(id)))
  const bind = (operatorId: number, personId: string | null) => update(p => {
    const key = String(operatorId)
    const adminBindings = { ...p.adminBindings }
    if (personId) adminBindings[key] = personId
    else delete adminBindings[key]
    return { ...p, adminBindings }
  })
  const boundCounts = new Map<string, number>()
  for (const bound of Object.values(draft.adminBindings)) {
    boundCounts.set(normId(bound), (boundCounts.get(normId(bound)) ?? 0) + 1)
  }
  const duplicated = [...boundCounts.entries()].filter(([, n]) => n > 1).map(([id]) => id)

  return <Card className="gap-0">
    <CardContent className="space-y-4">
      <div>
        <h2 className="text-base font-bold">后台账号绑定</h2>
        <p className="mt-1 text-sm leading-6 text-muted-foreground">后台登录账号 → 白名单工号 → 该工号的角色。绑定用于核实手动派发或创建定时任务的发起身份，不改变后台登录权限。</p>
      </div>
      <Alert><AlertDescription>未绑定不能代发或创建定时任务。保存前，后台仍按已保存的绑定和角色授权运行。</AlertDescription></Alert>
      {view.operators.length === 0 ? <p className="text-sm text-muted-foreground">暂无可绑定的后台账号。</p> : <Table>
        <TableHeader><TableRow><TableHead>后台登录账号</TableHead><TableHead className="w-64">WeLink 工号</TableHead><TableHead>绑定后角色</TableHead></TableRow></TableHeader>
        <TableBody>
          {view.operators.map(op => {
            const bound = draft.adminBindings[String(op.id)]
            const person = bound && bindable.find(id => normId(id) === normId(bound))
            const role = person ? draft.roles[draft.people[person]!] : undefined
            return <TableRow key={op.id}>
              <TableCell><span className="font-mono text-xs">{op.username}</span>{op.id === view.requestingUserId && <Badge variant="info" className="ml-2">当前登录</Badge>}</TableCell>
              <TableCell>
                <Select value={person || bound || '__none__'} onValueChange={value => bind(op.id, value === '__none__' ? null : value)}>
                  <SelectTrigger className="w-full min-w-28" aria-label={`${op.username} 的绑定工号`}><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__none__">未绑定</SelectItem>
                    {bound && !person && <SelectItem value={bound} disabled>{bound}（不在有效白名单）</SelectItem>}
                    {bindable.map(id => <SelectItem key={id} value={id}>{id}</SelectItem>)}
                  </SelectContent>
                </Select>
              </TableCell>
              <TableCell>{role ? <Badge variant="secondary">{role.name}</Badge> : bound ? <Badge variant="warning">绑定工号无有效角色</Badge> : <span className="text-xs text-muted-foreground">未绑定</span>}</TableCell>
            </TableRow>
          })}
        </TableBody>
      </Table>}
      {duplicated.length > 0 && <Alert><AlertDescription>多个后台账号绑定同一工号（{duplicated.join('、')}），将按同一角色范围授权。</AlertDescription></Alert>}
    </CardContent>
  </Card>
}
