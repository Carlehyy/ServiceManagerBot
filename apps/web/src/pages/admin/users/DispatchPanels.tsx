import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Check, ChevronRight, Minus, Send, X } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Field, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Spinner } from '@/components/ui/spinner'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'
import { botApi } from '@/lib/botApi'
import type { AccessPolicyResp, OperatorPushView } from './policyFlow'
import { dispatchBlockHint, dispatchFailureView, dispatchSuccessView, type DispatchGuide, type DispatchResultView } from './dispatchView'
import {
  operatorPushBadge,
  pushChannelLine,
  pushPendingText,
  type OperatorPushTone,
  type PushChannelState,
} from './policyView'

/** 徽标色调 → 共享 Badge 的外观变体（success 复用默认的浅绿「成功」样式）。 */
const BADGE_VARIANT: Record<OperatorPushTone, 'default' | 'info' | 'secondary' | 'warning' | 'destructive'> = {
  success: 'default',
  info: 'info',
  neutral: 'secondary',
  warning: 'warning',
  destructive: 'destructive',
}

/** 手动派发表单的填充态控件：浅灰底、无描边，聚焦时再描边。只覆盖本卡的实例，不改共享组件。 */
const FILLED_CONTROL = 'border-transparent bg-secondary placeholder:text-muted-foreground/70'

/** 卡片标题行：标题在左、状态徽标在右，说明另起一行——长说明不会把徽标挤到下一行。字号与 SectionHead 一致。 */
function PanelHeader({ title, desc, action }: { title: string; desc?: string; action?: ReactNode }) {
  return <CardHeader>
    <CardTitle asChild className="text-[15px] leading-6"><h2>{title}</h2></CardTitle>
    {action && <CardAction>{action}</CardAction>}
    {desc && <CardDescription className="col-span-full max-w-4xl text-xs leading-5">{desc}</CardDescription>}
  </CardHeader>
}

/** 授权链路上的一格：小标题在上、取值在下；过长时截断并用 title 保留全文。 */
function ChainValue({ label, value, tone = 'normal', children }: {
  label: string
  value?: string
  tone?: 'normal' | 'emphasis' | 'muted'
  children?: ReactNode
}) {
  return <div className="min-w-0">
    <span className="block text-xs leading-4 text-muted-foreground">{label}</span>
    <span title={value} className={cn('mt-1 block truncate text-[13px] leading-5 font-semibold', tone === 'emphasis' && 'text-primary', tone === 'muted' && 'text-muted-foreground')}>
      {children ?? value}
    </span>
  </div>
}

function ChannelIcon({ state }: { state: PushChannelState }) {
  const Icon = state === 'allowed' ? Check : state === 'blocked' ? X : Minus
  return <Icon aria-hidden className={cn('mt-0.5 size-4 shrink-0', state === 'allowed' ? 'text-success' : 'text-muted-foreground')} />
}

/** 指引链接：跳到对应的配置页（角色配置 / 用户配置）。窄栏里也不在词中间折行。 */
function GuideLink({ guide }: { guide: DispatchGuide | null }) {
  if (!guide) return null
  return <a href={guide.path} className="whitespace-nowrap font-medium text-primary underline underline-offset-3">{guide.label}</a>
}

