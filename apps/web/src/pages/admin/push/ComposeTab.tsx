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
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Eye, RotateCcw, Send, UserRound, X } from 'lucide-react'
import { toast } from 'sonner'
import { cancelDirectoryLogin, createPushPreview, getDirectoryLogin, sendPush, startDirectoryLogin, type DirectoryLoginState, type PushEmployee, type PushPreview } from './pushApi'
import {
  canConfirmSend, canPreview, describePreviewMode, describeSendError, describeSendResult, expiryText,
  isPreviewExpired, previewIntegrityError, previewMatches, type PreviewLease, type SendOutcomeView,
} from './pushFlow'
import { emptyPushDoc, pushDocKey, type PushDoc } from './pushDoc'
import { RecipientResults, RecipientSearchInput, RecipientSummary, useRecipientSearch } from './RecipientSearch'
import { RichTextEditor } from './RichTextEditor'
import { SectionHead } from '@/components/layout'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Label } from '@/components/ui/label'
import { Spinner } from '@/components/ui/spinner'
import { cn } from '@/lib/utils'

/** 预览态：服务端结果 + 签发时的草稿指纹（confirmation 一次性，草稿一变即作废）。 */
type PreviewState = PushPreview & PreviewLease

function ChunkPreview({ preview }: { preview: PreviewState }) {
  // 按服务端逐分片线上原文展示（含单分片：恰为正文原文；多分片含 "(i/n)\n" 前缀——线上将按此发送）。
  if (preview.parts.length > 0) {
    return <div className="flex flex-col gap-2">
      {preview.parts.map((part, i) => <div key={i} className="overflow-hidden rounded-md border">
        <p className="border-b bg-muted/50 px-2.5 py-1 text-[11px] font-bold text-muted-foreground">分片 {i + 1}/{preview.totalChunks}（线上原文）</p>
        <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words p-2.5 font-mono text-xs leading-5">{part}</pre>
      </div>)}
      {preview.parts.length !== preview.totalChunks && <p className="text-xs text-destructive">服务端返回了 {preview.parts.length} 个分片原文，与分片计数 {preview.totalChunks} 不一致，已禁止发送。</p>}
    </div>
  }
  // parts 缺失属载荷异常（完整性校验会禁止发送），此处仅兜底展示正文纯文本。
  return <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-md border bg-muted/30 p-3 font-mono text-xs leading-5">{preview.text || '（无文本）'}</pre>
}

