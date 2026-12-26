import { useEffect, useRef, useState } from 'react'
import { Upload } from 'lucide-react'
import { PROFILE_PRESETS, isProfilePreset, type ProfileAvatar } from '../../../smbot/src/admin/profile-avatar-contract'
import { readSquareImage } from '@/lib/square-image'
import { AccountAvatar, presetNames } from './account-avatar'
import { toast } from 'sonner'
import { api, type AuthUserView } from '@/lib/api'
import { profileNameProblem, profilePatch } from '@/lib/profile-name'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel, FieldTitle } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/spinner'

/** 保存请求超时：到点按失败处理并允许重试，弹窗不会无限期锁住。 */
const PROFILE_SAVE_TIMEOUT_MS = 15_000

/**
 * 用户信息弹窗：编辑头像与显示名，登录账号只读。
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
  const savedAvatar = user.avatar?.value ?? null
  const [avatar, setAvatar] = useState<ProfileAvatar>(savedAvatar)
  const [imageError, setImageError] = useState('')
  const [reading, setReading] = useState(false)
  const imageRequest = useRef(0)
  const fileInput = useRef<HTMLInputElement>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const requestRef = useRef<AbortController | null>(null)
  const timedOutRef = useRef(false)
  const nameInputRef = useRef<HTMLInputElement | null>(null)
  const savedName = user.displayName?.trim() || user.username

  useEffect(() => {
    imageRequest.current++
    setReading(false)
    if (open) {
      setAvatar(savedAvatar)
      setImageError('')
      setName(savedName)
      setError('')
    } else if (requestRef.current) {
      // 弹窗已关闭（含 401 让壳层卸载）：中止在途保存，结果不再写回。
      requestRef.current.abort()
      requestRef.current = null
      setBusy(false)
    }
  }, [open, savedName, savedAvatar])

  useEffect(() => () => requestRef.current?.abort(), [])

  const problem = name.trim() === savedName ? '' : profileNameProblem(name)
  const patch = profilePatch(user, name, avatar)
  const canSave = !!patch && !busy && !reading

  function selectAvatar(value: ProfileAvatar) {
    setAvatar(value)
    setImageError('')
    setError('')
  }

  async function upload(file: File) {
    const request = ++imageRequest.current
    setReading(true)
    setImageError('')
    try {
      const image = await readSquareImage(file, 'cover')
      if (request === imageRequest.current) selectAvatar(image)
    } catch (cause) {
      if (request === imageRequest.current) setImageError(cause instanceof Error ? cause.message : '图片处理失败，请重试')
    } finally {
      if (request === imageRequest.current) setReading(false)
    }
  }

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
        patch,
        { signal: controller.signal },
      )
      if (controller.signal.aborted) return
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
        <DialogDescription>头像和显示名会显示在账户菜单中，登录账号保持不变。{user.role === 'user' && '其他成员也能在社区和项目中看到你的头像。'}</DialogDescription>
      </DialogHeader>
      <form id="profile-form" onSubmit={event => { event.preventDefault(); void submit() }}>
        <FieldGroup>
          <Field aria-labelledby="profile-avatar-label">
            <FieldTitle id="profile-avatar-label">头像</FieldTitle>
            <div className="flex flex-wrap items-center gap-2">
              <AccountAvatar size="lg" name={name.trim() || user.username} value={avatar} />
              <Input ref={fileInput} type="file" className="hidden" aria-label="选择头像图片"
                accept="image/png,image/jpeg,image/webp" disabled={busy || reading}
                onChange={event => {
                  const file = event.target.files?.[0]
                  event.target.value = ''
                  if (file) void upload(file)
                }} />
              <Button type="button" variant="outline" disabled={busy || reading} onClick={() => fileInput.current?.click()}>
                {reading ? <Spinner data-icon="inline-start" aria-label="正在处理图片" /> : <Upload data-icon="inline-start" aria-hidden />}
                上传图片
              </Button>
              <Button type="button" variant="ghost" disabled={busy || reading || (!avatar && !imageError)} onClick={() => selectAvatar(null)}>恢复默认</Button>
              <span role="status" className="sr-only">{reading ? '正在处理图片' : isProfilePreset(avatar) ? presetNames[avatar] : avatar ? '自定义图片' : '显示名首字'}</span>
            </div>
            <div role="group" aria-label="卡通头像" className="flex flex-wrap gap-2">
              {PROFILE_PRESETS.map(key => <Button key={key} type="button" size="icon-lg"
                variant={avatar === key ? 'default' : 'ghost'} aria-label={presetNames[key]} title={presetNames[key]}
                aria-pressed={avatar === key} disabled={busy || reading} onClick={() => selectAvatar(key)}>
                <AccountAvatar name={presetNames[key]} value={key} />
              </Button>)}
            </div>
            <FieldDescription>支持 5 MB 以内的 PNG、JPG 或 WebP，图片会居中裁剪。</FieldDescription>
            {imageError && <FieldError>{imageError}</FieldError>}
          </Field>
          <Field>
            <FieldLabel htmlFor="profile-username">登录账号</FieldLabel>
            <Input id="profile-username" value={user.username} readOnly />
          </Field>
          <Field data-invalid={!!problem || undefined} data-disabled={busy || undefined}>
            <FieldLabel htmlFor="profile-name">显示名</FieldLabel>
            <Input ref={nameInputRef} id="profile-name" autoComplete="nickname" value={name} disabled={busy} aria-invalid={!!problem || undefined} aria-describedby={error || problem ? 'profile-name-help profile-error' : 'profile-name-help'} onChange={event => { setName(event.target.value); setError('') }} />
            <FieldDescription id="profile-name-help">最多 40 个字符。</FieldDescription>
          </Field>
          {(error || problem) && <FieldError id="profile-error">{error || problem}</FieldError>}
        </FieldGroup>
      </form>
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={close}>{busy ? '取消保存并关闭' : '取消'}</Button>
        <Button type="submit" form="profile-form" disabled={!canSave}>{busy && <Spinner data-icon="inline-start" />}保存</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
