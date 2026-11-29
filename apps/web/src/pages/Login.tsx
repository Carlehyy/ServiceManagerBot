import { useState } from 'react'
import { Loader2, LockKeyhole, UserRound } from 'lucide-react'
import { api, type AuthUserView } from '@/lib/api'
import { Brand } from '@/components/layout'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Alert, AlertDescription } from '@/components/ui/alert'

/** 账号密码登录：服务端校验后下发 HttpOnly 会话 Cookie，前端不保存任何凭证。 */
export function Login({ onDone }: { onDone: (u: AuthUserView) => void }) {
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const can = !!username.trim() && !!password && !busy
  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!can) return
    setBusy(true)
    setErr('')
    try {
      const r = await api<{ user: AuthUserView }>('POST', '/api/auth/login', { username: username.trim(), password })
      onDone(r.user)
    } catch (e: any) {
      setErr(e?.message || '登录失败，请稍后再试')
    } finally { setBusy(false) }
  }

  return <main className="flex min-h-screen items-center justify-center bg-background px-4 py-8">
    <div className="w-full max-w-[400px]">
      <Brand className="mb-6 justify-center" />
      <Card>
        <CardContent className="space-y-6">
          <div>
            <p className="mb-1 text-xs font-bold text-green-strong">管理控制台</p>
            <h1 className="text-2xl font-bold">管理员登录</h1>
          </div>
          <form onSubmit={submit} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="username">账号</Label>
              <div className="relative">
                <UserRound className="pointer-events-none absolute left-3.5 top-3 size-4 text-muted-foreground" />
                <Input id="username" name="username" autoComplete="username" autoFocus className="h-11 pl-10" placeholder="管理员账号" value={username} onChange={e => setUsername(e.target.value)} />
              </div>
            </div>
            <div className="space-y-2">
              <Label htmlFor="password">密码</Label>
              <div className="relative">
                <LockKeyhole className="pointer-events-none absolute left-3.5 top-3 size-4 text-muted-foreground" />
                <Input id="password" name="password" type="password" autoComplete="current-password" className="h-11 pl-10" placeholder="密码" value={password} onChange={e => setPassword(e.target.value)} />
              </div>
            </div>
            {err && <Alert variant="destructive"><AlertDescription>{err}</AlertDescription></Alert>}
            <Button type="submit" className="h-11 w-full" disabled={!can}>{busy && <Loader2 className="animate-spin" />}{busy ? '正在登录…' : '登录管理控制台'}</Button>
          </form>
        </CardContent>
      </Card>
      <p className="mt-4 text-center text-xs text-muted-foreground">登录会话有效期 7 天</p>
    </div>
  </main>
}
