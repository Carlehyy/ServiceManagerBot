import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { RefreshCw, Send } from 'lucide-react'
import { toast } from 'sonner'
import { ApiError } from '@/lib/api'
import { botApi } from '@/lib/botApi'
import { ADMIN_PERMISSION_HASHES } from '@/lib/router'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { TabsContent } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import {
  ADMIN_ROLE_ID,
  deriveOperatorPush,
  normalizeAccessPolicyResp,
  sanitizePolicyForSave,
  validatePolicyDraft,
  type AccessPolicy,
  type AccessPolicyResp,
  type PushBlockReason,
  type PushChannelView,
} from './policyFlow'
import { PolicyBindingsCard, PolicyPeopleCard, PolicyRolesCard } from './PolicyEditor'
import { PolicyMigrationCard } from './PolicyMigrationCard'
import { AccessPanel } from './AccessListCard'
import type { PermissionSection } from './permissionSections'
import { policyReadErrorText, readPolicySnapshot } from './policySnapshot'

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
  no_operator: '无法识别当前登录账号。',
  unbound: '当前后台账号尚未绑定工号。',
  unassigned: '绑定的工号没有有效角色。',
  immediate_off: '角色的即时派发未开启。',
  reply_only: '角色的推送范围为「仅原路回复」。',
  scheduled_off: '角色的定时推送未开启。',
  '': '',
}

function errorText(error: unknown, fallback: string) {
  return error instanceof Error ? error.message : fallback
}

function PushChannelStatus({ label, channel, configured }: { label: string; channel: PushChannelView; configured: boolean }) {
  return <div className="rounded-md bg-muted/40 p-3">
    <dt className="text-sm font-bold">{label}</dt>
    <dd className="mt-1 text-xs leading-5 text-muted-foreground">
      {!configured ? '还没保存权限设置。' : channel.allowed ? <>
        {channel.recipients.length} 位可选收件人
        <ul className="mt-1.5 flex max-h-24 flex-wrap gap-1 overflow-y-auto">
          {channel.recipients.map(id => <li key={id}><Badge variant="outline" className="font-mono">{id}</Badge></li>)}
        </ul>
      </> : PUSH_REASON_TEXT[channel.reason]}
    </dd>
  </div>
}

