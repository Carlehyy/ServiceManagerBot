import { useMemo, useRef, useState } from 'react'
import { Bot, Clock3, Inbox, RefreshCw, Workflow, MessagesSquare, ChevronRight } from 'lucide-react'
import { toast } from 'sonner'
import { Spinner } from '@/components/spinner'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { DialogContent, AlertDialogContent } from '@/components/dialog-content'
import { EmptyState } from '@/components/layout'
import { Pages, QueryState, useLiveQuery } from './LiveList'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { closeRoutingItem, smartRoutingErrorMessage, getRoutingItem, listRoutingItems, type ItemFilter, type RoutingItem, type SmartRoutingView } from './smartRoutingApi'
import { formatRoutingTime } from './smartRoutingFlow'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { Separator } from '@/components/ui/separator'
import { filters, RoutingOverview, RoutingSetup, SourceChart, type RoutingDestination } from './RoutingOverview'
import { AttentionPanel } from './AttentionPanel'

const stages = {
  queued: '排队中', running: '处理中', decision: '等你决定', waiting: '等待复查',
  completed: '已完成', blocked: '受阻', closed: '已关闭',
}
const kinds = { event: '收到消息', answer: '你的决定', result: '助手反馈', system: '平台记录' }

function ItemStatus({ item }: { item: RoutingItem }) {
  const variant = item.status === 'blocked' ? 'destructive-light' : item.status === 'decision' ? 'warning-light' : 'outline'
  return <Badge variant={variant}>{stages[item.status]}</Badge>
}

function Timeline({ id, close, refresh }: { id: string; close: () => void; refresh: () => void }) {
  const [confirm, setConfirm] = useState<RoutingItem | null>(null)
  const [pending, setPending] = useState(false)
  const { data, error, retry } = useLiveQuery(getRoutingItem, id, 0)
  const item = data?.item
  async function stop(target: RoutingItem) {
    setPending(true)
    try {
      await closeRoutingItem(target.id, target.updatedAt)
      toast.success('事项已关闭')
      refresh()
      close()
    } catch (caught) {
      toast.error(smartRoutingErrorMessage(caught, '未能关闭事项，请稍后重试'))
      retry()
    } finally {
      setPending(false)
      setConfirm(null)
    }
  }
  return <Dialog open onOpenChange={open => { if (!open) close() }}>
    <DialogContent className="flex flex-col overflow-hidden sm:max-w-xl">
      <DialogHeader className="shrink-0">
        <DialogTitle className="line-clamp-2 break-all">{item?.title ?? '事项进展'}</DialogTitle>
        <DialogDescription className="break-all">{item ? [item.source, item.threadId, item.ruleName, item.agentName].filter(Boolean).join(' · ') : '查看消息、决定和处理结果'}</DialogDescription>
      </DialogHeader>
      {!data || error ? <QueryState label="事项进展" error={error} retry={retry} /> : <>
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <ItemStatus item={data.item} />{data.item.eventCount} 条消息
          {data.item.wakeAt && <> · {formatRoutingTime(data.item.wakeAt)} 复查</>}
        </div>
        <ol className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto" aria-label="处理历程">
          {data.history.map((entry, index) => <li key={index} className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium">{kinds[entry.kind]}</span>
              <span className="text-xs text-muted-foreground tabular-nums">{formatRoutingTime(entry.at)}</span>
            </div>
            <p className="text-sm break-all whitespace-pre-wrap">{entry.text}</p>
          </li>)}
        </ol>
        {['waiting', 'decision', 'blocked'].includes(data.item.status) &&
          <Button type="button" variant="outline" className="self-end" onClick={() => setConfirm(data.item)}>关闭事项</Button>}
        <AlertDialog open={!!confirm} onOpenChange={open => { if (!open && !pending) setConfirm(null) }}>
          <AlertDialogContent size="sm">
            <AlertDialogHeader>
              <AlertDialogTitle>关闭事项？</AlertDialogTitle>
              <AlertDialogDescription>停止后续复查，移除相关待办。处理记录仍可查看。</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel variant="ghost" disabled={pending}>取消</AlertDialogCancel>
              <AlertDialogAction variant="destructive" disabled={pending} onClick={event => {
                event.preventDefault()
                if (confirm) void stop(confirm)
              }}>{pending && <Spinner data-icon="inline-start" />}确认关闭</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </>}
    </DialogContent>
  </Dialog>
}

function ItemRow({ item, open }: { item: RoutingItem; open: () => void }) {
  return <li className="flex min-w-0 flex-wrap items-center gap-3 py-3 sm:flex-nowrap">
    <div className="flex min-w-0 flex-1 basis-full flex-col gap-1 sm:basis-0">
      <div className="flex min-w-0 items-center gap-2">
        <ItemStatus item={item} /><span className="truncate font-medium" title={item.title}>{item.title}</span>
      </div>
      {item.summary && <p className="line-clamp-2 break-all text-muted-foreground">{item.summary}</p>}
      <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
        <span className="truncate">{[item.source, item.threadId].filter(Boolean).join(' / ')}</span>
        <span className="flex shrink-0 items-center gap-1 tabular-nums"><MessagesSquare className="size-3" aria-hidden />{item.eventCount} 条消息</span>
      </div>
    </div>
    <div className="flex min-w-0 flex-1 flex-col gap-1 sm:max-w-48">
      <span className="flex min-w-0 items-center gap-1">
        <Bot className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <span className="truncate" title={item.agentName ?? item.ruleName}>{item.agentName ?? item.ruleName}</span>
      </span>
      <span className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground tabular-nums">
        {item.wakeAt ? <><Clock3 className="size-3" aria-hidden />{formatRoutingTime(item.wakeAt)} 复查</> : formatRoutingTime(item.updatedAt)}
      </span>
    </div>
    <Button type="button" variant="ghost" size="sm" onClick={open}>进展<ChevronRight data-icon="inline-end" aria-hidden /></Button>
  </li>
}

