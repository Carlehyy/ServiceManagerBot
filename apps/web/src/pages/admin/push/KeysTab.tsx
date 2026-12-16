/**
 * 推送密钥 Tab：管理当前登录账号自己的多把推送密钥。
 *
 * - 范围二选一：白名单（员工目录检索选取，可增删）/ 任意已核验员工（每次保存都必须重新勾选
 *   显式确认——与后端契约一致：scope=all 恒要求 confirmAll）。名称仅在签发时可填，
 *   调整契约（PATCH）不支持改名。
 * - 明文令牌只在「签发成功」弹窗内出现一次：仅存于组件内存态，可整段选中或复制，
 *   关闭弹窗即释放；不写缓存、不落日志、不进 toast。
 * - 撤销不可恢复：二次确认后 DELETE。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Copy, KeyRound, Plus, RefreshCw, ShieldAlert, SlidersHorizontal, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { EmptyState } from '@/components/layout'
import { Spinner } from '@/components/spinner'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameDescription, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogMedia, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import {
  createPushKey, deletePushKey, listPushKeys, updatePushKey,
  type PushEmployee, type PushKey, type PushKeyList, type PushKeyScope,
} from './pushApi'
import { PUSH_KEY_NAME_MAX, pushKeyDraftError, type PushKeyDraftView } from './pushFlow'
import { RecipientChips, RecipientResults, RecipientSearchInput, useRecipientSearch } from './RecipientSearch'

function fmtCreated(createdAt: string): string {
  if (!createdAt) return '—'
  const d = new Date(createdAt)
  return Number.isNaN(d.getTime()) ? createdAt : d.toLocaleString('zh-CN', { hour12: false })
}

/** 范围编辑（签发 / 调整共用）：白名单走员工目录检索多选；允许选择任意已核验员工需显式确认。 */
function ScopeEditor({ scope, recipients, confirmAll, originalScope, onChange, nameId }: {
  scope: PushKeyScope
  recipients: PushEmployee[]
  confirmAll: boolean
  originalScope?: PushKeyScope
  onChange: (next: { scope?: PushKeyScope; recipients?: PushEmployee[]; confirmAll?: boolean }) => void
  nameId?: string
}) {
  const { query, setQuery, state: search, refresh } = useRecipientSearch()
  const pickedAccounts = useMemo(() => new Set(recipients.map(r => r.account)), [recipients])

  const add = (employee: PushEmployee) => {
    if (!employee.account || pickedAccounts.has(employee.account)) return
    onChange({ recipients: [...recipients, employee] })
  }
  const remove = (account: string) => onChange({ recipients: recipients.filter(r => r.account !== account) })

  return <FieldGroup className="gap-3">
    <Field>
      <FieldLabel htmlFor={nameId ? `${nameId}-scope` : undefined}>发送范围</FieldLabel>
      <Select value={scope} onValueChange={value => onChange({ scope: value as PushKeyScope, confirmAll: false })}>
        <SelectTrigger id={nameId ? `${nameId}-scope` : undefined} className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="whitelist">白名单（仅指定收件人）</SelectItem>
          <SelectItem value="all">任意已核验员工</SelectItem>
        </SelectContent>
      </Select>
    </Field>
    {scope === 'whitelist' ? <div className="flex flex-col gap-2">
      <RecipientSearchInput id={nameId ? `${nameId}-search` : undefined} value={query} onChange={setQuery} placeholder="检索并添加白名单收件人" />
      <RecipientResults query={query} state={search} selectedAccounts={[...pickedAccounts]} onPick={add} maxRows onRetry={refresh} />
      <RecipientChips employees={recipients} onRemove={remove} />
      <FieldDescription>白名单在保存时逐个核验在线员工目录；收件人须在职。</FieldDescription>
    </div> : <>
      <Alert variant="warning">
        <ShieldAlert />
        <AlertTitle>允许选择任意已核验员工</AlertTitle>
        <AlertDescription>此密钥可在在职员工目录内任选一人发送，不支持广播。与白名单相比，密钥泄露时可能影响更多员工。</AlertDescription>
      </Alert>
      <Field orientation="horizontal" className="items-start">
        <Checkbox id={nameId ? `${nameId}-confirm` : undefined} checked={confirmAll}
          onCheckedChange={v => onChange({ confirmAll: v === true })} />
        <FieldLabel htmlFor={nameId ? `${nameId}-confirm` : undefined} className="flex-1 leading-5">确认允许此密钥向任意一位已核验员工发送消息。</FieldLabel>
      </Field>
    </>}
    <FieldDescription>
      {originalScope === 'all' && scope === 'all'
        ? '此密钥当前可选择任意已核验员工；如需收紧，改为白名单后保存。'
        : '切换发送范围会重置上方确认勾选，保存前需重新确认。'}
    </FieldDescription>
  </FieldGroup>
}

