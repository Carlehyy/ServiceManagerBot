import { useEffect, useRef, useState } from 'react'
import { Check, Copy, KeyRound, Link2, Trash2, Webhook } from 'lucide-react'
import { toast } from 'sonner'
import { AlertDialogContent, DialogContent } from '@/components/dialog-content'
import { CodeWindow } from '@/components/layout'
import { RequiredMark } from '@/components/required-mark'
import { Spinner } from '@/components/spinner'
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameDescription, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { IconTile } from '@/components/reui/icon-tile'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogMedia, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { copyText } from '@/lib/clipboard'
import { createSmartRoutingKey, revokeSmartRoutingKey, smartRoutingErrorMessage, type SmartRoutingKey } from './smartRoutingApi'
import { formatRoutingTime, ingestExample, ingestUrl } from './smartRoutingFlow'

/** Webhook 接入：地址、请求示例与密钥。明文密钥只在签发后的一次性弹窗里出现。 */
export function WebhookPanel({ endpoint, keys, onChanged }: {
  endpoint: string
  keys: readonly SmartRoutingKey[]
  /** 密钥增删后通知页面重新读取（规则草稿不动）。 */
  onChanged: () => void
}) {
  const [name, setName] = useState('')
  const [nameError, setNameError] = useState('')
  const [error, setError] = useState('')
  const [pending, setPending] = useState<'create' | 'revoke' | null>(null)
  const [issued, setIssued] = useState<{ name: string; token: string } | null>(null)
  const [revoking, setRevoking] = useState<SmartRoutingKey | null>(null)
  const [copied, setCopied] = useState<'url' | 'token' | null>(null)
  const trigger = useRef<HTMLElement | null>(null)
  const url = ingestUrl(endpoint, typeof location === 'undefined' ? '' : location.origin)

  // 明文只留在当前交互周期：离开页面或身份失效时立即丢弃。
  useEffect(() => {
    const clear = () => { setIssued(null); setName('') }
    window.addEventListener('pagehide', clear)
    window.addEventListener('smbot:unauthorized', clear)
    return () => {
      window.removeEventListener('pagehide', clear)
      window.removeEventListener('smbot:unauthorized', clear)
    }
  }, [])

  const copy = async (text: string, kind: 'url' | 'token') => {
    const ok = await copyText(text)
    setCopied(ok ? kind : null)
    if (!ok) toast.error('自动复制不可用，请手动选中后复制')
  }

  const create = async () => {
    const label = name.trim()
    if (!label || label.length > 64) { setNameError('密钥名称须为 1 至 64 个字符'); return }
    setNameError('')
    setError('')
    setPending('create')
    try {
      const created = await createSmartRoutingKey(label)
      setIssued({ name: created.key.name, token: created.token })
      setName('')
      onChanged()
    } catch (caught) {
      setError(smartRoutingErrorMessage(caught, '密钥签发失败，请稍后重试'))
    } finally {
      setPending(null)
    }
  }

  const revoke = async () => {
    if (!revoking) return
    setPending('revoke')
    setError('')
    try {
      await revokeSmartRoutingKey(revoking.id)
      toast.success('密钥已撤销')
      setRevoking(null)
      onChanged()
    } catch (caught) {
      setError(smartRoutingErrorMessage(caught, '密钥撤销失败，请稍后重试'))
      setRevoking(null)
    } finally {
      setPending(null)
    }
  }

  return <>
    <Frame spacing="sm">
      <FrameHeader className="flex-row flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2">
          <IconTile variant="frame" size="sm" aria-hidden><Webhook /></IconTile>
          <div className="flex min-w-0 flex-col gap-0.5">
            <div className="flex min-h-8 items-center"><FrameTitle role="heading" aria-level={2}>Webhook 接入</FrameTitle></div>
            <FrameDescription>外部系统把事件发到这个地址，平台按你的规则交给助手处理。</FrameDescription>
          </div>
        </div>
      </FrameHeader>
      <FramePanel>
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)] lg:gap-8">
          <div className="flex min-w-0 flex-col gap-6">
            <section aria-labelledby="webhook-url-title" className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <h3 id="webhook-url-title" className="text-sm font-medium">事件地址</h3>
                <Badge variant="outline">POST</Badge>
              </div>
              <div className="flex min-w-0 flex-col gap-2 sm:flex-row">
                <InputGroup className="min-w-0 flex-1">
                  <InputGroupAddon><Link2 aria-hidden /></InputGroupAddon>
                  <InputGroupInput readOnly value={url} aria-labelledby="webhook-url-title" className="font-mono"
                    autoComplete="off" spellCheck={false} onFocus={event => event.currentTarget.select()} />
                </InputGroup>
                <Button type="button" variant="outline" className="shrink-0" onClick={() => void copy(url, 'url')}>
                  {copied === 'url' ? <Check data-icon="inline-start" aria-hidden /> : <Copy data-icon="inline-start" aria-hidden />}
                  {copied === 'url' ? '已复制' : '复制地址'}
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">密钥随请求一起发送；跨网络使用时请通过 HTTPS 访问，密钥在明文连接上会被看到。</p>
            </section>
            <section aria-labelledby="webhook-example-title" className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <h3 id="webhook-example-title" className="text-sm font-medium">请求示例</h3>
                <Badge variant="outline">JSON</Badge>
              </div>
              <CodeWindow>{ingestExample(url)}</CodeWindow>
              <p className="text-xs text-muted-foreground">同一个事件重复发送只会处理一次，内容变了请换新的 event_id。</p>
              <p className="text-xs text-muted-foreground">可选字段 thread_id 用于关联同一事项。工单有新进展时，沿用原工单号并发送新的事件编号。</p>
            </section>
          </div>
          <section aria-labelledby="webhook-keys-title" className="flex min-w-0 flex-col gap-3">
            <div className="flex min-w-0 items-center gap-2">
              <IconTile variant="outline" size="xs" aria-hidden><KeyRound /></IconTile>
              <h3 id="webhook-keys-title" className="text-sm font-medium">访问密钥</h3>
            </div>
            <p className="text-xs text-muted-foreground">密钥只属于你自己；明文只显示一次，丢失请撤销后重新签发。</p>
            <form noValidate className="flex flex-col gap-3" onSubmit={event => {
              event.preventDefault()
              // 一次性弹窗关闭后焦点回到「签发密钥」按钮。
              const submitter = (event.nativeEvent as SubmitEvent).submitter
              if (submitter) trigger.current = submitter as HTMLElement
              void create()
            }}>
              <Field data-invalid={Boolean(nameError)}>
                <FieldLabel htmlFor="webhook-key-name">密钥名称<RequiredMark /></FieldLabel>
                <div className="flex flex-wrap items-center gap-2">
                  <Input id="webhook-key-name" required autoComplete="off" className="min-w-40 flex-1" maxLength={64}
                    placeholder="例如：工单系统" value={name} disabled={pending !== null} aria-invalid={Boolean(nameError)}
                    onChange={event => setName(event.target.value)} />
                  <Button type="submit" variant="outline" disabled={pending !== null}>
                    {pending === 'create' ? <Spinner data-icon="inline-start" /> : <KeyRound data-icon="inline-start" aria-hidden />}
                    {pending === 'create' ? '正在签发…' : '签发密钥'}
                  </Button>
                </div>
                {nameError ? <FieldError>{nameError}</FieldError> : <FieldDescription>最多 5 把，用于认出是哪套系统在接入。</FieldDescription>}
              </Field>
            </form>
            {error && <Alert variant="destructive"><AlertTitle>密钥操作失败</AlertTitle><AlertDescription>{error}</AlertDescription></Alert>}
            {keys.length === 0
              ? <EmptyKeys />
              : <ul aria-label="Webhook 密钥列表" className="divide-y">
                {keys.map(key => <li key={key.id} className="flex min-w-0 items-center gap-3 py-2">
                  <IconTile variant="outline" size="xs" aria-hidden><KeyRound /></IconTile>
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="truncate text-sm font-medium">{key.name}</span>
                    <span className="text-xs text-muted-foreground tabular-nums">
                      签发于 {formatRoutingTime(key.createdAt)} · 最近使用 {formatRoutingTime(key.lastUsedAt)}
                    </span>
                  </div>
                  <Button type="button" variant="ghost" size="sm" disabled={pending !== null} aria-label={`撤销密钥：${key.name}`}
                    onClick={() => setRevoking(key)}>
                    {pending === 'revoke' && revoking?.id === key.id ? <Spinner data-icon="inline-start" /> : <Trash2 data-icon="inline-start" aria-hidden />}撤销
                  </Button>
                </li>)}
              </ul>}
          </section>
        </div>
      </FramePanel>
    </Frame>
    <Dialog open={issued !== null} onOpenChange={open => { if (!open) { setIssued(null); setCopied(null) } }}>
      <DialogContent returnFocusTo={() => trigger.current} className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>密钥已签发</DialogTitle>
          <DialogDescription>请立刻复制保存。关闭后无法再看到明文，只能撤销后重新签发。</DialogDescription>
        </DialogHeader>
        <div className="flex min-w-0 flex-col gap-2">
          <Input readOnly value={issued?.token ?? ''} aria-label="Webhook 密钥" className="font-mono" autoComplete="off" spellCheck={false}
            onFocus={event => event.currentTarget.select()} />
          <Button type="button" variant="outline" onClick={() => { if (issued) void copy(issued.token, 'token') }}>
            {copied === 'token' ? <Check data-icon="inline-start" aria-hidden /> : <Copy data-icon="inline-start" aria-hidden />}
            {copied === 'token' ? '已复制' : '复制密钥'}
          </Button>
        </div>
        <DialogFooter>
          <Button type="button" onClick={() => { setIssued(null); setCopied(null) }}>我已保存</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <AlertDialog open={revoking !== null} onOpenChange={open => { if (!open && pending !== 'revoke') setRevoking(null) }}>
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogMedia className="bg-destructive/10 text-destructive"><Trash2 /></AlertDialogMedia>
          <AlertDialogTitle>撤销这把密钥？</AlertDialogTitle>
          <AlertDialogDescription>撤销后用它的系统会立刻被拒绝，已处理过的执行记录不受影响。</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel variant="ghost">取消</AlertDialogCancel>
          <AlertDialogAction variant="destructive" disabled={pending === 'revoke'} onClick={() => void revoke()}>
            {pending === 'revoke' && <Spinner data-icon="inline-start" />}撤销
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </>
}

/** 还没有密钥时的占位：比一行灰字更明确地告诉用户下一步做什么。 */
function EmptyKeys() {
  return <div className="flex items-center gap-3 py-2">
    <IconTile variant="soft" size="sm" className="text-muted-foreground" aria-hidden><KeyRound /></IconTile>
    <div className="flex min-w-0 flex-col gap-0.5">
      <p className="text-sm font-medium">还没有密钥</p>
      <p className="text-xs text-muted-foreground">签发一把密钥，外部系统就能把事件送到这里。</p>
    </div>
  </div>
}