function GettingStarted({ view, go }: { view: SmartRoutingView; go: (tab: RoutingDestination) => void }) {
  const needsRules = !view.assistant.enabled && !view.rules.some(rule => rule.enabled)
  const needsKey = !view.keys.some(key => key.active)
  const start = !view.agents.length ? { desc: '在助手管理中启用一个自己的助手。', action: <Button asChild><a href="/assistants">助手管理</a></Button> }
    : needsRules ? { desc: '先选择超级助理，或通过规则把消息交给指定助手。', action: <Button type="button" onClick={() => go('assistant')}>配置助理</Button> }
    : needsKey ? { desc: '签发密钥，让外部系统向这里投递消息。', action: <Button type="button" onClick={() => go('webhook')}>接入消息</Button> }
    : !view.enabled ? { desc: '开启自动处理后，助手会跟进新消息。', action: <Button type="button" variant="outline" onClick={() => document.getElementById('smart-routing-enabled')?.focus()}>前往开关</Button> }
    : { desc: '接入已就绪。收到消息后，这里会显示各来源的事项数量。' }

  return <EmptyState icon={<Inbox />} title="还没有处理事项" {...start} />
}

export function Workbench({ view, onCount, go }: {
  view: SmartRoutingView
  onCount: (total: number) => void
  go: (tab: RoutingDestination) => void
}) {
  const [page, setPage] = useState(1)
  const [filter, setFilter] = useState<ItemFilter>('all')
  const [epoch, setEpoch] = useState(0)
  const [detail, setDetail] = useState('')
  const list = useRef<HTMLElement>(null)
  const query = useMemo(() => ({ page, filter }), [page, filter])
  const { data, latest, error, retry } = useLiveQuery(listRoutingItems, query, epoch)
  const overview = error ? undefined : latest?.overview
  const refresh = () => setEpoch(n => n + 1)
  const select = (value: ItemFilter) => {
    setFilter(value)
    setPage(1)
  }
  const focusList = () => {
    list.current?.focus({ preventScroll: true })
    list.current?.scrollIntoView({ block: 'start' })
  }
  return <div className="flex min-w-0 flex-col gap-4">
    {!error && overview?.all !== 0 && <RoutingOverview overview={overview} select={value => { select(value); focusList() }} />}
    <Frame spacing="sm">
      <div className="grid min-w-0 grid-cols-1 gap-2 lg:grid-cols-[minmax(0,2fr)_minmax(18rem,1fr)]">
        <AttentionPanel onChanged={refresh} onOpen={setDetail} epoch={epoch} onCount={onCount}
          idle={!overview ? <QueryState label="事项概览" error={error} retry={retry} /> : overview.all ?
            <SourceChart overview={overview} /> : <GettingStarted view={view} go={go} />} />
        <RoutingSetup view={view} go={go} />
      </div>
      {(overview?.all !== 0 || filter !== 'all') && <section className="flex min-w-0 scroll-mt-4 flex-col" tabIndex={-1}
        aria-label="跟进与结果" ref={list}>
        <FrameHeader className="flex-row flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Workflow className="size-4" aria-hidden />
            <FrameTitle role="heading" aria-level={2}>跟进与结果</FrameTitle>
            {overview && <Badge variant="outline" radius="full">{filter !== 'all' && data ? `${data.total} / ${overview.all}` : overview.all}</Badge>}
          </div>
          <Button type="button" variant="outline" size="sm" onClick={refresh}><RefreshCw aria-hidden data-icon="inline-start" />刷新</Button>
        </FrameHeader>
        <FramePanel className="flex min-w-0 flex-col gap-3">
          <ToggleGroup type="single" value={filter} spacing={1} size="sm" aria-label="按事项状态筛选"
            className="grid w-full grid-cols-3 sm:flex sm:w-fit sm:flex-wrap" onValueChange={value => { if (value) select(value as ItemFilter) }}>
            {Object.entries(filters).map(([key, label]) => <ToggleGroupItem value={key} key={key}>{label}</ToggleGroupItem>)}
          </ToggleGroup>
          <Separator />
          {!data || error ? <QueryState label="事项" error={error} retry={retry} /> : !data.items.length ?
            <EmptyState icon={<Inbox />} title={`暂无${filters[filter]}事项`}
              action={<Button variant="outline" type="button" onClick={() => select('all')}>查看全部</Button>} /> :
            <ul className="flex min-w-0 flex-col divide-y" aria-label="跟进与结果">
              {data.items.map(item => <ItemRow key={item.id} item={item} open={() => setDetail(item.id)} />)}
            </ul>}
        </FramePanel>
        {data && <Pages page={page} total={data.total} pageSize={data.pageSize} go={next => { setPage(next); focusList() }} />}
      </section>}
    </Frame>
    {detail && <Timeline id={detail} refresh={refresh} close={() => setDetail('')} />}
  </div>
}
