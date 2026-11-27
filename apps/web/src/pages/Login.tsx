import { useState } from 'react'
import { Loader2, Lock, User } from 'lucide-react'
import { api, type AuthUserView } from '@/lib/api'
import { Brand } from '@/components/layout'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Alert, AlertDescription } from '@/components/ui/alert'

/** 账号密码登录：服务端校验后下发 HttpOnly 会话 Cookie，前端不保存任何凭证 */
export function Login({ onDone }: { onDone: (u: AuthUserView) => void }) {
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const can = !!username.trim() && !!password && !busy
  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!can) return
    setBusy(true); setErr('')
    try {
      const r = await api<{ user: AuthUserView }>('POST', '/api/auth/login', { username: username.trim(), password })
      onDone(r.user)
    } catch (e: any) {
      setErr(e?.message || '登录失败，请稍后再试')
    } finally { setBusy(false) }
  }
  return (
    <div className="mx-auto flex min-h-[70vh] max-w-md flex-col justify-center px-6">
      <Brand className="mb-8 justify-center" />
      <form onSubmit={submit} className="space-y-4 rounded-xl border bg-card p-6">
        <h1 className="text-xl font-bold">登录管理后台</h1>
        <p className="text-sm text-muted-foreground">请输入账号和密码。登录状态保存在安全的 Cookie 里，7 天内有效。</p>
        <div className="space-y-2">
          <Label htmlFor="username"><User className="mr-1 inline size-4" />账号</Label>
          <Input id="username" name="username" autoComplete="username" autoFocus value={username} onChange={e => setUsername(e.target.value)} />
        </div>
        <div className="space-y-2">
          <Label htmlFor="password"><Lock className="mr-1 inline size-4" />密码</Label>
          <Input id="password" name="password" type="password" autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)} />
        </div>
        {err && <Alert><AlertDescription>{err}</AlertDescription></Alert>}
        <Button type="submit" disabled={!can}>{busy && <Loader2 className="animate-spin" />}{busy ? '登录中…' : '登录'}</Button>
      </form>
    </div>
  )
}