/** 当前账号的推送权限：按已保存策略显示「后台账号 → 工号 → 角色」，以及即时派发通道的授权结果与可选收件人。 */
export function OperatorPushCard({ view, push }: { view: AccessPolicyResp; push: OperatorPushView }) {
  const pending = pushPendingText(view)
  const badge = operatorPushBadge(view, push)
  const channels = [
    pushChannelLine('即时派发', push.immediate, pending),
  ]
  const recipients = [...new Set(push.immediate.recipients)]
  return <Card className="gap-4">
    <PanelHeader
      title="当前账号的推送权限"
      desc="以下范围按已加载的已保存策略显示。发送时，服务端会复核发起人与收件人。"
      action={<Badge variant={BADGE_VARIANT[badge.tone]}>{badge.label}</Badge>}
    />
    <CardContent className="flex flex-col gap-4">
      <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)_auto_minmax(0,1fr)] items-end gap-x-2">
        <ChainValue label="后台账号" value={push.operator?.username ?? '未知'} tone={push.operator ? 'normal' : 'muted'} />
        <ChevronRight aria-hidden className="mb-1.5 size-3.5 text-muted-foreground" />
        <ChainValue label="WeLink 工号" value={push.boundId ?? undefined} tone={push.boundId ? 'normal' : 'muted'}>
          {push.boundId
            ? <span className="font-numeric">{push.boundId}</span>
            : <a href="/users" className="font-medium text-primary underline underline-offset-3">去后台绑定</a>}
        </ChainValue>
        <ChevronRight aria-hidden className="mb-1.5 size-3.5 text-muted-foreground" />
        <ChainValue label="绑定角色" value={push.role?.name ?? '未识别'} tone={push.role ? 'emphasis' : 'muted'} />
      </div>
      <div className="flex flex-col gap-3 border-t border-border pt-4">
        <ul className="flex flex-wrap gap-x-6 gap-y-2">
          {channels.map(channel => <li key={channel.text} className="flex min-w-0 items-start gap-2 text-[13px] leading-5">
            <ChannelIcon state={channel.state} />
            <span className={cn('min-w-0', channel.state !== 'allowed' && 'text-muted-foreground')}>{channel.text}</span>
          </li>)}
        </ul>
        {recipients.length > 0 && <div className="flex flex-col gap-1.5">
          <p className="text-xs text-muted-foreground">{recipients.length} 位可选收件人</p>
          <ul className="flex max-h-24 flex-wrap gap-1 overflow-y-auto">
            {recipients.map(id => <li key={id}><Badge variant="outline" className="font-mono font-normal text-muted-foreground">{id}</Badge></li>)}
          </ul>
        </div>}
      </div>
    </CardContent>
  </Card>
}

