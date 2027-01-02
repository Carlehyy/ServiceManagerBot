import { createContext, useContext, useEffect, useState } from 'react'
import { CloudUpload, FolderSearch } from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { Badge } from '@/components/reui/badge'
import { ArtifactCard } from '@/components/file-preview/ArtifactCard'
import { Button } from '@/components/ui/button'
import { DIGITAL_EMPLOYEE_PATH, listDigitalEmployeeMessages } from './digitalEmployeeApi'
import { fileUrl } from './EmployeeTools'
import { FilePreview } from '@/components/file-preview/FilePreview'
import { MessageFile, isImage } from './MessageFile'
import { deliveredFiles, externalLocation } from './employeeAttachments'

export type Delivery = {
  id: string; messageId: string; path: string; size: number | null; createdAt: number
  cloud: boolean; syncing: boolean; failed: boolean
}
type Listing = { files: Delivery[]; indexing: boolean }
export type Desk = {
  cid: string; agent: string; cwd?: string; online: boolean; switching?: boolean; files?: Delivery[]; error?: string
  preview?: Delivery; show: (id?: string) => void; retry: () => void
  locate: (path: string) => void; save: (id: string) => void
}
export const DeliveryContext = createContext<Desk | null>(null)

export function useDeliveries(agent: string | undefined, cid: string | undefined, revision: string,
  online: boolean, switching: boolean, cwd: string | undefined, locate: Desk['locate']): Desk | null {
  const base = agent && cid ? DIGITAL_EMPLOYEE_PATH + '/conversations/' + encodeURIComponent(cid) + '/deliveries' : ''
  const [selected, select] = useState<string>()
  useEffect(() => { select(undefined) }, [base])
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
  const item = state.base === base && state.files?.find(f => f.id === selected)
  const preview = item && (item.cloud || (online && !switching && !replaced(item, state.files))) ? item : undefined
  return { agent,cid,cwd,online,switching,locate,save,preview,show:select,retry:() => setTick(i => i + 1),...(state.base === base ? state : {}) }
}

// The API returns the newest message first. A newer delivery of the same
// workspace path invalidates an older live link, never a saved snapshot.
export function replaced(file: Delivery, files?: Delivery[]) {
  return !file.cloud && files?.find(f => f.path === file.path)?.id !== file.id
}

export function deliveryUrl(file: Delivery, desk: Desk) {
  const name = file.path.split('/').at(-1)!
  const external = externalLocation(file.path)
  return file.cloud
    ? fileUrl(desk.agent,desk.cid) + '&delivery=' + encodeURIComponent(file.id)
    : external ? fileUrl(desk.agent,desk.cid,name) + '&directory=' + encodeURIComponent(external.directory)
    : fileUrl(desk.agent,desk.cid,file.path)
}

export function versions(file: Delivery, desk: Desk) {
  return desk.files?.filter(f => f.path === file.path && f.cloud).reverse().map((f, i) => ({
    id: f.id, version: i + 1, previewUrl: deliveryUrl(f,desk) + '&preview=1',
  }))
}

async function deliveryEvidence(cid: string, file: Delivery, signal: AbortSignal) {
  const { messages } = await listDigitalEmployeeMessages(cid, signal, { around: file.messageId })
  const index = messages.findIndex(m => m.conversationId === cid && m.id === file.messageId && m.role === 'assistant')
  const answer = messages[index]
  if (!answer) return { unavailable: true }
  const prev = messages[index - 1]
  const user = prev?.conversationId === cid && prev.role === 'user' ? prev : undefined
  return {
    delivery: { message: answer.id, cloud: file.cloud, steps: answer.steps?.length ?? 0 },
    inputMessage: user?.id, question: user?.text, unavailable: !user,
  }
}

