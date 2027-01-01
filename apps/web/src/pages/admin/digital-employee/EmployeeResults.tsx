import { useContext, useMemo, useState } from 'react'
import { Alert, AlertDescription } from '@/components/reui/alert'
import { Button } from '@/components/ui/button'
import Results, { figureEntry, usePages, type Result } from '@/components/results/Results'
import { figures } from '@/components/results/blocks'
import { DeliveryContext, canPreview, deliveryUrl, replaced, versions, type Delivery } from './Deliveries'
import { listDigitalEmployeeMessages, type DigitalEmployeeMessage } from './digitalEmployeeApi'
import { externalLocation, splitAttachments } from './employeeAttachments'
import { fileUrl } from './EmployeeTools'
import { FilePreview } from './FilePreview'

export default function EmployeeResults({ cid, close, locate, ask }: {
  cid: string; close: () => void; locate: (id:string) => void; ask?: (message:DigitalEmployeeMessage) => void
}) {
  const context = useContext(DeliveryContext)
  const desk = context?.cid === cid ? context : null
  const [attachment, open] = useState<string>()
  const { pages, ...status } = usePages<DigitalEmployeeMessage>('latest', async (cursor,signal) => {
    const page = await listDigitalEmployeeMessages(cid,signal,cursor === 'latest' ? {} : { before:cursor })
    if (page.messages.some(m => m.conversationId !== cid)) throw Error()
    return { items:page.messages.reverse(), next:page.hasOlder ? page.messages.at(-1)?.id : undefined }
  })
  const messages = useMemo(() => pages.map((m,i) => ({
    message:m,
    data:m.role === 'assistant' && m.status === 'complete'
      ? figures(m.text,pages[i+1]?.role === 'user' ? pages[i+1].text : undefined) : [],
    paths:m.role === 'user' && !m.desktop ? splitAttachments(m.text).paths : [],
  })),[pages])
  if (attachment && desk?.online && !desk.switching)
    return <FilePreview path={attachment} url={fileUrl(desk.agent,cid,attachment)} edit={false} close={() => open(undefined)} />

  const items: Result[] = []
  const files = new Map<string, Delivery[]>()
  for (const file of desk?.files ?? []) {
    const group = files.get(file.messageId) ?? []
    group.push(file)
    files.set(file.messageId,group)
  }
  for (const {message:m,data,paths} of messages) {
    const time = new Date(m.createdAt).toLocaleString('zh-CN',{ month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit' })
    const add = (id:string, entry: Omit<Result,'key'|'locate'|'ask'>) => {
      items.push({ ...entry, key:m.id + '/' + id, detail:entry.detail + ' · ' + time,
        locate:() => { close(); locate(m.id) },
        ask:ask && m.status === 'complete' ? () => { close(); ask(m) } : undefined })
    }
    if (desk) {
      for (const file of files.get(m.id) ?? []) {
        const stale = replaced(file,desk.files)
        const available = file.cloud || (!stale && desk.online && !desk.switching)
        const version = file.cloud && versions(file,desk)?.find(v => v.id === file.id)?.version
        const info = file.cloud ? '已存云端 · 第 ' + version + ' 版' : stale ? '原版本未保存，已不可用'
          : desk.switching ? '升级中' : desk.online ? '工作空间' : '电脑离线，尚无云端副本'
        add(file.id, { title:file.path.split('/').at(-1)!, kind:/\.(md|markdown)$/i.test(file.path) ? '报告' : '文件',
          detail:(!externalLocation(file.path) && file.path.includes('/') ? file.path + ' · ' : '') + info,
          preview:available && canPreview(file.path) ? () => { close(); desk.show(file.id) } : undefined,
          download:available ? deliveryUrl(file,desk) + '&download=1' : undefined })
      }
      for (const path of new Set(paths)) {
        const available = desk.online && !desk.switching
        add(path,{ title:path.split('/').at(-1)!, kind:'文件', detail:available ? '消息附件' : '附件暂不可用',
          preview:available && canPreview(path) ? () => open(path) : undefined,
          download:available ? fileUrl(desk.agent,cid,path) + '&download=1' : undefined })
      }
    }
    data.forEach((f,i) => add('figure'+i,figureEntry(f)))
  }
  return <Results {...status} items={items} close={close} loading={status.loading || !!(desk && !desk.error && !desk.files)}
    warning={desk?.error && <Alert variant="destructive"><AlertDescription>{desk.error}
      <Button type="button" size="sm" variant="outline" onClick={desk.retry}>重试</Button>
    </AlertDescription></Alert>} />
}
