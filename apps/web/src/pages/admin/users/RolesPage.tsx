import { useCallback, useEffect, useMemo, useState } from 'react'
import { RefreshCw, Send } from 'lucide-react'
import { toast } from 'sonner'
import { ApiError } from '@/lib/api'
import { botApi } from '@/lib/botApi'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Textarea } from '@/components/ui/textarea'
import {
  deriveOperatorPush,
  normalizeAccessPolicyResp,
  sanitizePolicyForSave,
  validatePolicyDraft,
  type AccessPolicy,
  type AccessPolicyResp,
  type PushBlockReason,
} from './policyFlow'
import { PolicyBindingsCard, PolicyPeopleCard, PolicyRolesCard } from './PolicyEditor'
import { PolicyMigrationCard } from './PolicyMigrationCard'

type AuditRecord = {
  ts: string
  operator: string
  category: string
  action: string
  target: string
  scope: string
  allowed: boolean
}

const PUSH_REASON_TEXT: Record<PushBlockReason, string> = {
  no_operator: '无法识别当前登录账号（不在现有用户列表中）',
  unbound: '当前后台账号未绑定 WeLink 工号：请先在「后台账号绑定」中选择并保存',
  unassigned: '绑定的工号没有有效角色',
  immediate_off: '当前角色未开启主动派发（immediate）',
  reply_only: '当前角色的推送范围为「仅原路回复」',
  scheduled_off: '当前角色未开启定时推送（scheduled）',
  '': '',
}

/**
 * 主动派发（POST /api/admin/dispatch）：仅选择角色允许的私聊收件人。
 * self = 本人；selected = 本人及明确勾选的其他白名单成员。
 */
