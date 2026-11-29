import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { botApi } from '@/lib/botApi'
import { PageHead } from '@/components/layout'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Textarea } from '@/components/ui/textarea'
import { Plus, RefreshCw, Send, Trash2 } from 'lucide-react'

type RoleRow = {
  role: 'guest' | 'team' | 'admin'
  tools: string[]
  bash: 'allow' | 'deny'
  mcp: string
  skills: string
  external: string
  workspace: string
  configurable: string[]
}
type RolesView = {
  lists: { admins: string[]; teamMembers: string[] }
  explicit: { admins: boolean; teamMembers: boolean }
  rolePolicies: { admin: { bash: 'allow' | 'deny' } }
  policyWarnings: string[]
  teamWorkspaceRoot: string
  defaults: { teamWorkspaceRoot: string; adminBash: 'deny' }
  roles: RoleRow[]
  note: string
}
type AuditRecord = {
  ts: string
  operator: string
  category: string
  action: string
  target: string
  scope: string
  allowed: boolean
}

function norm(s: string): string { return s.trim().toLowerCase() }

function IdListEditor({ label, hint, values, onChange, placeholder }: {
  label: string
  hint?: string
  values: string[]
  onChange: (v: string[]) => void
  placeholder?: string
}) {
  const setAt = (i: number, v: string) => onChange(values.map((x, idx) => idx === i ? v : x))
  const remove = (i: number) => onChange(values.filter((_, idx) => idx !== i))
  return <div className="space-y-2">
    <Label>{label}</Label>
    {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>工号</TableHead>
          <TableHead className="w-16">操作</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {values.length === 0 && (
          <TableRow><TableCell colSpan={2} className="text-sm text-muted-foreground">暂无条目</TableCell></TableRow>
        )}
        {values.map((v, i) => (
          <TableRow key={i}>
            <TableCell><Input className="font-mono" placeholder={placeholder} value={v} onChange={e => setAt(i, e.target.value)} /></TableCell>
            <TableCell><Button type="button" variant="outline" size="sm" onClick={() => remove(i)}><Trash2 className="size-4" /></Button></TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
    <Button type="button" variant="outline" size="sm" onClick={() => onChange([...values, ''])}><Plus className="size-4" />添加一行</Button>
  </div>
}

function ListsCard({ view, onSaved }: { view: RolesView; onSaved: () => void }) {
  const [admins, setAdmins] = useState<string[]>(view.lists.admins)
  const [team, setTeam] = useState<string[]>(view.lists.teamMembers)
  const [saving, setSaving] = useState(false)
  const clean = (xs: string[]) => xs.map(x => x.trim()).filter(Boolean)
  const adminSet = new Set(clean(admins).map(norm))
  const overlap = clean(team).filter(x => adminSet.has(norm(x)))
  const dirty = JSON.stringify(clean(admins)) !== JSON.stringify(view.lists.admins)
    || JSON.stringify(clean(team)) !== JSON.stringify(view.lists.teamMembers)
  const save = async () => {
    if (overlap.length) { toast.error(`一人一角色：${overlap.join('、')} 不能同时出现在两份名单`); return }
    setSaving(true)
    try {
      const r = await botApi<any>('PUT', '/roles', {
        admins: clean(admins),
        team_members: clean(team),
      })
      toast.success(r.message || '名单已保存')
      if (r.restartRequired) toast.warning('含需重启字段：' + (r.restartKeys || []).join(', '))
      onSaved()
    } catch (e: any) { toast.error(e.message) }
    finally { setSaving(false) }
  }
  return <Card>
    <CardContent className="py-4 space-y-5">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold">两份工号名单（一人一角色）</h2>
        <Badge variant="secondary">L1 · 约5秒热加载</Badge>
      </div>
      <p className="text-sm text-muted-foreground">
        每个工号只归属一个角色：管理员名单优先于团队成员名单；同一工号不能同时出现在两份名单（保存被拒绝）。
        未列入任何名单的工号一律按游客处理，只能使用已发布 FAQ 问答。
      </p>
      <div className="grid gap-4 md:grid-cols-2">
        <IdListEditor label="管理员名单（工号）" hint="覆盖团队职责 + 上级交办（本机执行/定时/对外派发，均审计）"
          values={admins} onChange={setAdmins} placeholder="工号，如 h00914276" />
        <IdListEditor label="团队成员名单（工号）" hint="已确认职责：准入单分析；产物落在个人工作区"
          values={team} onChange={setTeam} placeholder="工号，如 a00000001" />
      </div>
      {!view.explicit.admins || !view.explicit.teamMembers ? (
        <Alert><AlertDescription>
          当前有名单尚未显式写入（从旧分散白名单 fail-safe 派生）。本次保存后即显式接管角色认定：
          管理员名单不再从 admin_acct 派生、团队成员名单不再从旧白名单派生（空名单 = 名单外全员游客）。
        </AlertDescription></Alert>
      ) : null}
      {overlap.length > 0 && (
        <Alert><AlertDescription>{overlap.map((id, i) => <div key={i}>{id} 同时出现在两份名单，一人一角色冲突</div>)}</AlertDescription></Alert>
      )}
      <div className="flex justify-end">
        <Button onClick={save} disabled={!dirty || saving || overlap.length > 0}>保存名单</Button>
      </div>
    </CardContent>
  </Card>
}

function PoliciesCard({ view, onSaved }: { view: RolesView; onSaved: () => void }) {
  const [adminBash, setAdminBash] = useState<'allow' | 'deny'>(view.rolePolicies.admin.bash)
  const [root, setRoot] = useState<string>(view.teamWorkspaceRoot)
  const [saving, setSaving] = useState(false)
  const rootDirty = root.trim() !== view.teamWorkspaceRoot
  const bashDirty = adminBash !== view.rolePolicies.admin.bash
  const save = async () => {
    setSaving(true)
    try {
      const values: Record<string, unknown> = {}
      if (bashDirty) values.role_policies = { admin: { bash: adminBash } }
      if (rootDirty) values.team_workspace_root = root.trim()
      if (!Object.keys(values).length) { toast.message('没有改动'); return }
      const r = await botApi<any>('PUT', '/roles', values)
      toast.success(r.message || '已保存')
      if (r.restartRequired) toast.warning('需重启服务经理Bot 进程后生效：' + (r.restartKeys || []).join(', '))
      onSaved()
    } catch (e: any) { toast.error(e.message) }
    finally { setSaving(false) }
  }
  return <Card>
    <CardContent className="py-4 space-y-5">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold">三种角色的 Pi 运行时权限</h2>
        <Badge variant="destructive">保存后需重启生效</Badge>
      </div>
      <p className="text-sm text-muted-foreground">
        默认值在程序内写死（保守、fail-closed）；这里只允许覆盖下表「可配置」列出的开关。
        校验 fail-closed：ask 一律按 deny 处理、yolo 拒绝、试图放行红线路径（密钥 / eabot_config / 受保护文件）被拒绝，非法配置整体不保存。
      </p>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>角色</TableHead>
            <TableHead>工具</TableHead>
            <TableHead>bash</TableHead>
            <TableHead>MCP</TableHead>
            <TableHead>Skill</TableHead>
            <TableHead>外部路径</TableHead>
            <TableHead>工作目录</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {view.roles.map(r => (
            <TableRow key={r.role}>
              <TableCell className="font-medium">{r.role === 'guest' ? '游客' : r.role === 'team' ? '团队成员' : '管理员'}</TableCell>
              <TableCell className="font-mono text-xs">{r.tools.length ? r.tools.join(', ') : '（零文件系统工具）'}</TableCell>
              <TableCell><Badge variant={r.bash === 'allow' ? 'secondary' : 'destructive'}>{r.bash}</Badge></TableCell>
              <TableCell><Badge variant="destructive">deny</Badge></TableCell>
              <TableCell><Badge variant="destructive">deny</Badge></TableCell>
              <TableCell className="text-xs max-w-56">{r.external}</TableCell>
              <TableCell className="text-xs max-w-56">{r.workspace}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <div className="space-y-2">
        <h3 className="font-medium">可配置项</h3>
        <p className="text-xs text-muted-foreground">
          团队成员默认禁止一切本机执行（bash/shell/解释器），这是硬性规则不是可配置项；游客零工具，无可配置项。
          管理员 bash 是唯一可放开的开关：放开后红线路径与工作区脚本仍被机械拒绝。
        </p>
        <div className="grid gap-4 md:grid-cols-2">
          <div className="space-y-2">
            <Label>role_policies.admin.bash（管理员交办本机执行）</Label>
            <select className="h-9 w-full rounded-md border bg-background px-3 text-sm" value={adminBash} onChange={e => setAdminBash(e.target.value as 'allow' | 'deny')}>
              <option value="deny">deny（默认，禁止本机执行）</option>
              <option value="allow">allow（允许交办执行；红线命令仍被拒绝）</option>
            </select>
          </div>
          <div className="space-y-2">
            <Label>team_workspace_root（团队成员工作区根）</Label>
            <Input className="font-mono" placeholder={`留空 = ${view.defaults.teamWorkspaceRoot}`}
              value={root} onChange={e => setRoot(e.target.value)} />
            <p className="text-xs text-muted-foreground">一人一隔离目录（根下按工号派生）；不得指向 eabot_config 等红线路径（保存校验拒绝）。</p>
          </div>
        </div>
      </div>
      {view.policyWarnings.length > 0 && (
        <Alert><AlertDescription>{view.policyWarnings.map((w, i) => <div key={i}>{w}</div>)}</AlertDescription></Alert>
      )}
      <div className="flex justify-end">
        <Button onClick={save} disabled={(!bashDirty && !rootDirty) || saving}>保存角色策略</Button>
      </div>
    </CardContent>
  </Card>
}

function DispatchCard({ onDone }: { onDone: () => void }) {
  const [recipient, setRecipient] = useState('')
  const [text, setText] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  const [sending, setSending] = useState(false)
  const send = async () => {
    setSending(true)
    try {
      const r = await botApi<any>('POST', '/dispatch', { recipient: recipient.trim(), text, confirm: true })
      toast.success(`已派发给 ${r.recipient}（角色 ${r.role}），审计已记录`)
      setRecipient(''); setText(''); setConfirmed(false)
      onDone()
    } catch (e: any) { toast.error(e.message) }
    finally { setSending(false) }
  }
  return <Card>
    <CardContent className="py-4 space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold">管理员交办：对外派发</h2>
        <Badge variant="destructive">审计留痕</Badge>
      </div>
      <p className="text-sm text-muted-foreground">
        主动给任意账号（含名单外人员）发消息，仅管理员交办，须明确收件人与内容范围；
        每次派发记录操作人、时间、收件人、内容范围（下方审计表可查）。
      </p>
      <div className="space-y-2">
        <Label>收件人（工号或群 ID）</Label>
        <Input className="font-mono max-w-xs" placeholder="如 z00100001" value={recipient} onChange={e => setRecipient(e.target.value)} />
        <Label>内容</Label>
        <Textarea className="min-h-24" value={text} onChange={e => setText(e.target.value)} placeholder="派发内容（明确、可审计）" />
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />
          我确认向该收件人派发以上内容
        </label>
        <div className="flex justify-end">
          <Button onClick={send} disabled={!confirmed || !recipient.trim() || !text.trim() || sending}><Send className="size-4" />发送</Button>
        </div>
      </div>
    </CardContent>
  </Card>
}

function AuditCard({ refreshKey }: { refreshKey: number }) {
  const [records, setRecords] = useState<AuditRecord[] | null>(null)
  const load = useCallback(() => {
    botApi<{ records: AuditRecord[] }>('GET', '/audit?lines=200').then(d => setRecords(d.records || [])).catch((e: any) => toast.error(e.message))
  }, [])
  useEffect(() => { load() }, [load, refreshKey])
  return <Card>
    <CardContent className="py-4 space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-lg font-semibold">交办动作审计</h2>
        <Badge variant="secondary">最近 200 条 · logs/admin-audit.jsonl</Badge>
        <Button variant="outline" size="sm" onClick={load}><RefreshCw className="size-4" />刷新</Button>
      </div>
      <p className="text-sm text-muted-foreground">
        管理员交办动作（本机执行 / 定时任务 / 对外派发）与名单策略变更的操作记录：操作人、时间、动作、对象、内容范围。不记录任何密钥/token 明文。
      </p>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>时间</TableHead>
            <TableHead>操作人</TableHead>
            <TableHead>类别</TableHead>
            <TableHead>动作</TableHead>
            <TableHead>对象</TableHead>
            <TableHead>内容范围</TableHead>
            <TableHead className="w-16">结果</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {records === null ? (
            <TableRow><TableCell colSpan={7}><Skeleton className="h-6" /></TableCell></TableRow>
          ) : records.length === 0 ? (
            <TableRow><TableCell colSpan={7} className="text-sm text-muted-foreground">暂无记录</TableCell></TableRow>
          ) : records.map((r, i) => (
            <TableRow key={i}>
              <TableCell className="whitespace-nowrap font-mono text-xs">{r.ts}</TableCell>
              <TableCell>{r.operator}</TableCell>
              <TableCell><Badge variant="outline">{r.category}</Badge></TableCell>
              <TableCell className="font-mono text-xs">{r.action}</TableCell>
              <TableCell className="font-mono text-xs">{r.target || '—'}</TableCell>
              <TableCell className="max-w-96 text-xs">{r.scope || '—'}</TableCell>
              <TableCell>{r.allowed ? <Badge>成功</Badge> : <Badge variant="destructive">拒绝/失败</Badge>}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </CardContent>
  </Card>
}

export function BotRolesPage() {
  const [view, setView] = useState<RolesView | null>(null)
  const [auditKey, setAuditKey] = useState(0)
  const load = useCallback(() => {
    botApi<RolesView>('GET', '/roles').then(setView).catch((e: any) => toast.error(e.message))
  }, [])
  useEffect(() => { load() }, [load])
  const bumpAudit = () => setAuditKey(k => k + 1)
  return <>
    <PageHead title="岗位与权限" desc="维护团队成员与管理员两份工号名单、三种角色的 Pi 运行时权限与团队工作区根；未列入名单者默认游客。交办动作全程审计。" />
    {!view ? <Skeleton className="h-64" /> : <div className="space-y-4">
      <Alert><AlertDescription>{view.note}</AlertDescription></Alert>
      <ListsCard key={`lists-${view.lists.admins.join('|')}-${view.lists.teamMembers.join('|')}-${view.explicit.admins}-${view.explicit.teamMembers}`} view={view} onSaved={() => { load(); bumpAudit() }} />
      <PoliciesCard key={`pol-${view.rolePolicies.admin.bash}-${view.teamWorkspaceRoot}`} view={view} onSaved={() => { load(); bumpAudit() }} />
      <DispatchCard onDone={bumpAudit} />
      <AuditCard refreshKey={auditKey} />
    </div>}
  </>
}