export function DeliveryPreview({ desk, docked, locate }: { desk: Desk; docked: boolean; locate: (id: string) => void }) {
  const file = desk.preview
  if (!file) return null
  const preview = <FilePreview key={JSON.stringify([desk.cid, file.path])} path={file.path} url={deliveryUrl(file,desk)}
    evidence={{
      load: signal => deliveryEvidence(desk.cid, file, signal),
      locate: source => {
        const id = source.inputMessage ?? source.delivery?.message
        if (id) { desk.show(); locate(id) }
      },
    }}
    docked={docked} versions={file.cloud ? versions(file,desk) : undefined} selected={file.id}
    choose={desk.show} close={() => desk.show()} />
  return docked ? <div className="grid w-1/3 min-w-0 shrink-0 grid-rows-1 py-3 pr-3">{preview}</div> : preview
}

export function canPreview(name: string) {
  return /\.(?:pdf|docx?|xlsx?|pptx?|od[tsp]|png|jpe?g|gif|webp|txt|log|md|markdown|csv|tsv|json|xml|ya?ml|toml|ini|css|jsx?|tsx?|py|java|go|rs|sh|sql|html|c|cpp|h|cs)$/i.test(name)
}

function DeliveryItem({ file, desk, mobile, desktop }: { file: Delivery; desk: Desk; mobile?: boolean; desktop?: boolean }) {
  const name = file.path.split('/').at(-1)!
  const external = externalLocation(file.path)
  const url = deliveryUrl(file,desk)
  const stale = replaced(file, desk.files)
  const available = file.cloud || (!stale && desk.online && !desk.switching)
  const large = (file.size ?? 0) > 32 * 1024 * 1024
  const image = isImage(name)
  const preview = canPreview(name) && !(image && large)
  // 未保存的跨目录文件和桌面同步记录，只在本人点开后读取。
  const thumbnail = image && available && !large && (file.cloud || (!external && !desktop))
  const saved = file.cloud && versions(file,desk)
  return <ArtifactCard path={file.path} size={file.size}
    preview={preview && available ? () => desk.show(file.id) : undefined}
    download={available ? url + '&download=1' : undefined}
    thumbnail={thumbnail ? url + '&preview=1' : undefined} inlineImage={mobile && image}
    actions={desk.online && !desk.switching && <Button type="button" variant="ghost" size="icon-sm" title="在工作空间中查看" aria-label={'在工作空间中查看 ' + name}
      onClick={() => { desk.show(); desk.locate(file.path) }}><FolderSearch /></Button>}>
    {file.cloud ? <Badge variant="success-light">已存云端</Badge>
      : stale ? <span>原版本未保存，已不可用</span>
      : file.syncing ? <span role="status">正在保存…</span>
      : desk.switching ? <span>升级后可下载</span>
      : !desk.online ? <span>电脑离线，尚无云端副本</span>
      : large ? <span>超过 32 MiB，仅限本机</span>
      : <Button type="button" variant="ghost" size="xs" onClick={() => desk.save(file.id)} title="保存工作空间中的文件，电脑离线时仍可下载">
        <CloudUpload />{file.failed ? '保存失败，重试' : '保存到云端'}</Button>}
    {saved && saved.length > 1 && <span>第 {saved.find(f => f.id === file.id)?.version} 版</span>}
  </ArtifactCard>
}

export function MessageDeliveries({ agent, cid, mid, text, mobile, desktop }: {
  agent: string; cid: string; mid: string; text: string; mobile?: boolean; desktop?: boolean
}) {
  const desk = useContext(DeliveryContext)
  if (!desk || desk.cid !== cid || desk.agent !== agent)
    return desktop ? null : deliveredFiles(text).map(path => <MessageFile key={path} agent={agent} conversation={cid} path={path} />)
  if (desk.error) return deliveredFiles(text).length ? <div role="alert" className="flex items-center gap-2">
    <span className="text-sm">{desk.error}</span>
    <Button type="button" variant="outline" size="sm" onClick={desk.retry}>重试</Button>
  </div> : null
  return desk.files?.filter(file => file.messageId === mid && (!desktop || (mobile && isImage(file.path))))
    .map(file => <DeliveryItem key={file.id} file={file} desk={desk} mobile={mobile} desktop={desktop} />)
}
