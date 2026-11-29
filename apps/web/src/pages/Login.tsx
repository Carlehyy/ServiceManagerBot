import { useState } from 'react'
import { Loader2, LockKeyhole, UserRound } from 'lucide-react'
import { api, type AuthUserView } from '@/lib/api'
import { Brand } from '@/components/layout'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Alert, AlertDescription } from '@/components/ui/alert'

function LoginMark() {
  return <svg viewBox="0 0 560 300" className="w-full max-w-[560px]" role="img" aria-label="服务经理Bot 连接消息、角色与服务">
    <g fill="none" stroke="#8eb3a5" strokeWidth="1.5" strokeDasharray="4 7">
      <path d="M155 150 H235" /><path d="M325 150 H405" /><path d="M280 95 V58" /><path d="M280 205 V242" />
    </g>
    <rect x="28" y="112" width="128" height="76" rx="18" fill="#fff" fillOpacity=".75" stroke="#cbdcd5" />
    <text x="92" y="144" textAnchor="middle" fontSize="12" fill="#58716a">WeLink</text>
    <text x="92" y="169" textAnchor="middle" fontSize="14" fontWeight="600" fill="#183b32">私聊 · 群聊</text>
    <circle cx="280" cy="150" r="68" fill="#176b52" opacity=".08" />
    <circle cx="280" cy="150" r="48" fill="#176b52" />
    <g transform="translate(280 144)" stroke="#fff" strokeWidth="2" strokeLinecap="round"><path d="M0-17V17M-17 0H17M-12-12 12 12M12-12-12 12" /><circle r="4" fill="#fff" stroke="none" /></g>
    <circle cx="314" cy="114" r="5" fill="#e8a66f" />
    <text x="280" y="224" textAnchor="middle" fontSize="15" fontWeight="600" fill="#183b32">服务经理Bot</text>
    <rect x="404" y="112" width="128" height="76" rx="18" fill="#fff" fillOpacity=".75" stroke="#cbdcd5" />
    <text x="468" y="144" textAnchor="middle" fontSize="12" fill="#58716a">企业服务</text>
    <text x="468" y="169" textAnchor="middle" fontSize="14" fontWeight="600" fill="#183b32">任务 · 知识 · 模型</text>
    <rect x="215" y="18" width="130" height="42" rx="12" fill="#fff" fillOpacity=".65" />
    <text x="280" y="44" textAnchor="middle" fontSize="12" fill="#405e56">接入与角色</text>
    <rect x="210" y="240" width="140" height="42" rx="12" fill="#fff" fillOpacity=".65" />
    <text x="280" y="266" textAnchor="middle" fontSize="12" fill="#405e56">原路回复</text>
  </svg>
}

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

  return <main className="grid min-h-screen bg-card lg:grid-cols-[1.1fr_1fr]">
    <section className="relative hidden overflow-hidden border-r bg-[#edf3f1] px-12 py-10 lg:flex lg:flex-col xl:px-16">
      <Brand />
      <div className="flex flex-1 items-center justify-center"><LoginMark /></div>
      <div className="flex items-center gap-3 text-xs text-[#58716a]"><span className="size-2 rounded-full bg-primary" />企业数字员工 · 统一管理工作区</div>
      <div className="pointer-events-none absolute -right-24 -top-24 size-80 rounded-full border border-primary/10" aria-hidden />
      <div className="pointer-events-none absolute -right-10 -top-10 size-52 rounded-full border border-primary/10" aria-hidden />
    </section>

    <section className="flex items-center justify-center px-5 py-10 sm:px-10">
      <div className="w-full max-w-[400px]">
        <Brand className="mb-12 lg:hidden" />
        <div className="mb-7">
          <p className="mb-2 text-xs font-medium text-primary">服务经理Bot</p>
          <h1 className="text-[28px] font-semibold tracking-[-0.03em]">管理员登录</h1>
        </div>
        <form onSubmit={submit} className="space-y-5">
          <div className="space-y-2">
            <Label htmlFor="username">账号</Label>
            <div className="relative">
              <UserRound className="pointer-events-none absolute left-3 top-3 size-4 text-muted-foreground" />
              <Input id="username" name="username" autoComplete="username" autoFocus className="h-11 pl-9" placeholder="管理员账号" value={username} onChange={e => setUsername(e.target.value)} />
            </div>
          </div>
          <div className="space-y-2">
            <Label htmlFor="password">密码</Label>
            <div className="relative">
              <LockKeyhole className="pointer-events-none absolute left-3 top-3 size-4 text-muted-foreground" />
              <Input id="password" name="password" type="password" autoComplete="current-password" className="h-11 pl-9" placeholder="密码" value={password} onChange={e => setPassword(e.target.value)} />
            </div>
          </div>
          {err && <Alert variant="destructive"><AlertDescription>{err}</AlertDescription></Alert>}
          <Button type="submit" className="h-11 w-full" disabled={!can}>{busy && <Loader2 className="animate-spin" />}{busy ? '正在登录…' : '登录管理控制台'}</Button>
        </form>
        <p className="mt-6 text-center text-xs text-muted-foreground">登录会话有效期 7 天</p>
      </div>
    </section>
  </main>
}
