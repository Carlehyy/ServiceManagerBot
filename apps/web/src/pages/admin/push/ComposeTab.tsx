/**
 * 发送 Tab：桌面首屏即工作区（左：检索收件人 + 富文本编辑；右：服务端确认的收件人、
 * 逐分片纯文本原文与确认发送），窄屏上下堆叠。流程：检索(一次只选一人) → 编写 →
 * 生成预览（服务端纯文本 + 一次性凭据）→ 勾选确认 → 发送。
 *
 * 安全口径：
 * - 收件人只来自在线员工目录检索（只返回在职人员），与 Bot ACL 无关；
 * - 预览本身不写入任何收件箱、不发送；只有勾选确认并点「确认发送」才提交；
 * - 发送前必须核对服务端确认的收件人（姓名/工号/WeLink 账号）与逐分片线上原文
 *   （单分片即正文原文，多分片含 (i/n) 前缀）——载荷不完整、不一致或与当前选择
 *   不匹配时一律禁止发送（previewIntegrityError）；
 * - 草稿/收件人变化、在途响应被更新操作取代（序号防错序）、发送期间都不可发送；
 *   每次生成新预览都必须重新勾选确认；错误与超时不自动重发。
 * - 有效期与倒计时必须读取实际时钟；Date.now 只用于判断凭据是否过期，不用于生成 ID。
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { Eye, RotateCcw, Send, UserRound, X } from 'lucide-react'
import { toast } from 'sonner'
import { CodeWindow, EmptyState } from '@/components/layout'
import { Spinner } from '@/components/spinner'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { IconTile } from '@/components/reui/icon-tile'
import { Button } from '@/components/ui/button'
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Field, FieldLabel } from '@/components/ui/field'
import { Separator } from '@/components/ui/separator'
import { Skeleton } from '@/components/ui/skeleton'
import { createPushPreview, sendPush, type PushEmployee, type PushPreview } from './pushApi'
import { DirectoryLoginPanel, useDirectoryLogin } from './DirectoryLogin'
import {
  canConfirmSend, canPreview, describePreviewMode, describeSendError, describeSendResult, expiryText,
  isPreviewExpired, previewIntegrityError, previewMatches, type PreviewLease, type SendOutcomeView,
} from './pushFlow'
import { emptyPushDoc, pushDocKey, type PushDoc } from './pushDoc'
import { RecipientResults, RecipientSearchInput, RecipientSummary, useRecipientSearch } from './RecipientSearch'
import { RichTextEditor } from './RichTextEditor'

/** 预览态：服务端结果 + 签发时的草稿指纹（confirmation 一次性，草稿一变即作废）。 */
type PreviewState = PushPreview & PreviewLease

function ChunkPreview({ preview }: { preview: PreviewState }) {
  // 按服务端逐分片线上原文展示（含单分片：恰为正文原文；多分片含 "(i/n)\n" 前缀——线上将按此发送）。
  if (preview.parts.length > 0) {
    return <div className="flex flex-col gap-3">
      {preview.parts.map((part, i) => <div key={i} className="flex flex-col gap-1.5">
        <p className="text-xs font-medium text-muted-foreground tabular-nums">分片 {i + 1}/{preview.totalChunks}（线上原文）</p>
        <CodeWindow className="max-h-56 whitespace-pre-wrap">{part}</CodeWindow>
      </div>)}
      {preview.parts.length !== preview.totalChunks && <Alert variant="destructive">
        <AlertTitle>分片数量不一致</AlertTitle>
        <AlertDescription>服务端返回了 {preview.parts.length} 个分片原文，与分片计数 {preview.totalChunks} 不一致，已禁止发送。</AlertDescription>
      </Alert>}
    </div>
  }
  // parts 缺失属载荷异常（完整性校验会禁止发送），此处仅兜底展示正文纯文本。
  return <CodeWindow className="max-h-72 whitespace-pre-wrap">{preview.text || '（无文本）'}</CodeWindow>
}

