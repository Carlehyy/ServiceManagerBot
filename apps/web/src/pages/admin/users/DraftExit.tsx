import { useState } from 'react'
import { FilePenLine, KeyRound } from 'lucide-react'
import { AlertDialogContent } from '@/components/dialog-content'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogMedia, AlertDialogTitle,
} from '@/components/ui/alert-dialog'

/** 只拦截用户主动退出。保存成功和明确完成密钥交接时直接关闭。 */
export function useDraftExit(close: () => void, dirty: boolean, oneTimeKey = false) {
  const [open, setOpen] = useState(false)
  const requestClose = () => {
    if (dirty || oneTimeKey) setOpen(true)
    else close()
  }
  const confirmation = open && <AlertDialog open onOpenChange={setOpen}>
    <AlertDialogContent size="sm">
      <AlertDialogHeader>
        <AlertDialogMedia>{oneTimeKey ? <KeyRound /> : <FilePenLine />}</AlertDialogMedia>
        <AlertDialogTitle>{oneTimeKey ? '已保存密钥？' : '放弃未保存的更改？'}</AlertDialogTitle>
        <AlertDialogDescription>{oneTimeKey
          ? '关闭后无法再次查看密钥。请先复制并妥善保存。'
          : '关闭后，本次填写的内容将丢失。'}</AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogCancel variant="ghost">{oneTimeKey ? '返回复制' : '继续编辑'}</AlertDialogCancel>
        <AlertDialogAction variant={oneTimeKey ? 'default' : 'destructive'} onClick={close}>
          {oneTimeKey ? '已保存，关闭' : '放弃更改'}
        </AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>
  return { requestClose, confirmation }
}
