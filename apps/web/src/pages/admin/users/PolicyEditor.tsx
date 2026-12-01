import { useState } from 'react'
import { Ban, Plus, Trash2, UserPlus, X } from 'lucide-react'
import { toast } from 'sonner'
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
  type AccessRole,
  type PolicyTool,
  type RoleCapabilities,
  type RolePush,
} from './policyFlow'

/**
 * 访问策略编辑器（04 用户配置 · 角色区）：
 * ① 策略角色（内置 guest/admin 可配受控项 + 自定义角色稳定 ID 生成）
 * ② 人员指派与拉黑（policy.people 即人员白名单：新增=guest、选游客保留记录，删除/拉黑联动清指派/收件人/绑定）
 * ③ 后台账号绑定（现有用户列表 + 人员名单下拉，不自动推断）。
 * 收件人一律搜索勾选「已保存」的人员白名单（服务端 candidates 唯一判定），
 * 本草稿已拉黑/已删除的候选不可选；邮件 / Skill / MCP / bash 不在本策略内，不提供开启入口。
 */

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

/** 收件人搜索勾选器：候选只取已保存的人员白名单（本草稿已拉黑/已删除的已过滤）；新增人员需保存后才能勾选。 */
function CandidatePicker({ candidates, selected, onToggle }: {
  candidates: string[]
  selected: string[]
  onToggle: (id: string, checked: boolean) => void
}) {
  const [query, setQuery] = useState('')
  const q = query.trim().toLowerCase()
  const selectedSet = new Set(selected.map(normId))
  const matched = candidates.filter(id => !q || id.toLowerCase().includes(q))
  return <div className="space-y-2">
    <div className="flex flex-wrap items-center gap-2">
      <Input
        className="h-8 max-w-xs"
        value={query}
        onChange={e => setQuery(e.target.value)}
        placeholder="搜索工号（仅已保存的人员白名单可选）"
        aria-label="搜索收件人工号"
      />
      <span className="text-xs text-muted-foreground">已选 {selected.length} 人</span>
    </div>
    {matched.length === 0 ? (
      <p className="text-xs text-muted-foreground">
        没有可勾选的工号：新增收件人需先在
        <a href="#users-people" className="mx-1 underline underline-offset-3">「人员指派与拉黑」</a>
        把工号加入人员名单并<strong>保存</strong>（保存后约 5 秒生效），再回到这里搜索勾选；不能直接手填，服务端按已保存名单唯一判定。
      </p>
    ) : <div className="max-h-56 space-y-1 overflow-y-auto rounded-lg border bg-card p-2">
      {matched.map(id => <label key={id} className="flex items-center gap-2 text-sm">
        <Checkbox
          checked={selectedSet.has(normId(id))}
          onCheckedChange={checked => onToggle(id, checked === true)}
          aria-label={`收件人 ${id}`}
        />
        <span className="font-mono text-xs">{id}</span>
      </label>)}
    </div>}
    {selected.length > 0 && <div className="flex flex-wrap gap-1">
      {selected.map(id => <Badge key={id} variant="info" className="font-mono">
        {id}
        <button type="button" className="ml-0.5" onClick={() => onToggle(id, false)} aria-label={`移除收件人 ${id}`}>
          <X className="size-3" />
        </button>
      </Badge>)}
    </div>}
  </div>
}