function DispatchCard({ view, onDone }: { view: AccessPolicyResp; onDone: () => void }) {
  const push = useMemo(
    () => deriveOperatorPush(view.policy, view.operators, view.requestingUserId, view.candidates),
    [view],
  )
  const [recipient, setRecipient] = useState('')
  const [text, setText] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  const [sending, setSending] = useState(false)
  useEffect(() => {
    setRecipient(push.immediate.recipients[0] ?? '')
    setConfirmed(false)
  }, [push])
  const allowed = push.immediate.allowed
  const recipients = push.immediate.recipients
  const canSend = allowed && recipients.includes(recipient) && confirmed && Boolean(text.trim()) && !sending

  const send = async () => {
    if (!canSend) return
    setSending(true)
    try {
      const r = await botApi<any>('POST', '/dispatch', { recipient, text, confirm: true })
      toast.success(`已派发给 ${r?.recipient || recipient}，审计已记录`)
      setText('')
      setConfirmed(false)
      onDone()
    } catch (e: any) { toast.error(e.message) }
    finally { setSending(false) }
  }

  return <Card className="border-0 bg-transparent shadow-none">
    <CardContent className="space-y-4 px-0 py-5">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-base font-bold">主动派发</h2>
        <Badge variant={allowed ? 'secondary' : 'outline'}>{allowed ? '按角色范围' : '当前不可用'}</Badge>
        <span className="text-xs text-muted-foreground">
          当前账号：
          <span className="font-mono">{push.operator?.username ?? '—'}</span>
          {push.boundId ? <> → 工号 <span className="font-mono">{push.boundId}</span></> : null}
          {push.role ? <> → 角色 {push.role.name}</> : null}
        </span>
      </div>
      <p className="text-xs leading-5 text-muted-foreground">
        仅可私聊本人及当前角色允许的指定收件人；审计记录派发动作与结果。
      </p>
      {!allowed && (
        <Alert variant="warning">
          <AlertDescription>{PUSH_REASON_TEXT[push.immediate.reason]}：主动派发不可用。</AlertDescription>
        </Alert>
      )}
      <div className="space-y-2">
        <Label>收件人</Label>
        {!allowed ? (
          <Input className="font-mono max-w-xs" value="" disabled placeholder="不可用" aria-label="收件人" />
        ) : push.role?.push.scope === 'self' ? (
          <Input className="font-mono max-w-xs" value={push.boundId ?? ''} disabled aria-label="收件人（仅本人）" />
        ) : recipients.length === 0 ? (
          <>
            <Input className="font-mono max-w-xs" value="" disabled placeholder="无可用收件人" aria-label="收件人" />
            <p className="text-xs text-muted-foreground">角色收件人列表为空：先在「策略角色」中为该角色勾选收件人（收件人需已在人员名单并保存）并保存。</p>
          </>
        ) : (
          <Select value={recipient} onValueChange={value => {
            setRecipient(value)
            setConfirmed(false)
          }}>
            <SelectTrigger className="w-full max-w-xs" aria-label="收件人"><SelectValue /></SelectTrigger>
            <SelectContent>
              {recipients.map(id => <SelectItem key={id} value={id}>{id}</SelectItem>)}
            </SelectContent>
          </Select>
        )}
        <Label>内容</Label>
        <Textarea className="min-h-24" value={text} onChange={e => {
          setText(e.target.value)
          setConfirmed(false)
        }} placeholder="派发内容（明确、可审计）" disabled={!allowed} />
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={confirmed} disabled={!allowed} onChange={e => setConfirmed(e.target.checked)} />
          我确认向该收件人派发以上内容
        </label>
        <div className="flex justify-end">
          <Button onClick={send} disabled={!canSend}>
            <Send className="size-4" />发送
          </Button>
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
  return <Card className="border-0 bg-transparent shadow-none">
    <CardContent className="space-y-4 px-0 py-5">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-base font-bold">交办动作审计</h2>
        <Badge variant="secondary">最近 200 条</Badge>
        <Button variant="outline" size="sm" onClick={load}><RefreshCw className="size-4" />刷新</Button>
      </div>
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

/**
 * 角色区（04）：访问策略（角色 / 人员指派 / 拉黑 / 后台账号绑定）+ 迁移预览 + 主动派发 + 审计。
 * 整份策略经 PUT /api/admin/access-policy 原子保存（409 = 版本冲突需重新加载）；
 * 页头由 UsersPage 统一提供。旧的 admins/team_members 名单与 role_policies / team_workspace_root
 * 可写入口不再保留（角色与能力均由本策略承载）。
 */
export function BotRolesPage() {
  const [view, setView] = useState<AccessPolicyResp | null>(null)
  const [draft, setDraft] = useState<AccessPolicy | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [stale, setStale] = useState(false)
  const [auditKey, setAuditKey] = useState(0)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const resp = normalizeAccessPolicyResp(await botApi('GET', '/access-policy'))
      setView(resp)
      setDraft(resp.policy)
      setStale(false)
    } catch (e: any) {
      toast.error(e.message)
    } finally {
      setLoading(false)
    }
  }, [])

  /** 409 后只刷新服务端视图（不动本地草稿），保证版本信息最新；保存由 stale 标记停用，防止旧版本覆盖。 */
  const refreshViewOnly = useCallback(async () => {
    try {
      const resp = normalizeAccessPolicyResp(await botApi('GET', '/access-policy'))
      setView(resp)
    } catch { /* 刷新失败保留当前视图；保存仍被 stale 停用 */ }
  }, [])

  useEffect(() => { void load() }, [load])

  const update = useCallback((fn: (p: AccessPolicy) => AccessPolicy) => {
    setDraft(prev => (prev ? fn(prev) : prev))
  }, [])

  const dirty = Boolean(view && draft && JSON.stringify(draft) !== JSON.stringify(view.policy))
  const errors = useMemo(
    () => (view && draft ? validatePolicyDraft(draft, view) : []),
    [view, draft],
  )

  const save = async () => {
    if (!view || !draft) return
    const clean = sanitizePolicyForSave(draft)
    const errs = validatePolicyDraft(clean, view)
    if (errs.length) {
      toast.error(`策略校验未通过：${errs[0]}${errs.length > 1 ? `（共 ${errs.length} 项，见下方清单）` : ''}`)
      return
    }
    setSaving(true)
    try {
      const r = await botApi<any>('PUT', '/access-policy', { policy: clean, revision: view.revision })
      toast.success(r?.message || '访问策略已保存')
      if (r && typeof r === 'object' && r.policy) {
        // PUT 返回完整 GET 视图（含更新后的 revision），直接作为新基线。
        const next = normalizeAccessPolicyResp(r)
        setView(next)
        setDraft(next.policy)
        setStale(false)
      } else {
        await load()
      }
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        setStale(true)
        void refreshViewOnly()
        toast.error('策略已被其他会话修改（版本冲突）：已刷新为最新版本，保存已停用；请核对后基于最新版本修改，避免覆盖他人改动')
      } else {
        toast.error(e instanceof Error ? e.message : '保存失败')
      }
    } finally {
      setSaving(false)
    }
  }

  if (!view || !draft) {
    return loading ? <Skeleton className="h-64" /> : (
      <Alert variant="destructive">
        <AlertTitle>访问策略加载失败</AlertTitle>
        <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
          <span>请检查服务端 /api/admin/access-policy 是否可用后重试。</span>
          <Button type="button" variant="outline" size="sm" onClick={() => void load()}>重试</Button>
        </AlertDescription>
      </Alert>
    )
  }

  const draftProps = { draft, view, update }

  return <div className="space-y-4">
    <details className="rounded-lg border bg-card px-4 py-3 text-xs text-muted-foreground shadow-none">
      <summary className="cursor-pointer font-medium text-foreground">角色与权限口径</summary>
      <p className="mt-3 border-t pt-3 leading-5">
        一人一角色：每个 WeLink 工号唯一角色；人员名单（policy.people）即私聊人员白名单，新增默认游客，后续新入白名单也默认游客；
        黑名单 = 拒绝唤醒，不提升也不抵扣角色。系统仅内置 guest / admin 两个角色，自定义角色由后台按名称生成稳定 ID（不接受手填，team 为保留 ID）。
        收件人与后台账号绑定只能从「已保存人员名单 + 现有用户列表」中勾选（服务端唯一判定），无自由输入；删除或拉黑会同时清掉指派、收件人与绑定。
        邮件 / Skill / MCP / bash 不在本策略内开放，不提供开启入口。
      </p>
    </details>

    <div className="flex flex-wrap items-center gap-2">
      <Badge variant="outline" className="font-mono">版本 {view.revision || '—'}</Badge>
      <Badge variant={view.configured ? 'secondary' : 'warning'}>{view.configured ? '已配置' : '未配置（首次保存前入口静默）'}</Badge>
      {view.invalid && <Badge variant="destructive">存储的策略文件无效（已回退草案）</Badge>}
      {dirty && <Badge variant="info">有未保存改动</Badge>}
      <Button variant="outline" size="sm" className="ml-auto" onClick={() => void load()} disabled={saving}>
        <RefreshCw className="size-4" />重新加载
      </Button>
    </div>

    {view.invalid && (
      <Alert variant="destructive">
        <AlertTitle>存储的访问策略无效</AlertTitle>
        <AlertDescription>服务端已返回兜底草案；在此保存将整体覆盖现有策略文件（请先核对再保存）。</AlertDescription>
      </Alert>
    )}

    {stale && (
      <Alert variant="destructive">
        <AlertTitle>策略已被其他会话修改（409 版本冲突）</AlertTitle>
        <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
          <span>已自动刷新为最新版本（本地修改仍在草稿中但保存已停用，防止旧版本覆盖他人改动）；请核对后基于最新版本修改。</span>
          <Button type="button" variant="outline" size="sm" onClick={() => void load()}>放弃本地修改并重新加载</Button>
        </AlertDescription>
      </Alert>
    )}

    <PolicyMigrationCard {...draftProps} />
    <PolicyRolesCard {...draftProps} />
    <PolicyPeopleCard {...draftProps} />
    <PolicyBindingsCard {...draftProps} />
    <DispatchCard view={view} onDone={() => setAuditKey(k => k + 1)} />
    <AuditCard refreshKey={auditKey} />

    {errors.length > 0 && (
      <Alert variant="destructive">
        <AlertTitle>策略校验未通过（{errors.length} 项）</AlertTitle>
        <AlertDescription>
          <ul className="list-disc space-y-0.5 pl-4">
            {errors.map((error, index) => <li key={index}>{error}</li>)}
          </ul>
        </AlertDescription>
      </Alert>
    )}
    <div className="flex items-center justify-end gap-3">
      <span className="text-xs text-muted-foreground">整份策略原子保存；保存后人员名单约 5 秒生效，新增人员默认游客。</span>
      <Button onClick={() => void save()} disabled={!dirty || saving || errors.length > 0 || stale}>
        {saving ? '保存中…' : '保存策略'}
      </Button>
    </div>
  </div>
}
