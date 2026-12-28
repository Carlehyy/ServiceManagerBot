import { createContext, useContext, useEffect, useState } from 'react'
import { CloudUpload, Download, FolderSearch } from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { Badge } from '@/components/reui/badge'
import { FileType, getFileType } from '@/components/reui/file-type'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { DIGITAL_EMPLOYEE_PATH } from './digitalEmployeeApi'
import { fileUrl } from './EmployeeTools'
import { FilePreview } from './FilePreview'
import { MessageFile, isImage } from './MessageFile'
import { deliveredFiles, externalLocation } from './employeeAttachments'

export type Delivery = {
  id: string; messageId: string; path: string; size: number | null; createdAt: number
  cloud: boolean; syncing: boolean; failed: boolean
}
type Listing = { files: Delivery[]; indexing: boolean }
type Desk = {
  cid: string; agent: string; cwd?: string; online: boolean; switching?: boolean; files?: Delivery[]; error?: string
  locate: (path: string) => void; save: (id: string) => void
}
export const DeliveryContext = createContext<Desk | null>(null)

export function useDeliveries(agent: string | undefined, cid: string | undefined, revision: string,
  online: boolean, switching: boolean, cwd: string | undefined, locate: Desk['locate']): Desk | null {
  const base = agent && cid ? DIGITAL_EMPLOYEE_PATH + '/conversations/' + encodeURIComponent(cid) + '/deliveries' : ''
  const [tick, setTick] = useState(0)
  const [state,setState] = useState<Pick<Desk,'files' | 'error'> & { base: string }>({ base: '' })
  useEffect(() => {
    if (!base) { setState({base}); return }
    const abort = new AbortController()
    const signal = abort.signal
    let timer: ReturnType<typeof setTimeout>
    const refresh = async () => {
      try {
        const { files, indexing } = await api<Listing>('GET',base,undefined,{signal})
        if (signal.aborted) return
        setState({base,files})
        if (indexing || files.some(f => f.syncing)) timer = setTimeout(refresh,indexing ? 300 : 1500)
      } catch {
        if (!signal.aborted) setState({base,error:'交付文件加载失败'})
      }
    }
    void refresh()
    return () => { abort.abort(); clearTimeout(timer) }
  }, [base,revision,tick,online])
  if (!base || !agent || !cid) return null
  const save = async (id: string) => {
    setState(last => last.base !== base ? last : {base,files:last.files?.map(f => f.id === id ? {...f,syncing:true} : f)})
    try { await api('POST',base + '/' + encodeURIComponent(id),{}); toast.success('已保存到云端') }
    catch (error) { toast.error(error instanceof Error ? error.message : '保存失败') }
    finally { setTick(i => i + 1) }
  }
  return { agent,cid,cwd,online,switching,locate,save,...(state.base === base ? state : {}) }
}

function sizeLabel(bytes: number) {
  if (bytes < 1024) return bytes + ' B'
  return bytes < 1024 * 1024 ? (bytes / 1024).toFixed(1) + ' KB' : (bytes / 1024 / 1024).toFixed(1) + ' MB'
}

function DeliveryItem({ file, desk }: { file: Delivery; desk: Desk }) {
  const [open,setOpen] = useState(false)
  const name = file.path.split('/').at(-1)!
  const external = externalLocation(file.path)
  const url = file.cloud
    ? fileUrl(desk.agent,desk.cid) + '&delivery=' + encodeURIComponent(file.id)
    : external ? fileUrl(desk.agent,desk.cid,name) + '&directory=' + encodeURIComponent(external.directory)
    : fileUrl(desk.agent,desk.cid,file.path)
  const available = file.cloud || (desk.online && !desk.switching)
  const large = (file.size ?? 0) > 32 * 1024 * 1024
  const preview = /\.(?:pdf|docx?|xlsx?|pptx?|od[tsp]|png|jpe?g|gif|webp|txt|md|markdown|csv|tsv|json|xml|ya?ml|toml|ini|css|jsx?|tsx?|py|java|go|rs|sh|sql|html|c|cpp|h|cs)$/i.test(name)
  const icon = <FileType type={getFileType(name)} size="xs" aria-hidden="true" />
  const content = <div className="flex min-w-0 flex-col gap-1">
    <div className="flex min-w-0 items-center gap-1">
      {available && (!external || file.cloud) && isImage(name) && !large
        ? <Avatar><AvatarImage alt="" src={url + '&preview=1'} /><AvatarFallback>{icon}</AvatarFallback></Avatar> : icon}
      {preview ? <Button variant="ghost" size="sm" className="min-w-0 flex-1 justify-start" title={file.path} aria-label={'预览 ' + name}
        disabled={!available && !desk.switching} onClick={() => setOpen(true)}><span className="truncate">{name}</span></Button>
        : <span className="min-w-0 flex-1 truncate text-sm" title={file.path}>{name}</span>}
      {desk.online && !desk.switching && <Button variant="ghost" size="icon-sm" title="在工作空间中查看" aria-label={'在工作空间中查看 ' + name}
        onClick={() => desk.locate(file.path)}><FolderSearch /></Button>}
      {available && <Button variant="outline" size="icon-sm" asChild>
        <a href={url + '&download=1'} download={name} title="下载" aria-label={'下载 ' + name}><Download /></a>
      </Button>}
    </div>
    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      {file.size !== null && <span>{sizeLabel(file.size)}</span>}
      {file.cloud ? <Badge variant="success-light">已存云端</Badge>
        : file.syncing ? <span role="status">正在保存…</span>
        : desk.switching ? <span>升级后可下载</span>
        : !desk.online ? <span>电脑离线，尚无云端副本</span>
        : large ? <span>超过 32 MiB，仅限本机</span>
        : <Button variant="ghost" size="xs" onClick={() => desk.save(file.id)} title="保存工作空间中的文件，电脑离线时仍可下载">
          <CloudUpload />{file.failed ? '保存失败，重试' : '保存到云端'}</Button>}
    </div>
    {open && <FilePreview path={file.path} edit={false} url={url} close={() => setOpen(false)} />}
  </div>
  return <Card size="sm" className="w-full min-w-0 max-w-sm"><CardContent>{content}</CardContent></Card>
}

export function MessageDeliveries({ agent, cid, mid, text }: { agent: string; cid: string; mid: string; text: string }) {
  const desk = useContext(DeliveryContext)
  if (!desk || desk.cid !== cid || desk.agent !== agent || desk.error)
    return deliveredFiles(text).map(path => <MessageFile key={path} agent={agent} conversation={cid} path={path} />)
  return desk.files?.filter(file => file.messageId === mid).map(file => <DeliveryItem key={file.id} file={file} desk={desk} />)
}
