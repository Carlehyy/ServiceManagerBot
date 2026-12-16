import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'

export const MIN_LEN = 8

/** 修改密码弹窗。forced 时不可点遮罩关闭，但仍可选择稍后再改。 */
export function ChangePasswordDialog({ open, forced, trigger, onClose, onChanged }: { open: boolean; forced: boolean; trigger?: HTMLButtonElement | null; onClose: () => void; onChanged: () => void }) {
  const [cur, setCur] = useState(''); const [next, setNext] = useState(''); const [again, setAgain] = useState('')
  const [err, setErr] = useState(''); const [busy, setBusy] = useState(false)
  useEffect(() => { if (open) { setCur(''); setNext(''); setAgain(''); setErr('') } }, [open])
  const problem = next && next.length < MIN_LEN ? `新密码至少 ${MIN_LEN} 位` : again && next !== again ? '两次输入的新密码不一致' : ''
  const can = !!cur && next.length >= MIN_LEN && next === again && !busy
  const submit = async () => {
    setBusy(true); setErr('')
    try {
      await api('POST', '/api/auth/change-password', { currentPassword: cur, newPassword: next })
      toast.success('密码已修改，其它设备上的登录已退出'); onChanged()
    } catch (e: any) { setErr(e.message) } finally { setBusy(false) }
  }
  return <Dialog open={open} onOpenChange={o => { if (!o) onClose() }}>
    <DialogContent
      className="sm:max-w-md"
      showCloseButton={!forced}
      onCloseAutoFocus={event => {
        if (!trigger) return
        event.preventDefault()
        trigger.focus()
      }}
    >
      <DialogHeader>
        <DialogTitle>{forced ? '请修改密码' : '修改密码'}</DialogTitle>
        <DialogDescription>{forced ? '为了账号安全，建议现在设置一个新密码，也可以稍后再改。' : `修改后，其它设备上的登录会立即退出。新密码至少 ${MIN_LEN} 位。`}</DialogDescription>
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
        <Button variant="outline" onClick={onClose}>{forced ? '暂不修改' : '取消'}</Button>
        <Button disabled={!can} onClick={submit}>{busy && <Spinner data-icon="inline-start" />}修改密码</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
