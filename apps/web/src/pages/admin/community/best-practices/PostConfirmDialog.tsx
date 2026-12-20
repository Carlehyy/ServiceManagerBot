import { useEffect, useRef } from 'react'
import { CircleAlert, EyeOff, Trash2 } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Spinner } from '@/components/spinner'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogMedia, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { AlertDialogContent } from '@/components/dialog-content'

/** 不可逆或会影响读者的操作，先确认再做：下线、删除帖子。 */
export interface PostConfirmRequest {
  tone: 'default' | 'destructive'
  /** 下线用 EyeOff，删除用 Trash2。 */
  icon: 'offline' | 'delete'
  title: string
  description: string
  confirm: string
}

export const CONFIRM_OFFLINE = (title: string): PostConfirmRequest => ({
  tone: 'default',
  icon: 'offline',
  title: '下线这篇帖子？',
  description: `下线后其他同事就看不到「${title}」了，内容会保留在你的帖子里，随时可以重新发布。`,
  confirm: '下线',
})

export const CONFIRM_DELETE = (title: string): PostConfirmRequest => ({
  tone: 'destructive',
  icon: 'delete',
  title: '删除这篇帖子？',
  description: `删除后「${title}」无法恢复，帖子里只有它用到的图片和音视频也会在稍后清理。`,
  confirm: '删除',
})

/**
 * 帖子的确认弹窗。request 为 null 时不显示；进行中不可关闭，避免请求发出后状态不明。
 * 失败原因显示在弹窗里，用户可以重试或取消。
 */
export function PostConfirmDialog({ request, busy, error, onOpenChange, onConfirm, returnFocusTo }: {
  request: PostConfirmRequest | null
  busy: boolean
  error: string
  onOpenChange: (open: boolean) => void
  onConfirm: () => Promise<void>
  /** 触发元素可能已经不在页面里（比如那一行被删掉了）：关闭时把焦点交给它返回的元素。 */
  returnFocusTo?: () => HTMLElement | null
}) {
  // 进行中只发一次请求：连点确认按钮不重复提交。
  const lock = useRef(false)
  useEffect(() => { lock.current = false }, [request])
  const confirm = async () => {
    if (busy || lock.current) return
    lock.current = true
    try {
      await onConfirm()
    } finally {
      lock.current = false
    }
  }

  return <AlertDialog open={request !== null} onOpenChange={open => { if (!busy) onOpenChange(open) }}>
    {request && <AlertDialogContent size="sm" aria-busy={busy} returnFocusTo={returnFocusTo}>
      <AlertDialogHeader>
        <AlertDialogMedia className={request.tone === 'destructive' ? 'bg-destructive/10 text-destructive' : undefined}>
          {request.icon === 'delete' ? <Trash2 aria-hidden /> : <CircleAlert aria-hidden />}
        </AlertDialogMedia>
        <AlertDialogTitle>{request.title}</AlertDialogTitle>
        <AlertDialogDescription>{request.description}</AlertDialogDescription>
      </AlertDialogHeader>
      {error && <Alert variant="destructive">
        <AlertTitle>操作没有完成</AlertTitle>
        <AlertDescription>{error}</AlertDescription>
      </Alert>}
      <AlertDialogFooter>
        <AlertDialogCancel variant="ghost" disabled={busy}>取消</AlertDialogCancel>
        <AlertDialogAction variant={request.tone} disabled={busy} onClick={event => {
          event.preventDefault()
          void confirm()
        }}>
          {busy ? <Spinner data-icon="inline-start" /> : request.icon === 'delete'
            ? <Trash2 data-icon="inline-start" aria-hidden />
            : <EyeOff data-icon="inline-start" aria-hidden />}
          {request.confirm}
        </AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>}
  </AlertDialog>
}
