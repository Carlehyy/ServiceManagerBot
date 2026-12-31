import { useHubState, hubLink, closeHubDetail, focusRow, useHubHash } from './navigation'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowRight, ChartNoAxesCombined, Clock3, Inbox, ListChecks, RefreshCw, Search, X } from 'lucide-react'
import { toast } from 'sonner'
import { Spinner } from '@/components/spinner'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { DialogContent, AlertDialogContent } from '@/components/dialog-content'
import { EmptyState } from '@/components/layout'
import { QueryState, useLiveQuery } from './LiveList'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { api } from '@/lib/api'
import { closeRoutingItem, getRoutingItem, getSmartRoutingAttentionCount, listRoutingItems, smartRoutingErrorMessage, type ItemFilter,
  type ItemOverview, type RoutingItem, type SmartRoutingAttention, type SmartRoutingView } from './smartRoutingApi'
import { formatRoutingTime } from './smartRoutingFlow'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'
import { Skeleton } from '@/components/ui/skeleton'
import { ItemGrid, ItemStatus, RecentItems } from './RoutingItems'
import { RoutingActivity } from './RoutingActivity'
import { itemCounts } from './activitySeries'
import { filters, RoutingOverview, RoutingSetup, type RoutingDestination } from './RoutingOverview'
import { ProjectLink } from './ProjectLink'
import { CurrentDecision, DecisionDialog } from './DecisionReview'

