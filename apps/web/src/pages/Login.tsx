import { useState } from 'react'
import { Loader2, LockKeyhole, MessagesSquare, ShieldCheck, UserRound } from 'lucide-react'
import { api, type AuthUserView } from '@/lib/api'
import { Brand, Spike } from '@/components/layout'
import { Button } from '@/components/ui/button'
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

  return <main className="grid min-h-screen bg-card lg:grid-cols-[1.05fr_1fr]">
    <section className="relative hidden overflow-hidden border-r bg-[#edf3f1] p-12 lg:flex lg:flex-col lg:justify-between xl:p-16">
      <Brand />
      <div className="relative z-10 max-w-lg">
        <div className="mb-7 flex size-12 items-center justify-center rounded-xl border border-primary/15 bg-white/70 shadow-sm"><Spike size={32} /></div>
        <p className="mb-3 text-xs font-semibold tracking-[0.16em] text-primary">团队服务，有序运转</p>
        <h1 className="text-4xl font-semibold leading-[1.25] tracking-[-0.04em] text-[#183b32]">服务流程清晰可见，<br />每次协作有据可循。</h1>
        <p className="mt-5 text-sm leading-7 text-[#58716a]">面向团队管理员的统一工作台，管理接入、知识、任务与模型配置。</p>
        <div className="mt-10 space-y-4 border-t border-primary/10 pt-7">
          <div className="flex items-center gap-3 text-sm text-[#405e56]"><MessagesSquare className="size-4 text-primary" />从 WeLink 接入到原路回复，业务链路一目了然</div>
          <div className="flex items-center gap-3 text-sm text-[#405e56]"><ShieldCheck className="size-4 text-primary" />角色、接入与命令权限分层管理，操作留痕</div>
        </div>
      </div>
      <p className="text-xs text-[#70867f]">服务经理Bot · 管理控制台</p>
      <div className="pointer-events-none absolute -right-24 -top-24 size-80 rounded-full border border-primary/10" aria-hidden />
      <div className="pointer-events-none absolute -right-10 -top-10 size-52 rounded-full border border-primary/10" aria-hidden />
    </section>

    <section className="flex items-center justify-center px-5 py-10 sm:px-10">
      <div className="w-full max-w-[400px]">
        <Brand className="mb-10 lg:hidden" />
        <div className="mb-7">
          <p className="mb-2 text-xs font-medium text-primary">管理员登录</p>
          <h2 className="text-[28px] font-semibold tracking-[-0.03em]">欢迎回来</h2>
          <p className="mt-2 text-sm leading-6 text-muted-foreground">登录后进入服务经理Bot 管理控制台</p>
        </div>
        <form onSubmit={submit} className="space-y-5">
          <div className="space-y-2">
            <Label htmlFor="username">账号</Label>
            <div className="relative">
              <UserRound className="pointer-events-none absolute left-3 top-2.5 size-4 text-muted-foreground" />
              <Input id="username" name="username" autoComplete="username" autoFocus className="h-10 pl-9" placeholder="请输入管理员账号" value={username} onChange={e => setUsername(e.target.value)} />
            </div>
          </div>
          <div className="space-y-2">
            <Label htmlFor="password">密码</Label>
            <div className="relative">
              <LockKeyhole className="pointer-events-none absolute left-3 top-2.5 size-4 text-muted-foreground" />
              <Input id="password" name="password" type="password" autoComplete="current-password" className="h-10 pl-9" placeholder="请输入密码" value={password} onChange={e => setPassword(e.target.value)} />
            </div>
          </div>
          {err && <Alert variant="destructive"><AlertDescription>{err}</AlertDescription></Alert>}
          <Button type="submit" className="h-10 w-full" disabled={!can}>{busy && <Loader2 className="animate-spin" />}{busy ? '正在登录…' : '登录管理控制台'}</Button>
        </form>
        <p className="mt-6 text-center text-xs leading-5 text-muted-foreground">登录状态保存在安全 Cookie 中，7 天内有效。<br />请勿在公共设备上保存密码。</p>
      </div>
    </section>
  </main>
}
