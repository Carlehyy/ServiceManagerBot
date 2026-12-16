import { useEffect, useRef } from 'react'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Spinner } from '@/components/ui/spinner'
import type { PlatformAccount } from './platformUsersApi'

export function accountLabel(account: PlatformAccount): string {
  return account.name?.trim() ? `${account.name}（${account.username}）` : account.username
}

export function ResetPlatformUserPasswordDialog({ account, busy, error, onOpenChange, onConfirm }: {
  account: PlatformAccount | null
  busy: boolean
  error: string
  onOpenChange: (open: boolean) => void
  onConfirm: (account: PlatformAccount) => Promise<void>
}) {
  const confirmLock = useRef(false)
  const confirmEpoch = useRef(0)

  useEffect(() => {
    confirmEpoch.current += 1
    confirmLock.current = false
  }, [account?.id])

  const confirm = async () => {
    if (!account || busy || confirmLock.current) return
    confirmLock.current = true
    const epoch = confirmEpoch.current
    try {
      await onConfirm(account)
    } finally {
      if (epoch === confirmEpoch.current) confirmLock.current = false
    }
  }

  return <AlertDialog open={account !== null} onOpenChange={onOpenChange}>
    {account && <AlertDialogContent aria-busy={busy}>
      <AlertDialogHeader>
        <AlertDialogTitle>重置 {accountLabel(account)} 的密码？</AlertDialogTitle>
        <AlertDialogDescription>
          重置后，原密码立即失效，该账号已有的登录会话也会失效。新密码由服务端生成，仅显示一次，请私下交给用户。
        </AlertDialogDescription>
      </AlertDialogHeader>
      {error && <Alert variant="destructive"><AlertTitle>重置密码失败</AlertTitle><AlertDescription>{error}</AlertDescription></Alert>}
      <AlertDialogFooter>
        <AlertDialogCancel disabled={busy}>取消</AlertDialogCancel>
        <AlertDialogAction variant="destructive-solid" disabled={busy} onClick={event => {
          event.preventDefault()
          void confirm()
        }}>
          {busy && <Spinner data-icon="inline-start" />}{busy ? '正在重置…' : '确认重置'}
        </AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>}
  </AlertDialog>
}
