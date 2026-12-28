import { useEffect, useRef, useState } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import { QrCode } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Field, FieldError, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { api } from '@/lib/api'
import { path } from './channelApi'

const labels = { waiting: '请用微信扫码', scanned: '已扫码，请在手机上确认', pin: '请输入手机上的验证码', expired: '授权已过期，请重新扫码', confirmed: '扫码成功，请在 5 分钟内保存' }
type Result = { status: keyof typeof labels; appId?: string }

export function WechatLogin({ bot, disabled, onLogin }: { bot?: string; disabled: boolean; onLogin: (id?: string) => void }) {
  const [qr, setQr] = useState<{ loginId: string; url: string }>()
  const [result, setResult] = useState<Result>()
  const [busy, setBusy] = useState(false)
  const [pin, setPin] = useState('')
  const [failed, setFailed] = useState(false)
  const controller = useRef<AbortController | null>(null)
  const timer = useRef<number | undefined>(undefined)
  function cancel() { controller.current?.abort(); window.clearTimeout(timer.current) }
  useEffect(() => cancel, [])

  async function poll(loginId: string, signal: AbortSignal, code?: string) {
    try {
      const response = await api<Result>('POST', path + '/wechat/poll', { loginId, pin: code }, { signal })
      if (signal.aborted) return
      setResult(response)
      if (response.status === 'confirmed') {
        onLogin(loginId)
        timer.current = window.setTimeout(() => {
          setResult({ status: 'expired' })
          onLogin(undefined)
        }, 5 * 60_000)
      }
      if (response.status === 'waiting' || response.status === 'scanned') {
        timer.current = window.setTimeout(() => void poll(loginId, signal), 1600)
      }
    } catch { if (!signal.aborted) setFailed(true) }
    finally { if (!signal.aborted) setBusy(false) }
  }

  async function begin() {
    cancel()
    const { signal } = controller.current = new AbortController()
    setBusy(true)
    setFailed(false)
    setQr(undefined)
    setResult(undefined)
    onLogin(undefined)
    try {
      const start = await api<{ loginId: string; url: string }>('POST', path + '/wechat/login', {}, { signal })
      if (signal.aborted) return
      setQr(start)
      setResult({ status: 'waiting' })
      void poll(start.loginId, signal)
    } catch { if (!signal.aborted) setFailed(true) }
    finally { if (!signal.aborted) setBusy(false) }
  }

  return <Field>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="break-all">{result?.appId ?? bot ?? '个人微信'}</span>
      <Button id="channel-wechat-login" type="button" variant="outline" disabled={disabled || busy} onClick={() => void begin()}>
        {busy ? <Spinner data-icon="inline-start" /> : <QrCode data-icon="inline-start" aria-hidden />}
        {bot || qr ? '重新扫码' : '获取二维码'}
      </Button>
    </div>
    {failed ? <FieldError>微信连接失败，请重新获取二维码</FieldError> : result && qr && <>
      {['waiting', 'scanned'].includes(result.status) && <QRCodeSVG className="self-center" value={qr.url} size={184} marginSize={4} title="微信登录二维码" />}
      <p role="status">{labels[result.status]}</p>
      {result.status === 'pin' && <>
        <FieldLabel htmlFor="wx-pin">微信验证码</FieldLabel>
        <Input id="wx-pin" inputMode="numeric" autoComplete="one-time-code" maxLength={10} value={pin} onChange={e => setPin(e.target.value)} />
        <Button type="button" disabled={busy || !/^\d{4,10}$/.test(pin)} onClick={() => {
          setBusy(true)
          void poll(qr.loginId, controller.current!.signal, pin)
          setPin('')
        }}>确认</Button>
      </>}
    </>}
  </Field>
}
