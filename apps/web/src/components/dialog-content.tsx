import * as React from 'react'
import { DialogContent as InstalledDialogContent } from '@/components/ui/dialog'
import { AlertDialogContent as InstalledAlertDialogContent } from '@/components/ui/alert-dialog'
import { useReturnFocus } from '@/hooks/use-return-focus'

type ReturnFocusTo = {
  /** 深链直接打开时焦点落在页面上：关闭后交给这个函数返回的元素。 */
  returnFocusTo?: () => HTMLElement | null
}
type ContentProps = React.ComponentProps<typeof InstalledDialogContent> & ReturnFocusTo
type AlertDialogProps = React.ComponentProps<typeof InstalledAlertDialogContent> & ReturnFocusTo

/**
 * 受控对话框的内容部件：在安装版之上只补一件事——关闭后把焦点交还给打开它的元素。
 * 没有 DialogTrigger 的 Dialog / AlertDialog 一律从这里取内容部件（守卫会检查）；
 * 要自己决定焦点去向时直接用安装版并写出 onCloseAutoFocus。
 */
function DialogContent({ returnFocusTo, onOpenAutoFocus, onCloseAutoFocus, ...props }: ContentProps) {
  const returnFocus = useReturnFocus(returnFocusTo)
  return <InstalledDialogContent {...props}
    onOpenAutoFocus={event => { returnFocus.onOpenAutoFocus(); onOpenAutoFocus?.(event) }}
    onCloseAutoFocus={event => { onCloseAutoFocus?.(event); if (!event.defaultPrevented) returnFocus.onCloseAutoFocus(event) }} />
}

function AlertDialogContent({ returnFocusTo, onOpenAutoFocus, onCloseAutoFocus, ...props }: AlertDialogProps) {
  const returnFocus = useReturnFocus(returnFocusTo)
  return <InstalledAlertDialogContent {...props}
    onOpenAutoFocus={event => { returnFocus.onOpenAutoFocus(); onOpenAutoFocus?.(event) }}
    onCloseAutoFocus={event => { onCloseAutoFocus?.(event); if (!event.defaultPrevented) returnFocus.onCloseAutoFocus(event) }} />
}

export { DialogContent, AlertDialogContent }
