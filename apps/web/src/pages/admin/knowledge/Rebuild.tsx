import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { AlertDialogContent } from '@/components/dialog-content'
import {
  AlertDialog, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { Alert, AlertDescription } from '@/components/reui/alert'
import { knowledgeRequest, type KnowledgeDocument } from './memberApi'
import { isAccessLostError, knowledgeErrorCode, knowledgeErrorMessage } from './memberFlow'

export type RebuildTarget = { doc: KnowledgeDocument; images: boolean }

export function Rebuild({ target: { doc, images }, path, close, reload, lost }: {
  target: RebuildTarget; path: string; close: () => void; reload: () => void; lost: () => void
}) {
  const [busy, sending] = useState(false)
  const [error, fail] = useState('')
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => request.current?.abort(), [])
  async function submit() {
    if (request.current || !doc.rebuildRevision) return
    const c = new AbortController()
    request.current = c
    sending(true)
    try {
      await knowledgeRequest(path + '/documents/' + doc.id + '/reparse', 'POST',
        { revision: doc.rebuildRevision, ...(images ? { images: true } : {}) }, c.signal)
      if (c.signal.aborted) return
      toast.info('已提交重建，可在文档列表查看进度')
      close()
      reload()
    } catch (e) {
      if (c.signal.aborted) return
      if (isAccessLostError(e)) return lost()
      const code = knowledgeErrorCode(e)
      fail(code === 'revision_conflict' ? '文档刚刚发生变化。请刷新状态后再操作。'
        : code === 'rate_limited' || code === 'busy' ? knowledgeErrorMessage(e, '请稍后重试')
        : '未能确认是否已提交。请先刷新状态，避免重复重建。')
      sending(false)
    }
  }
  return <AlertDialog open onOpenChange={v => { if (!v && !busy) close() }}>
    <AlertDialogContent size="sm">
      <AlertDialogHeader>
        <AlertDialogTitle>{images ? '生成图片描述并识别文字？' : '重建知识？'}</AlertDialogTitle>
        <AlertDialogDescription className="wrap-anywhere">
          {images ? '将使用工作区模型识别' : '将沿用原解析设置重新处理'}「{doc.name}」{doc.web ? '，并重新获取网页内容' : ''}。
          {doc.issue === 'empty' && !doc.web && !doc.manual && '上次未能提取正文，直接重建相同文件可能再次失败。'}
          重建会替换索引，期间可能无法检索。如果失败，需要重新处理才能恢复检索。
        </AlertDialogDescription>
      </AlertDialogHeader>
      {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
      <AlertDialogFooter>
        <AlertDialogCancel disabled={busy}>取消</AlertDialogCancel>
        {error ? <Button onClick={() => { close(); reload() }}>刷新状态</Button>
          : <Button disabled={busy} onClick={() => void submit()}>
            {busy && <Spinner data-icon="inline-start" />}{images ? '开始解析' : '确认重建'}
          </Button>}
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>
}
