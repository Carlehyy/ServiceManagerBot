import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { api, type AuthUserView } from '@/lib/api'
import { canSaveProfileName, profileNameProblem } from '@/lib/profile-name'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/spinner'

/** 保存请求超时：到点按失败处理并允许重试，弹窗不会无限期锁住。 */
const PROFILE_SAVE_TIMEOUT_MS = 15_000

/**
 * 用户信息弹窗：只编辑显示名，登录账号只读。
 * 由账户菜单打开（没有 DialogTrigger），关闭时把焦点交还给账户按钮，而不是落到 body。
 */
export function ProfileDialog({ open, user, trigger, onClose, onSaved }: {
  open: boolean
  user: AuthUserView
  trigger: HTMLButtonElement | null
  onClose: () => void
  onSaved: (user: AuthUserView) => void
}) {
  const [name, setName] = useState(() => user.displayName?.trim() || user.username)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const requestRef = useRef<AbortController | null>(null)
  const timedOutRef = useRef(false)
  const nameInputRef = useRef<HTMLInputElement | null>(null)
  const savedName = user.displayName?.trim() || user.username

  useEffect(() => {
    if (open) {
      setName(savedName)
      setError('')
    } else if (requestRef.current) {
      // 弹窗已关闭（含 401 让壳层卸载）：中止在途保存，结果不再写回。
      requestRef.current.abort()
      requestRef.current = null
      setBusy(false)
    }
  }, [open, savedName])

  useEffect(() => () => requestRef.current?.abort(), [])

  const problem = profileNameProblem(name)
  const canSave = canSaveProfileName(name, savedName, busy)

  const submit = async () => {
    if (!canSave || requestRef.current) return
    const controller = new AbortController()
    requestRef.current = controller
    timedOutRef.current = false
    const timeout = window.setTimeout(() => {
      timedOutRef.current = true
      controller.abort()
    }, PROFILE_SAVE_TIMEOUT_MS)
    setBusy(true)
    setError('')
    try {
      const result = await api<{ user: AuthUserView }>(
        'PUT',
        '/api/auth/profile',
        { displayName: name.trim() },
        { signal: controller.signal },
      )
      onSaved(result.user)
      toast.success('用户信息已保存')
      onClose()
    } catch (e) {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : '保存失败，请重试')
      else if (timedOutRef.current) setError('保存请求超时，请重试')
    } finally {
      window.clearTimeout(timeout)
      if (requestRef.current === controller) {
        requestRef.current = null
        setBusy(false)
      }
    }
  }

  const close = () => {
    // 保存进行中也允许关闭：中止请求，结果不再写回。
    requestRef.current?.abort()
    onClose()
  }

  // 弹窗由账户菜单打开：菜单关闭前，它的焦点陷阱会把挂载期的 autoFocus 拉回菜单项，焦点随后只会落到
  // 第一个可聚焦元素（只读的登录账号）。因此不用 autoFocus，改在菜单已关闭的 onOpenAutoFocus 里聚焦显示名。
  return <Dialog open={open} onOpenChange={value => { if (!value) close() }}>
    <DialogContent
      className="sm:max-w-md"
      onOpenAutoFocus={event => {
        event.preventDefault()
        nameInputRef.current?.focus()
      }}
      onCloseAutoFocus={event => {
        if (!trigger) return
        event.preventDefault()
        trigger.focus()
      }}
    >
      <DialogHeader>
        <DialogTitle>用户信息</DialogTitle>
        <DialogDescription>显示名用于账户菜单和头像，默认取管理员录入的姓名或登录账号；修改后登录账号保持不变。</DialogDescription>
      </DialogHeader>
      <form id="profile-form" onSubmit={event => { event.preventDefault(); void submit() }}>
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="profile-username">登录账号</FieldLabel>
            <Input id="profile-username" value={user.username} readOnly />
          </Field>
          <Field data-invalid={!!problem || undefined} data-disabled={busy || undefined}>
            <FieldLabel htmlFor="profile-name">显示名</FieldLabel>
            <Input ref={nameInputRef} id="profile-name" autoComplete="nickname" value={name} disabled={busy} aria-invalid={!!problem || undefined} aria-describedby={error || problem ? 'profile-name-help profile-error' : 'profile-name-help'} onChange={event => { setName(event.target.value); setError('') }} />
            <FieldDescription id="profile-name-help">最多 40 个字符，保存后跟随账号保留。</FieldDescription>
          </Field>
          {(error || problem) && <FieldError id="profile-error">{error || problem}</FieldError>}
        </FieldGroup>
      </form>
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={close}>{busy ? '取消保存并关闭' : '取消'}</Button>
        <Button type="submit" form="profile-form" disabled={!canSave}>{busy && <Spinner data-icon="inline-start" />}保存用户信息</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
