import { Avatar, AvatarImage, AvatarFallback } from '@/components/ui/avatar'
import { useState } from 'react'
import { Download, Paperclip } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { fileUrl } from './EmployeeTools'
import { FilePreview } from './FilePreview'

export const isImage = (path: string) => /\.(png|jpe?g|webp|gif)$/i.test(path)

export function MessageFile({ path, agent, conversation }: { path: string; agent: string; conversation: string }) {
  const [open,setOpen] = useState(false)
  const name = path.split('/').at(-1)
  const url = fileUrl(agent,conversation,path)
  return <div className="flex max-w-full min-w-0 items-center gap-1">
    <Button type="button" variant="outline" size="sm" className="min-w-0 shrink" title={path} aria-label={'预览 ' + name} onClick={() => setOpen(true)}>
      {isImage(path) ? <Avatar size="sm"><AvatarImage src={url + '&preview=1'} alt="" /><AvatarFallback><Paperclip /></AvatarFallback></Avatar> : <Paperclip />}
      <span className="truncate">{name}</span>
    </Button>
    <Button asChild variant="outline" size="icon-sm"><a href={url + '&download=1'} download={name} aria-label={'下载 ' + name} title="下载"><Download /></a></Button>
    {open && <FilePreview path={path} url={url} edit={false} close={() => setOpen(false)} />}
  </div>
}
