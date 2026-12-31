import { useState } from 'react'
import { ArrowUpRight, Eye, EyeOff } from 'lucide-react'
import { api, ApiError, type AuthUserView } from '@/lib/api'
import { prefetchWorkspaceChunks } from '@/lib/route-chunks'
import { island } from '@/lib/island'
import { LoginShowcase } from './LoginShowcase'
import { LoginMesh } from './LoginMesh'
import { LoginHeading } from '@/components/login-heading'
import { ThemeToggle } from '@/components/theme-toggle'
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Spinner } from '@/components/spinner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'

/** 账号密码登录：服务端校验后下发 HttpOnly 会话 Cookie，前端不保存任何凭证。 */
export function Login({ onDone }: { onDone: (u: AuthUserView) => void }) {
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const can = !!username.trim() && !!password && !busy
  const prepareWorkspace = () => {
    if (!island) prefetchWorkspaceChunks(window.location.pathname)
  }
  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!can) return
    setBusy(true)
    setErr('')
    try {
      const r = await api<{ user: AuthUserView }>('POST', '/api/auth/login', { username: username.trim(), password })
      onDone(r.user)
    } catch (e) {
      setErr(e instanceof ApiError && (e.status === 401 || e.status === 429) ? e.message : '暂时无法登录，请稍后重试')
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="signin">
      {!island && <>
        <div className="absolute right-4 top-4 z-10 flex items-center gap-2 sm:right-6 sm:top-6">
          <Button asChild variant="secondary">
            <a href="/home">平台主页<ArrowUpRight data-icon="inline-end" aria-hidden /></a>
          </Button>
          <ThemeToggle modeOnly />
        </div>
        <LoginShowcase />
      </>}
      <section className="signin-panel" aria-label="登录">
        {!island && <LoginMesh />}
        <div className="flex w-full min-w-0 max-w-md flex-col gap-6 sm:px-4">
          {island ? <h1 className="text-xl font-semibold">欢迎回来</h1> : <LoginHeading />}
          <form id="login-form" onInput={prepareWorkspace} onSubmit={submit}>
            <FieldGroup className="gap-4">
              <Field>
                <FieldLabel htmlFor="username">账号</FieldLabel>
                <Input id="username" name="username" autoComplete="username" placeholder="请输入账号"
                  autoFocus value={username} onChange={e => setUsername(e.target.value)} />
              </Field>
              <Field>
                <FieldLabel htmlFor="password">密码</FieldLabel>
                <InputGroup>
                  <InputGroupInput
                    id="password"
                    name="password"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="current-password"
                    placeholder="请输入密码"
                    value={password}
                    onChange={e => setPassword(e.target.value)}
                  />
                  <InputGroupAddon align="inline-end">
                    <InputGroupButton type="button" size="icon-xs"
                      onClick={() => setShowPassword(value => !value)}
                      aria-label={showPassword ? '隐藏密码' : '显示密码'}>
                      {showPassword ? <EyeOff /> : <Eye />}
                    </InputGroupButton>
                  </InputGroupAddon>
                </InputGroup>
              </Field>
              {err && (
                <Alert variant="destructive">
                  <AlertTitle>登录失败</AlertTitle>
                  <AlertDescription>{err}</AlertDescription>
                </Alert>
              )}
              <Button type="submit" form="login-form" size="lg" className="w-full" disabled={!can}>
                {busy && <Spinner data-icon="inline-start" />}
                {busy ? '正在登录…' : '登录'}
              </Button>
            </FieldGroup>
          </form>
          {!island && <p className="text-center text-sm text-muted-foreground">忘记密码？请联系管理员重置</p>}
        </div>
      </section>
    </main>
  )
}
