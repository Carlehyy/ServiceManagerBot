import * as React from 'react'
import { DialogContent as InstalledDialogContent } from '@/components/ui/dialog'
import { AlertDialogContent as InstalledAlertDialogContent } from '@/components/ui/alert-dialog'
import { ReturnFocusTarget, useReturnFocus } from '@/hooks/use-return-focus'
import { cn } from '@/lib/utils'

type ReturnFocusTo = {
  /**
   * 触发元素不可用时（深链直接打开，或触发它的那一行已经不在页面里）关闭后交给这个函数返回的元素。
   * 调用方传 `() => tile && document.getElementById(tile.id)` 这类按当前内容取元素的表达式。
   */
  returnFocusTo?: () => HTMLElement | null
}
type ContentProps = React.ComponentProps<typeof InstalledDialogContent> & ReturnFocusTo
type AlertDialogProps = React.ComponentProps<typeof InstalledAlertDialogContent> & ReturnFocusTo

/** 对话框不超出视口：内容比屏幕高时整体滚动。写成“标题固定、正文滚动”的对话框用 overflow-hidden 覆盖它。 */
const IN_VIEWPORT = 'max-h-[calc(100dvh-2rem)] overflow-auto'

/**
 * 受控对话框的内容部件：在安装版之上只补两件事——关闭后把焦点交还给打开它的元素，以及不超出视口。
 * 没有 DialogTrigger 的 Dialog / AlertDialog 一律从这里取内容部件（守卫会检查）；
 * 要自己决定焦点去向时直接用安装版并写出 onCloseAutoFocus。
 */
function DialogContent({ returnFocusTo, onOpenAutoFocus, onCloseAutoFocus, className, children, ...props }: ContentProps) {
  const returnFocus = useReturnFocus(returnFocusTo)
  return <InstalledDialogContent {...props} className={cn(IN_VIEWPORT, className)}
    onOpenAutoFocus={onOpenAutoFocus}
    onCloseAutoFocus={event => { onCloseAutoFocus?.(event); if (!event.defaultPrevented) returnFocus.onCloseAutoFocus(event) }}>
    <ReturnFocusTarget capture={returnFocus.capture} />
    {children}
  </InstalledDialogContent>
}

function AlertDialogContent({ returnFocusTo, onOpenAutoFocus, onCloseAutoFocus, className, children, ...props }: AlertDialogProps) {
  const returnFocus = useReturnFocus(returnFocusTo)
  return <InstalledAlertDialogContent {...props} className={cn(IN_VIEWPORT, className)}
    onOpenAutoFocus={onOpenAutoFocus}
    onCloseAutoFocus={event => { onCloseAutoFocus?.(event); if (!event.defaultPrevented) returnFocus.onCloseAutoFocus(event) }}>
    <ReturnFocusTarget capture={returnFocus.capture} />
    {children}
  </InstalledAlertDialogContent>
}

export { DialogContent, AlertDialogContent }
