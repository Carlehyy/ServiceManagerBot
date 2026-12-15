import { useState } from 'react'
import { Eye, EyeOff, LockKeyhole, MessageSquareText, ShieldCheck, UserRound, Zap } from 'lucide-react'
import { api, type AuthUserView } from '@/lib/api'
import { Brand } from '@/components/layout'
import { ThemeToggle } from '@/components/theme-toggle'
import { Button } from '@/components/ui/button'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field'
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from '@/components/ui/input-group'
import { Spinner } from '@/components/ui/spinner'

/** 账号密码登录：服务端校验后下发 HttpOnly 会话 Cookie，前端不保存任何凭证。 */
export function Login({ onDone }: { onDone: (u: AuthUserView) => void }) {
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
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

  const features = [
    { icon: ShieldCheck, label: '权限可控' },
    { icon: Zap, label: '响应高效' },
    { icon: MessageSquareText, label: '服务可追溯' },
  ]

  return <main className="relative grid min-h-screen bg-card lg:grid-cols-[55%_45%]">
    <div className="absolute right-4 top-4 z-10 sm:right-6 sm:top-6"><ThemeToggle /></div>
    <section className="relative hidden overflow-hidden bg-linear-to-br from-banner-from to-banner-to p-12 text-banner-foreground lg:flex lg:flex-col xl:p-16" aria-label="服务经理 Bot 产品介绍">
      <div className="pointer-events-none absolute -right-28 -bottom-40 size-[420px] rounded-full border border-banner-foreground/15" />
      <div className="pointer-events-none absolute -right-12 -bottom-24 size-[340px] rounded-full border border-banner-foreground/15" />
      <div className="pointer-events-none absolute right-20 bottom-4 size-[240px] rounded-full border border-banner-foreground/15" />
      <Brand inverse onBrand iconSize={40} subtitle="SERVICE MANAGER" className="relative z-10" />
      <div className="relative z-10 mt-24 max-w-[560px]">
        <h1 className="text-[42px] font-bold leading-[1.3] tracking-[-0.03em] text-banner-foreground xl:text-[46px]">让每一次服务，<br />都更聪明。</h1>
        <p className="mt-7 text-lg leading-8 text-banner-foreground/90">按角色分配助手，<br />在同一个工作台管理权限和查看会话记录。</p>
        <div className="mt-10 flex flex-wrap gap-3">
          {features.map(({ icon: Icon, label }) => <span key={label} className="inline-flex items-center gap-2 rounded-full border border-banner-foreground/10 bg-banner-chip px-4 py-2.5 text-sm font-medium text-banner-foreground">
            <Icon className="size-4" />{label}
          </span>)}
        </div>
      </div>
      <div className="relative z-10 mt-auto rounded-[20px] border border-banner-foreground/15 bg-banner-chip p-6">
        <p className="text-sm font-medium text-banner-foreground">一个工作台，连接完整服务流程</p>
        <div className="mt-5 grid grid-cols-3 gap-4 text-xs text-banner-foreground/90">
          <span>ACP 助手问答</span><span>分角色授权</span><span>会话记录追溯</span>
        </div>
      </div>
      <p className="relative z-10 mt-8 text-[11px] text-banner-foreground/70">© 2026 Service Manager · 企业数字员工</p>
    </section>

    <section className="flex items-center justify-center px-6 py-12 sm:px-12">
      <div className="w-full max-w-[400px]">
        <Brand className="mb-10 lg:hidden" />
        <div>
          <h2 className="text-[32px] font-bold leading-tight tracking-[-0.02em]">欢迎回来</h2>
          <p className="mt-3 text-sm text-muted-foreground">登录管理控制台，继续你的服务工作</p>
        </div>
        <form onSubmit={submit} className="mt-10">
          <FieldGroup className="gap-6">
            <Field className="gap-2.5">
              <FieldLabel htmlFor="username">管理员账号</FieldLabel>
              <InputGroup className="h-12">
                <InputGroupAddon><UserRound className="size-[18px]" /></InputGroupAddon>
                <InputGroupInput id="username" name="username" autoComplete="username" autoFocus className="h-full pl-0" placeholder="请输入管理员账号" value={username} onChange={e => setUsername(e.target.value)} />
              </InputGroup>
            </Field>
            <Field className="gap-2.5">
              <FieldLabel htmlFor="password">登录密码</FieldLabel>
              <InputGroup className="h-12">
                <InputGroupAddon><LockKeyhole className="size-[18px]" /></InputGroupAddon>
                <InputGroupInput id="password" name="password" type={showPassword ? 'text' : 'password'} autoComplete="current-password" className="h-full pl-0" placeholder="请输入登录密码" value={password} onChange={e => setPassword(e.target.value)} />
                <InputGroupAddon align="inline-end">
                  <InputGroupButton className="size-9" onClick={() => setShowPassword(value => !value)} aria-label={showPassword ? '隐藏密码' : '显示密码'}>
                    {showPassword ? <EyeOff className="size-[18px]" /> : <Eye className="size-[18px]" />}
                  </InputGroupButton>
                </InputGroupAddon>
              </InputGroup>
            </Field>
            {err && <Alert variant="destructive"><AlertDescription>{err}</AlertDescription></Alert>}
            <Button type="submit" className="h-12 w-full" disabled={!can}>{busy && <Spinner data-icon="inline-start" />}{busy ? '正在登录…' : '登录管理控制台'}</Button>
          </FieldGroup>
        </form>
        <div className="mt-8 flex gap-3 rounded-xl bg-secondary p-4">
          <ShieldCheck className="mt-0.5 size-[18px] shrink-0 text-muted-foreground" />
          <div><p className="text-xs font-medium text-muted-foreground">登录会话有效期 7 天</p><p className="mt-1 text-[11px] leading-4 text-muted-foreground/80">首次登录或密码过期时将要求修改密码</p></div>
        </div>
        <p className="mt-10 text-center text-[11px] text-muted-foreground">安全登录 · 数据加密传输</p>
      </div>
    </section>
  </main>
}
