import { useState } from 'react'
import { Download } from 'lucide-react'
import { FileType, getFileType } from '@/components/reui/file-type'
import { Bubble, BubbleContent } from '@/components/ui/bubble'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { formatBytes } from '@/hooks/use-file-upload'
import { chatRoot, type ChatAttachment } from '@/lib/team-chat'

export function Attachment({ file, align, onLoad }: {
  file: ChatAttachment
  align: 'start' | 'end'
  onLoad: () => void
}) {
  const [broken, setBroken] = useState(false)
  const url = chatRoot + '/files/' + file.id
  const download = url + '?download=1'
  const size = formatBytes(file.bytes, 1)
  if (file.image && !broken) return <Dialog>
    <Bubble align={align} variant="ghost">
      <BubbleContent asChild>
        <DialogTrigger type="button" aria-label={'查看大图 ' + file.name}>
          <img src={url} alt={file.name} loading="lazy" className="max-h-64 max-w-[min(82cqw,20rem)] cursor-zoom-in object-contain"
            onLoad={onLoad} onError={() => setBroken(true)} />
        </DialogTrigger>
      </BubbleContent>
    </Bubble>
    <DialogContent className="grid-cols-1 sm:max-w-4xl">
      <DialogHeader className="min-w-0">
        <DialogTitle className="max-w-[90%] truncate">{file.name}</DialogTitle>
        <DialogDescription>{size}</DialogDescription>
      </DialogHeader>
      <img src={url} alt={file.name} className="mx-auto max-h-[65dvh] max-w-full object-contain" />
      <DialogFooter>
        <Button asChild variant="outline"><a href={download} download={file.name}><Download data-icon="inline-start" />下载原图</a></Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
  return <Bubble align={align} variant="outline" className="max-w-full">
    <BubbleContent asChild>
      <a href={download} download={file.name} aria-label={'下载 ' + file.name} className="flex items-center gap-3">
        <FileType aria-hidden="true" type={getFileType(file.name)} size="sm" />
        <span className="flex min-w-0 max-w-56 flex-col gap-0.5">
          <span className="truncate font-medium" title={file.name}>{file.name}</span>
          <span className="text-xs text-muted-foreground">{broken && '预览失败 · '}{size}</span>
        </span>
        <Download aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      </a>
    </BubbleContent>
  </Bubble>
}
