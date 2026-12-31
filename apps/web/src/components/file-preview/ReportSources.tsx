import { useState } from 'react'
import { ArrowUpRight, FileText, History } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet'
import AssistantSources from '../assistant-sources'
import { FilePreview } from './FilePreview'
import { deliveryLabel, fileLabel, type Evidence, type EvidenceAccess } from './reportEvidence'

export function ReportSources({ url, access, source, refresh }: {
  url: string; access: EvidenceAccess; source?: Evidence; refresh: () => void
}) {
  const [open, setOpen] = useState(false)
  const [preview, show] = useState<{ url: string; path: string; initialPage?: number }>()
  const file = source?.file
  return <Sheet open={open} onOpenChange={value => {
    setOpen(value)
    if (value) refresh()
    else show(undefined)
  }}>
    <SheetTrigger asChild>
      <Button type="button" variant="ghost" size="sm"><History />来源</Button>
    </SheetTrigger>
    <SheetContent>
      <SheetHeader>
        <SheetTitle>报告来源</SheetTitle>
        <SheetDescription>仅列出本版生成时的输入与平台记录。报告结论由模型生成，需另行核实。</SheetDescription>
      </SheetHeader>
      <div className="flex min-h-0 flex-col gap-4 overflow-auto p-4 wrap-anywhere">
        {!source ? <p role="status">正在核对来源…</p> : <>
          {source.unavailable && <p role="status" className="text-muted-foreground">部分来源不可用或未记录，仍可阅读正文。</p>}
          {source.question && <div className="flex flex-col gap-2">
            <h3 className="font-medium">本轮用户输入</h3>
            <p className="whitespace-pre-wrap">{source.question}</p>
          </div>}
          {source.delivery && <p>{deliveryLabel(source.delivery)}</p>}
          {(source.origin || source.delivery) && <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="outline" disabled={!access.locate}
              onClick={() => access.locate?.(source)}>
              {source.origin || source.inputMessage ? '定位原消息' : '定位交付消息'}<ArrowUpRight />
            </Button>
            {source.delivery && source.inputMessage && <Button type="button" size="sm" variant="ghost"
              onClick={() => access.locate?.({ ...source, inputMessage: undefined })}>查看交付记录</Button>}
          </div>}
          {file && <div className="flex flex-col items-start gap-1">
            <h3 className="font-medium">本轮工作文件</h3>
            <Button type="button" size="sm" variant="outline" className="max-w-full" onClick={() => show({
              path: file.name, url: file.edition ? '/api/personal-assistant?artifact=' + encodeURIComponent(file.edition) : url + '&input=1',
            })}><FileText /><span className="truncate">{fileLabel(file)}</span></Button>
          </div>}
          {source.attachments?.map(m => {
            const item = { path: m.name, url: '/api/personal-assistant?media=' + encodeURIComponent(m.id) }
            return <div key={m.id} className="flex flex-col items-start gap-2">
              <Button type="button" size="sm" variant="outline" className="max-w-full" onClick={() => show(item)}>
                <FileText /><span className="truncate">{m.name}</span>
              </Button>
              {m.pages?.length ? <>
                <span className="text-xs text-muted-foreground">用户选取的页码，摘录内容未经核实</span>
                <div className="flex flex-wrap gap-1">{m.pages.map(page =>
                  <Button key={page} type="button" variant="ghost" size="xs" onClick={() => show({ ...item, initialPage: page })}>
                    第 {page} 页
                  </Button>)}</div>
              </> : <span className="text-xs text-muted-foreground">仅附件信息，未读取正文</span>}
            </div>
          })}
          {source.references && access.brief && access.navigate &&
            <AssistantSources references={source.references} navigate={access.navigate} open={access.brief} />}
        </>}
      </div>
      {preview && <FilePreview {...preview} close={() => show(undefined)} />}
    </SheetContent>
  </Sheet>
}
