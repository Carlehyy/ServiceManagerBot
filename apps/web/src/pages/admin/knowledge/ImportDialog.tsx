import { useState, useEffect, useRef } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { knowledgeRequest, uploadKnowledgeDocument, type KnowledgeLibrary, KNOWLEDGE_PATH } from './memberApi'
import { knowledgeErrorCode, knowledgeErrorMessage, isAccessLostError, formatBytes } from './memberFlow'
import { uploadRows } from './detailFlow'

export type ImportSource = { files: File[]; directory: boolean } | 'web'
export function ImportDialog({
  source,
  folder,
  library,
  count,
  close,
  reload,
  lost,
}: {
  source: ImportSource
  folder: string
  library: KnowledgeLibrary
  count: number
  close: () => void
  reload: () => void
  lost: () => void
}) {
  const [items, set] = useState(() => uploadRows(source === 'web' ? [] : source.files, folder, count))
  const [url, change] = useState('')
  const [error, fail] = useState('')
  const [busy, start] = useState(false)
  const [current, step] = useState('')
  const work = useRef<AbortController | null>(null)
  useEffect(() => () => work.current?.abort(), [])
  const web = source === 'web'
  const pending = items.filter((i) => !i.done && !i.problem)
  const completed = items.filter((i) => i.done).length
  const shared = library.kind === 'shared' || !!library.sharedCount
  async function submit() {
    if (work.current) return
    const c = new AbortController()
    work.current = c
    start(true)
    fail('')
    try {
      if (web) {
        const result = await knowledgeRequest<{ unfiled?: boolean }>(
          KNOWLEDGE_PATH + '/libraries/' + library.id + '/web',
          'POST',
          { url: url.trim(), folder },
          c.signal,
        )
        if (c.signal.aborted) return
        if (result.unfiled) toast.warning('网页已导入，请在根目录中移动')
        else toast.info('网页已提交解析，进度见文档列表')
        reload()
        close()
        return
      }
      let success = 0
      for (const row of pending) {
        if (c.signal.aborted) return
        step(row.file.name)
        try {
          await uploadKnowledgeDocument(library.id, row.file, c.signal, row.folder)
          if (c.signal.aborted) return
          success++
          set((prev) => prev.map((x) => (x.file === row.file ? { ...x, done: true, error: '' } : x)))
        } catch (e) {
          if (isAccessLostError(e) || c.signal.aborted) throw e
          const message = knowledgeErrorMessage(e, '上传失败，请重试')
          set((prev) => prev.map((x) => (x.file === row.file ? { ...x, error: message } : x)))
          if (['document_limit', 'rate_limited', 'knowledge_unavailable'].includes(knowledgeErrorCode(e))) break
        }
      }
      if (success) reload()
      if (success + completed === items.length) {
        toast.info('已上传 ' + items.length + ' 份文档，解析进度见文档列表')
        close()
      }
    } catch (e) {
      if (c.signal.aborted) return
      if (isAccessLostError(e)) {
        lost()
        return
      }
      const code = knowledgeErrorCode(e)
      fail(
        code === 'invalid_request'
          ? '请填写公开网页的 HTTP 或 HTTPS 地址，不含登录信息或非默认端口。'
          : code === 'duplicate_file'
            ? '该网页已在知识库中。'
            : code === 'knowledge_unavailable'
              ? '无法导入，请核对网页是否可公开访问，稍后再试。'
              : knowledgeErrorMessage(e, '导入失败，请重试'),
      )
    } finally {
      work.current = null
      start(false)
      step('')
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!busy && !open) close()
      }}
    >
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{web ? '导入网页' : source.directory ? '上传文件夹' : '上传文档'}</DialogTitle>
          <DialogDescription className="wrap-anywhere">
            保存到 {library.name}
            {folder && ' / ' + folder}。{shared ? '所有获授权成员都能查看资料。' : '仅自己可见。'}
          </DialogDescription>
        </DialogHeader>
        {web ? (
          <>
            <Input
              autoFocus
              type="url"
              aria-label="网页地址"
              placeholder="https://example.com/article"
              value={url}
              maxLength={2048}
              disabled={busy}
              onChange={(e) => change(e.target.value)}
            />
            <p className="text-xs text-muted-foreground">仅导入公开页面，请勿提交带有访问凭据的链接。</p>
          </>
        ) : (
          <>
            <p className="text-sm" role="status">
              {completed} 已上传 · {pending.length} 待上传 · {items.length - pending.length - completed} 跳过
            </p>
            <ul className="max-h-72 overflow-y-auto divide-y">
              {items.map(({ file, folder, done, problem, error }, i) => (
                <li key={i} className="flex flex-col gap-1 py-2 text-sm">
                  <span className="wrap-anywhere">{[folder, file.name].filter(Boolean).join('/')}</span>
                  <span className="text-xs text-muted-foreground">
                    {formatBytes(file.size)} ·{' '}
                    {done ? '已上传' : problem || error || (current === file.name ? '正在上传…' : '等待上传')}
                  </span>
                </li>
              ))}
            </ul>
            <p className="text-xs text-muted-foreground">
              支持 PDF、DOCX、XLSX、PPTX、TXT 和 MD，单个文件不超过 10 MB。仅上传有效文件，保留原目录。
            </p>
          </>
        )}
        {error && <p role="alert">{error}</p>}
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={close}>
            {completed ? '完成' : '取消'}
          </Button>
          <Button disabled={busy || (web ? !url.trim() : !pending.length)} onClick={() => void submit()}>
            {busy ? '正在处理…' : web ? '确认导入' : items.some((i) => i.error) ? '继续上传' : '确认上传'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
