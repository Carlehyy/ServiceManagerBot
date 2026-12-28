import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import { CloudUpload, Download, FolderSearch } from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { Badge } from '@/components/reui/badge'
import { FileType, getFileType } from '@/components/reui/file-type'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { DIGITAL_EMPLOYEE_PATH } from './digitalEmployeeApi'
import { fileUrl } from './EmployeeTools'
import { FilePreview } from './FilePreview'
import { MessageFile, isImage } from './MessageFile'
import { deliveredFiles, externalLocation } from './employeeAttachments'
import { formatEmployeeTime } from './digitalEmployeeFlow'

export type Delivery = {
  id: string; messageId: string; path: string; size: number | null; createdAt: number
  cloud: boolean; syncing: boolean; failed: boolean
}
type Listing = { files: Delivery[]; indexing: boolean }
type Desk = {
  cid: string; agent: string; cwd?: string; online: boolean; switching?: boolean; files?: Delivery[]; error?: string
  retry: () => void; locate: (path: string) => void; save: (id: string) => void
}
export const DeliveryContext = createContext<Desk | null>(null)

export function useDeliveries(agent: string | undefined, cid: string | undefined, revision: string,
  online: boolean, switching: boolean, cwd: string | undefined, locate: Desk['locate']): Desk | null {
  const base = agent && cid ? DIGITAL_EMPLOYEE_PATH + '/conversations/' + encodeURIComponent(cid) + '/deliveries' : ''
  const [tick, setTick] = useState(0)
  const [state,setState] = useState<Pick<Desk,'files' | 'error'> & { base: string }>({ base: '' })
  const retry = () => setTick(i => i + 1)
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
    finally { retry() }
  }
  return { agent,cid,cwd,online,switching,locate,save,retry,...(state.base === base ? state : {}) }
}

function sizeLabel(bytes: number) {
  if (bytes < 1024) return bytes + ' B'
  return bytes < 1024 * 1024 ? (bytes / 1024).toFixed(1) + ' KB' : (bytes / 1024 / 1024).toFixed(1) + ' MB'
}

function DeliveryItem({ file, desk, compact }: { file: Delivery; desk: Desk; compact?: boolean }) {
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
      {compact && <span>{formatEmployeeTime(file.createdAt)}</span>}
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
  return compact ? content : <Card size="sm" className="w-full min-w-0 max-w-sm"><CardContent>{content}</CardContent></Card>
}

export function MessageDeliveries({ agent, cid, mid, text }: { agent: string; cid: string; mid: string; text: string }) {
  const desk = useContext(DeliveryContext)
  if (!desk || desk.cid !== cid || desk.agent !== agent || desk.error)
    return deliveredFiles(text).map(path => <MessageFile key={path} agent={agent} conversation={cid} path={path} />)
  return desk.files?.filter(file => file.messageId === mid).map(file => <DeliveryItem key={file.id} file={file} desk={desk} />)
}

export function WorkspaceFiles({ children, focus }: { children: ReactNode; focus?: { path: string } }) {
  const desk = useContext(DeliveryContext)
  const [tab,setTab] = useState(desk?.online === false ? 'outputs' : 'all')
  useEffect(() => {
    if (desk?.online === false && !desk.switching) setTab('outputs')
    else if (focus) setTab('all')
  },[focus,desk?.online,desk?.switching])
  if (!desk) return children
  return <Tabs value={tab} onValueChange={setTab} className="min-h-0 flex-1 gap-0">
    <TabsList variant="line" className="mx-3 w-auto shrink-0">
      <TabsTrigger value="all">全部文件</TabsTrigger>
      <TabsTrigger value="outputs">交付文件{desk.files?.length ? ' (' + desk.files.length + ')' : ''}</TabsTrigger>
    </TabsList>
    <TabsContent value="all" className="flex min-h-0 flex-col">{desk.online || desk.switching ? children :
      <p className="p-3 text-sm text-muted-foreground">电脑离线，连接后可以浏览本机文件。</p>}</TabsContent>
    <TabsContent value="outputs" className="min-h-0 overflow-auto"><div className="flex flex-col gap-3 p-3">
      {desk.error ? <div role="alert" className="flex items-center gap-2 text-sm">{desk.error}<Button size="sm" variant="outline" onClick={desk.retry}>重试</Button></div>
        : !desk.files ? <Skeleton className="h-16" />
        : !desk.files.length ? <div className="flex flex-col items-start gap-2 text-sm text-muted-foreground">本会话暂无交付文件
          <Button size="sm" variant="outline" onClick={() => setTab('all')}>查看全部文件</Button></div>
        : desk.files.map(file => <DeliveryItem key={file.id} file={file} desk={desk} compact />)}
    </div></TabsContent>
  </Tabs>
}
