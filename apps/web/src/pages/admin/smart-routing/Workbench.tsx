import { useEffect, useMemo, useRef, useState } from 'react'
import { ChartNoAxesCombined, Inbox, RefreshCw, Search, X } from 'lucide-react'
import { toast } from 'sonner'
import { Spinner } from '@/components/spinner'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { DialogContent, AlertDialogContent } from '@/components/dialog-content'
import { EmptyState } from '@/components/layout'
import { QueryState, useLiveQuery } from './LiveList'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { closeRoutingItem, smartRoutingErrorMessage, getRoutingItem, listRoutingItems, type ItemFilter, type RoutingItem, type SmartRoutingView } from './smartRoutingApi'
import { formatRoutingTime } from './smartRoutingFlow'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { ItemGrid, ItemStatus, RecentItems } from './RoutingItems'
import { RoutingActivity } from './RoutingActivity'
import { itemCounts } from './activitySeries'
import { filters, RoutingOverview, RoutingSetup, type RoutingDestination } from './RoutingOverview'
import { ProjectLink } from './ProjectLink'
import { AttentionPanel, CurrentDecision } from './AttentionPanel'

const kinds = { event: '收到消息', answer: '你的决定', result: '助手反馈', system: '平台记录' }

export function Timeline({ id, close, refresh, navigate }: { navigate?: () => void; id: string; close: () => void; refresh: () => void }) {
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
        <DialogDescription className="break-all">{item ? Array.from(new Set([item.source, item.threadId, item.ruleName, item.agentName].filter(Boolean))).join(' · ') : '查看消息、决定和处理结果'}</DialogDescription>
      </DialogHeader>
      {!data || error ? <QueryState label="事项进展" error={error} retry={retry} /> : <>
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <ItemStatus item={data.item} processing />{data.item.eventCount} 条消息
          {data.item.wakeAt && <> · {formatRoutingTime(data.item.wakeAt)} 复查</>}
        </div>
        <div className="flex min-h-0 flex-col gap-4 overflow-y-auto">
          {data.decision && <CurrentDecision key={data.decision.id} item={data.decision} onChanged={() => { refresh(); retry() }} />}
          <ProjectLink key={id} detail={data} refresh={retry} navigate={navigate} />
        <ol className="flex flex-col gap-4" aria-label="处理历程">
          {data.history.map((entry, index) => <li key={index} className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium">{kinds[entry.kind]}</span>
              <span className="text-xs text-muted-foreground tabular-nums">{formatRoutingTime(entry.at)}</span>
            </div>
            <p className="text-sm break-all whitespace-pre-wrap">{entry.text}</p>
          </li>)}
        </ol>
        </div>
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
  const start = needsKey ? { desc: '为工单系统或告警平台创建 Webhook 通道，验证接入地址和密钥。', action: <Button type="button" onClick={() => go('channels')}>接入通道</Button> }
    : !view.agents.length && !view.personal ? { desc: '在助手管理中启用一个自己的助手。', action: <Button asChild><a href="/assistants">助手管理</a></Button> }
    : needsRules ? { desc: '给固定类型的消息指定助手，或交由超级助理判断。', action: <Button type="button" onClick={() => go('rules')}>配置规则</Button> }
    : !view.enabled ? { desc: '开启自动处理后，助手会跟进新消息。', action: <Button type="button" variant="outline" onClick={() => document.getElementById('smart-routing-enabled')?.focus()}>前往开关</Button> }
    : { desc: '收到消息后，可在执行记录查看分派结果和未处理原因。', action: <Button type="button" variant="outline" onClick={() => go('runs')}>执行记录</Button> }

  return <EmptyState icon={<Inbox />} title="还没有处理事项" {...start} />
}

export function Workbench({ view, onCount, go }: {
  view: SmartRoutingView
  onCount: (total: number) => void
  go: (tab: RoutingDestination) => void
}) {
  const [stats, setStats] = useState(false)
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
  const query = useMemo(() => ({ page, filter, search, tasks: true }), [page, filter, search])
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
  const fromStats = (value: ItemFilter) => {
    setStats(false)
    requestAnimationFrame(() => jump(value))
  }
  return <div className="flex min-w-0 flex-col gap-4">
    <AttentionPanel onChanged={refresh} onOpen={setDetail} epoch={epoch} onCount={onCount} />
    {error && <QueryState label="事项" error={error} retry={retry} />}
    {!error && overview && <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        {overview.intake && <span>近 24 小时从 {overview.intake.sources} 个来源收到 <strong className="tabular-nums">{overview.intake.received}</strong> 条消息</span>}
        <Button type="button" size="sm" variant="ghost" onClick={() => go('runs')}>查看去向</Button>
        {!view.enabled && <span className="text-xs text-muted-foreground">自动处理已暂停，新消息仅留记录</span>}
      </div>
      {overview.all > 0 && <div className="flex flex-wrap items-center gap-3">
        <span className="text-xs text-muted-foreground">{overview.counts.queued} 件排队 · {overview.counts.running} 件处理中 · {overview.counts.waiting} 件待复查</span>
        <Button type="button" size="sm" variant="outline" onClick={() => setStats(true)}>
          <ChartNoAxesCombined data-icon="inline-start" aria-hidden />处理统计
        </Button>
      </div>}
    </div>}
    {!error && overview?.all === 0 && <div className="grid min-w-0 gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(18rem,1fr)]">
      <Frame dense><FramePanel><GettingStarted view={view} go={go} /></FramePanel></Frame>
      <RoutingSetup view={view} go={go} />
    </div>}
    {overview && <Dialog open={stats} onOpenChange={setStats}>
      <DialogContent className="flex flex-col overflow-hidden sm:max-w-6xl">
        <DialogHeader>
          <DialogTitle tabIndex={-1}>处理统计</DialogTitle>
          <DialogDescription>同一事项的多条消息合并统计，点击指标可查看对应事项。</DialogDescription>
        </DialogHeader>
        <div className="flex min-h-0 flex-col gap-4 overflow-y-auto">
          <RoutingOverview overview={overview} select={fromStats} />
          <div className="grid min-w-0 gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(18rem,1fr)]">
            <RoutingActivity overview={overview} refresh={refresh} showRuns={() => go('runs')} showItems={() => fromStats('all')} />
            <div className="flex min-w-0 flex-col gap-4">
              <RecentItems overview={overview} open={id => { setStats(false); setDetail(id) }} showAll={() => fromStats('all')} />
              <RoutingSetup view={view} go={go} />
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>}
    {!error && overview?.all !== 0 && <section className="min-w-0 scroll-mt-4" tabIndex={-1} aria-label="跟进与结果" ref={list}>
      <Frame dense>
        <FrameHeader className="flex-row flex-wrap items-center justify-between gap-2">
          <FrameTitle role="heading" aria-level={2}>跟进与结果</FrameTitle>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <InputGroup className="min-w-36 flex-1 sm:w-64 sm:flex-none">
              <InputGroupInput aria-label="搜索事项" placeholder="搜索标题、来源或助手" maxLength={100} value={text} onChange={e => setText(e.target.value)} />
              <InputGroupAddon><Search aria-hidden /></InputGroupAddon>
            </InputGroup>
            {text && <Button type="button" size="icon" variant="ghost" aria-label="清空搜索" onClick={() => setText('')}><X aria-hidden /></Button>}
            {search && data && <span className="text-xs text-muted-foreground" role="status">{data.total} 件匹配</span>}
            <Button type="button" variant="outline" onClick={refresh}><RefreshCw aria-hidden data-icon="inline-start" />刷新</Button>
          </div>
        </FrameHeader>
        <FramePanel className="@container p-0">
          <div className="border-b p-3 @min-[38rem]:hidden">
            <Select value={filter} onValueChange={value => select(value as ItemFilter)}>
              <SelectTrigger className="w-full" aria-label="按事项状态筛选"><SelectValue /></SelectTrigger>
              <SelectContent>
                {Object.entries(filters).map(([key, label]) => <SelectItem key={key} value={key}>
                  {label}{counts && ` · ${counts[key as ItemFilter]} 件`}
                </SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <Tabs value={filter} onValueChange={value => select(value as ItemFilter)} className="hidden overflow-x-auto overflow-y-hidden border-b px-3 py-1 @min-[38rem]:flex">
            <TabsList variant="line" aria-label="按事项状态筛选" className="gap-3">
              {Object.entries(filters).map(([key, label]) => <TabsTrigger value={key} key={key}>{label}
                {counts && <Badge variant={key === filter ? 'invert' : 'secondary'} radius="full">{counts[key as ItemFilter]}</Badge>}
              </TabsTrigger>)}
            </TabsList>
          </Tabs>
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
