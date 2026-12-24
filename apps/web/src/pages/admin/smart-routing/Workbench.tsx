import { useEffect, useMemo, useRef, useState } from 'react'
import { Inbox, RefreshCw, Search, X } from 'lucide-react'
import { toast } from 'sonner'
import { Spinner } from '@/components/spinner'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { DialogContent, AlertDialogContent } from '@/components/dialog-content'
import { EmptyState } from '@/components/layout'
import { QueryState, useLiveQuery } from './LiveList'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameDescription, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { closeRoutingItem, smartRoutingErrorMessage, getRoutingItem, listRoutingItems, type ItemFilter, type RoutingItem, type SmartRoutingView } from './smartRoutingApi'
import { formatRoutingTime } from './smartRoutingFlow'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { ItemGrid, ItemStatus, RecentItems } from './RoutingItems'
import { RoutingActivity } from './RoutingActivity'
import { itemCounts } from './activitySeries'
import { filters, RoutingOverview, RoutingSetup, type RoutingDestination } from './RoutingOverview'
import { AttentionPanel } from './AttentionPanel'

const kinds = { event: '收到消息', answer: '你的决定', result: '助手反馈', system: '平台记录' }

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
  const [text, setText] = useState('')
  const [search, setSearch] = useState('')
  useEffect(() => {
    if (text.trim() === search) return
    const timeout = window.setTimeout(() => { setSearch(text.trim()); setPage(1) }, 250)
    return () => window.clearTimeout(timeout)
  }, [text, search])
  const query = useMemo(() => ({ page, filter, search }), [page, filter, search])
  const { data, latest, error, retry } = useLiveQuery(listRoutingItems, query, epoch)
  const overview = latest?.overview
  const counts = overview && itemCounts(overview)
  useEffect(() => {
    if (data && page > 1 && !data.items.length) setPage(Math.max(1, Math.ceil(data.total / data.pageSize)))
  }, [data, page])
  const refresh = () => setEpoch(n => n + 1)
  const select = (value: ItemFilter) => { setFilter(value); setPage(1) }
  const focusList = () => {
    list.current?.focus({ preventScroll: true })
    list.current?.scrollIntoView({ block: 'start' })
  }
  const jump = (value: ItemFilter) => {
    setText('')
    setSearch('')
    select(value)
    focusList()
  }
  const all = () => jump('all')
  return <div className="flex min-w-0 flex-col gap-4">
    <AttentionPanel onChanged={refresh} onOpen={setDetail} epoch={epoch} onCount={onCount} />
    {error && <QueryState label="事项" error={error} retry={retry} />}
    {!error && <RoutingOverview overview={overview} select={jump} />}
    <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-[minmax(0,2.05fr)_minmax(18rem,1fr)]">
      {overview && !error ? <RoutingActivity overview={overview} refresh={refresh} showRuns={() => go('runs')} showItems={all} />
        : !error && <Frame dense><FramePanel><QueryState label="处理动态" error="" retry={retry} /></FramePanel></Frame>}
      <div className={overview?.all === 0 ? 'flex min-w-0 flex-col gap-4 max-lg:order-first' : 'flex min-w-0 flex-col gap-4'}>
        {overview && !error && (overview.all > 0 ?
          <RecentItems overview={overview} open={setDetail} showAll={all} /> :
          <Frame dense className="min-w-0">
            <FrameHeader><FrameTitle>开始使用</FrameTitle></FrameHeader>
            <FramePanel><GettingStarted view={view} go={go} /></FramePanel>
          </Frame>)}
        <RoutingSetup view={view} go={go} />
      </div>
    </div>
    {!error && <section className="min-w-0 scroll-mt-4" tabIndex={-1} aria-label="跟进与结果" ref={list}>
      <Frame dense>
        <FrameHeader className="flex-row flex-wrap items-center justify-between gap-2">
          <div><FrameTitle role="heading" aria-level={2}>跟进与结果</FrameTitle>
            <FrameDescription>优先显示未结束的事项</FrameDescription></div>
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" onClick={refresh}><RefreshCw aria-hidden data-icon="inline-start" />刷新</Button>
            <Button type="button" onClick={() => go('runs')}>执行记录</Button>
          </div>
        </FrameHeader>
        <FramePanel className="p-0">
          <Tabs value={filter} onValueChange={value => select(value as ItemFilter)} className="overflow-x-auto overflow-y-hidden border-b px-3 py-1">
            <TabsList variant="line" aria-label="按事项状态筛选" className="gap-3">
              {Object.entries(filters).map(([key, label]) => <TabsTrigger value={key} key={key}>{label}
                {counts && <Badge variant={key === filter ? 'invert' : 'secondary'} radius="full">{counts[key as ItemFilter]}</Badge>}
              </TabsTrigger>)}
            </TabsList>
          </Tabs>
          <div className="flex items-center gap-2 border-b px-4 py-3">
            <InputGroup className="min-w-0 flex-1 sm:max-w-72">
              <InputGroupInput aria-label="搜索事项" placeholder="搜索标题、来源或助手" maxLength={100} value={text} onChange={e => setText(e.target.value)} />
              <InputGroupAddon><Search aria-hidden /></InputGroupAddon>
            </InputGroup>
            {text && <Button type="button" size="icon" variant="ghost" aria-label="清空搜索" onClick={() => setText('')}><X aria-hidden /></Button>}
            {search && data && <span className="text-xs text-muted-foreground" role="status">{data.total} 件匹配</span>}
          </div>
          {!data ? <div className="p-4"><QueryState label="事项" error="" retry={retry} /></div> : data.items.length ?
            <ItemGrid data={data} open={setDetail} go={next => { setPage(next); focusList() }} /> :
            search || filter !== 'all' ? <EmptyState icon={<Inbox />} title="没有匹配的事项"
              action={<Button variant="outline" type="button" onClick={all}>查看全部</Button>} /> :
            <EmptyState icon={<Inbox />} title="暂无事项" action={<Button type="button" variant="outline" onClick={() => go('runs')}>查看执行记录</Button>} />}
        </FramePanel>
      </Frame>
    </section>}
    {detail && <Timeline id={detail} refresh={refresh} close={() => setDetail('')} />}
  </div>
}
