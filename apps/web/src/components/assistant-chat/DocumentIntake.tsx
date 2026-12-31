import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { FileIntake } from '@/components/uistacks/file-intake'
import { loadRenderer } from '../file-preview/pdfRenderer'
import { workspaceRead } from '../file-preview/workspaceRead'
import { mediaUrl } from './AssistantFiles'
import { selectPages, type PageText } from './documentSelection'

export default function DocumentIntake({ item, previous, close, confirm, previewUrl }: {
  previewUrl?: string
  item: { id: string; name: string }; previous?: PageText[]
  close: () => void; confirm: (pages: PageText[]) => void
}) {
  const [pages, setPages] = useState<string[]>([])
  const [selected, select] = useState<number | null>(null)
  const [input, edit] = useState(previous?.map(p => p.page).join(',') ?? '')
  const [error, fail] = useState('')
  const [reading, progress] = useState(0)
  const [attempt, retry] = useState({ at: 0, key: 0 })
  useEffect(() => {
    const controller = new AbortController()
    const signal = controller.signal
    let destroy: (() => Promise<void>) | undefined
    async function read() {
      fail('')
      const [lib, response] = await Promise.all([loadRenderer(), workspaceRead(previewUrl ?? mediaUrl(item.id) + '&preview=1',signal)])
      const data = await response.arrayBuffer()
      signal.throwIfAborted()
      const task = lib.getDocument({ data, useSystemFonts: true })
      destroy = () => task.destroy()
      task.onPassword = () => { if (!signal.aborted) fail('文档已加密，请先解密后重新上传。'); void task.destroy() }
      const doc = await task.promise
      signal.throwIfAborted()
      if (doc.numPages > 120) return fail('文档超过 120 页，请拆分后读取。')
      const next = attempt.at && pages.length === doc.numPages ? pages.slice() : Array<string>(doc.numPages).fill('')
      setPages(next.slice())
      for (let page = 1; page <= next.length; page++) {
        if (attempt.at && attempt.at !== page) continue
        signal.throwIfAborted()
        progress(page)
        try {
          const pdfPage = await doc.getPage(page)
          const content = await pdfPage.getTextContent()
          const text = content.items.map(t => 'str' in t ? t.str + (t.hasEOL ? '\n' : ' ') : '').join('').trim()
          pdfPage.cleanup()
          next[page-1] = text.length <= 65536 ? text : ''
        } catch { signal.throwIfAborted(); next[page-1] = '' }
        signal.throwIfAborted()
        setPages(next.slice())
      }
      if (!attempt.at && !previous) edit(next.flatMap((text,i) => text ? [i+1] : []).join(','))
    }
    void read().catch(() => {
      if (!signal.aborted) fail(old => old || '未能读取文档，请重试或下载原件。')
    }).finally(() => {
      if (!signal.aborted) progress(0)
      void destroy?.().catch(() => {})
      destroy = undefined
    })
    return () => { controller.abort(); void destroy?.().catch(() => {}); destroy = undefined }
  }, [item.id, attempt, previewUrl])
  const picked = selectPages(input, pages)
  const kb = new TextEncoder().encode(picked.map(p => p.text).join('\n')).length / 1024
  return <Dialog open onOpenChange={open => { if (!open) close() }}>
    <DialogContent className="max-h-[90dvh] overflow-y-auto">
      <DialogHeader>
        <DialogTitle>选择本轮读取范围</DialogTitle>
        <DialogDescription>在浏览器中提取预览页文字。发送时只提交选中页的文字和文件名，扫描件和图表请核对原件。</DialogDescription>
      </DialogHeader>
      {error ? <div className="flex flex-col items-start gap-2">
        <p role="alert">{error}</p>
        <Button type="button" variant="outline" onClick={() => retry({ at: 0, key: attempt.key + 1 })}>重新读取</Button>
      </div> : pages.length ? <>
        <FileIntake name={item.name} pages={pages.length} selectedPage={selected} onSelectPage={select}
          status={reading ? 'parsing' : 'done'} progress={reading || pages.length}
          ranges={pages.map((text, i) => ({ from: i+1, to: i+1, kind: text ? 'text' : 'unreadable' }))}
          onRetryPage={reading ? undefined : at => retry({ at, key: attempt.key + 1 })} />
        {!!selected && !!pages[selected-1] && <p className="max-h-28 overflow-auto text-sm whitespace-pre-wrap wrap-anywhere">{pages[selected-1]}</p>}
        <Label htmlFor="assistant-pages">页码</Label>
        <Input id="assistant-pages" value={input} disabled={!!reading} placeholder="例如 1-3, 5" onChange={e => edit(e.target.value)} />
        <p role="status" className="text-xs text-muted-foreground">
          {reading ? '正在提取文字' : !picked.length ? '请填写可读取的页码，逗号分隔。' : kb > 63 ?
            '所选内容过长，请减少页数。' : '已选 ' + picked.length + ' 页 · ' + (kb < 1 ? Math.round(kb * 1024) + ' B' : kb.toFixed(1) + ' KiB')}
        </p>
      </> : <Skeleton className="min-h-32" aria-label="正在打开文档" />}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="ghost" onClick={close}>取消</Button>
        {previous && <Button type="button" variant="outline" onClick={() => confirm([])}>仅预览</Button>}
        <Button type="button" disabled={!!reading || !!error || !picked.length || kb > 63} onClick={() => confirm(picked)}>使用所选页</Button>
      </div>
    </DialogContent>
  </Dialog>
}
