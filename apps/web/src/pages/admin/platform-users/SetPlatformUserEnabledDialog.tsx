import { useEffect, useRef } from 'react'
import { CircleAlert, Play } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Spinner } from '@/components/spinner'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogMedia, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { AlertDialogContent } from '@/components/dialog-content'
import { accountLabel, type PlatformAccount } from './platformUsersApi'

/** 停用 / 启用的二次确认文案；参数是要写入的目标状态，只描述后果，不含任何凭据信息。 */
export function enableConfirmation(target: boolean): { title: string; confirm: string; working: string; description: string } {
  return target
    ? {
      title: '启用',
      confirm: '确认启用',
      working: '正在启用…',
      description: '启用后该账号可以用原密码重新登录；停用前的登录状态不会恢复。',
    }
    : {
      title: '停用',
      confirm: '确认停用',
      working: '正在停用…',
      description: '停用后该账号立即退出登录且无法再登录，名下的助手与主机保留不动，可以随时重新启用。',
    }
}

/** 确认按钮的强调跟着本次操作的后果走：停用会让账号立刻下线，用红色；启用是常规确认，用主色。参数是账号当前是否已启用。 */
export function confirmAccent(enabled: boolean): 'destructive' | 'default' {
  return enabled ? 'destructive' : 'default'
}

export function SetPlatformUserEnabledDialog({ account, busy, error, onOpenChange, onConfirm }: {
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
  }, [account?.id, account?.enabled])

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

  // 弹窗按打开时的快照计算目标状态：当前已启用 → 本次是停用。
  const text = account ? enableConfirmation(!account.enabled) : null
  return <AlertDialog open={account !== null} onOpenChange={onOpenChange}>
    {account && text && <AlertDialogContent size="sm" aria-busy={busy}>
      <AlertDialogHeader>
        <AlertDialogMedia className={account.enabled ? 'bg-destructive/10 text-destructive' : undefined}>
          {account.enabled ? <CircleAlert aria-hidden /> : <Play aria-hidden />}
        </AlertDialogMedia>
        <AlertDialogTitle>{text.title} {accountLabel(account)}？</AlertDialogTitle>
        <AlertDialogDescription>{text.description}</AlertDialogDescription>
      </AlertDialogHeader>
      {error && <Alert variant="destructive"><AlertTitle>{text.title}失败</AlertTitle><AlertDescription>{error}</AlertDescription></Alert>}
      <AlertDialogFooter>
        <AlertDialogCancel variant="ghost" disabled={busy}>取消</AlertDialogCancel>
        <AlertDialogAction variant={confirmAccent(account.enabled)} disabled={busy} onClick={event => {
          event.preventDefault()
          void confirm()
        }}>
          {busy ? <Spinner data-icon="inline-start" /> : account.enabled
            ? <CircleAlert data-icon="inline-start" aria-hidden />
            : <Play data-icon="inline-start" aria-hidden />}
          {busy ? text.working : text.confirm}
        </AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>}
  </AlertDialog>
}
