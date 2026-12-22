import { useState, useEffect, useRef } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { AlertDialogContent } from '@/components/dialog-content'
import { downloadKnowledgeDocument, knowledgeRequest, KNOWLEDGE_PATH, type KnowledgeDocument } from './memberApi'
import { saveKnowledgeDownload } from './memberFiles'
import { isAccessLostError, knowledgeErrorMessage, knowledgeErrorCode } from './memberFlow'
export type Batch = { action: '移动' | '删除' | '下载'; docs: KnowledgeDocument[] }
export function BatchActions({
  batch,
  libraryId,
  close,
  reload,
  lost,
}: {
  batch: Batch
  libraryId: string
  close: () => void
  reload: () => void
  lost: () => void
}) {
  const { action, docs } = batch
  const [folder, change] = useState('')
  const [errors, fail] = useState<string[]>([])
  const [completed, setDone] = useState<string[]>([])
  const [busy, start] = useState(false)
  const ref = useRef<AbortController | null>(null)
  useEffect(() => () => ref.current?.abort(), [])
  const deleting = action === '删除',
    zip = action === '下载'
  async function run() {
    if (ref.current) return
    const c = new AbortController()
    ref.current = c
    start(true)
    fail([])
    const files: Record<string, Uint8Array> = Object.create(null)
    let bytes = 0
    const done = [...completed]
    const failures: string[] = []
    try {
      for (const [i, d] of docs.entries()) {
        if (c.signal.aborted) return
        if (done.includes(d.id)) continue
        try {
          const path = KNOWLEDGE_PATH + '/libraries/' + libraryId + '/documents/' + d.id
          if (zip) {
            const r = await downloadKnowledgeDocument(libraryId, d.id, d.name, c.signal)
            bytes += r.blob.size
            if (bytes > 100 * 1024 * 1024) {
              fail(['压缩包超过 100 MB，请分批下载。'])
              return
            }
            files[i + 1 + '-' + r.filename.replace(/[\\/:*?"<>|]/g, '_')] = new Uint8Array(await r.blob.arrayBuffer())
          } else if (deleting) await knowledgeRequest(path, 'DELETE', undefined, c.signal)
          else await knowledgeRequest(path + '/folder', 'PUT', { folder, previous: d.folder ?? '' }, c.signal)
          if (c.signal.aborted) return
          done.push(d.id)
          if (!zip) setDone([...done])
        } catch (e) {
          if (c.signal.aborted) return
          if (isAccessLostError(e)) {
            lost()
            return
          }
          const code = knowledgeErrorCode(e)
          failures.push(
            d.name +
              ' · ' +
              (code === 'revision_conflict' ? '目录已变更，请关闭后重新选择' : knowledgeErrorMessage(e, '操作失败')),
          )
          if (code === 'rate_limited' || code === 'knowledge_unavailable') break
        }
      }
      if (zip && !failures.length) {
        const { zipSync } = await import('fflate')
        if (c.signal.aborted) return
        const data = zipSync(files, { level: 0 })
        saveKnowledgeDownload(new Blob([new Uint8Array(data)], { type: 'application/zip' }), '知识库文档.zip')
      }
      if (!zip) reload()
      if (failures.length) {
        fail(failures)
        return
      }
      toast.success(action + '完成，共 ' + done.length + ' 份文档')
      close()
    } catch {
      fail(['无法打包，请分批下载。'])
    } finally {
      ref.current = null
      start(false)
    }
  }
  return (
    <AlertDialog
      open
      onOpenChange={(o) => {
        if (!busy && !o) close()
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {action} {docs.length} 份文档
          </AlertDialogTitle>
          <AlertDialogDescription>
            {deleting
              ? '删除后所有成员将失去这些资料，且无法恢复。'
              : zip
                ? '文件将打包为 ZIP 下载，合计不超过 100 MB。'
                : '输入目标目录，用 / 分层，留空移回根目录。'}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <ul className="max-h-48 overflow-auto text-sm">
          {docs.map((d) => (
            <li key={d.id} className="wrap-anywhere">
              {[d.folder, d.name].filter(Boolean).join('/')}
              {completed.includes(d.id) && ' · 已完成'}
            </li>
          ))}
        </ul>
        {action === '移动' && (
          <Input
            aria-label="目标文件夹"
            placeholder="工作流程/交接"
            maxLength={240}
            disabled={busy || !!completed.length}
            value={folder}
            onChange={(e) => change(e.target.value)}
          />
        )}
        {!!errors.length && (
          <div role="alert" className="max-h-32 overflow-auto text-sm">
            {errors.map((message, i) => (
              <p key={i}>{message}</p>
            ))}
          </div>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>取消</AlertDialogCancel>
          <Button disabled={busy} variant={deleting ? 'destructive' : 'default'} onClick={() => void run()}>
            {busy ? '处理中…' : errors.length ? '重试未完成项' : '确认' + action}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