function RoleCard({ roleId, role, memberCount, candidates, view, update, confirmDelete, setConfirmDelete, onDelete }: {
  roleId: string
  role: AccessRole
  memberCount: number
  candidates: string[]
  view: AccessPolicyResp
  update: (fn: (p: AccessPolicy) => AccessPolicy) => void
  confirmDelete: boolean
  setConfirmDelete: (on: boolean) => void
  onDelete: () => void
}) {
  const builtIn = roleId === GUEST_ROLE_ID || roleId === ADMIN_ROLE_ID
  const isGuest = roleId === GUEST_ROLE_ID
  const patchRole = (patch: Partial<AccessRole>) => update(p => {
    const current = p.roles[roleId]
    if (!current) return p
    return { ...p, roles: { ...p.roles, [roleId]: { ...current, ...patch } } }
  })
  const patchPush = (patch: Partial<RolePush>) => patchRole({ push: { ...role.push, ...patch } })
  const patchCaps = (patch: Partial<RoleCapabilities>) => patchRole({ capabilities: { ...role.capabilities, ...patch } })
  const toggleTool = (tool: PolicyTool, on: boolean) => patchCaps({
    tools: on ? [...role.capabilities.tools.filter(x => x !== tool), tool] : role.capabilities.tools.filter(x => x !== tool),
  })
  const agentOn = !isGuest && role.capabilities.agent

  return <div className="space-y-4 rounded-lg border p-3">
    <div className="flex flex-wrap items-center gap-2">
      <Input
        className="h-8 w-44"
        value={role.name}
        onChange={e => patchRole({ name: e.target.value })}
        aria-label={`角色 ${roleId} 的名称`}
        placeholder="角色名称"
      />
      <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">{roleId}</code>
      {builtIn ? <Badge variant="secondary">内置</Badge> : <Badge variant="outline">自定义</Badge>}
      <span className="text-xs text-muted-foreground">显式指派 {memberCount} 人</span>
      <div className="ml-auto flex items-center gap-2">
        {!builtIn && (confirmDelete
          ? <>
            <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <Checkbox checked onCheckedChange={c => setConfirmDelete(c === true)} aria-label="确认删除角色" />
              成员将回游客
            </label>
            <Button type="button" variant="outline" size="xs" onClick={() => setConfirmDelete(false)}>取消</Button>
            <Button type="button" variant="destructive" size="xs" onClick={onDelete}>确认删除</Button>
          </>
          : <Button type="button" variant="ghost" size="xs" className="text-destructive hover:text-destructive" onClick={() => setConfirmDelete(true)}>
            <Trash2 className="size-3.5" />删除角色
          </Button>)}
      </div>
    </div>

    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <Label className="text-sm font-bold">推送</Label>
        <span className="text-xs text-muted-foreground">只允许私聊本人及显式勾选的已保存白名单工号</span>
      </div>
      <div className="grid gap-3 md:grid-cols-3">
        <div className="space-y-1.5">
          <Label className="text-xs text-muted-foreground">推送范围</Label>
          <Select value={role.push.scope} onValueChange={value => {
            const scope = value as RolePush['scope']
            patchPush({
              scope,
              recipients: scope === 'selected' ? role.push.recipients : [],
              ...(scope === 'reply_only' ? { immediate: false, scheduled: false } : {}),
            })
          }}>
            <SelectTrigger className="w-full" aria-label={`角色 ${roleId} 的推送范围`}><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="reply_only">仅原路回复</SelectItem>
              <SelectItem value="self">仅私聊本人</SelectItem>
              <SelectItem value="selected">私聊本人及指定白名单成员</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <label className="flex items-center justify-between gap-3 rounded-lg border p-3">
          <span className="text-sm">主动派发（immediate）</span>
          <Switch checked={role.push.immediate} disabled={role.push.scope === 'reply_only'} onCheckedChange={checked => patchPush({ immediate: checked })} aria-label={`角色 ${roleId} 的主动派发`} />
        </label>
        <label className="flex items-center justify-between gap-3 rounded-lg border p-3">
          <span className="text-sm">定时推送（scheduled）</span>
          <Switch checked={role.push.scheduled} disabled={role.push.scope === 'reply_only'} onCheckedChange={checked => patchPush({ scheduled: checked })} aria-label={`角色 ${roleId} 的定时推送`} />
        </label>
      </div>
      {role.push.scope === 'selected' && <CandidatePicker
        candidates={candidates}
        selected={role.push.recipients}
        onToggle={(id, on) => patchPush({
          recipients: on
            ? [...role.push.recipients.filter(x => normId(x) !== normId(id)), id]
            : role.push.recipients.filter(x => normId(x) !== normId(id)),
        })}
      />}
    </div>

    <div className="space-y-2 rounded-lg border bg-muted/15 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <Label className="text-sm font-bold">能力</Label>
        {isGuest && <span className="text-xs text-muted-foreground">内置游客固定关闭 Agent / 定时 / 文件与网络工具 / 工作区，无开启入口</span>}
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        <label className="flex items-center justify-between gap-3 rounded-lg border bg-card p-3">
          <span className="text-sm">Agent 会话</span>
          <Switch checked={agentOn} disabled={isGuest} onCheckedChange={checked => patchCaps({ agent: checked })} aria-label="Agent 会话" />
        </label>
        <label className="flex items-center justify-between gap-3 rounded-lg border bg-card p-3">
          <span className="text-sm">定时任务</span>
          <Switch checked={!isGuest && role.capabilities.schedule} disabled={isGuest} onCheckedChange={checked => patchCaps({ schedule: checked })} aria-label="定时任务" />
        </label>
        <div className="space-y-1.5">
          <Label className="text-xs text-muted-foreground">工作区</Label>
          <Select
            value={isGuest ? 'none' : role.capabilities.workspace}
            onValueChange={value => patchCaps({ workspace: value as RoleCapabilities['workspace'] })}
            disabled={isGuest}
          >
            <SelectTrigger className="w-full" aria-label="工作区"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="none">none（无工作区）</SelectItem>
              <SelectItem value="read">read（只读）</SelectItem>
              <SelectItem value="write">write（读写）</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>
      <div className="space-y-1.5">
        <Label className="text-xs text-muted-foreground">文件与网络工具</Label>
        <div className="flex flex-wrap gap-x-4 gap-y-2">
          {POLICY_TOOLS.map(tool => <label key={tool} className="flex items-center gap-2 text-sm">
            <Checkbox
              checked={!isGuest && role.capabilities.tools.includes(tool)}
              disabled={isGuest}
              onCheckedChange={checked => toggleTool(tool, checked === true)}
              aria-label={TOOL_LABELS[tool]}
            />
            <span>{TOOL_LABELS[tool]}</span>
            <span className="font-mono text-[10px] text-muted-foreground">{tool}</span>
          </label>)}
        </div>
        <p className="text-xs text-muted-foreground">bash 本机执行、邮件、Skill、MCP 不在本策略内开放，不提供开启入口。</p>
      </div>
      {agentOn
        ? <div className="space-y-1.5">
            <Label className="text-xs text-muted-foreground">行为提示（behaviorPrompt）</Label>
            <Textarea
              className="min-h-20 font-mono text-xs"
              value={role.capabilities.behaviorPrompt}
              onChange={e => patchCaps({ behaviorPrompt: e.target.value })}
              placeholder="注入该角色 Agent 会话的行为约束提示"
              aria-label={`角色 ${roleId} 的行为提示`}
            />
          </div>
        : <p className="text-xs text-muted-foreground">未启用 Agent：无行为提示（不展示编辑）。</p>}
    </div>
  </div>
}

