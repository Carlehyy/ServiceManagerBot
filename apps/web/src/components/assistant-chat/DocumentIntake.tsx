import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { FileIntake } from '@/components/uistacks/file-intake'
import { scanDocument } from './scanDocument'
import { MAX_VISUALS } from '../../../../smbot/src/personal-assistant/context'
import { mediaUrl } from './AssistantFiles'
import { selectPages, type PageText, type ReadingMode, type Scan } from './documentSelection'

export default function DocumentIntake({ item, previous, close, confirm, previewUrl, initialMode }: {
  previewUrl?: string; initialMode?: ReadingMode
  item: { id: string; name: string }; previous?: PageText[]
  close: () => void; confirm: (pages: PageText[], mode: ReadingMode) => void
}) {
  const [scan, setScan] = useState<Scan>({ texts: [], pictures: [], failed: [] })
  const [mode, changeMode] = useState<ReadingMode>(initialMode ?? (previewUrl ? 'text' : 'smart'))
  const pages = scan.texts
  const [selected, select] = useState<number | null>(null)
  const [input, edit] = useState(previous?.map(p => p.page).join(',') ?? '')
  const [error, fail] = useState('')
  const [reading, progress] = useState(0)
  const [attempt, retry] = useState({ at: 0, key: 0 })
  useEffect(() => {
    const controller = new AbortController()
    const signal = controller.signal
    fail('')
    const url = previewUrl ?? mediaUrl(item.id) + '&preview=1'
    void scanDocument(url, signal, !previewUrl, (page, state) => {
      setScan(state)
      progress(page)
    }, attempt.at ? { at: attempt.at, previous: scan } : undefined).then(next => {
      if (signal.aborted) return
      setScan(next)
      if (!attempt.at && !previous) edit(previewUrl ? next.texts.flatMap((text,i) => text ? [i+1] : []).join(',')
        : next.texts.length === 1 ? '1' : '1-' + next.texts.length)
    }).catch(e => {
      if (!signal.aborted) fail(e.message?.includes('120 页') || e.message?.includes('文档已加密')
        ? e.message : '未能读取文档，请重试或下载原件。')
    }).finally(() => { if (!signal.aborted) progress(0) })
    return () => controller.abort()
  }, [item.id, attempt, previewUrl])
  const pictures = mode === 'visual' ? pages.flatMap((_, i) => scan.failed.includes(i+1) ? [] : [i+1])
    : mode === 'smart' ? scan.pictures : []
  const picked = selectPages(input, pages, pictures)
  const count = picked.filter(p => p.visual).length
  const kb = new TextEncoder().encode(picked.map(p => p.text).filter(Boolean).join('\n')).length / 1024
  const summary = ['已选 ' + picked.length + ' 页', count && count + ' 张图像',
    kb && '文字 ' + (kb < 1 ? Math.round(kb * 1024) + ' B' : kb.toFixed(1) + ' KiB')].filter(Boolean).join(' · ')
  return <Dialog open onOpenChange={open => { if (!open) close() }}>
    <DialogContent className="max-h-[90dvh] overflow-y-auto">
      <DialogHeader>
        <DialogTitle>选择本轮读取范围</DialogTitle>
        <DialogDescription>{previewUrl ? '仅提取所选页文字，扫描件和图表请核对原件。'
          : '发送时只向模型提供文件名和所选页内容。智能读取会为扫描页和图表附上页图。'}</DialogDescription>
      </DialogHeader>
      {error ? <div className="flex flex-col items-start gap-2">
        <p role="alert">{error}</p>
        <Button type="button" variant="outline" onClick={() => retry({ at: 0, key: attempt.key + 1 })}>重新读取</Button>
      </div> : pages.length ? <>
        {!previewUrl && <div role="group" aria-label="读取方式" className="flex flex-wrap gap-1">
          {(['smart', 'text', 'visual'] as const).map(key => <Button key={key} type="button"
            variant={mode === key ? 'secondary' : 'ghost'} aria-pressed={mode === key} onClick={() => changeMode(key)}>
            {{ smart: '智能读取', text: '仅文字', visual: '逐页看图' }[key]}
          </Button>)}
        </div>}
        <FileIntake name={item.name} pages={pages.length} selectedPage={selected} onSelectPage={select}
          status={reading ? 'parsing' : 'done'} progress={reading || pages.length}
          ranges={pages.map((text, i) => ({ from: i+1, to: i+1, kind: pictures.includes(i+1) ? 'full' : text ? 'text' : 'unreadable' }))}
          notes={pictures.map(page => ({ page, text: pages[page-1] ? '将发送本页文字和图像' : '将发送本页图像' }))}
          onRetryPage={reading ? undefined : at => retry({ at, key: attempt.key + 1 })} />
        {!!selected && !!pages[selected-1] && <p className="max-h-28 overflow-auto text-sm whitespace-pre-wrap wrap-anywhere">{pages[selected-1]}</p>}
        <Label htmlFor="assistant-pages">页码</Label>
        <Input id="assistant-pages" value={input} disabled={!!reading} placeholder="例如 1-3, 5" onChange={e => edit(e.target.value)} />
        <p role="status" className="text-xs text-muted-foreground">
          {reading ? '正在解析第 ' + reading + '/' + pages.length + ' 页' : !picked.length ?
            mode === 'text' && !previewUrl ? '请检查页码。没有文字层的页面请使用智能读取。' : '请填写可读取的页码，逗号分隔。'
            : count > MAX_VISUALS ? '本轮最多读取 8 张图像，请减少页数或改为仅文字。' : kb > 63 ?
            '所选内容过长，请减少页数。' : summary}
        </p>
      </> : <Skeleton className="min-h-32" aria-label="正在打开文档" />}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="ghost" onClick={close}>取消</Button>
        {(previous || !previewUrl) && <Button type="button" variant="outline" onClick={() => confirm([], mode)}>仅预览</Button>}
        <Button type="button" disabled={!!reading || !!error || !picked.length || kb > 63 || count > MAX_VISUALS} onClick={() => confirm(picked, mode)}>使用所选页</Button>
      </div>
    </DialogContent>
  </Dialog>
}
