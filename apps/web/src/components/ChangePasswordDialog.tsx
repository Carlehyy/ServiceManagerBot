import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Loader2 } from 'lucide-react'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'

export const MIN_LEN = 8

/** 修改密码弹窗。forced 时不可点遮罩关闭，但仍可选择稍后再改。 */
export function ChangePasswordDialog({ open, forced, onClose, onChanged }: { open: boolean; forced: boolean; onClose: () => void; onChanged: () => void }) {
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
    <DialogContent className="sm:max-w-md" showCloseButton={!forced}>
      <DialogHeader>
        <DialogTitle>{forced ? '请修改密码' : '修改密码'}</DialogTitle>
        <DialogDescription>{forced ? '为了账号安全，建议现在设置一个新密码，也可以稍后再改。' : `修改后，其它设备上的登录会立即退出。新密码至少 ${MIN_LEN} 位。`}</DialogDescription>
      </DialogHeader>
      <form className="space-y-4" onSubmit={e => { e.preventDefault(); if (can) submit() }}>
        <div className="space-y-2"><Label htmlFor="cp-cur">当前密码</Label>
          <Input id="cp-cur" type="password" autoComplete="current-password" autoFocus value={cur} onChange={e => setCur(e.target.value)} /></div>
        <div className="space-y-2"><Label htmlFor="cp-new">新密码</Label>
          <Input id="cp-new" type="password" autoComplete="new-password" placeholder={`至少 ${MIN_LEN} 位`} value={next} onChange={e => setNext(e.target.value)} /></div>
        <div className="space-y-2"><Label htmlFor="cp-again">确认新密码</Label>
          <Input id="cp-again" type="password" autoComplete="new-password" value={again} onChange={e => setAgain(e.target.value)} /></div>
        {(err || problem) && <div role="alert" className="text-sm text-hot">{err || problem}</div>}
        <button type="submit" className="hidden" />
      </form>
      <DialogFooter>
        <Button variant="outline" onClick={onClose}>{forced ? '暂不修改' : '取消'}</Button>
        <Button disabled={!can} onClick={submit}>{busy && <Loader2 className="animate-spin" />}修改密码</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
