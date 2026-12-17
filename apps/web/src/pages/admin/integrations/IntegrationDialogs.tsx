import { useEffect, useRef, useState, type ComponentProps } from 'react'
import { Check, CircleAlert, Copy, Send, Trash2 } from 'lucide-react'
import { AlertDialogContent, DialogContent } from '@/components/dialog-content'
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Spinner } from '@/components/spinner'
import { Button } from '@/components/ui/button'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogMedia, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { copyText } from '@/lib/clipboard'
import type { XiaolubanIssuedKey, XiaolubanMcpKey } from './integrationsApi'

export type ConnectionConfirmation = 'replace' | 'disconnect' | null

type CloseAutoFocus = ComponentProps<typeof DialogContent>['onCloseAutoFocus']

export function ConnectionConfirmDialog({ action, busy, error, returnFocusTo, onOpenChange, onConfirm }: {
  action: ConnectionConfirmation
  busy: boolean
  error: string
  /** 断开后「断开」按钮随之消失、接不住焦点：改交给这个函数返回的元素。 */
  returnFocusTo?: () => HTMLElement | null
  onOpenChange: (open: boolean) => void
  onConfirm: () => Promise<void>
}) {
  const replacing = action === 'replace'
  return <AlertDialog open={action !== null} onOpenChange={onOpenChange}>
    {action && <AlertDialogContent
      size="sm"
      returnFocusTo={returnFocusTo}
      aria-busy={busy}
      onEscapeKeyDown={event => { if (busy) event.preventDefault() }}
    >
      <AlertDialogHeader>
        <AlertDialogMedia className="bg-destructive/10 text-destructive"><CircleAlert aria-hidden /></AlertDialogMedia>
        <AlertDialogTitle>{replacing ? '更换小鲁班 Token？' : '断开小鲁班？'}</AlertDialogTitle>
        <AlertDialogDescription>{replacing
          ? '只会替换本平台加密保存的 Token，并使旧 MCP 密钥立即失效；不会撤销小鲁班官方 Token。请确认新 Token 来自 WeLink 中 p_xiaoluban 的「获取发送token」回复。'
          : '只会删除本平台加密保存的 Token，并使相关 MCP 密钥立即失效；不会撤销小鲁班官方 Token。重新保存 Token 后才能测试发送。'}</AlertDialogDescription>
      </AlertDialogHeader>
      {error && <Alert variant="destructive"><AlertTitle>{replacing ? '更换 Token 失败' : '断开失败'}</AlertTitle><AlertDescription>{error}</AlertDescription></Alert>}
      <AlertDialogFooter>
        <AlertDialogCancel variant="ghost" disabled={busy}>取消</AlertDialogCancel>
        <AlertDialogAction variant="destructive" disabled={busy} onClick={event => {
          event.preventDefault()
          void onConfirm()
        }}>
          {busy ? <Spinner data-icon="inline-start" /> : <CircleAlert data-icon="inline-start" aria-hidden />}
          {busy ? '正在处理…' : replacing ? '确认更换' : '确认断开'}
        </AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>}
  </AlertDialog>
}

export function TestConfirmDialog({ open, busy, recipient, recipientError, message, onRecipientChange, onCloseAutoFocus, onOpenChange, onConfirm }: {
  open: boolean
  busy: boolean
  recipient: string
  recipientError: string
  message: string
  onRecipientChange: (value: string) => void
  /** 调用方要自己决定关闭后的焦点去向时用；不阻止默认行为时仍交还给触发按钮。 */
  onCloseAutoFocus?: CloseAutoFocus
  onOpenChange: (open: boolean) => void
  onConfirm: () => Promise<void>
}) {
  const complete = Boolean(recipient.trim() && message.trim()) && !recipientError
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent
      className="sm:max-w-md"
      showCloseButton={!busy}
      onCloseAutoFocus={onCloseAutoFocus}
      aria-busy={busy}
      onEscapeKeyDown={event => { if (busy) event.preventDefault() }}
    >
      <DialogHeader>
        <DialogTitle>确认测试发送</DialogTitle>
        <DialogDescription>核对收件人与正文后确认；只提交一次，已受理不代表已送达。</DialogDescription>
      </DialogHeader>
      <FieldGroup className="gap-4">
        <Field data-invalid={Boolean(recipientError)}>
          <FieldLabel htmlFor="xiaoluban-test-recipient">收件人（工号）</FieldLabel>
          <Input id="xiaoluban-test-recipient" value={recipient} disabled={busy}
            autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder="本人工号"
            aria-invalid={Boolean(recipientError)} aria-describedby={recipientError ? 'xiaoluban-test-recipient-error' : 'xiaoluban-test-recipient-help'}
            onChange={event => onRecipientChange(event.target.value)} onFocus={event => event.currentTarget.select()} />
          {recipientError
            ? <FieldError id="xiaoluban-test-recipient-error">{recipientError}</FieldError>
            : <FieldDescription id="xiaoluban-test-recipient-help">默认本人工号，可改为其他工号。</FieldDescription>}
        </Field>
        <Field>
          <FieldLabel htmlFor="xiaoluban-test-message">正文（固定）</FieldLabel>
          <Textarea id="xiaoluban-test-message" readOnly value={message} className="min-h-24" onFocus={event => event.currentTarget.select()} />
          {!message.trim() && <FieldDescription>正文为空，请刷新配置后再试。</FieldDescription>}
        </Field>
      </FieldGroup>
      <DialogFooter>
        <Button type="button" variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>取消</Button>
        <Button type="button" disabled={busy || !complete} onClick={() => void onConfirm()}>
          {busy ? <Spinner data-icon="inline-start" /> : <Send data-icon="inline-start" aria-hidden />}
          {busy ? '正在发送…' : '确认发送'}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}

