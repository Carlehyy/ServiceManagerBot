import { useState } from 'react'
import { api, type AuthUserView } from '@/lib/api'
import { Brand } from '@/components/layout'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Alert, AlertDescription } from '@/components/ui/alert'

export function Login({ onDone }: { onDone: (u: AuthUserView) => void }) {
  const [token, setToken] = useState('')
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true); setErr('')
    try {
      const r = await api<{ user: AuthUserView }>('POST', '/api/auth/login', { token })
      onDone(r.user)
    } catch (e: any) {
      setErr(e?.message || '登录失败')
    } finally { setBusy(false) }
  }
  return (
    <div className="mx-auto flex min-h-[70vh] max-w-md flex-col justify-center px-6">
      <Brand className="mb-8 justify-center" />
      <form onSubmit={submit} className="space-y-4 rounded-xl border bg-card p-6">
        <h1 className="text-xl font-bold">登录管理后台</h1>
        <p className="text-sm text-muted-foreground">使用 eabot_config/smbot_admin.token（或环境变量 SMBOT_ADMIN_TOKEN）。这是 TypeScript 新进程的令牌，与现网 3110/4082 的 admin_api.token 分开。</p>
        <div className="space-y-2">
          <Label htmlFor="token">管理令牌</Label>
          <Input id="token" type="password" value={token} onChange={e => setToken(e.target.value)} autoComplete="off" required />
        </div>
        {err && <Alert><AlertDescription>{err}</AlertDescription></Alert>}
        <Button type="submit" disabled={busy || !token}>{busy ? '登录中…' : '登录'}</Button>
      </form>
    </div>
  )
}