/** 手动派发：收件人只能是当前账号即时推送范围内的工号，勾选确认后才能发送；每次尝试都会进审计，所以结束后刷新审计。结果在卡片内常驻显示：成功记收件人与时间，被拒说明原因并给出下一步指引。 */
export function DispatchCard({ push, usable, paused, focusRequest, onDone }: {
  push: OperatorPushView
  /** 已保存策略可用（已配置且有效）。 */
  usable: boolean
  /** 加载、保存、冲突或读取失败期间暂停派发。 */
  paused: boolean
  /** 页头「手动派发」每点一次加一：定位到本卡并把焦点交给收件人控件。 */
  focusRequest: number
  onDone: () => void
}) {
  const rootRef = useRef<HTMLDivElement>(null)
  const [recipient, setRecipient] = useState('')
  const [text, setText] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  const [sending, setSending] = useState(false)
  const [result, setResult] = useState<DispatchResultView | null>(null)
  const recipients = usable ? push.immediate.recipients : []
  const allowed = !paused && usable && push.immediate.allowed && recipients.length > 0
  const canSend = allowed && recipients.includes(recipient) && confirmed && Boolean(text.trim()) && !sending
  const hint = allowed ? null : dispatchBlockHint(push, { usable, paused })

  // 策略快照变化（保存、冲突后的只读刷新）后，上一次的结果可能已不成立：收件人、确认与结果一并重置。
  useEffect(() => {
    setRecipient(push.immediate.recipients[0] ?? '')
    setConfirmed(false)
    setResult(null)
  }, [push, paused])

  // 只响应新的定位请求：把焦点交给收件人控件；不可发送时聚焦卡片本身，让「当前不可发送」的原因能被读屏读到。
  useEffect(() => {
    if (!focusRequest) return
    const root = rootRef.current
    if (!root) return
    root.scrollIntoView({ block: 'center' })
    const control = allowed ? root.querySelector<HTMLElement>('#permission-dispatch-recipient') : null
    ;(control ?? root).focus({ preventScroll: true })
  }, [focusRequest])

  const send = async () => {
    if (!canSend) return
    setSending(true)
    try {
      const target = await botApi<{ recipient?: string }>('POST', '/dispatch', { recipient, text, confirm: true })
      setResult(dispatchSuccessView(target.recipient || recipient, new Date()))
      setText('')
      setConfirmed(false)
    } catch (error) {
      setResult(dispatchFailureView(error, '派发失败，请稍后重试。'))
    } finally {
      onDone()
      setSending(false)
    }
  }

  return <Card ref={rootRef} tabIndex={-1} className="gap-4 outline-none">
    <PanelHeader
      title="手动派发"
      desc="向白名单成员发送私聊消息"
      action={!allowed && <Badge variant="outline">当前不可发送</Badge>}
    />
    <CardContent className="flex flex-col gap-4">
      {hint && <p className="text-xs leading-5 text-muted-foreground">
        {hint.text}
        {hint.guide && <span className="whitespace-nowrap"><span aria-hidden className="mr-1">·</span><GuideLink guide={hint.guide} /></span>}
      </p>}
      <Field className="gap-1.5">
        <FieldLabel htmlFor="permission-dispatch-recipient" className="text-xs">收件人</FieldLabel>
        {!allowed || push.role?.push.scope === 'self' ? (
          <Input
            id="permission-dispatch-recipient"
            className={cn('w-full font-mono', FILLED_CONTROL)}
            value={allowed ? recipient : ''}
            readOnly
            disabled={!allowed}
            placeholder={allowed ? undefined : '无可选收件人'}
          />
        ) : (
          <Select value={recipient} disabled={sending} onValueChange={value => { setRecipient(value); setConfirmed(false); setResult(null) }}>
            <SelectTrigger id="permission-dispatch-recipient" className={cn('w-full rounded-[10px] border-transparent bg-secondary focus-visible:border-ring')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {recipients.map(id => <SelectItem key={id} value={id}>{id}</SelectItem>)}
              </SelectGroup>
            </SelectContent>
          </Select>
        )}
      </Field>
      <Field className="gap-1.5">
        <FieldLabel htmlFor="permission-dispatch-text" className="text-xs">消息内容</FieldLabel>
        <Textarea
          id="permission-dispatch-text"
          className={cn('rounded-[10px]', FILLED_CONTROL)}
          value={text}
          onChange={e => {
            setText(e.target.value)
            setConfirmed(false)
            setResult(null)
          }}
          placeholder="请输入需要发送的服务通知…"
          disabled={!allowed || sending}
        />
      </Field>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
        <Field orientation="horizontal" className="min-w-0 flex-1 basis-48 items-start gap-2">
          <Checkbox
            id="permission-dispatch-confirm"
            className="mt-0.5"
            checked={confirmed}
            disabled={!allowed || sending}
            onCheckedChange={value => setConfirmed(value === true)}
          />
          <FieldLabel htmlFor="permission-dispatch-confirm" className="text-xs leading-5 font-normal text-muted-foreground">确认向该收件人发送以上内容</FieldLabel>
        </Field>
        <Button type="button" className="ml-auto shrink-0" onClick={() => void send()} disabled={!canSend}>
          {sending ? <Spinner data-icon="inline-start" /> : <Send data-icon="inline-start" />}{sending ? '发送中…' : '发送私聊'}
        </Button>
      </div>
      {/* 结果常驻到下一次修改收件人或内容为止；用 status / alert 语义让读屏在结果出现时立即播报。 */}
      {result && <Alert
        role={result.tone === 'error' ? 'alert' : 'status'}
        variant={result.tone === 'error' ? 'destructive' : 'success'}
        className="rounded-[10px] px-3.5 py-3 text-[13px] leading-5"
      >
        <AlertTitle className="font-semibold">{result.title}</AlertTitle>
        <AlertDescription className="text-[13px] leading-5">
          <p className="mt-0.5">{result.detail}</p>
          {result.guide && <p className="mt-1.5"><GuideLink guide={result.guide} /></p>}
        </AlertDescription>
      </Alert>}
    </CardContent>
  </Card>
}