const kinds = { event: '收到消息', answer: '你的决定', result: '助手反馈', system: '平台记录' }
const loadSyncCount=(_:number,signal:AbortSignal)=>api<{total:number}>('GET','/api/admin/smart-routing/events?pending=1',undefined,{signal})
const loadAttentionCount = (_: number, signal: AbortSignal) => getSmartRoutingAttentionCount(signal)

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
      <DialogHeader className="max-h-[35dvh] shrink-0 overflow-y-auto pe-6">
        <DialogTitle className="line-clamp-3 wrap-anywhere" title={item?.title}>{item?.title ?? '事项进展'}</DialogTitle>
        <DialogDescription className="wrap-anywhere">{item ? Array.from(new Set([item.source, item.threadId, item.ruleName, item.agentName].filter(Boolean))).join(' · ') : '查看消息、决定和处理结果'}</DialogDescription>
      </DialogHeader>
      {!data || error ? <QueryState label="事项进展" error={error} retry={retry} /> : <>
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <ItemStatus item={data.item} processing />{data.item.eventCount} 条消息
          {data.item.wakeAt && <> · {formatRoutingTime(data.item.wakeAt)} 复查</>}
        </div>
        <div className="-mx-1 flex min-h-0 flex-col gap-4 overflow-y-auto overscroll-contain px-1 py-1">
          {data.decision && <CurrentDecision key={data.decision.id} item={data.decision} onChanged={() => { refresh(); retry() }} />}
          <ProjectLink key={id} detail={data} refresh={retry} navigate={navigate} />
          <section className="flex min-w-0 flex-col gap-3" aria-label="处理历程">
            <h3 className="text-sm font-semibold">处理历程</h3>
            {data.history.length ? <ol className="flex flex-col gap-4 border-s ps-3">
              {data.history.map((entry, index) => <li key={index} className="flex min-w-0 flex-col gap-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium">{kinds[entry.kind]}</span>
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {formatRoutingTime(entry.at)}
                  </span>
                </div>
                <p className="wrap-anywhere text-sm leading-relaxed whitespace-pre-wrap">{entry.text}</p>
              </li>)}
            </ol> : <p className="text-sm text-muted-foreground">暂无历程记录</p>}
          </section>
        </div>
        {['waiting', 'decision', 'blocked'].includes(data.item.status) &&
          <DialogFooter className="shrink-0">
            <Button type="button" variant="outline" onClick={() => setConfirm(data.item)}>关闭事项</Button>
          </DialogFooter>}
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

export function IntakeSummary({ overview, select }: { overview?: ItemOverview; select: (filter: ItemFilter) => void }) {
  const decision = overview?.counts.decision ?? 0
  const blocked = overview?.counts.blocked ?? 0
  return <Frame dense spacing="sm" role="region" aria-label="事项概览">
    <FramePanel className="@container">
      {!overview ? <div className="grid grid-cols-2 gap-4 @min-[32rem]:grid-cols-3" role="status" aria-label="正在加载事项概览">
        {[0, 1, 2].map(index => <div className="flex flex-col gap-2" key={index}><Skeleton className="h-4 w-20" /><Skeleton className="h-7 w-12" /></div>)}
      </div> : <dl className="grid grid-cols-2 gap-4 @min-[32rem]:grid-cols-3">
        <div className="flex min-w-0 flex-col gap-1">
          <dt className="flex items-center gap-1.5 font-medium"><ListChecks className="size-4 text-muted-foreground" aria-hidden />需介入</dt>
          <dd className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <span className="text-2xl font-semibold tracking-tight tabular-nums">{decision + blocked}</span>
            <span className="text-xs text-muted-foreground">件</span>
          </dd>
          <dd className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground tabular-nums">
            {decision > 0 ? <Button type="button" size="xs" variant="outline" onClick={() => select('decision')}>{decision} 待决策</Button> : <span>0 待决策</span>}
            {blocked > 0 ? <Button type="button" size="xs" variant="outline" onClick={() => select('blocked')}>{blocked} 受阻</Button> : <span>· 0 受阻</span>}
          </dd>
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          <dt className="flex items-center gap-1.5 font-medium"><Clock3 className="size-4 text-muted-foreground" aria-hidden />跟进中</dt>
          <dd className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <span className="text-2xl font-semibold tracking-tight tabular-nums">{overview.following}</span>
            <span className="text-xs text-muted-foreground">件</span>
          </dd>
          <dd className="text-xs text-muted-foreground tabular-nums">{overview.nextWakeAt ? `下次复查 ${formatRoutingTime(overview.nextWakeAt).slice(5)}` : '暂无复查安排'}</dd>
        </div>
        <div className="col-span-2 flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1 border-t pt-2 @min-[32rem]:col-auto @min-[32rem]:flex-col @min-[32rem]:border-t-0 @min-[32rem]:pt-0">
          <dt className="flex items-center gap-1.5 font-medium"><Inbox className="size-4 text-muted-foreground" aria-hidden />{overview.intake ? '近 24 小时收件' : '事项关联消息'}</dt>
          <dd className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <span className="font-semibold tracking-tight tabular-nums @min-[32rem]:text-2xl">{overview.intake?.received ?? overview.messages}</span>
            <span className="text-xs text-muted-foreground">条</span>
          </dd>
          <dd className="text-xs text-muted-foreground tabular-nums">{overview.intake ? `来自 ${overview.intake.sources} 个来源 · 已去重` : `关联 ${overview.all} 件事项`}</dd>
        </div>
      </dl>}
    </FramePanel>
  </Frame>
}

function GettingStarted({ view, go }: { view: SmartRoutingView; go: (tab: RoutingDestination) => void }) {
  const needsRules = !view.assistant.enabled && !view.rules.some(rule => rule.enabled)
  const needsKey = !view.keys.some(key => key.active)
  const start = needsKey ? { desc: '为工单系统或告警平台创建 Webhook 通道，验证接入地址和密钥。', action: <Button type="button" onClick={() => go('channels')}>接入通道</Button> }
    : !view.agents.length && !view.personal ? { desc: '在助手管理中启用一个自己的助手。', action: <Button asChild><a href="/assistants">助手管理</a></Button> }
    : needsRules ? { desc: '给固定类型的消息指定助手，或交由超级助理判断。', action: <Button type="button" onClick={() => go('rules')}>配置规则</Button> }
    : !view.enabled ? { desc: '开启自动处理后，助手会跟进新消息。', action: <Button type="button" variant="outline" onClick={() => document.getElementById('smart-routing-enabled')?.focus()}>前往开关</Button> }
    : { desc: '收到消息后，可在执行记录查看分派结果和未处理原因。', action: <Button type="button" variant="outline" onClick={() => go('runs')}>执行记录</Button> }

  return <EmptyState icon={<Inbox />} title={needsKey?'接入第一条消息':'还没有处理事项'} {...start} />
}

export function Workbench({ view, onCount, go }: {
  view: SmartRoutingView
  onCount: (total: number) => void
  go: (tab: RoutingDestination) => void
}) {
  const [stats, setStats] = useState(false)
  const [page,setPage]=useHubState<number>('overviewPage',1)
  const [filter, setFilter] = useHubState<ItemFilter>('overviewFilter','all')
  const [epoch, setEpoch] = useState(0)
  const hash=useHubHash()
  const detail=hash.startsWith('#overview/')?hash.split('/')[1]:''
  const setDetail=(id:string)=>id?hubLink('#overview/'+id):closeHubDetail('#overview')
  const lastOpen=useRef('')
  useEffect(()=>{
    if(detail) lastOpen.current=detail
    else if(lastOpen.current){
      focusRow('data-item-action',lastOpen.current,'[aria-label="跟进与结果"]')
      lastOpen.current=''
    }
  },[detail])
  const [decision, setDecision] = useState<SmartRoutingAttention>()
  const [opening, setOpening] = useState('')
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const decisionRequest = useRef<AbortController | undefined>(undefined)
  const list = useRef<HTMLElement>(null)
  const searchInput = useRef<HTMLInputElement>(null)
  const [text,setText]=useHubState<string>('overviewText','')
  const [search,setSearch]=useHubState<string>('overviewSearch','')
  useEffect(() => {
    if (text.trim() === search) return
    const timeout = window.setTimeout(() => { setSearch(text.trim()); setPage(1) }, 250)
    return () => window.clearTimeout(timeout)
  }, [text, search])
  const query = useMemo(() => ({ page, filter, search, tasks: true }), [page, filter, search])
  const { data, latest, error, retry } = useLiveQuery(listRoutingItems, query, epoch)
  const {data:sync}=useLiveQuery(loadSyncCount,0,epoch)
  const { data: attention } = useLiveQuery(loadAttentionCount, 0, epoch)
  const overview = latest?.overview
  const counts = overview && itemCounts(overview)
  useEffect(() => {
    if (attention) onCount(attention.pendingCount)
  }, [attention, onCount])
  useEffect(() => () => decisionRequest.current?.abort(), [])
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
  const openProgress = useCallback((id: string) => {
    decisionRequest.current?.abort()
    setOpening('')
    setDecision(undefined)
    setDetail(id)
  }, [])
  const [discuss, setDiscuss] = useState(false)
  const process = useCallback(async (id: string, discussion = false) => {
    decisionRequest.current?.abort()
    const controller = new AbortController()
    decisionRequest.current = controller
    setOpening(id)
    try {
      const current = await getRoutingItem(id, controller.signal)
      if (controller.signal.aborted) return
      if (current.decision) {
        setDiscuss(discussion)
        setDecision(current.decision)
      } else {
        openProgress(id)
      }
    } catch (caught) {
      if (!controller.signal.aborted) toast.error(smartRoutingErrorMessage(caught, '无法读取当前待办，请稍后重试'))
    } finally {
      if (decisionRequest.current === controller) {
        decisionRequest.current = undefined
        setOpening('')
      }
    }
  }, [openProgress])
  function updateDraft(id: string, value: string | null) {
    setDrafts(current => {
      const next = { ...current }
      if (value === null) delete next[id]
      else next[id] = value
      return next
    })
  }
  const closeDecision = (id: string) => setDecision(current => current?.id === id ? undefined : current)
  return <div className="flex min-w-0 flex-col gap-4">
    {(!error || overview) && <IntakeSummary overview={overview} select={jump} />}
    {filter === 'all' && !search && page === 1 && !!overview?.decisions?.length && (
      <Frame spacing="sm">
        <FrameHeader>
          <FrameTitle role="heading" aria-level={2}>等我决定 · {overview.counts.decision}</FrameTitle>
          <Button type="button" size="sm" variant="ghost" onClick={() => jump('decision')}>查看全部待决策</Button>
        </FrameHeader>
        {overview.decisions.map(row => <FramePanel key={row.id} className="flex flex-wrap items-center gap-3">
          <div className="flex min-w-0 flex-1 basis-64 flex-col gap-1">
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              {row.urgent && <Badge variant="warning-light">紧急</Badge>}
              <span className="truncate">{[row.source, row.agentName, formatRoutingTime(row.createdAt)].filter(Boolean).join(' · ')}</span>
            </div>
            <p className="line-clamp-2 font-medium break-words">{row.question || row.title}</p>
            <p className="line-clamp-2 text-sm break-words text-muted-foreground">{row.recommendation || row.summary}</p>
          </div>
          <div className="flex flex-wrap gap-2">
            {view.personal?.ready && <Button type="button" size="sm" variant="outline" disabled={opening === row.id} onClick={() => void process(row.id, true)}>与我讨论</Button>}
            <Button type="button" size="sm" disabled={opening === row.id} onClick={() => void process(row.id)}>查看并决定</Button>
          </div>
        </FramePanel>)}
      </Frame>
    )}
    {!!sync?.total && <Button asChild variant="outline" className="self-start"><a href="/smart-routing#runs/pending">
      {sync.total} 条消息待同步<ArrowRight data-icon="inline-end" aria-hidden />
    </a></Button>}
    {overview && <Dialog open={stats} onOpenChange={setStats}>
      <DialogContent className="flex flex-col overflow-hidden sm:max-w-6xl">
        <DialogHeader>
          <DialogTitle tabIndex={-1}>处理统计</DialogTitle>
          <DialogDescription>
            {overview.intake ? `近 24 小时从 ${overview.intake.sources} 个来源收到 ${overview.intake.received} 条去重消息。` : '同一事项的多条消息合并统计。'}
          </DialogDescription>
        </DialogHeader>
        <div className="-mx-1 flex min-h-0 flex-col gap-4 overflow-y-auto overscroll-contain px-1 py-1">
          <RoutingOverview overview={overview} select={fromStats} />
          {!!overview.analysis?.length && <Frame dense spacing="sm">
            <FrameHeader><FrameTitle>助理分析 · 近 24 小时</FrameTitle></FrameHeader>
            {overview.analysis.map(g => <FramePanel key={g.tier} className="flex flex-wrap items-center gap-2 tabular-nums">
              <Badge variant="outline">L{g.tier} · {['', '普通', '标准', '复杂'][g.tier]}</Badge>
              <span>{g.total} 轮 · 首次通过 {g.firstPass} · 升级 {g.escalated} · 切换备用 {g.backup} · 未通过 {g.failed}</span>
              <span className="text-xs text-muted-foreground">中位 {(g.p50 / 1000).toFixed(1)} 秒 · P95 {(g.p95 / 1000).toFixed(1)} 秒</span>
              {g.meanReasoning != null && <span className="text-xs text-muted-foreground">平均推理 {g.meanReasoning} tokens（{g.reported} 轮有完整用量）</span>}
            </FramePanel>)}
          </Frame>}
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
    <section className="min-w-0 scroll-mt-4" tabIndex={-1} aria-label="跟进与结果" ref={list}>
      <Frame dense>
        <FrameHeader className="flex-row flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <FrameTitle role="heading" aria-level={2}>跟进与结果</FrameTitle>
            {search && data && <span className="text-xs text-muted-foreground tabular-nums" role="status">{data.total} 件匹配</span>}
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {overview && (overview.all > 0 || (overview.intake?.received ?? 0) > 0) && <Button type="button" size="sm" variant="outline" aria-haspopup="dialog" onClick={() => setStats(true)}>
              <ChartNoAxesCombined data-icon="inline-start" aria-hidden />处理统计
            </Button>}
            <Button type="button" size="sm" variant="outline" onClick={() => { if (error) retry(); refresh() }}><RefreshCw aria-hidden data-icon="inline-start" />刷新</Button>
          </div>
        </FrameHeader>
        <FramePanel className="@container p-0">
          <div className="flex min-w-0 flex-col gap-2 border-b p-3 @min-[19rem]:flex-row @min-[19rem]:items-center @min-[38rem]:flex-wrap @min-[58rem]:justify-between">
            <InputGroup className="w-full min-w-0 @min-[19rem]:flex-1 @min-[38rem]:max-w-72">
              <InputGroupInput ref={searchInput} aria-label="搜索事项" placeholder="标题、来源或助手" maxLength={100} value={text} onChange={e => setText(e.target.value)} />
              <InputGroupAddon><Search aria-hidden /></InputGroupAddon>
              {text && <InputGroupAddon align="inline-end">
                <InputGroupButton type="button" size="icon-xs" aria-label="清空搜索" onClick={() => {
                  setText('')
                  setSearch('')
                  setPage(1)
                  searchInput.current?.focus()
                }}><X aria-hidden /></InputGroupButton>
              </InputGroupAddon>}
            </InputGroup>
            <div className="min-w-0 @min-[19rem]:max-w-[48%] @min-[38rem]:hidden">
              <Select value={filter} onValueChange={value => select(value as ItemFilter)}>
                <SelectTrigger className="w-full" aria-label="按事项状态筛选"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {Object.entries(filters).map(([key, label]) => <SelectItem key={key} value={key}>
                    {label}{counts && !search && ` · ${counts[key as ItemFilter]} 件`}
                  </SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <Tabs value={filter} onValueChange={value => select(value as ItemFilter)} className="hidden min-w-0 overflow-x-auto overflow-y-hidden @min-[38rem]:flex @min-[38rem]:basis-full @min-[58rem]:basis-auto">
              <TabsList variant="line" aria-label="按事项状态筛选" className="gap-3">
                {Object.entries(filters).map(([key, label]) => <TabsTrigger value={key} key={key}>{label}
                  {counts && !search && <Badge variant={key === filter ? 'invert' : 'secondary'} radius="full">{counts[key as ItemFilter]}</Badge>}
                </TabsTrigger>)}
              </TabsList>
            </Tabs>
          </div>
          {error || !data ? <div className="p-4"><QueryState label="事项" error={error} retry={retry} /></div> : data.items.length ?
            <ItemGrid data={data} open={openProgress} process={process} opening={opening} go={next => { setPage(next); focusList() }} /> :
            search || filter !== 'all' ? <EmptyState icon={<Inbox />} title="没有匹配的事项"
              desc="试试其他关键词或恢复全部事项。"
              action={<Button variant="outline" type="button" onClick={all}>清空筛选</Button>} /> :
            <GettingStarted view={view} go={go} />}
        </FramePanel>
      </Frame>
    </section>
    {decision && <DecisionDialog discuss={discuss} key={decision.id} item={decision} close={() => closeDecision(decision.id)} onAnswered={() => closeDecision(decision.id)}
      returnFocusTo={() => {
        const actions = list.current?.querySelectorAll<HTMLButtonElement>(`[data-item-action="${CSS.escape(decision.itemId ?? '')}"]`)
        return Array.from(actions ?? []).find(button => button.getClientRects().length > 0) ?? list.current
      }} onChanged={refresh} onOpen={openProgress}
      reply={drafts[decision.id] ?? null} setReply={value => updateDraft(decision.id, value)} />}
    {detail && <Timeline id={detail} refresh={refresh} close={() => setDetail('')} />}
  </div>
}
