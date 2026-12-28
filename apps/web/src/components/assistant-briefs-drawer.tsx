import { lazy, Suspense, useRef, useState } from 'react'
import { X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Sheet, SheetClose, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Skeleton } from '@/components/ui/skeleton'
import { SMART_ROUTING_CHANGED_EVENT } from '@/pages/admin/smart-routing/smartRoutingApi'

const AssistantBriefs = lazy(() => import('./assistant-briefs').then(module => ({ default: module.AssistantBriefs })))
const Timeline = lazy(() => import('@/pages/admin/smart-routing/Workbench').then(module => ({ default: module.Timeline })))

export function AssistantBriefsDrawer({ username, trigger, close, ask }: {
  username: string; trigger: HTMLElement; close: () => void; ask: (question: string) => void
}) {
  const [detail, setDetail] = useState('')
  const title = useRef<HTMLHeadingElement>(null)
  const openingAssistant = useRef(false)

  return <Sheet open onOpenChange={open => { if (!open) close() }}>
    <SheetContent className="overflow-hidden data-[side=right]:w-full data-[side=right]:sm:max-w-xl" showCloseButton={false}
      onOpenAutoFocus={event => { event.preventDefault(); title.current?.focus() }}
      onCloseAutoFocus={event => {
        event.preventDefault()
        if (!openingAssistant.current && trigger.isConnected) trigger.focus()
      }}>
      <SheetHeader className="shrink-0 flex-row items-start justify-between gap-2">
        <div className="flex flex-col gap-0.5">
          <SheetTitle ref={title} tabIndex={-1}>工作简报</SheetTitle>
          <SheetDescription>按日期查看晨报和晚报。</SheetDescription>
        </div>
        <SheetClose asChild>
          <Button type="button" size="icon-sm" variant="ghost" aria-label="关闭工作简报"><X aria-hidden /></Button>
        </SheetClose>
      </SheetHeader>
      <div className="flex min-h-0 flex-1 flex-col px-3 pb-3">
        <Suspense fallback={<div className="flex flex-col gap-3 p-1" role="status" aria-label="正在加载工作简报">
          <Skeleton className="h-8 w-1/2" />
          <Skeleton className="h-24 w-full" />
        </div>}>
          <AssistantBriefs username={username} open={setDetail} navigate={close} ask={question => {
            openingAssistant.current = true
            close()
            ask(question)
          }} />
          {detail && <Timeline id={detail} close={() => setDetail('')} navigate={close}
            refresh={() => window.dispatchEvent(new Event(SMART_ROUTING_CHANGED_EVENT))} />}
        </Suspense>
      </div>
    </SheetContent>
  </Sheet>
}
