import type { ReactNode, RefObject } from 'react'
import { DialogContent } from '@/components/dialog-content'
import { Dialog, DialogTitle } from '@/components/ui/dialog'
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'

/** 弹窗随工作区就绪，地图内容可独立加载。管理员预览直接使用当前草稿。 */
export default function MapDialog({ open, trigger, onClose, retry, children }: {
  open: boolean
  trigger?: RefObject<HTMLButtonElement | null>
  onClose: () => void
  retry?: () => void
  children?: ReactNode
}) {
  return <Dialog open={open} onOpenChange={next => { if (!next) onClose() }}>
    <DialogContent className="flex flex-col overflow-hidden sm:max-w-[min(1216px,calc(100%-2rem))]"
      returnFocusTo={() => trigger?.current ?? null}>
      {children ?? <>
        <DialogTitle>作战地图</DialogTitle>
        {retry ? <Alert variant="destructive"><AlertTitle>地图加载失败</AlertTitle>
          <AlertDescription>
            <p>如果重试仍然失败，请保存当前页面的内容后刷新。</p>
            <Button type="button" variant="outline" size="sm" onClick={retry}>重试</Button>
          </AlertDescription>
        </Alert> : <Skeleton className="h-48" />}
      </>}
    </DialogContent>
  </Dialog>
}