function DispatchCard({ view, paused, onDone }: { view: AccessPolicyResp; paused: boolean; onDone: () => void }) {
  const push = useMemo(
    () => deriveOperatorPush(view.policy, view.operators, view.requestingUserId, view.candidates),
    [view],
  )
  const [recipient, setRecipient] = useState('')
  const [text, setText] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  const [sending, setSending] = useState(false)
  const configured = view.configured && !view.invalid
  const recipients = configured ? push.immediate.recipients : []
  const allowed = !paused && configured && push.immediate.allowed && recipients.length > 0
  const canSend = allowed && recipients.includes(recipient) && confirmed && Boolean(text.trim()) && !sending

  useEffect(() => {
    setRecipient(push.immediate.recipients[0] ?? '')
    setConfirmed(false)
  }, [push, paused])

  const send = async () => {
    if (!canSend) return
    setSending(true)
    try {
      const result = await botApi<{ recipient?: string }>('POST', '/dispatch', { recipient, text, confirm: true })
      toast.success(`已派发给 ${result.recipient || recipient}，审计已记录`)
      setText('')
      setConfirmed(false)
    } catch (error) {
      toast.error(errorText(error, '派发失败'))
    } finally {
      onDone()
      setSending(false)
    }
  }

  return <Card className="gap-0">
    <CardContent className="space-y-4">
      <div>
        <h2 className="text-base font-bold">当前账号的推送权限</h2>
        <p className="mt-1 text-sm leading-6 text-muted-foreground">以下范围按已加载的已保存策略显示。发送时，服务端会复核发起人与收件人。</p>
      </div>
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
        <span>账号 <strong>{push.operator?.username ?? '未知'}</strong></span>
        <span aria-hidden>→</span>
        <span>工号 {push.boundId ? <strong className="font-mono">{push.boundId}</strong> : <a href={ADMIN_PERMISSION_HASHES.bindings} className="font-medium underline underline-offset-3">去后台绑定</a>}</span>
        <span aria-hidden>→</span>
        <span>角色 <strong>{push.role?.name ?? '未识别'}</strong></span>
      </p>
      <dl className="grid gap-3 sm:grid-cols-2">
        <PushChannelStatus label="即时派发" channel={push.immediate} configured={configured} />
        <PushChannelStatus label="定时推送授权" channel={push.scheduled} configured={configured} />
      </dl>
      <div className="space-y-3 border-t pt-4">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-sm font-bold">手动派发</h3>
          {!allowed && <Badge variant="outline">当前不可发送</Badge>}
        </div>
        {!allowed && <p className="text-xs leading-5 text-muted-foreground">先在「用户配置」绑定你的工号，再到「角色配置」为该角色开启即时派发并设置收件范围。</p>}
        <div className="space-y-1.5">
          <Label htmlFor="permission-dispatch-recipient">收件人</Label>
          {!allowed || push.role?.push.scope === 'self' ? (
            <Input
              id="permission-dispatch-recipient"
              className="max-w-xs font-mono"
              value={allowed ? recipient : ''}
              readOnly
              disabled={!allowed}
              placeholder={allowed ? undefined : '无可选收件人'}
            />
          ) : (
            <Select value={recipient} disabled={sending} onValueChange={value => { setRecipient(value); setConfirmed(false) }}>
              <SelectTrigger id="permission-dispatch-recipient" className="w-full max-w-xs"><SelectValue /></SelectTrigger>
              <SelectContent>
                {recipients.map(id => <SelectItem key={id} value={id}>{id}</SelectItem>)}
              </SelectContent>
            </Select>
          )}
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="permission-dispatch-text">内容</Label>
          <Textarea id="permission-dispatch-text" className="min-h-24" value={text} onChange={e => {
            setText(e.target.value)
            setConfirmed(false)
          }} placeholder="输入要私聊发送的内容" disabled={!allowed || sending} />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={confirmed} disabled={!allowed || sending} onChange={e => setConfirmed(e.target.checked)} />
            我确认向该收件人发送以上内容
          </label>
          <Button type="button" onClick={() => void send()} disabled={!canSend}>
            <Send className="size-4" />{sending ? '发送中…' : '发送私聊'}
          </Button>
        </div>
      </div>
    </CardContent>
  </Card>
}

function AuditCard({ refreshKey }: { refreshKey: number }) {
  const [records, setRecords] = useState<AuditRecord[] | null>(null)
  const [failed, setFailed] = useState(false)
  const load = useCallback(async () => {
    setFailed(false)
    try {
      const result = await botApi<{ records: AuditRecord[] }>('GET', '/audit?lines=200')
      setRecords(result.records || [])
    } catch (error) {
      setFailed(true)
      toast.error(errorText(error, '审计加载失败'))
    }
  }, [])
  useEffect(() => { void load() }, [load, refreshKey])
  return <Card className="gap-0">
    <CardContent className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-base font-bold">交办动作审计</h2>
        <span className="text-xs text-muted-foreground">最近 200 条</span>
        <Button type="button" variant="outline" size="sm" className="ml-auto" onClick={() => void load()}><RefreshCw className="size-4" />刷新审计</Button>
      </div>
      {failed && <Alert variant="destructive"><AlertDescription>审计加载失败，可重新刷新。</AlertDescription></Alert>}
      {records === null ? (!failed && <Skeleton className="h-12" />) : records.length === 0 ? (
        <p className="text-sm text-muted-foreground">暂无记录</p>
      ) : <Table>
        <TableHeader>
          <TableRow>
            <TableHead>时间</TableHead><TableHead>操作人</TableHead><TableHead>类别</TableHead>
            <TableHead>动作</TableHead><TableHead>对象</TableHead><TableHead>内容范围</TableHead><TableHead>结果</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {records.map((record, i) => <TableRow key={i}>
            <TableCell className="whitespace-nowrap font-mono text-xs">{record.ts}</TableCell>
            <TableCell>{record.operator}</TableCell>
            <TableCell>{record.category}</TableCell>
            <TableCell className="font-mono text-xs">{record.action}</TableCell>
            <TableCell className="font-mono text-xs">{record.target || '—'}</TableCell>
            <TableCell className="max-w-96 text-xs">{record.scope || '—'}</TableCell>
            <TableCell>{record.allowed ? <Badge>成功</Badge> : <Badge variant="destructive">拒绝 / 失败</Badge>}</TableCell>
          </TableRow>)}
        </TableBody>
      </Table>}
    </CardContent>
  </Card>
}

