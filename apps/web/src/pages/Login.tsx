import { useState } from 'react'
import { Eye, EyeOff, LockKeyhole, UserRound } from 'lucide-react'
import { api, type AuthUserView } from '@/lib/api'
import { island } from '@/lib/island'
import { LoginLandscape } from './LoginLandscape'
import { Brand } from '@/components/layout'
import { ThemeToggle } from '@/components/theme-toggle'
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Spinner } from '@/components/spinner'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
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
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="signin admin-page-enter">
      {!island && <>
        <div className="absolute right-4 top-4 z-10 sm:right-6 sm:top-6">
          <ThemeToggle />
        </div>
        <div className="signin-scene">
          <LoginLandscape />
        </div>
      </>}
      <section className="signin-panel">
        <Card className="w-full max-w-sm">
          <CardHeader>
            {!island && <Brand compact iconSize={34} />}
            <CardTitle>
              <h1>欢迎回来</h1>
            </CardTitle>
          </CardHeader>
          <CardContent>
            <form id="login-form" onSubmit={submit}>
              <FieldGroup>
                <Field>
                  <FieldLabel htmlFor="username">工号</FieldLabel>
                  <InputGroup>
                    <InputGroupAddon>
                      <UserRound />
                    </InputGroupAddon>
                    <InputGroupInput
                      id="username"
                      name="username"
                      autoComplete="username"
                      autoFocus
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                    />
                  </InputGroup>
                </Field>
                <Field>
                  <FieldLabel htmlFor="password">密码</FieldLabel>
                  <InputGroup>
                    <InputGroupAddon>
                      <LockKeyhole />
                    </InputGroupAddon>
                    <InputGroupInput
                      id="password"
                      name="password"
                      type={showPassword ? 'text' : 'password'}
                      autoComplete="current-password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                    />
                    <InputGroupAddon align="inline-end">
                      <InputGroupButton
                        type="button"
                        size="icon-xs"
                        onClick={() => setShowPassword((value) => !value)}
                        aria-label={showPassword ? '隐藏密码' : '显示密码'}
                      >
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
          </CardContent>
        </Card>
      </section>
    </main>
  )
}
