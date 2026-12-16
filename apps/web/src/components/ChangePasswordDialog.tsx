import { useEffect, useState } from 'react'
import { LogOut } from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/spinner'

export const MIN_LEN = 8

/** 强制改密不接受任何关闭来源；普通改密保持原有取消行为。 */
export function allowsPasswordDialogDismiss(forced: boolean): boolean {
  return !forced
}

/** 服务端已改密但会话文件未能更新时返回 reloginRequired：当前会话随即失效，只能重新登录。 */
export function passwordChangeOutcome(result: unknown): 'changed' | 'relogin' {
  return (result as { reloginRequired?: unknown } | null | undefined)?.reloginRequired === true ? 'relogin' : 'changed'
}

/** 修改密码弹窗。forced（首次登录的初始密码）时只能完成改密或退出登录，Esc、遮罩与关闭请求均不解除门禁。 */
export function ChangePasswordDialog({ open, forced, trigger, onClose, onChanged, onLogout }: {
  open: boolean
  forced: boolean
  /** 从账户菜单打开时传入触发按钮，关闭后把焦点交还给它；强制改密时没有工作区，不传。 */
  trigger?: HTMLButtonElement | null
  onClose: () => void
  onChanged: () => void
  onLogout?: () => void
}) {
  const [cur, setCur] = useState(''); const [next, setNext] = useState(''); const [again, setAgain] = useState('')
  const [err, setErr] = useState(''); const [busy, setBusy] = useState(false)
  useEffect(() => { if (open) { setCur(''); setNext(''); setAgain(''); setErr('') } }, [open])
  const problem = next && next.length < MIN_LEN ? `新密码至少 ${MIN_LEN} 位` : again && next !== again ? '两次输入的新密码不一致' : ''
  const can = !!cur && next.length >= MIN_LEN && next === again && !busy
  const submit = async () => {
    setBusy(true); setErr('')
    try {
      const result = await api<{ reloginRequired?: boolean } | null>('POST', '/api/auth/change-password', { currentPassword: cur, newPassword: next })
      if (passwordChangeOutcome(result) === 'relogin') {
        toast.info('密码已修改，请使用新密码重新登录')
        if (onLogout) onLogout(); else onChanged()
      } else {
        toast.success('密码已修改，其它设备上的登录已退出'); onChanged()
      }
    } catch (e: any) { setErr(e.message) } finally { setBusy(false) }
  }
  const dismiss = () => { if (allowsPasswordDialogDismiss(forced)) onClose() }
  return <Dialog open={open} onOpenChange={nextOpen => { if (!nextOpen) dismiss() }}>
    <DialogContent
      className="sm:max-w-md"
      showCloseButton={!forced}
      onEscapeKeyDown={event => { if (forced) event.preventDefault() }}
      onPointerDownOutside={event => { if (forced) event.preventDefault() }}
      onCloseAutoFocus={event => {
        if (!trigger) return
        event.preventDefault()
        trigger.focus()
      }}
    >
      <DialogHeader>
        <DialogTitle>{forced ? '首次登录请修改密码' : '修改密码'}</DialogTitle>
        <DialogDescription>{forced
          ? `为了账号安全，必须先设置新密码。完成前不会加载工作区内容；新密码至少 ${MIN_LEN} 位，也可以退出登录。`
          : `修改后，其它设备上的登录会立即退出。新密码至少 ${MIN_LEN} 位。`}</DialogDescription>
      </DialogHeader>
      <form onSubmit={e => { e.preventDefault(); if (can) submit() }}>
        <FieldGroup className="gap-4">
          <Field><FieldLabel htmlFor="cp-cur">当前密码</FieldLabel>
            <Input id="cp-cur" type="password" autoComplete="current-password" autoFocus value={cur} onChange={e => setCur(e.target.value)} /></Field>
          <Field data-invalid={!!problem || undefined}><FieldLabel htmlFor="cp-new">新密码</FieldLabel>
            <Input id="cp-new" type="password" autoComplete="new-password" placeholder={`至少 ${MIN_LEN} 位`} aria-invalid={!!problem || undefined} aria-describedby={problem ? 'cp-error' : undefined} value={next} onChange={e => setNext(e.target.value)} /></Field>
          <Field data-invalid={!!problem || undefined}><FieldLabel htmlFor="cp-again">确认新密码</FieldLabel>
            <Input id="cp-again" type="password" autoComplete="new-password" aria-invalid={!!problem || undefined} aria-describedby={problem ? 'cp-error' : undefined} value={again} onChange={e => setAgain(e.target.value)} /></Field>
          {(err || problem) && <FieldError id="cp-error">{err || problem}</FieldError>}
          <Button type="submit" className="hidden" tabIndex={-1} aria-hidden />
        </FieldGroup>
      </form>
      <DialogFooter>
        {forced
          ? <Button type="button" variant="ghost" disabled={busy || !onLogout} onClick={onLogout}><LogOut data-icon="inline-start" />退出登录</Button>
          : <Button type="button" variant="ghost" onClick={onClose}>取消</Button>}
        <Button type="button" disabled={!can} onClick={submit}>{busy && <Spinner data-icon="inline-start" />}修改密码</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