/** 权限概览条：让管理员一眼看到白名单规模、角色数、主动推送的风险敞口，以及自己当前能发给谁。 */
function PermissionOverview({ view }: { view: AccessPolicyResp }) {
  const people = Object.keys(view.policy.people).length
  const roles = Object.keys(view.policy.roles).length
  const pushRoles = Object.values(view.policy.roles).filter(r => (r.push.immediate || r.push.scheduled) && r.push.scope !== 'reply_only').length
  const configured = view.configured && !view.invalid
  const mine = configured ? deriveOperatorPush(view.policy, view.operators, view.requestingUserId, view.candidates).immediate.recipients.length : 0
  const items: Array<{ label: string; value: number; warn?: boolean }> = [
    { label: '白名单人数', value: people },
    { label: '角色数', value: roles },
    { label: '可主动推送的角色', value: pushRoles, warn: pushRoles > 0 },
    { label: '我可主动发给（人）', value: mine },
  ]
  return <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
    {items.map(it => <div key={it.label} className={`rounded-lg border p-3.5 ${it.warn ? 'border-warning/30 bg-warning-surface' : 'bg-card'}`}>
      <dt className="text-xs text-muted-foreground">{it.label}</dt>
      <dd className={`mt-1 font-numeric text-2xl font-bold ${it.warn ? 'text-warning' : ''}`}>{it.value}</dd>
    </div>)}
  </dl>
}

