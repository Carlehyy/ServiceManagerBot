import { useState } from 'react'
import { Eye, ScanEye } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Attachment, type FileKind } from '@/components/uistacks/attachment'
import { Spinner } from '@/components/spinner'
import type { Selection } from './documentSelection'
import { ArtifactCard } from '../file-preview/ArtifactCard'
import type { Media } from '../../../../smbot/src/personal-assistant/attachments'

export const accepted = '.txt,.csv,.tsv,.json,.md,.jpg,.jpeg,.png,.webp,.pdf,.docx,.xlsx,.pptx'
export const mediaUrl = (id: string) => '/api/personal-assistant?media=' + encodeURIComponent(id)
export const imageFile = (name: string) => /\.(jpe?g|webp|png)$/i.test(name)
export const kind = (name: string): FileKind => imageFile(name) ? 'png' : /\.xlsx$/i.test(name) ? 'xls'
  : /\.pdf$/i.test(name) ? 'pdf' : /\.csv$/i.test(name) ? 'csv' : /\.json$/i.test(name) ? 'json' : 'doc'

// Some browsers synthesize "clipboard.<MIME subtype>" when a paste loses the
// source name. Only normalize matching browser names. The server checks the bytes.
const officeSuffixes = new Map([
  ['vnd.openxmlformats-officedocument.wordprocessingml.document', 'docx'],
  ['vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'xlsx'],
  ['vnd.openxmlformats-officedocument.presentationml.presentation', 'pptx'],
])

export function pastedFiles(files: File[], existing: Media[]) {
  const used = new Set(existing.map(m => m.name.toLowerCase()))
  return files.map(file => {
    const subtype = file.type.split('/')[1] ?? ''
    const ext = officeSuffixes.get(subtype)
    const inferred = ext && file.type === 'application/' + subtype && file.name.toLowerCase() === 'clipboard.' + subtype
    const base = inferred ? 'clipboard.' + ext : file.name
    if (!imageFile(base) && !/\.(?:pdf|docx|xlsx|pptx)$/i.test(base)) return file
    let name = base
    for (let n = 2; used.has(name.toLowerCase()); n++)
      name = base.replace(/\.[^.]+$/, ext => '-' + n + ext)
    used.add(name.toLowerCase())
    return name === file.name ? file : new File([file], name, { type: file.type, lastModified: file.lastModified })
  })
}

export function encodeFile(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = reader.onabort = () => reject(new Error('读取失败'))
    reader.onload = () => resolve(String(reader.result).split(',')[1]!)
    reader.readAsDataURL(file)
  })
}

export function MediaTray({ item, remove, preview, busy, read, selection, progress }: {
  read: () => void; selection: Selection; progress?: string; item: Media; remove: () => void; preview: () => void; busy: boolean
}) {
  const { visual, pages, pending, problem } = selection
  const count = pages?.filter(page => page.visual).length ?? 0
  return <div className="flex min-w-0 flex-wrap items-center gap-2">
    <Attachment name={item.name} kind={kind(item.name)} onRemove={busy ? undefined : remove}
      thumbnail={imageFile(item.name) ? mediaUrl(item.id) + '&thumb=1' : undefined} />
    <Button type="button" size="sm" variant="ghost" onClick={preview} aria-label={'预览 ' + item.name}><Eye />预览</Button>
    {pending ? <span role="status" className="flex items-center gap-1 text-xs text-muted-foreground"><Spinner />{progress || '等待解析'}</span>
      : imageFile(item.name) ? <Button type="button" size="sm" variant={visual ? 'secondary' : 'outline'}
          onClick={read} disabled={busy} aria-pressed={!!visual} title={visual ? '切换为仅预览' : '随问题发送给模型'}>
          <ScanEye />{visual ? '随消息看图' : '仅预览'}
        </Button> : <>
        <Button type="button" size="sm" variant="outline" onClick={read} disabled={busy}>
          {pages ? '已选 ' + pages.length + ' 页' : '选择页码'}
        </Button>
        <span role="status" className="text-xs text-muted-foreground">{problem || (!pages ? '仅预览' : !count ? '仅文字'
          : (pages.some(p => p.text) ? '图文' : '看图') + ' · ' + count + ' 张')}</span>
      </>}
  </div>
}

export function MessageAttachment({ item, preview, pages }: { pages?: number[]; item?: Media; preview: (page?: number) => void }) {
  const [failed, setFailed] = useState(false)
  if (!item) return <span className="text-xs text-muted-foreground">附件已删除或不可用</span>
  const url = mediaUrl(item.id)
  return <div className="flex max-w-full min-w-0 flex-col items-end gap-1">
    {imageFile(item.name) && !failed &&
      <Button type="button" variant="ghost" size="sm" onClick={() => preview()} aria-label={'放大 ' + item.name} data-image-preview="">
          <img alt={item.name} loading="lazy" src={url + '&thumb=1'} onError={() => setFailed(true)}
            className="max-h-44 max-w-full rounded-lg object-contain" />
      </Button>}
    <ArtifactCard path={item.name} size={item.size} preview={() => preview()} download={url + '&download=1'}>
      {!!pages?.length && <div aria-label="本轮提交页码" className="flex max-h-24 flex-wrap gap-1 overflow-auto">
        {pages.map(page => <Button key={page} type="button" variant="outline" size="sm" onClick={() => preview(page)}>第 {page} 页</Button>)}
      </div>}
      <span>{failed ? '缩略图不可用，可重试预览' : '个人附件'}</span>
    </ArtifactCard>
  </div>
}