export function PushComposeTab() {
  const [doc, setDoc] = useState<PushDoc>(() => emptyPushDoc())
  const [recipient, setRecipient] = useState<PushEmployee | null>(null)
  const [preview, setPreview] = useState<PreviewState | null>(null)
  const [confirmed, setConfirmed] = useState(false)
  const [previewing, setPreviewing] = useState(false)
  const [sending, setSending] = useState(false)
  const [result, setResult] = useState<SendOutcomeView | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const { query, setQuery, state: search, refresh } = useRecipientSearch()
  const [login, setLogin] = useState<DirectoryLoginState | null>(null)
  const searchInputId = useRef(`push-recipient-search-${Math.random().toString(36).slice(2, 8)}`).current

  // 员工目录登录：发起后服务端长轮询等待浏览器完成 SSO，这里轮询状态；成功后重跑检索。
  const beginLogin = async () => {
    try {
      const next = await startDirectoryLogin()
      setLogin(next)
      if (next.status === 'waiting') window.open(next.loginUrl, '_blank', 'noopener,noreferrer')
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '发起登录失败')
    }
  }
  const cancelLogin = async () => {
    try { setLogin(await cancelDirectoryLogin()) } catch { /* 取消失败时保持当前状态 */ }
  }
  useEffect(() => {
    if (login?.status !== 'waiting') return
    const timer = setInterval(() => {
      void getDirectoryLogin().then(next => {
        setLogin(next)
        if (next.status === 'done') {
          toast.success('员工目录登录成功')
          refresh()
        } else if (next.status === 'failed') {
          toast.error(next.error)
        }
      }).catch(() => { /* 轮询失败时保持等待 */ })
    }, 2000)
    return () => clearInterval(timer)
  }, [login?.status, refresh])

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
    setConfirmed(false)
    setDoc(next)
  }

  const pickRecipient = useCallback((employee: PushEmployee) => {
    requestSeq.current++
    setRecipient(employee)
    setPreview(null)
    setConfirmed(false)
    setResult(null)
    setQuery('')
  }, [setQuery])

  const clearRecipient = () => {
    requestSeq.current++
    setRecipient(null)
    setPreview(null)
    setConfirmed(false)
    setResult(null)
    document.getElementById(searchInputId)?.focus()
  }

  const generatePreview = async () => {
    if (!recipient || previewingRef.current || sendingRef.current) return
    const seq = ++requestSeq.current
    previewingRef.current = true
    setPreviewing(true)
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
      toast.error(error instanceof Error ? error.message : '预览生成失败')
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
    setConfirmed(false)
    setResult(null)
    setQuery('')
  }

  const expired = preview ? isPreviewExpired(now, preview.expiresAt) : false
  // busy 同时覆盖发送与重新预览在途：旧预览凭据在新生成完成前不可发送。
  const sendable = canConfirmSend({ preview, lease: preview, docKey, recipient, confirmed, now, busy: sending || previewing })
  const modeView = preview ? describePreviewMode(preview.mode) : null
  // 目录不可用（Cookie 缺失或失效）时给出自助登录入口；其它错误不显示。
  const directoryAction = search.status === 'error' && search.errorCode === 'directory_unavailable'
    ? <div className="flex flex-col gap-2 text-foreground">
      {login?.status === 'waiting'
        ? <>
          <p className="text-xs leading-5">请在打开的页面完成登录；若没有自动打开，请访问 <a className="underline" href={login.loginUrl} target="_blank" rel="noreferrer">登录页</a>。</p>
          <Button type="button" variant="outline" size="xs" onClick={() => void cancelLogin()}>取消登录</Button>
        </>
        : <>
          {login?.status === 'failed' && <p className="text-xs leading-5">{login.error}</p>}
          <Button type="button" variant="outline" size="xs" onClick={() => void beginLogin()}>登录员工目录</Button>
        </>}
    </div>
    : undefined

  return <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_380px]">
    {/* 左列：工作区 */}
    <div className="min-w-0 flex flex-col gap-4">
      <Card className="gap-0">
        <CardContent className="flex flex-col gap-3">
          <SectionHead title="收件人" desc="在线检索员工目录（只返回在职人员）；一次发送只选择一位收件人。" />
          {recipient
            ? <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-muted/30 px-3.5 py-3">
              <div className="flex min-w-0 items-center gap-3">
                <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-mint text-green-strong"><UserRound className="size-4" /></span>
                <RecipientSummary employee={recipient} />
              </div>
              <Button type="button" variant="outline" size="sm" onClick={clearRecipient} disabled={sending || previewing}><X className="size-3.5" />更换收件人</Button>
            </div>
            : <>
              <RecipientSearchInput id={searchInputId} value={query} onChange={setQuery} />
              <RecipientResults query={query} state={search} onPick={pickRecipient} maxRows action={directoryAction} />
            </>}
        </CardContent>
      </Card>

      <Card className="gap-0">
        <CardContent className="flex flex-col gap-3">
          <SectionHead title="消息内容" desc="支持加粗、斜体与列表；提交给后端的是受限结构化 JSON，不接收 HTML。" />
          <RichTextEditor value={doc} onChange={changeDoc} disabled={sending} />
        </CardContent>
      </Card>
    </div>

    {/* 右列：预览与发送 */}
    <div className="min-w-0 flex flex-col gap-4 lg:sticky lg:top-2">
      <Card className="gap-0">
        <CardContent className="flex flex-col gap-3">
          <SectionHead
            title="纯文本预览"
            desc="预览由服务端生成，仅用于核对：不写入收件箱、不发送；展示收件人将收到的逐分片原文。"
            action={<Button type="button" variant="outline" size="sm" onClick={() => void generatePreview()} disabled={!canPreview(recipient, doc) || previewing || sending}>
              {previewing ? <Spinner className="size-3.5" /> : <Eye className="size-3.5" />}
              {previewing ? '生成中…' : preview ? '重新生成预览' : '生成预览'}
            </Button>}
          />
          {!recipient && <p className="rounded-lg border border-dashed p-3 text-xs leading-5 text-muted-foreground">先在左侧选择收件人，再生成预览。</p>}
          {recipient && !preview && !previewing && <p className="rounded-lg border border-dashed p-3 text-xs leading-5 text-muted-foreground">编写内容后点击「生成预览」，核对服务端返回的收件人与分片原文无误，再勾选确认发送。</p>}
          {preview && <>
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={modeView!.badge}>{modeView!.label}</Badge>
              <Badge variant="outline" className="font-numeric">{preview.totalChunks} 分片</Badge>
              <Badge variant={expired ? 'destructive' : 'outline'} className={cn('font-numeric', !expired && 'text-muted-foreground')}>
                {expired ? '凭据已过期' : `有效期 ${expiryText(now, preview.expiresAt)}`}
              </Badge>
            </div>
            <div className="flex flex-col gap-1.5 rounded-lg border bg-muted/30 px-3 py-2.5">
              <p className="text-xs font-bold text-muted-foreground">服务端确认的收件人（实际发送以此为准）</p>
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
            <div className="flex flex-col gap-3 border-t pt-3">
              <Label className="flex items-start gap-2.5 text-sm" htmlFor="push-send-confirm">
                <Checkbox id="push-send-confirm" checked={confirmed} disabled={sending || previewing || expired || !leaseCurrent || Boolean(integrityError)}
                  onCheckedChange={v => setConfirmed(v === true)} className="mt-0.5" />
                <span>我已核对服务端确认的收件人（{preview.recipient.name} / {preview.recipient.employeeNo} / {preview.recipient.account}）与全部 {preview.totalChunks} 个分片原文，确认发送。</span>
              </Label>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs text-muted-foreground">发送失败或超时不会自动重发。</span>
                <Button type="button" onClick={() => void send()} disabled={!sendable}>
                  {sending ? <Spinner className="size-4" /> : <Send className="size-4" />}
                  {sending ? '发送中…' : '确认发送'}
                </Button>
              </div>
            </div>
          </>}
        </CardContent>
      </Card>

      {result && <Alert variant={result.tone === 'ok' ? 'default' : result.tone === 'warning' ? 'warning' : 'destructive'} className={cn(result.tone === 'ok' && 'border-primary/30 bg-muted/30')}>
        <AlertTitle className="font-bold">{result.title}</AlertTitle>
        <AlertDescription>{result.detail}</AlertDescription>
        <AlertAction>
          <Button type="button" variant="outline" size="sm" onClick={resetAll}><RotateCcw className="size-3.5" />再发一条</Button>
        </AlertAction>
      </Alert>}
    </div>
  </div>
}