/** 编辑状态独立于 TabsContent，切换分区时保留草稿及选中的角色。 */
export function PermissionPolicySections({ section }: { section: PermissionSection }) {
  const [view, setView] = useState<AccessPolicyResp | null>(null)
  const [draft, setDraft] = useState<AccessPolicy | null>(null)
  const [selectedRole, setSelectedRole] = useState(ADMIN_ROLE_ID)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [stale, setStale] = useState(false)
  const [auditKey, setAuditKey] = useState(0)
  const loadStarted = useRef(false)
  const refreshAudit = () => setAuditKey(key => key + 1)

  const acceptSnapshot = useCallback((next: AccessPolicyResp) => {
    setView(next)
    setDraft(next.policy)
    setStale(false)
  }, [])

  const load = useCallback(async () => {
    setLoading(true)
    setLoadError(null)
    try {
      acceptSnapshot(await readPolicySnapshot(() => botApi('GET', '/access-policy')))
    } catch (error) {
      setLoadError(policyReadErrorText(error))
    } finally {
      setLoading(false)
    }
  }, [acceptSnapshot])
  useEffect(() => {
    if (loadStarted.current) return
    loadStarted.current = true
    void load()
  }, [load])

  const update = useCallback((fn: (policy: AccessPolicy) => AccessPolicy) => {
    setDraft(previous => previous ? fn(previous) : previous)
  }, [])
  const dirty = Boolean(draft && view && JSON.stringify(draft) !== JSON.stringify(view.policy))
  const errors = useMemo(() => draft && view ? validatePolicyDraft(draft, view) : [], [draft, view])
  const canSave = dirty && !loading && !saving && !stale && !loadError && errors.length === 0

  const save = async () => {
    if (!view || !draft || !canSave) return
    const policy = sanitizePolicyForSave(draft)
    setSaving(true)
    try {
      acceptSnapshot(normalizeAccessPolicyResp(await botApi('PUT', '/access-policy', { policy, revision: view.revision })))
      toast.success('权限策略已保存')
      refreshAudit()
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        setStale(true)
        // 保留原草稿，仅刷新用于展示已保存权限的视图。
        try {
          setView(normalizeAccessPolicyResp(await botApi('GET', '/access-policy')))
        } catch { /* 保持冲突状态，待显式重新加载。 */ }
        toast.error('权限策略已被其他会话更新，当前草稿已停止保存')
      } else {
        toast.error(errorText(error, '权限策略保存失败'))
      }
    } finally {
      setSaving(false)
    }
  }

  if (!view || !draft) return <TabsContent key={section} value={section} className="mt-3">
    {loading ? <Skeleton className="h-64" /> : <Alert variant="destructive">
      <AlertTitle>权限策略加载失败</AlertTitle>
      <AlertDescription>
        <p>{loadError}</p>
        <Button type="button" variant="outline" size="sm" onClick={() => void load()}>重新加载权限策略</Button>
      </AlertDescription>
    </Alert>}
  </TabsContent>

  const draftProps = { draft, view, update }
  const activeRole = Object.hasOwn(draft.roles, selectedRole) ? selectedRole : ADMIN_ROLE_ID
  const busy = loading || saving

  return <TabsContent key={section} value={section} className="mt-3 space-y-4">
    <PermissionOverview view={view} />
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card p-3.5 md:sticky md:top-0 md:z-10">
      <div className="space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-bold">权限策略</span>
          <Badge variant={view.invalid ? 'destructive' : view.configured ? 'secondary' : 'warning'}>
            {view.invalid ? '策略无效' : view.configured ? '已配置' : '未启用'}
          </Badge>
          {dirty && <Badge variant="info">草稿未保存</Badge>}
        </div>
        <p className="text-xs leading-5 text-muted-foreground">一次保存人员、角色能力、推送权限和后台绑定。</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" size="sm" onClick={() => void load()} disabled={busy}>
          <RefreshCw className="size-4" />{loading ? '加载中…' : stale || dirty ? '放弃草稿并重载' : '重新加载策略'}
        </Button>
        <Button type="button" size="sm" onClick={() => void save()} disabled={!canSave}>{saving ? '保存中…' : '保存权限策略'}</Button>
      </div>
    </div>
    {loadError && <Alert variant="destructive">
      <AlertTitle>权限策略重新加载失败</AlertTitle>
      <AlertDescription>
        {loadError} 已保留当前草稿。请重新加载策略后再保存或派发。
      </AlertDescription>
    </Alert>}
    {!view.configured && <Alert variant={view.invalid ? 'destructive' : 'warning'}>
      <AlertTitle>{view.invalid ? '已存储的权限策略无效' : '首次保存前，机器人入口保持静默'}</AlertTitle>
      <AlertDescription>
        {view.invalid && '机器人入口保持静默。保存会覆盖无效策略。'}
        保存前请{section === 'people' ? '在下方展开「旧名单迁移预览」' : <>到<a href={ADMIN_PERMISSION_HASHES.people} className="mx-1 font-medium underline underline-offset-3">用户配置</a>展开「旧名单迁移预览」</>}核对旧黑名单和迁移候选。
      </AlertDescription>
    </Alert>}
    {stale && <Alert variant="destructive">
      <AlertTitle>策略已被其他会话更新</AlertTitle>
      <AlertDescription>当前草稿仍保留，保存已停用。核对草稿后，重新加载最新策略再编辑。</AlertDescription>
    </Alert>}
    {errors.length > 0 && <Alert variant="destructive">
      <AlertTitle>权限策略有 {errors.length} 项需要修正</AlertTitle>
      <AlertDescription>
        <ul className="list-disc space-y-0.5 pl-4">{errors.map((error, i) => <li key={i}>{error}</li>)}</ul>
      </AlertDescription>
    </Alert>}
    <div inert={busy} className="space-y-4">
      {section === 'roles' && <PolicyRolesCard
        {...draftProps}
        roleId={activeRole}
        onRoleChange={setSelectedRole}
      />}
      {section === 'people' && <>
        <PolicyPeopleCard {...draftProps} />
        <AccessPanel />
        <PolicyBindingsCard {...draftProps} />
        <PolicyMigrationCard {...draftProps} />
      </>}
    </div>
    {section === 'roles' && <>
      <DispatchCard view={view} paused={busy || stale || Boolean(loadError)} onDone={refreshAudit} />
      <AuditCard refreshKey={auditKey} />
    </>}
  </TabsContent>
}
