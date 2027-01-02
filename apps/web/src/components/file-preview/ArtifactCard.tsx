import { useState, type ReactNode } from 'react'
import { Download } from 'lucide-react'
import { FileType, getFileType } from '@/components/reui/file-type'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'

function sizeLabel(bytes: number) {
  if (bytes < 1024) return bytes + ' B'
  return bytes < 1024 * 1024 ? (bytes / 1024).toFixed(1) + ' KB' : (bytes / 1024 / 1024).toFixed(1) + ' MB'
}

export function MessageImage({ name, src, preview, onError }: {
  name: string; src: string; preview: () => void; onError: () => void
}) {
  return <Button type="button" variant="ghost" size="sm" onClick={preview} aria-label={'放大 ' + name} data-image-preview="">
    <img alt={name} loading="lazy" decoding="async" src={src} onError={onError}
      className="max-h-44 max-w-full rounded-lg object-contain" />
  </Button>
}

// Source-specific code owns URLs and actions. No resource is resolved from message text.
export function ArtifactCard({ path, size, preview, thumbnail, inlineImage, download, actions, children }: {
  path: string; size: number | null; preview?: () => void; thumbnail?: string; inlineImage?: boolean
  download?: string; actions?: ReactNode; children: ReactNode
}) {
  const name = path.split('/').at(-1)!
  const [failed, setFailed] = useState<string>()
  const image = inlineImage && thumbnail !== failed ? thumbnail : undefined
  const icon = <FileType type={getFileType(name)} size="xs" aria-hidden="true" />
  return <Card size="sm" className="w-full min-w-0 max-w-sm">
    <CardContent className="flex min-w-0 flex-col gap-1">
      {image && preview && <MessageImage name={name} src={image} preview={preview} onError={() => setFailed(image)} />}
      <div className="flex min-w-0 items-center gap-1">
        {preview ? <Button type="button" variant="ghost" size="sm" className="min-w-0 flex-1 justify-start" title={path}
          aria-label={'预览 ' + name} onClick={preview}>
          {thumbnail && !inlineImage ? <Avatar size="sm"><AvatarImage alt="" src={thumbnail} /><AvatarFallback>{icon}</AvatarFallback></Avatar> : icon}
          {inlineImage && !image && <span className="shrink-0">查看图片</span>}
          <span className="truncate">{name}</span>
        </Button> : <>{icon}<span className="min-w-0 flex-1 truncate text-sm" title={path}>{name}</span></>}
        {actions}
        {download && <Button type="button" variant="outline" size="icon-sm" asChild>
          <a href={download} download={name} title="下载" aria-label={'下载 ' + name}><Download /></a>
        </Button>}
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {size !== null && <span>{sizeLabel(size)}</span>}
        {children}
      </div>
    </CardContent>
  </Card>
}
