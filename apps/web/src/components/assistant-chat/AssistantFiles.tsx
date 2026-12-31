import { useState } from 'react'
import { Eye } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Attachment, type FileKind } from '@/components/uistacks/attachment'
import { ArtifactCard } from '../file-preview/ArtifactCard'
import type { Media } from '../../../../smbot/src/personal-assistant/attachments'

export const accepted = '.txt,.csv,.tsv,.json,.md,.jpg,.jpeg,.png,.webp,.pdf,.docx,.xlsx,.pptx'
export const mediaUrl = (id: string) => '/api/personal-assistant?media=' + encodeURIComponent(id)
export const imageFile = (name: string) => /\.(jpe?g|webp|png)$/i.test(name)
export const kind = (name: string): FileKind => imageFile(name) ? 'png' : /\.xlsx$/i.test(name) ? 'xls'
  : /\.pdf$/i.test(name) ? 'pdf' : /\.csv$/i.test(name) ? 'csv' : /\.json$/i.test(name) ? 'json' : 'doc'

export function encodeFile(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = reader.onabort = () => reject(new Error('读取失败'))
    reader.onload = () => resolve(String(reader.result).split(',')[1]!)
    reader.readAsDataURL(file)
  })
}

export function MediaTray({ item, remove, preview, busy, read, count }: {
  read: () => void; count?: number; item: Media; remove: () => void; preview: () => void; busy: boolean
}) {
  return <div className="flex min-w-0 flex-wrap items-center gap-2">
    <Attachment name={item.name} kind={kind(item.name)} onRemove={busy ? undefined : remove}
      thumbnail={imageFile(item.name) ? mediaUrl(item.id) + '&thumb=1' : undefined} />
    <Button type="button" size="sm" variant="ghost" onClick={preview} aria-label={'预览 ' + item.name}><Eye />预览</Button>
    {!imageFile(item.name) && <Button type="button" size="sm" variant="outline" onClick={read} disabled={busy}>
      {count ? '已选 ' + count + ' 页' : '选择页码'}
    </Button>}
    {!count && <span className="text-xs text-muted-foreground">仅预览，模型未读取原件</span>}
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