export function OneTimeMcpKeyDialog({ credential, onClose }: {
  credential: XiaolubanIssuedKey
  onClose: () => void
}) {
  const [copyState, setCopyState] = useState<'copied' | 'failed' | null>(null)
  const tokenRef = useRef<HTMLInputElement>(null)
  const active = useRef(true)

  useEffect(() => {
    active.current = true
    return () => { active.current = false }
  }, [])

  const manualCopy = () => {
    tokenRef.current?.focus()
    tokenRef.current?.select()
    if (active.current) setCopyState('failed')
  }

  const copy = async () => {
    let copied = false
    try { copied = await copyText(credential.token) } catch { copied = false }
    if (!active.current) return
    if (copied) setCopyState('copied')
    else manualCopy()
  }

  return <Dialog open onOpenChange={open => { if (!open) onClose() }}>
    <DialogContent className="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>MCP 密钥签发成功</DialogTitle>
        <DialogDescription>密钥明文仅在此弹窗显示一次。请立即复制并妥善保管；关闭或离开本页后无法再次查看。</DialogDescription>
      </DialogHeader>
      <FieldGroup className="gap-4">
        <Field>
          <FieldLabel htmlFor="mcp-one-time-name">密钥名称</FieldLabel>
          <Input id="mcp-one-time-name" readOnly value={credential.key.name} />
        </Field>
        <Field>
          <FieldLabel htmlFor="mcp-one-time-token">密钥明文</FieldLabel>
          <div className="flex min-w-0 flex-col gap-2 sm:flex-row">
            <Input ref={tokenRef} id="mcp-one-time-token" type="text" readOnly value={credential.token}
              onFocus={event => event.currentTarget.select()} className="min-w-0 flex-1 font-mono"
              autoComplete="off" spellCheck={false} aria-describedby="mcp-one-time-copy-status" />
            <Button type="button" variant="outline" className="shrink-0" onClick={() => void copy()}>
              {copyState === 'copied' ? <Check data-icon="inline-start" aria-hidden /> : <Copy data-icon="inline-start" aria-hidden />}
              {copyState === 'copied' ? '已复制' : copyState === 'failed' ? '再次复制' : '复制密钥'}
            </Button>
          </div>
          <FieldDescription id="mcp-one-time-copy-status" role="status" aria-live="polite">
            {copyState === 'copied'
              ? '密钥已复制。'
              : copyState === 'failed'
                ? '自动复制不可用，已选中密钥，请使用设备复制功能手动复制。'
                : '如自动复制不可用，可聚焦字段，全选后手动复制。'}
          </FieldDescription>
        </Field>
      </FieldGroup>
      <DialogFooter><Button type="button" onClick={onClose}>关闭并清除</Button></DialogFooter>
    </DialogContent>
  </Dialog>
}

export function RevokeMcpKeyDialog({ target, busy, error, returnFocusTo, onOpenChange, onConfirm }: {
  target: XiaolubanMcpKey | null
  busy: boolean
  error: string
  /** 撤销成功后那一行随之消失、接不住焦点：改交给这个函数返回的元素。 */
  returnFocusTo?: () => HTMLElement | null
  onOpenChange: (open: boolean) => void
  onConfirm: () => Promise<void>
}) {
  return <AlertDialog open={target !== null} onOpenChange={onOpenChange}>
    {target && <AlertDialogContent
      size="sm"
      returnFocusTo={returnFocusTo}
      aria-busy={busy}
      onEscapeKeyDown={event => { if (busy) event.preventDefault() }}
    >
      <AlertDialogHeader>
        <AlertDialogMedia className="bg-destructive/10 text-destructive"><Trash2 aria-hidden /></AlertDialogMedia>
        <AlertDialogTitle>撤销“{target.name}”？</AlertDialogTitle>
        <AlertDialogDescription>撤销后，该密钥立即失效且无法恢复。使用它的客户端需要换用新密钥。</AlertDialogDescription>
      </AlertDialogHeader>
      {error && <Alert variant="destructive"><AlertTitle>撤销密钥失败</AlertTitle><AlertDescription>{error}</AlertDescription></Alert>}
      <AlertDialogFooter>
        <AlertDialogCancel variant="ghost" disabled={busy}>取消</AlertDialogCancel>
        <AlertDialogAction variant="destructive" disabled={busy} onClick={event => {
          event.preventDefault()
          void onConfirm()
        }}>
          {busy ? <Spinner data-icon="inline-start" /> : <Trash2 data-icon="inline-start" aria-hidden />}
          {busy ? '正在撤销…' : '确认撤销'}
        </AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>}
  </AlertDialog>
}