function PreviewLoading() {
  return <div role="status" aria-live="polite" className="flex flex-col gap-3">
    <span className="sr-only">正在生成纯文本预览</span>
    <div className="flex gap-2"><Skeleton className="h-5 w-20" /><Skeleton className="h-5 w-16" /></div>
    <Skeleton className="h-24 w-full" />
    <Skeleton className="h-36 w-full" />
  </div>
}

export function PushComposeTab() {
  const [doc, setDoc] = useState<PushDoc>(() => emptyPushDoc())
  const [recipient, setRecipient] = useState<PushEmployee | null>(null)
  const [preview, setPreview] = useState<PreviewState | null>(null)
  const [previewError, setPreviewError] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  const [previewing, setPreviewing] = useState(false)
  const [sending, setSending] = useState(false)
  const [result, setResult] = useState<SendOutcomeView | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const { query, setQuery, state: search, refresh } = useRecipientSearch()
  const searchInputId = useId()
  const recipientsHeadingId = useId()
  const contentHeadingId = useId()
  // 员工目录登录：登录成功后重跑检索。
  const { login, begin: beginLogin, cancel: cancelLogin } = useDirectoryLogin(refresh)

  // 同 Tab 串行化：预览/发送互斥（ref 同步防连击与闭包过期），请求序号丢弃错序的旧响应。
  const previewingRef = useRef(false)
  const sendingRef = useRef(false)
  const requestSeq = useRef(0)

  // 预览有效期倒计时：有未过期预览时每秒刷新。
  useEffect(() => {
    if (!preview || isPreviewExpired(now, preview.expiresAt)) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [preview, now])

  const docKey = pushDocKey(doc)
  const leaseCurrent = previewMatches(preview, docKey, recipient?.account ?? '')
  const integrityError = preview ? previewIntegrityError(preview, recipient) : null

  const changeDoc = (next: PushDoc) => {
    // 草稿变化即作废一次性凭据与勾选（内容完全一致时保留），并丢弃在途预览响应。
    if (pushDocKey(next) !== docKey) {
      requestSeq.current++
      setPreview(null)
    }
    setPreviewError('')
    setConfirmed(false)
    setDoc(next)
  }

  const pickRecipient = useCallback((employee: PushEmployee) => {
    requestSeq.current++
    setRecipient(employee)
    setPreview(null)
    setPreviewError('')
    setConfirmed(false)
    setResult(null)
    setQuery('')
  }, [setQuery])

  const clearRecipient = () => {
    requestSeq.current++
    setRecipient(null)
    setPreview(null)
    setPreviewError('')
    setConfirmed(false)
    setResult(null)
    document.getElementById(searchInputId)?.focus()
  }

  const generatePreview = async () => {
    if (!recipient || previewingRef.current || sendingRef.current) return
    const seq = ++requestSeq.current
    previewingRef.current = true
    setPreviewing(true)
    setPreviewError('')
    setResult(null)
    // 每次生成新预览都要求重新勾选确认（不可沿用旧确认）。
    setConfirmed(false)
    try {
      const response = await createPushPreview({ recipient: recipient.account, document: doc })
      // 响应到达前草稿/收件人已被替换或已开始发送时，直接丢弃旧响应。
      if (seq !== requestSeq.current) return
      setPreview({ ...response, docKey, account: recipient.account })
      setNow(Date.now())
    } catch (error) {
      if (seq !== requestSeq.current) return
      // 预览失败保持草稿不动，由用户手动重试。
      const message = error instanceof Error ? error.message : '预览生成失败'
      setPreviewError(message)
      toast.error(message)
    } finally {
      previewingRef.current = false
      setPreviewing(false)
    }
  }

  const send = async () => {
    if (!preview || sendingRef.current || previewingRef.current) return
    requestSeq.current++ // 发送期间不接受任何在途预览响应
    sendingRef.current = true
    setSending(true)
    setPreviewError('')
    try {
      const response = await sendPush(preview.confirmation)
      setResult(describeSendResult(response))
    } catch (error) {
      setResult(describeSendError(error))
    } finally {
      // confirmation 一次性：无论成败都不复用。
      setPreview(null)
      setConfirmed(false)
      sendingRef.current = false
      setSending(false)
    }
  }

  const resetAll = () => {
    requestSeq.current++
    setDoc(emptyPushDoc())
    setRecipient(null)
    setPreview(null)
    setPreviewError('')
    setConfirmed(false)
    setResult(null)
    setQuery('')
  }

  const expired = preview ? isPreviewExpired(now, preview.expiresAt) : false
  // busy 同时覆盖发送与重新预览在途：旧预览凭据在新生成完成前不可发送。
  const sendable = canConfirmSend({ preview, lease: preview, docKey, recipient, confirmed, now, busy: sending || previewing })
  const modeView = preview ? describePreviewMode(preview.mode) : null
  const modeBadgeVariant = modeView?.badge === 'destructive' ? 'destructive-light' : modeView?.badge === 'secondary' ? 'warning-light' : 'info-light'
  // 目录不可用（Cookie 缺失或失效）时给出自助登录入口；其它错误不显示。
  const directoryAction = search.status === 'error' && search.errorCode === 'directory_unavailable'
    ? <DirectoryLoginPanel login={login} onBegin={() => void beginLogin()} onCancel={() => void cancelLogin()} />
    : undefined

  return <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_380px]">
    {/* 左列：撰写区。收件人与内容同属一张表单，合在一个 Card 里用节标题分隔，
        与右侧预览 Card 一起，同屏只有两个加框块。 */}
    <Card className="min-w-0">
      <CardHeader>
        <CardTitle>新消息</CardTitle>
        <CardDescription>先选择收件人，再编写内容；一次只发送给一位在职同事</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-6">
        <section className="flex flex-col gap-3" aria-labelledby={recipientsHeadingId}>
          <h3 id={recipientsHeadingId} className="text-sm font-medium">收件人</h3>
          {recipient
            ? <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-0 flex-1 items-center gap-3">
                <IconTile size="sm" aria-hidden><UserRound /></IconTile>
                <div className="min-w-0 flex-1"><RecipientSummary employee={recipient} /></div>
              </div>
              <Button type="button" variant="outline" onClick={clearRecipient} disabled={sending || previewing}><X data-icon="inline-start" />更换收件人</Button>
            </div>
            : <>
              <RecipientSearchInput id={searchInputId} value={query} onChange={setQuery} />
              <RecipientResults query={query} state={search} onPick={pickRecipient} maxRows action={directoryAction} onRetry={refresh} />
            </>}
        </section>

        <section className="flex flex-col gap-3" aria-labelledby={contentHeadingId}>
          <h3 id={contentHeadingId} className="text-sm font-medium">消息内容</h3>
          <RichTextEditor value={doc} onChange={changeDoc} disabled={sending} />
          <p className="text-xs text-muted-foreground">支持加粗、斜体与列表；提交给后端的是受限结构化 JSON，不接收 HTML</p>
        </section>
      </CardContent>
    </Card>

    {/* 右列：预览与发送 */}
    <div className="min-w-0 flex flex-col gap-4 lg:sticky lg:top-2">
      <Card>
        <CardHeader>
          <CardTitle>纯文本预览</CardTitle>
          <CardDescription>预览由服务端生成，仅用于核对；展示收件人将收到的逐分片原文。</CardDescription>
          <CardAction><Button type="button" variant="outline" size="sm" onClick={() => void generatePreview()} disabled={!canPreview(recipient, doc) || previewing || sending}>
            {previewing ? <Spinner data-icon="inline-start" /> : <Eye data-icon="inline-start" />}
            {previewing ? '生成中…' : preview ? '重新生成预览' : '生成预览'}
          </Button></CardAction>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          {!recipient && <EmptyState icon={<UserRound />} title="先选择收件人" desc="在左侧选择一位在职同事，再生成预览。" />}
          {recipient && !preview && !previewing && !previewError && <EmptyState icon={<Eye />} title="生成预览"
            desc="编写内容后生成预览，核对收件人与分片原文，再确认发送。" />}
          {previewing && !preview && <PreviewLoading />}
          {previewError && <Alert variant="destructive">
            <AlertTitle>预览生成失败</AlertTitle>
            <AlertDescription>{previewError}</AlertDescription>
            <AlertAction><Button type="button" variant="outline" size="sm" onClick={() => void generatePreview()} disabled={previewing || sending}>重试</Button></AlertAction>
          </Alert>}
          {preview && <>
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={modeBadgeVariant}>{modeView!.label}</Badge>
              <Badge variant="outline" className="font-numeric">{preview.totalChunks} 分片</Badge>
              <Badge variant={expired ? 'destructive-light' : 'outline'} className="font-numeric">
                {expired ? '凭据已过期' : `有效期 ${expiryText(now, preview.expiresAt)}`}
              </Badge>
            </div>
            <div className="flex flex-col gap-1.5">
              <p className="text-xs font-medium text-muted-foreground">服务端确认的收件人（实际发送以此为准）</p>
              <RecipientSummary employee={preview.recipient} />
            </div>
            <ChunkPreview preview={preview} />
            <p className="text-xs leading-5 text-muted-foreground">{modeView!.detail}</p>
            {integrityError && <Alert variant="destructive">
              <AlertTitle>预览数据校验未通过，已禁止发送</AlertTitle>
              <AlertDescription>{integrityError}。请重新生成预览；如持续出现请联系维护人员。</AlertDescription>
            </Alert>}
            {!leaseCurrent && <Alert variant="warning">
              <AlertTitle>内容已修改</AlertTitle>
              <AlertDescription>预览凭据随草稿或收件人变化作废，请重新生成预览后再发送。</AlertDescription>
            </Alert>}
            {expired && <Alert variant="warning">
              <AlertTitle>预览已过期</AlertTitle>
              <AlertDescription>发送凭据有时效，请重新生成预览。</AlertDescription>
            </Alert>}
            <Separator />
            <div className="flex flex-col gap-3">
              <Field orientation="horizontal" className="items-start">
                <Checkbox id="push-send-confirm" checked={confirmed} disabled={sending || previewing || expired || !leaseCurrent || Boolean(integrityError)}
                  onCheckedChange={v => setConfirmed(v === true)} />
                <FieldLabel htmlFor="push-send-confirm" className="flex-1 leading-5">我已核对服务端确认的收件人（{preview.recipient.name} / {preview.recipient.employeeNo} / {preview.recipient.account}）与全部 {preview.totalChunks} 个分片原文，确认发送。</FieldLabel>
              </Field>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs text-muted-foreground">发送失败或超时不会自动重发。</span>
                <Button type="button" onClick={() => void send()} disabled={!sendable}>
                  {sending ? <Spinner data-icon="inline-start" /> : <Send data-icon="inline-start" />}
                  {sending ? '发送中…' : '确认发送'}
                </Button>
              </div>
            </div>
          </>}
        </CardContent>
      </Card>

      {result && <Alert variant={result.tone === 'ok' ? 'success' : result.tone === 'warning' ? 'warning' : 'destructive'}>
        <AlertTitle>{result.title}</AlertTitle>
        <AlertDescription>{result.detail}</AlertDescription>
        <AlertAction>
          <Button type="button" variant="outline" size="sm" onClick={resetAll}><RotateCcw data-icon="inline-start" />再发一条</Button>
        </AlertAction>
      </Alert>}
    </div>
  </div>
}
