import { useEffect, useRef, useState } from 'react'
import { Check, Copy } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import type { PlatformAccount } from './platformUsersApi'

export interface OneTimeCredential {
  action: 'create' | 'reset'
  user: PlatformAccount
  initialPassword: string
}

type CopyField = 'username' | 'password'

export function OneTimePasswordDialog({ credential, onClose }: {
  credential: OneTimeCredential
  onClose: () => void
}) {
  const [copyState, setCopyState] = useState<{ field: CopyField; ok: boolean } | null>(null)
  const usernameRef = useRef<HTMLInputElement>(null)
  const passwordRef = useRef<HTMLInputElement>(null)
  const active = useRef(true)
  const passwordLabel = credential.action === 'create' ? '初始密码' : '新密码'

  useEffect(() => {
    active.current = true
    return () => { active.current = false }
  }, [])

  const manualCopy = (field: CopyField) => {
    const input = field === 'username' ? usernameRef.current : passwordRef.current
    input?.focus()
    input?.select()
    if (active.current) setCopyState({ field, ok: false })
  }

  const copy = async (field: CopyField) => {
    const value = field === 'username' ? credential.user.username : credential.initialPassword
    if (!navigator.clipboard?.writeText) {
      manualCopy(field)
      return
    }
    try {
      await navigator.clipboard.writeText(value)
      if (active.current) setCopyState({ field, ok: true })
    } catch {
      manualCopy(field)
    }
  }

  const copyLabel = (field: CopyField) => {
    const label = field === 'username' ? '工号' : passwordLabel
    if (copyState?.field !== field) return `复制${label}`
    return copyState.ok ? `${label}已复制` : `再次复制${label}`
  }

  const statusMessage = copyState
    ? copyState.ok
      ? `${copyState.field === 'username' ? '工号' : passwordLabel}已复制。`
      : `自动复制不可用，已选中${copyState.field === 'username' ? '工号' : passwordLabel}，请使用设备复制功能手动复制。`
    : '如自动复制不可用，可聚焦字段，全选后手动复制。'

  return <Dialog open onOpenChange={open => { if (!open) onClose() }}>
    <DialogContent className="sm:max-w-md">
      <DialogHeader>
        <DialogTitle>{credential.action === 'create' ? '用户创建成功' : '密码重置成功'}</DialogTitle>
        <DialogDescription>
          {passwordLabel}仅在此弹窗显示一次。请立即复制并私下交给本人；关闭或离开本页后将无法再次查看。
        </DialogDescription>
      </DialogHeader>
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="one-time-username">工号</FieldLabel>
          <div className="flex min-w-0 gap-2">
            <Input ref={usernameRef} id="one-time-username" readOnly value={credential.user.username}
              onFocus={event => event.currentTarget.select()} className="min-w-0 flex-1 font-mono"
              autoComplete="off" spellCheck={false} aria-describedby="one-time-copy-status" />
            <Button type="button" variant="outline" className="shrink-0" onClick={() => void copy('username')}>
              {copyState?.field === 'username' && copyState.ok ? <Check data-icon="inline-start" /> : <Copy data-icon="inline-start" />}
              {copyLabel('username')}
            </Button>
          </div>
        </Field>
        <Field>
          <FieldLabel htmlFor="one-time-password">{passwordLabel}</FieldLabel>
          <div className="flex min-w-0 flex-col gap-2 sm:flex-row">
            <Input ref={passwordRef} id="one-time-password" type="text" readOnly value={credential.initialPassword}
              onFocus={event => event.currentTarget.select()} className="min-w-0 flex-1 font-mono"
              autoComplete="off" spellCheck={false} aria-describedby="one-time-copy-status" />
            <Button type="button" variant="outline" className="shrink-0" onClick={() => void copy('password')}>
              {copyState?.field === 'password' && copyState.ok ? <Check data-icon="inline-start" /> : <Copy data-icon="inline-start" />}
              {copyLabel('password')}
            </Button>
          </div>
          <FieldDescription id="one-time-copy-status" role="status" aria-live="polite">
            {statusMessage}
          </FieldDescription>
        </Field>
      </FieldGroup>
      <DialogFooter>
        <Button type="button" onClick={onClose}>关闭并清除</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