/** 令牌一次性展示：整段可选（select-all）、一键复制；不进任何缓存或日志。 */
function TokenOnceView({ token }: { token: string }) {
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(token)
      toast.success('令牌已复制，请立即妥善保存')
    } catch {
      toast.error('复制失败，请手动全选复制')
    }
  }
  return <div className="flex flex-col gap-2.5">
    <Alert variant="success">
      <KeyRound />
      <AlertTitle>密钥已签发</AlertTitle>
      <AlertDescription>明文令牌仅此一次显示：关闭弹窗后无法再次查看。请立即复制保存到密钥管理工具。</AlertDescription>
    </Alert>
    <div className="rounded-md border bg-code p-3 font-mono text-xs leading-5 break-all select-all" data-testid="push-key-token">{token}</div>
    <Button type="button" variant="outline" size="sm" className="self-start" onClick={() => void copy()}><Copy data-icon="inline-start" />复制令牌</Button>
  </div>
}

function KeysLoading() {
  return <div className="flex flex-col gap-3 p-4" role="status" aria-live="polite">
    <span className="sr-only">正在读取推送密钥</span>
    {[0, 1, 2].map(item => <Skeleton key={item} className="h-12 w-full" />)}
  </div>
}

export function PushKeysTab() {
  const [keyList, setKeyList] = useState<PushKeyList | null>(null)
  const [loadError, setLoadError] = useState(false)
  const [busyId, setBusyId] = useState('')
  const keys = keyList?.keys ?? null
  const canChangeScope = keyList?.enabled === true

  // 签发弹窗：issued 存 {key, token}，仅在弹窗内存态。
  const [issueOpen, setIssueOpen] = useState(false)
  const [issueDraft, setIssueDraft] = useState<PushKeyDraftView>({ name: '', scope: 'whitelist', recipients: [], confirmAll: false })
  const [issuing, setIssuing] = useState(false)
  const [issued, setIssued] = useState<{ key: PushKey; token: string } | null>(null)

  // 调整弹窗
  const [editing, setEditing] = useState<PushKey | null>(null)
  const [editDraft, setEditDraft] = useState<PushKeyDraftView | null>(null)
  const [savingEdit, setSavingEdit] = useState(false)

  // 撤销确认
  const [revoking, setRevoking] = useState<PushKey | null>(null)

  const load = useCallback(async () => {
    setLoadError(false)
    try {
      setKeyList(await listPushKeys())
    } catch (error) {
      setKeyList(null)
      setLoadError(true)
      toast.error(error instanceof Error ? error.message : '密钥列表加载失败')
    }
  }, [])
  useEffect(() => { void load() }, [load])

  const resetIssue = () => {
    setIssueDraft({ name: '', scope: 'whitelist', recipients: [], confirmAll: false })
    setIssued(null)
    setIssuing(false)
  }

  const openIssue = () => {
    if (!canChangeScope) return
    resetIssue()
    setIssueOpen(true)
  }

  const issue = async () => {
    if (!canChangeScope || issuing || pushKeyDraftError(issueDraft)) return
    setIssuing(true)
    try {
      const result = await createPushKey({
        name: issueDraft.name.trim(),
        scope: issueDraft.scope,
        recipients: issueDraft.recipients.map(r => r.account).filter(Boolean),
        confirmAll: issueDraft.scope === 'all' ? issueDraft.confirmAll : undefined,
      })
      setIssued(result)
      void load()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '签发失败')
    } finally {
      setIssuing(false)
    }
  }

  const openEdit = (key: PushKey) => {
    if (!canChangeScope) return
    setEditing(key)
    // 预填现有白名单（只有账号，无姓名）：保存时原样带回，避免误清空。
    // confirmAll 一律从 false 起步：全员范围每次保存都必须重新勾选（后端恒要求 confirmAll）。
    setEditDraft({
      name: key.name,
      scope: key.scope,
      recipients: key.recipients.map(account => ({ name: '', employeeNo: '', account, department: '' })),
      confirmAll: false,
    })
  }

  const saveEdit = async () => {
    if (!canChangeScope || !editing || !editDraft || savingEdit || pushKeyDraftError(editDraft)) return
    setSavingEdit(true)
    try {
      // PATCH 契约只接受范围与白名单（不支持改名），不提交名称。
      await updatePushKey(editing.id, {
        scope: editDraft.scope,
        recipients: editDraft.recipients.map(r => r.account).filter(Boolean),
        confirmAll: editDraft.scope === 'all' ? editDraft.confirmAll : undefined,
      })
      toast.success('密钥范围已更新')
      setEditing(null)
      setEditDraft(null)
      void load()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '密钥更新失败')
    } finally {
      setSavingEdit(false)
    }
  }

  const revoke = async () => {
    if (!revoking || busyId) return
    setBusyId(revoking.id)
    try {
      await deletePushKey(revoking.id)
      toast.success(`已撤销「${revoking.name}」`)
      setRevoking(null)
      void load()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '撤销失败')
    } finally {
      setBusyId('')
    }
  }

  const issueError = issued ? null : pushKeyDraftError(issueDraft)
  const editError = editDraft ? pushKeyDraftError(editDraft) : null

  return <div className="flex flex-col gap-4">
    <Frame spacing="sm">
      <FrameHeader className="gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-col gap-0.5">
            <FrameTitle>推送密钥</FrameTitle>
            <FrameDescription>供外部脚本调用推送接口，仅属于当前登录账号</FrameDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => void load()}><RefreshCw data-icon="inline-start" />刷新</Button>
            <Button type="button" size="sm" onClick={openIssue} disabled={!canChangeScope}><Plus data-icon="inline-start" />签发新密钥</Button>
          </div>
        </div>
        <FrameDescription>范围收紧到白名单可控制泄露影响面；明文令牌仅在签发后显示一次。</FrameDescription>
      </FrameHeader>
      {keyList?.enabled === false && <FramePanel>
        <Alert variant="warning">
          <ShieldAlert />
          <AlertTitle>当前后台未启用 MCP 推送入口</AlertTitle>
          <AlertDescription>仍可查看和撤销自己的密钥，暂不能签发或调整。这不影响在「发送」页向指定员工发送消息。</AlertDescription>
        </Alert>
      </FramePanel>}
      <FramePanel className="p-0">
        {keys === null ? (loadError ? <div className="p-4">
          <Alert variant="destructive">
            <AlertTitle>密钥列表加载失败</AlertTitle>
            <AlertDescription>请检查网络或服务状态后重试。</AlertDescription>
            <AlertAction><Button type="button" variant="outline" size="sm" onClick={() => void load()}>重试</Button></AlertAction>
          </Alert>
        </div> : <KeysLoading />) : keys.length === 0 ? (
          <EmptyState
            icon={<KeyRound />}
            title="还没有推送密钥"
            desc={canChangeScope ? '签发一把密钥后，调用方可以通过回环推送入口向一位指定员工发送消息。' : undefined}
            action={canChangeScope ? <Button type="button" size="sm" onClick={openIssue}><Plus data-icon="inline-start" />签发新密钥</Button> : undefined}
          />
        ) : <Table className="min-w-[840px]">
          <TableHeader>
            <TableRow className="bg-muted/50">
              <TableHead className="text-xs text-muted-foreground">名称</TableHead>
              <TableHead className="text-xs text-muted-foreground">范围</TableHead>
              <TableHead className="text-xs text-muted-foreground">白名单收件人</TableHead>
              <TableHead className="text-xs text-muted-foreground">创建时间</TableHead>
              <TableHead className="w-44 text-xs text-muted-foreground">操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {keys.map(key => <TableRow key={key.id}>
              <TableCell className="font-medium">{key.name}</TableCell>
              <TableCell>{key.scope === 'all' ? <Badge variant="warning-light">任意已核验员工</Badge> : <Badge variant="outline">白名单</Badge>}</TableCell>
              <TableCell className="max-w-72">
                {key.scope === 'whitelist'
                  ? (key.recipients.length === 0
                    ? <span className="text-xs text-muted-foreground">（未配置，等同不可用）</span>
                    : <span className="font-mono text-xs">{key.recipients.slice(0, 3).join('、')}{key.recipients.length > 3 ? ` 等 ${key.recipients.length} 人` : ''}</span>)
                  : <span className="text-xs text-muted-foreground">—</span>}
              </TableCell>
              <TableCell className="whitespace-nowrap font-mono text-xs tabular-nums">{fmtCreated(key.createdAt)}</TableCell>
              <TableCell>
                <div className="flex justify-end gap-1.5">
                  <Button type="button" variant="ghost" size="sm" onClick={() => openEdit(key)} disabled={!canChangeScope}><SlidersHorizontal data-icon="inline-start" />调整</Button>
                  <Button type="button" variant="destructive" size="sm" onClick={() => setRevoking(key)} disabled={Boolean(busyId)}>
                    {busyId === key.id ? <Spinner data-icon="inline-start" /> : <Trash2 data-icon="inline-start" />}撤销
                  </Button>
                </div>
              </TableCell>
            </TableRow>)}
          </TableBody>
        </Table>}
      </FramePanel>
    </Frame>

    {/* 签发弹窗：issued 之后切到一次性令牌视图；关闭即释放令牌。 */}
    <Dialog open={issueOpen} onOpenChange={open => {
      if (issuing) return
      setIssueOpen(open)
      if (!open) resetIssue()
    }}>
      <DialogContent className="sm:max-w-md">
        {issued ? <>
          <DialogHeader>
            <DialogTitle>推送密钥签发成功</DialogTitle>
            <DialogDescription>名称：{issued.key.name}；范围：{issued.key.scope === 'all' ? '任意已核验员工' : `白名单 ${issued.key.recipients.length} 人`}。</DialogDescription>
          </DialogHeader>
          <TokenOnceView token={issued.token} />
          <DialogFooter>
            <Button type="button" onClick={() => { setIssueOpen(false); resetIssue() }}>我已保存，关闭</Button>
          </DialogFooter>
        </> : <>
          <DialogHeader>
            <DialogTitle>签发推送密钥</DialogTitle>
            <DialogDescription>为脚本或自动化任务签发专属推送凭据；范围与白名单随后可调整。</DialogDescription>
          </DialogHeader>
          <FieldGroup className="gap-4">
            <Field>
              <FieldLabel htmlFor="push-key-name">名称</FieldLabel>
              <Input id="push-key-name" value={issueDraft.name} maxLength={PUSH_KEY_NAME_MAX}
                placeholder="如：值班通知脚本" onChange={e => setIssueDraft({ ...issueDraft, name: e.target.value })} />
            </Field>
            <ScopeEditor nameId="push-key" scope={issueDraft.scope} recipients={issueDraft.recipients}
              confirmAll={issueDraft.confirmAll}
              onChange={next => setIssueDraft({ ...issueDraft, ...next })} />
            {issueError && <FieldError>{issueError}</FieldError>}
          </FieldGroup>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => { setIssueOpen(false); resetIssue() }} disabled={issuing}>取消</Button>
            <Button type="button" onClick={() => void issue()} disabled={!canChangeScope || Boolean(issueError) || issuing}>
              {issuing ? <Spinner data-icon="inline-start" /> : <KeyRound data-icon="inline-start" />}{issuing ? '签发中…' : '签发密钥'}
            </Button>
          </DialogFooter>
        </>}
      </DialogContent>
    </Dialog>

    {/* 调整范围弹窗 */}
    <Dialog open={Boolean(editing)} onOpenChange={open => { if (!open && !savingEdit) { setEditing(null); setEditDraft(null) } }}>
      <DialogContent className="sm:max-w-md">
        {editing && editDraft && <>
          <DialogHeader>
            <DialogTitle>调整密钥范围</DialogTitle>
            <DialogDescription>「{editing.name}」{editing.scope === 'all' ? '当前可选择任意已核验员工' : `当前白名单 ${editing.recipients.length} 人`}；仅可调整范围与白名单（名称不可修改），调整保存后立即生效。</DialogDescription>
          </DialogHeader>
          <FieldGroup className="gap-4">
            <ScopeEditor
              nameId="push-key-edit"
              scope={editDraft.scope}
              recipients={editDraft.recipients}
              confirmAll={editDraft.confirmAll}
              originalScope={editing.scope}
              onChange={next => setEditDraft({ ...editDraft, ...next })}
            />
            {editError && <FieldError>{editError}</FieldError>}
          </FieldGroup>
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={savingEdit} onClick={() => { setEditing(null); setEditDraft(null) }}>取消</Button>
            <Button type="button" onClick={() => void saveEdit()} disabled={!canChangeScope || Boolean(editError) || savingEdit}>
              {savingEdit && <Spinner data-icon="inline-start" />}{savingEdit ? '保存中…' : '保存调整'}
            </Button>
          </DialogFooter>
        </>}
      </DialogContent>
    </Dialog>

    {/* 撤销确认 */}
    <AlertDialog open={Boolean(revoking)} onOpenChange={open => { if (!open && !busyId) setRevoking(null) }}>
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogMedia className="bg-destructive/10 text-destructive"><Trash2 /></AlertDialogMedia>
          <AlertDialogTitle>撤销推送密钥「{revoking?.name}」？</AlertDialogTitle>
          <AlertDialogDescription>撤销立即生效且不可恢复：使用该密钥的推送会立刻失败。已发出的消息不受影响。</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel variant="ghost" disabled={Boolean(busyId)}>取消</AlertDialogCancel>
          <AlertDialogAction variant="destructive" disabled={Boolean(busyId)} onClick={event => { event.preventDefault(); void revoke() }}>
            {busyId ? <Spinner data-icon="inline-start" /> : <Trash2 data-icon="inline-start" />}{busyId ? '撤销中…' : '确认撤销'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </div>
}