/** ① 策略角色：内置 guest/admin + 自定义角色（ID 稳定生成，不接受手填）。 */
export function PolicyRolesCard({ draft, view, update }: PolicyDraftProps) {
  const [newName, setNewName] = useState('')
  const [confirmRoleId, setConfirmRoleId] = useState<string | null>(null)
  const roleIds = Object.keys(draft.roles)
  const customIds = roleIds.filter(id => id !== GUEST_ROLE_ID && id !== ADMIN_ROLE_ID).sort()
  const memberCountOf = (roleId: string) => Object.values(draft.people).filter(x => x === roleId).length
  // 收件候选 = 已保存白名单（服务端 candidates 唯一判定）− 本草稿已拉黑/已删除人员。
  const recipientsCandidates = selectableRecipients(view.candidates, draft)
  const create = () => {
    const name = newName.trim()
    if (!name) return
    const { id, role } = newCustomRole(name, roleIds)
    update(p => ({ ...p, roles: { ...p.roles, [id]: role } }))
    setNewName('')
    toast.success(`已新建自定义角色「${name}」（ID ${id}，能力与推送默认关闭）`)
  }
  const renderRole = (roleId: string) => <RoleCard
    key={roleId}
    roleId={roleId}
    role={draft.roles[roleId]!}
    memberCount={memberCountOf(roleId)}
    candidates={recipientsCandidates}
    view={view}
    update={update}
    confirmDelete={confirmRoleId === roleId}
    setConfirmDelete={on => setConfirmRoleId(on ? roleId : null)}
    onDelete={() => {
      const count = memberCountOf(roleId)
      update(p => deleteRole(p, roleId))
      setConfirmRoleId(null)
      if (count > 0) toast.warning(`已删除角色 ${roleId}，${count} 名成员回游客`)
      else toast.success(`已删除角色 ${roleId}`)
    }}
  />
  return <Card className="border-0 bg-transparent shadow-none">
    <CardContent className="space-y-4 px-0 py-5">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-base font-bold">策略角色</h2>
        <Badge variant="secondary">整份策略原子保存</Badge>
      </div>
      <details className="text-xs text-muted-foreground">
        <summary className="cursor-pointer font-medium">角色口径</summary>
        <p className="mt-2 leading-5">
          系统内置 guest / admin 两个角色（不可删除）；自定义角色由后台按名称生成稳定 ID，不接受手填 ID（team 为保留 ID，不再使用）。
          删除自定义角色后其成员回游客；一人一角色，人员白名单（policy.people）不提升角色，黑名单 = 拒绝唤醒。
        </p>
      </details>
      {renderRole(GUEST_ROLE_ID)}
      {renderRole(ADMIN_ROLE_ID)}
      {customIds.map(renderRole)}
      <div className="flex flex-wrap items-center gap-2 rounded-lg border p-3">
        <Input
          className="h-8 w-56"
          value={newName}
          onChange={e => setNewName(e.target.value)}
          placeholder="新角色名称（ID 自动生成）"
          aria-label="新角色名称"
          onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); create() } }}
        />
        <Button type="button" variant="outline" size="sm" onClick={create} disabled={!newName.trim()}>
          <Plus className="size-4" />新建自定义角色
        </Button>
        <span className="text-xs text-muted-foreground">新建后能力与推送默认全关（fail-closed），需显式开启。</span>
      </div>
    </CardContent>
  </Card>
}

