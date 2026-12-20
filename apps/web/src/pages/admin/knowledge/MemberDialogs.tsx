/**
 * 成员知识库的两个弹窗：
 * - SharedUploadDialog：上传到共享库前确认可见范围。
 * - RemoveDocumentDialog：删除资料的危险确认。
 */
import type { ComponentProps } from 'react'
import { Trash2, Upload } from 'lucide-react'
import { AlertDialogContent, DialogContent } from '@/components/dialog-content'
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Spinner } from '@/components/spinner'
import { Button } from '@/components/ui/button'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogMedia, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import type { KnowledgeDocument } from './memberApi'
import { formatBytes } from './memberFlow'

type CloseAutoFocus = ComponentProps<typeof DialogContent>['onCloseAutoFocus']

/** 上传到共享库前的确认：说明谁能看到这份资料，确认后才真正上传。 */
export function SharedUploadDialog({ open, libraryName, file, busy, error, returnFocusTo, onOpenChange, onConfirm }: {
  open: boolean
  libraryName: string
  /** 待确认的文件；由页面在关闭时清空。 */
  file: File | null
  busy: boolean
  error: string
  returnFocusTo?: () => HTMLElement | null
  onOpenChange: (open: boolean) => void
  onConfirm: () => void
}) {
  return <Dialog open={open} onOpenChange={next => { if (!next && busy) return; onOpenChange(next) }}>
    {open && file && <DialogContent
      className="sm:max-w-md"
      showCloseButton={!busy}
      aria-busy={busy}
      returnFocusTo={returnFocusTo}
      onEscapeKeyDown={event => { if (busy) event.preventDefault() }}
      onInteractOutside={event => { if (busy) event.preventDefault() }}
    >
      <DialogHeader>
        <DialogTitle>上传到共享知识库？</DialogTitle>
        <DialogDescription>
          「{libraryName}」是共享知识库：所有获授权的成员都能检索到其中的片段，并下载原文。请确认这份资料适合给他们看。
        </DialogDescription>
      </DialogHeader>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1.5 text-sm">
        <dt className="text-xs text-muted-foreground">文件</dt>
        <dd className="break-all">{file.name}</dd>
        <dt className="text-xs text-muted-foreground">大小</dt>
        <dd className="tabular-nums">{formatBytes(file.size)}</dd>
        <dt className="text-xs text-muted-foreground">可见范围</dt>
        <dd>这个共享知识库的全部获授权成员</dd>
      </dl>
      {error && <Alert variant="destructive">
        <AlertTitle>上传失败</AlertTitle>
        <AlertDescription>{error}</AlertDescription>
      </Alert>}
      <DialogFooter>
        <Button type="button" variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>取消</Button>
        <Button type="button" disabled={busy} onClick={onConfirm}>
          {busy ? <Spinner data-icon="inline-start" /> : <Upload data-icon="inline-start" aria-hidden />}
          {busy ? '正在上传…' : '确认上传'}
        </Button>
      </DialogFooter>
    </DialogContent>}
  </Dialog>
}

export function RemoveDocumentDialog({ target, shared, busy, error, returnFocusTo, onCloseAutoFocus, onOpenChange, onConfirm }: {
  target: KnowledgeDocument | null
  /** 共享库的删除会影响其他成员：说明里点名。 */
  shared: boolean
  busy: boolean
  error: string
  /** 触发删除的那一行已消失或被禁用时，焦点交给这个函数返回的元素。 */
  returnFocusTo?: () => HTMLElement | null
  onCloseAutoFocus?: CloseAutoFocus
  onOpenChange: (open: boolean) => void
  onConfirm: () => void
}) {
  return <AlertDialog open={target !== null} onOpenChange={next => { if (!next && busy) return; onOpenChange(next) }}>
    {target && <AlertDialogContent
      size="sm"
      aria-busy={busy}
      returnFocusTo={returnFocusTo}
      onCloseAutoFocus={onCloseAutoFocus}
      onEscapeKeyDown={event => { if (busy) event.preventDefault() }}
    >
      <AlertDialogHeader>
        <AlertDialogMedia className="bg-destructive/10 text-destructive"><Trash2 aria-hidden /></AlertDialogMedia>
        <AlertDialogTitle className="break-all">删除「{target.name}」？</AlertDialogTitle>
        <AlertDialogDescription>{shared
          ? '删除后无法恢复，这个共享知识库的成员都不能再检索或下载它。'
          : '删除后无法恢复，你将不能再检索或下载它。'}</AlertDialogDescription>
      </AlertDialogHeader>
      {error && <Alert variant="destructive">
        <AlertTitle>删除失败</AlertTitle>
        <AlertDescription>{error}</AlertDescription>
      </Alert>}
      <AlertDialogFooter>
        <AlertDialogCancel variant="ghost" disabled={busy}>取消</AlertDialogCancel>
        <AlertDialogAction variant="destructive" disabled={busy} onClick={event => {
          event.preventDefault()
          onConfirm()
        }}>
          {busy ? <Spinner data-icon="inline-start" /> : <Trash2 data-icon="inline-start" aria-hidden />}
          {busy ? '正在删除…' : '确认删除'}
        </AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>}
  </AlertDialog>
}
