import type { ReactNode } from 'react'
import { Download } from 'lucide-react'
import { FileType, getFileType } from '@/components/reui/file-type'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'

function sizeLabel(bytes: number) {
  if (bytes < 1024) return bytes + ' B'
  return bytes < 1024 * 1024 ? (bytes / 1024).toFixed(1) + ' KB' : (bytes / 1024 / 1024).toFixed(1) + ' MB'
}

// Source-specific code owns URLs and actions. No resource is resolved from message text.
export function ArtifactCard({ path, size, preview, thumbnail, download, actions, children }: {
  path: string; size: number | null; preview?: () => void; thumbnail?: string
  download?: string; actions?: ReactNode; children: ReactNode
}) {
  const name = path.split('/').at(-1)!
  const icon = <FileType type={getFileType(name)} size="xs" aria-hidden="true" />
  return <Card size="sm" className="w-full min-w-0 max-w-sm">
    <CardContent className="flex min-w-0 flex-col gap-1">
      <div className="flex min-w-0 items-center gap-1">
        {preview ? <Button type="button" variant="ghost" size="sm" className="min-w-0 flex-1 justify-start" title={path}
          aria-label={'预览 ' + name} onClick={preview}>
          {thumbnail ? <Avatar size="sm"><AvatarImage alt="" src={thumbnail} /><AvatarFallback>{icon}</AvatarFallback></Avatar> : icon}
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
