import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Spinner } from '@/components/ui/spinner'
import type { CreatePlatformUserInput, PlatformRole } from './platformUsersApi'
import { DEFAULT_PLATFORM_ROLE, isPlatformRole, normalizePlatformUserInput, validatePlatformUser, type PlatformUserFormErrors } from './platformUsersValidation'

const EMPTY_INPUT: CreatePlatformUserInput = { username: '', name: '', email: '', role: DEFAULT_PLATFORM_ROLE }

export const PLATFORM_ROLE_LABELS: Record<PlatformRole, string> = { admin: '管理员', user: '普通成员' }

export function AddPlatformUserDialog({ open, busy, error, onOpenChange, onSubmit }: {
  open: boolean
  busy: boolean
  error: string
  onOpenChange: (open: boolean) => void
  onSubmit: (input: CreatePlatformUserInput) => Promise<void>
}) {
  const [input, setInput] = useState<CreatePlatformUserInput>(EMPTY_INPUT)
  const [errors, setErrors] = useState<PlatformUserFormErrors>({})
  const usernameRef = useRef<HTMLInputElement>(null)
  const nameRef = useRef<HTMLInputElement>(null)
  const emailRef = useRef<HTMLInputElement>(null)
  const roleRef = useRef<HTMLButtonElement>(null)
  const submitLock = useRef(false)
  const submitEpoch = useRef(0)

  useEffect(() => {
    if (open) return
    setInput(EMPTY_INPUT)
    setErrors({})
    submitEpoch.current += 1
    submitLock.current = false
  }, [open])

  const update = (field: keyof CreatePlatformUserInput, value: string) => {
    setInput(current => ({ ...current, [field]: value }))
    setErrors(current => ({ ...current, [field]: undefined }))
  }

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (busy || submitLock.current) return
    const nextErrors = validatePlatformUser(input)
    setErrors(nextErrors)
    const firstInvalid = (['username', 'name', 'email', 'role'] as const).find(field => nextErrors[field])
    if (firstInvalid) {
      ({ username: usernameRef, name: nameRef, email: emailRef, role: roleRef }[firstInvalid]).current?.focus()
      return
    }
    submitLock.current = true
    const epoch = submitEpoch.current
    try {
      await onSubmit(normalizePlatformUserInput(input))
    } finally {
      if (epoch === submitEpoch.current) submitLock.current = false
    }
  }

  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent className="sm:max-w-md" showCloseButton={!busy} aria-busy={busy}>
      <DialogHeader>
        <DialogTitle>添加用户</DialogTitle>
        <DialogDescription>创建平台登录账号。初始密码由服务端生成，成功后仅显示一次。</DialogDescription>
      </DialogHeader>
      <form onSubmit={event => void submit(event)} noValidate>
        <FieldGroup>
          <Field data-invalid={Boolean(errors.username)}>
            <FieldLabel htmlFor="platform-user-username">工号<span className="text-destructive" aria-hidden> *</span></FieldLabel>
            <Input ref={usernameRef} id="platform-user-username" name="username" required autoFocus autoComplete="off"
              autoCapitalize="none" spellCheck={false} placeholder="例如 wx100001" value={input.username}
              disabled={busy} aria-invalid={Boolean(errors.username)} aria-describedby={errors.username ? 'platform-user-username-error' : undefined}
              onChange={event => update('username', event.target.value)} />
            {errors.username
              ? <FieldError id="platform-user-username-error">{errors.username}</FieldError>
              : <FieldDescription className="text-xs">请输入有效的 WeLink 工号，最终由服务端校验。</FieldDescription>}
          </Field>
          <Field data-invalid={Boolean(errors.name)}>
            <FieldLabel htmlFor="platform-user-name">姓名<span className="text-destructive" aria-hidden> *</span></FieldLabel>
            <Input ref={nameRef} id="platform-user-name" name="name" required autoComplete="name" placeholder="请输入姓名"
              value={input.name} disabled={busy} aria-invalid={Boolean(errors.name)}
              aria-describedby={errors.name ? 'platform-user-name-error' : undefined}
              onChange={event => update('name', event.target.value)} />
            {errors.name && <FieldError id="platform-user-name-error">{errors.name}</FieldError>}
          </Field>
          <Field data-invalid={Boolean(errors.email)}>
            <FieldLabel htmlFor="platform-user-email">邮箱<span className="text-destructive" aria-hidden> *</span></FieldLabel>
            <Input ref={emailRef} id="platform-user-email" name="email" type="email" required autoComplete="email"
              inputMode="email" placeholder="name@example.com" value={input.email} disabled={busy}
              aria-invalid={Boolean(errors.email)} aria-describedby={errors.email ? 'platform-user-email-error' : undefined}
              onChange={event => update('email', event.target.value)} />
            {errors.email && <FieldError id="platform-user-email-error">{errors.email}</FieldError>}
          </Field>
          <Field data-invalid={Boolean(errors.role)}>
            <FieldLabel htmlFor="platform-user-role">角色</FieldLabel>
            <Select value={isPlatformRole(input.role) ? input.role : DEFAULT_PLATFORM_ROLE} disabled={busy}
              onValueChange={value => update('role', value)}>
              <SelectTrigger ref={roleRef} id="platform-user-role" name="role" className="w-full"
                aria-invalid={Boolean(errors.role)} aria-describedby={errors.role ? 'platform-user-role-error' : 'platform-user-role-description'}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent position="popper"><SelectGroup>
                <SelectItem value="user">{PLATFORM_ROLE_LABELS.user}</SelectItem>
                <SelectItem value="admin">{PLATFORM_ROLE_LABELS.admin}</SelectItem>
              </SelectGroup></SelectContent>
            </Select>
            {errors.role
              ? <FieldError id="platform-user-role-error">{errors.role}</FieldError>
              : <FieldDescription id="platform-user-role-description" className="text-xs">
                普通成员只管理自己的助手与主机；管理员在此维护平台账号，不开放管理员工作区的平台页面入口。
              </FieldDescription>}
          </Field>
          {error && <Alert variant="destructive"><AlertTitle>添加用户失败</AlertTitle><AlertDescription>{error}</AlertDescription></Alert>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>取消</Button>
            <Button type="submit" disabled={busy}>{busy && <Spinner data-icon="inline-start" />}{busy ? '正在创建…' : '创建用户'}</Button>
          </DialogFooter>
        </FieldGroup>
      </form>
    </DialogContent>
  </Dialog>
}
