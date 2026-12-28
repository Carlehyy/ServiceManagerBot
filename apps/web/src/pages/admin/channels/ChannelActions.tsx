import { Plug, Plus, Search } from 'lucide-react'
import { EmptyState } from '@/components/layout'
import { DialogContent } from '@/components/dialog-content'
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardTitle } from '@/components/ui/card'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Spinner } from '@/components/ui/spinner'
import { ChannelLogo } from './ChannelLogo'
import { sources, type Kind } from './channelApi'

export function ChannelSourcePicker({ open, kinds, onOpenChange, select, afterClose }: {
  open: boolean
  kinds: Kind[]
  onOpenChange: (open: boolean) => void
  select: (kind: Kind) => void
  afterClose: () => void
}) {
  return <Sheet open={open} onOpenChange={onOpenChange}>
    <SheetContent className="data-[side=right]:w-full data-[side=right]:sm:max-w-md"
      onCloseAutoFocus={event => { event.preventDefault(); afterClose() }}>
      <SheetHeader className="shrink-0 border-b pe-12">
        <SheetTitle>添加通道</SheetTitle>
        <SheetDescription>选择一个消息来源，接下来绑定处理助手。</SheetDescription>
      </SheetHeader>
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overscroll-contain px-4 py-2">
        {kinds.map(kind => <Card key={kind} size="sm">
          <CardContent className="flex min-w-0 items-center gap-3">
            <ChannelLogo kind={kind} />
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <CardTitle>{sources[kind].name}</CardTitle>
              <p className="text-xs text-muted-foreground wrap-anywhere">{sources[kind].description}</p>
            </div>
            <Button type="button" size="sm" variant="outline" aria-label={'接入' + sources[kind].name} onClick={() => select(kind)}>
              <Plus data-icon="inline-start" />接入
            </Button>
          </CardContent>
        </Card>)}
        {!kinds.length && <EmptyState icon={<Search />} title="所有来源均已配置" />}
      </div>
    </SheetContent>
  </Sheet>
}

export type ChannelTest = {
  kind: Kind
  result?: { ok: true; message: string } | { ok: false; message: string }
}

export function ChannelTestDialog({ state, close, retry, returnFocusTo }: {
  state: ChannelTest
  close: () => void
  retry: () => void
  returnFocusTo: () => HTMLElement | null
}) {
  const { kind, result } = state
  return <Dialog open onOpenChange={open => { if (!open) close() }}>
    <DialogContent returnFocusTo={returnFocusTo}>
      <DialogHeader>
        <DialogTitle>{kind === 'webhook' ? '测试 Webhook 助手' : '测试' + sources[kind].name + '连接'}</DialogTitle>
        <DialogDescription>{kind === 'webhook' ? '检查所绑定助手的连接。' : '检查已保存的接入配置和处理助手。'}</DialogDescription>
      </DialogHeader>
      {!result ? <Alert variant="info" role="status"><Spinner /><AlertTitle>正在测试</AlertTitle></Alert>
        : <Alert variant={result.ok ? 'success' : 'destructive'} role="status">
          <AlertTitle>{result.ok ? '测试通过' : '测试失败'}</AlertTitle>
          <AlertDescription>{result.message}</AlertDescription>
        </Alert>}
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={close}>关闭</Button>
        {result && !result.ok && <Button type="button" onClick={retry}><Plug data-icon="inline-start" />重新测试</Button>}
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