/** ② 人员指派与拉黑：policy.people 即人员白名单（新增=guest、选游客保留记录）；删除/拉黑联动清指派、收件人、绑定。 */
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
      toast.warning(`${id} 在黑名单中：请先解除拉黑再加入人员名单`)
      return
    }
    if (Object.keys(draft.people).some(k => normId(k) === normId(id))) {
      toast.message(`${id} 已在人员名单中`)
      setNewPerson('')
      return
    }
    update(p => ({ ...p, people: { ...p.people, [id]: GUEST_ROLE_ID } }))
    setNewPerson('')
    toast.success(`已加入 ${id}（游客）——保存后生效；收件人勾选需保存后才可选`)
  }

  const assign = (id: string, roleId: string) => update(p => {
    // 每条记录必须保留：选游客 = 显式 guest 记录，不删除；显式指派走同一原子保存。
    return assignPersonRole(p, id, roleId)
  })

  const block = (id: string) => {
    const roleId = draft.people[id]
    const recipientRoles = Object.entries(draft.roles)
      .filter(([, role]) => role.push.recipients.some(x => normId(x) === normId(id)))
      .map(([rid]) => rid)
    const boundAccounts = Object.values(draft.adminBindings).filter(bound => normId(bound) === normId(id))
    const cleared: string[] = []
    if (roleId) cleared.push('角色指派')
    if (recipientRoles.length) cleared.push(`${recipientRoles.length} 个角色的收件人`)
    if (boundAccounts.length) cleared.push(`${boundAccounts.length} 个后台账号绑定`)
    update(p => blockPerson(p, id))
    toast.warning(`已拉黑 ${id}，同时清除：${cleared.length ? cleared.join('、') : '（无关联指派/收件人/绑定）'}`)
  }

  const remove = (id: string) => {
    const roleId = draft.people[id]
    const recipientRoles = Object.entries(draft.roles)
      .filter(([, role]) => role.push.recipients.some(x => normId(x) === normId(id)))
      .map(([rid]) => rid)
    const boundAccounts = Object.values(draft.adminBindings).filter(bound => normId(bound) === normId(id))
    update(p => removePerson(p, id))
    const bits: string[] = []
    if (roleId) bits.push(`角色 ${roleId}`)
    if (recipientRoles.length) bits.push(`${recipientRoles.length} 个角色的收件人`)
    if (boundAccounts.length) bits.push(`${boundAccounts.length} 个后台账号绑定`)
    toast.warning(`已从人员名单移除 ${id}${bits.length ? `，并清除：${bits.join('、')}` : ''}`)
  }

  const q = query.trim().toLowerCase()
  const rows = Object.keys(draft.people).filter(id => {
    if (q && !id.toLowerCase().includes(q)) return false
    if (only === 'assigned') return draft.people[id] !== GUEST_ROLE_ID
    return true
  })

  return <Card className="border-0 bg-transparent shadow-none" id="users-people">
    <CardContent className="space-y-4 px-0 py-5">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-base font-bold">人员指派与拉黑</h2>
        <Badge variant="secondary">policy.people 即人员白名单</Badge>
      </div>
      <p className="text-xs leading-5 text-muted-foreground">
        这里的人员名单（policy.people）就是 Bot 的私聊人员白名单：一人一角色，新增默认游客；选「游客」会保留记录（不删除），删除/拉黑会联动清掉该人的角色指派、角色收件人引用与后台账号绑定；保存后新人员约 5 秒生效。
      </p>
      <div className="flex flex-wrap items-center gap-2 rounded-lg border p-3">
        <Input
          className="h-8 w-56"
          value={newPerson}
          onChange={e => setNewPerson(e.target.value)}
          placeholder="新增工号（默认游客）"
          aria-label="新增工号"
          onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addPerson() } }}
        />
        <Button type="button" variant="outline" size="sm" onClick={addPerson} disabled={!newPerson.trim()}>
          <UserPlus className="size-4" />新增人员
        </Button>
        <span className="text-xs text-muted-foreground">新增后需保存策略才生效；角色收件人勾选以已保存名单为准（服务端唯一判定）。</span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          className="h-9 max-w-xs"
          value={query}
          onChange={e => setQuery(e.target.value)}
          placeholder="搜索工号"
          aria-label="搜索工号"
        />
        <div className="flex gap-1">
          {([['all', '全部'], ['assigned', '已指派']] as const).map(([value, label]) => (
            <Button key={value} type="button" size="xs" variant={only === value ? 'default' : 'outline'} onClick={() => setOnly(value)}>{label}</Button>
          ))}
        </div>
        <span className="text-xs text-muted-foreground">人员 {Object.keys(draft.people).length} 人；收件人候选共 {view.candidates.length} 人（已保存）。</span>
      </div>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>工号</TableHead>
            <TableHead className="w-56">角色</TableHead>
            <TableHead className="w-40">操作</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.length === 0 && (
            <TableRow><TableCell colSpan={3} className="text-sm text-muted-foreground">没有匹配的人员</TableCell></TableRow>
          )}
          {rows.map(id => {
            const roleId = draft.people[id]
            const unknownRole = roleId && !draft.roles[roleId]
            return <TableRow key={id}>
              <TableCell className="font-mono text-xs">{id}</TableCell>
              <TableCell>
                <Select
                  value={roleId ?? GUEST_ROLE_ID}
                  onValueChange={value => assign(id, value)}
                  disabled={blockedSet.has(normId(id)) || !savedPeople.has(normId(id))}
                >
                  <SelectTrigger className="w-full" aria-label={`${id} 的角色`}><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {unknownRole && <SelectItem value={roleId!} disabled>未知角色 {roleId}</SelectItem>}
                    {roleEntries.map(([rid, role]) => (
                      <SelectItem key={rid} value={rid}>
                        {rid === GUEST_ROLE_ID ? `${role.name}（显式记录）` : `${role.name}（${rid}）`}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </TableCell>
              <TableCell>
                <div className="flex items-center gap-1">
                  {blockedSet.has(normId(id))
                    ? <Button type="button" variant="outline" size="xs" onClick={() => update(p => unblockPerson(p, id))}>解除拉黑</Button>
                    : <>
                      <Button type="button" variant="outline" size="xs" onClick={() => block(id)}><Ban className="size-3.5" />拉黑</Button>
                      <Button type="button" variant="ghost" size="xs" className="text-destructive hover:text-destructive" onClick={() => remove(id)}>
                        <Trash2 className="size-3.5" />移除
                      </Button>
                    </>}
                </div>
              </TableCell>
            </TableRow>
          })}
        </TableBody>
      </Table>

      {draft.blocked.length > 0 && <div className="space-y-1.5">
        <Label className="text-xs text-muted-foreground">黑名单（拒绝唤醒，{draft.blocked.length} 人）</Label>
        <div className="flex flex-wrap gap-1">
          {draft.blocked.map(id => <span key={id} className="inline-flex items-center gap-1">
            <Badge variant="destructive" className="font-mono">{id}</Badge>
            <button
              type="button"
              className="text-muted-foreground hover:text-foreground"
              onClick={() => update(p => unblockPerson(p, id))}
              aria-label={`解除拉黑 ${id}`}
            ><X className="size-3.5" /></button>
          </span>)}
        </div>
        <p className="text-xs text-muted-foreground">解除拉黑后如需恢复使用，请在人员名单重新添加（默认游客）。</p>
      </div>}
    </CardContent>
  </Card>
}

/** ③ 后台账号绑定：现有用户列表逐个下拉绑定人员名单工号，不自动推断。 */
export function PolicyBindingsCard({ draft, view, update }: PolicyDraftProps) {
  const blockedSet = new Set(draft.blocked.map(normId))
  const peopleSet = new Set(Object.keys(draft.people).map(normId))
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
  const roleOfBound = (bound: string): { roleId: string; name: string } | null => {
    const norm = normId(bound)
    for (const [key, roleId] of Object.entries(draft.people)) {
      if (normId(key) === norm) {
        const role = draft.roles[roleId]
        return role ? { roleId, name: role.name } : { roleId, name: `未知角色 ${roleId}` }
      }
    }
    return null
  }

  return <Card className="border-0 bg-transparent shadow-none">
    <CardContent className="space-y-4 px-0 py-5">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-base font-bold">后台账号绑定</h2>
        <Badge variant="secondary">不自动推断</Badge>
      </div>
      <p className="text-xs leading-5 text-muted-foreground">
        把后台账号（登录用户名）显式绑定到 WeLink 工号：绑定后，本页「主动派发」与定时任务收件范围都按该工号所属角色的推送范围执行。
        只能从现有用户列表与人员名单中选，不做任何自动推断；已拉黑工号不可绑定。
      </p>
      {view.operators.length === 0 ? (
        <p className="text-sm text-muted-foreground">暂无后台账号（用户列表为空）。</p>
      ) : <Table>
        <TableHeader>
          <TableRow>
            <TableHead>后台账号</TableHead>
            <TableHead className="w-64">绑定 WeLink 工号</TableHead>
            <TableHead>绑定后角色</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {view.operators.map(op => {
            const bound = draft.adminBindings[String(op.id)]
            const missing = bound && !peopleSet.has(normId(bound))
            const role = bound ? roleOfBound(bound) : null
            return <TableRow key={op.id}>
              <TableCell>
                <span className="font-mono text-xs">{op.username}</span>
                {op.id === view.requestingUserId && <Badge variant="info" className="ml-2">当前登录</Badge>}
              </TableCell>
              <TableCell>
                <Select
                  value={bound ?? '__none__'}
                  onValueChange={value => bind(op.id, value === '__none__' ? null : value)}
                >
                  <SelectTrigger className="w-full" aria-label={`${op.username} 的绑定工号`}><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__none__">未绑定</SelectItem>
                    {missing && <SelectItem value={bound!} disabled>{bound}（不在人员名单）</SelectItem>}
                    {bindable.map(id => <SelectItem key={id} value={id}>{id}</SelectItem>)}
                  </SelectContent>
                </Select>
              </TableCell>
              <TableCell>
                {bound
                  ? (role ? <Badge variant="secondary">{role.name}</Badge> : <Badge variant="warning">未指派（按游客）</Badge>)
                  : <span className="text-xs text-muted-foreground">未绑定（派发 / 定时推送不可用）</span>}
              </TableCell>
            </TableRow>
          })}
        </TableBody>
      </Table>}
      {duplicated.length > 0 && (
        <Alert>
          <AlertDescription>多个后台账号绑定同一工号（{duplicated.join('、')}）：推送会按同一角色范围执行，建议保持一人一号。</AlertDescription>
        </Alert>
      )}
    </CardContent>
  </Card>
}
