import { lazy, Suspense, useContext, useEffect, useEffectEvent, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react'
import { ArrowLeft, ChevronRight, ChevronUp, Download, Eye, FolderOpen, History, Maximize2, Minimize2, Minus, Settings, SquarePen, X, type LucideIcon } from 'lucide-react'
import { toast } from 'sonner'
import { api, ApiError } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Separator } from '@/components/ui/separator'
import { Skeleton } from '@/components/ui/skeleton'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { Alert, AlertDescription } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { Spinner } from '@/components/spinner'
import { DecisionSlot } from '@/pages/admin/smart-routing/decisionSlot'
import { ChatNoticeSlot, transcriptSpace } from '@/pages/admin/smart-routing/ChatNoticeSlot'
import { isStrategyIntent } from '@/pages/admin/smart-routing/smartRoutingFlow'
import { StrategyPlan } from '@/pages/admin/smart-routing/StrategyPlan'
import { AssistantCat } from '../assistant-cat'
import { AssistantPreview, usePreviewDock } from '../assistant-artifacts'
import { useAssistantEntrance, type useAssistantWindow } from '../assistant-window'
import { ConversationList } from '../assistant-conversation'
import { AssistantSession } from '../assistant-session'
import { FollowUps, Remove } from '../assistant-learning'
import { ComputerDialog } from '../computer-actions'
import { ChatNotices } from '../assistant-chat-replies'
import type { Space, WorkspaceProps } from '../personal-assistant'
import { AssistantComposer } from './AssistantComposer'
import { AssistantWelcome } from './AssistantWelcome'
import { AssistantTurn, RunningTurn } from './AssistantTurn'
import type { AssistantMessage } from '../assistant-context'
import { AssistantContext } from './AssistantContext'
import { AssistantMenu, AssistantNavigation } from './AssistantNavigation'
import {
  MessageScroller, MessageScrollerButton, MessageScrollerContent, MessageScrollerItem,
  MessageScrollerProvider, MessageScrollerViewport,
} from '@/components/ui/message-scroller'
import { requestId } from '@/lib/request-id'
import { editDraft, readDrafts, reconcileDrafts, saveDrafts } from '@/lib/assistantDrafts'
import { lastAssistantRoom, rememberAssistantRoom, restoreAssistantRoom } from '@/lib/assistantRoom'
import { recoverAssistantTurn, type SendingTurn } from '@/lib/assistantTurn'

const AssistantItems = lazy(() => import('../assistant-items').then(m => ({ default: m.AssistantItems })))
const url = '/api/personal-assistant'

function download(file: Space['files'][number]) {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([file.text], { type: 'text/plain;charset=utf-8' }))
  a.download = file.name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
}

function WindowAction({ label, icon: Icon, onClick, disabled }: {
  label: string; icon: LucideIcon; onClick: () => void; disabled?: boolean
}) {
  return <Tooltip>
    <TooltipTrigger asChild>
      <Button type="button" variant="ghost" size="icon-sm" className="text-muted-foreground" aria-label={label} disabled={disabled} onClick={onClick}>
        <Icon aria-hidden="true" />
      </Button>
    </TooltipTrigger>
    <TooltipContent>{label}</TooltipContent>
  </Tooltip>
}

export default function Workspace({ linkedRoom, briefRequest, clearBriefRequest, username, displayName, assistantName, openSettings, mode, setMode, title, close, status, track, layoutControls, origin, refreshStatus }: WorkspaceProps & {
  title: React.RefObject<HTMLHeadingElement | null>; layoutControls: ReturnType<typeof useAssistantWindow>
}) {
  const full = mode === 'full'
  const minimized = mode === 'minimized'
  useLayoutEffect(() => {
    if (!minimized) title.current?.focus({ preventScroll: true })
  }, [])
  useAssistantEntrance(title, origin, mode)
  const slot = useContext(DecisionSlot)
  const composer = useRef<HTMLTextAreaElement>(null)
  const [retry, setRetry] = useState(0)
  const [legacy, setLegacy] = useState(false)
  const [phrase, setPhrase] = useState('')
  const [space, setSpace] = useState<Space>()
  const [room, setRoom] = useState<string>()
  const [follow, setFollow] = useState<string>()
  const following = space?.tasks.find(t => t.id === follow && !t.done)
  const [file, setFile] = useState('')
  const [drafts, setDrafts] = useState(() => readDrafts(username))
  const [computerOpen, openComputer] = useState(false)
  const [pane, setPane] = useState('对话')
  const [briefSource, setBriefSource] = useState<import('../../../../smbot/src/personal-assistant/references').BriefSource>()
  const [strategy, setStrategy] = useState<string>()
  const [itemCount, setItemCount] = useState<number>()
  useEffect(() => { setItemCount(status?.routingCount) }, [status?.routingCount])
  const [error, setError] = useState('')
  const [task, setTask] = useState('')
  const active = useRef<AbortController | null>(null)
  const [hit, setHit] = useState<number>()
  const matched = useRef<HTMLDivElement>(null)
  const sending = useRef<SendingTurn | undefined>(undefined)
  const [plugin, setPlugin] = useState('')
  const { readOnly, chat, setChatRevision } = useContext(AssistantSession)!
  useEffect(() => { if (space) setChatRevision(space.revision) }, [space?.revision, setChatRevision])
  useImperativeHandle(chat, () => ({
    room,
    apply: next => setSpace(old => old && old.revision > next.revision ? old : next),
    select: id => { void openConversation(id) },
  }))
  const [earlier, setEarlier] = useState<{ index: number; messages: AssistantMessage[] }>()
  const running = task === 'send' || !!space?.run
  const busy = !!task || running
  const current = space?.rooms.find(r => r.id === room)
  const [preview, setPreview] = useState<{ id?: string; name?: string; room?: string; image?: Blob }>()
  const docked = usePreviewDock(full)
  const artifacts = space?.artifacts ?? []
  const activePreview = !minimized && preview?.room === room && (pane === '对话' || pane === '文件')
  const edition = activePreview ? artifacts.find(item => item.id === preview?.id) : undefined
  const localFile = !activePreview ? undefined : preview?.image ? { name: '二维码.png', image: preview.image }
    : space?.files.find(item => item.name === preview?.name)
  const showing = !!edition || !!localFile
  const showEdition = (id: string) => { setPane('对话'); setPreview({ id, room }) }
  const draft = drafts.texts.get(current?.id ?? 'new') ?? ''
  function setDraft(text: string) {
    setDrafts(previous => editDraft(previous, current?.id, text))
  }
  // Commit edits before a close or reload, including the last IME change.
  const loaded = !!space
  useLayoutEffect(() => {
    if (loaded) saveDrafts(username, drafts, room)
  }, [loaded, username, drafts, room])
  useEffect(() => {
    if (current?.id) rememberAssistantRoom(username, current.id)
  }, [username, current?.id])

  function openSpace(next: Space) {
    setHit(undefined)
    setEarlier(undefined)
    setSpace(next)
    if (linkedRoom && !next.rooms.some(r => r.id === linkedRoom)) setError('关联对话不可用')
    const restored = reconcileDrafts(drafts, next)
    setDrafts({ texts: restored.texts, pending: restored.pending })
    if (next.run || linkedRoom) setRoom(restoreAssistantRoom(username, next, linkedRoom))
    else if (restored.resumeNew) setRoom(undefined)
    else setRoom(restored.sentRoom ?? restoreAssistantRoom(username, next))
  }

  const pendingRequest = current?.pending && current.messages.at(-1)?.requestId
  const pendingCall = pendingRequest ? space?.pluginCalls?.find(c =>
    c.room === current?.id && c.requestId === pendingRequest && c.effect === 'write') : undefined
  const expiresAt = pendingCall?.status === 'pending' ? pendingCall.time + 600000 : undefined
  const [, refreshExpiry] = useState(0)
  useEffect(() => {
    if (!expiresAt) return
    const timer = setTimeout(() => refreshExpiry(n => n + 1), Math.max(0, expiresAt - Date.now()))
    return () => clearTimeout(timer)
  }, [expiresAt])
  const expired = () => !!pendingCall && (!expiresAt || expiresAt <= Date.now())

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    api<Space | { requiresPhrase: true }>('POST', url, { action: 'open', username, focus: linkedRoom ?? drafts.pending?.room ?? lastAssistantRoom(username) }, { signal })
      .then(next => {
        if (signal.aborted) return
        if ('requiresPhrase' in next) return setLegacy(true)
        openSpace(next)
      })
      .catch(e => {
        if (!signal.aborted) setError(e instanceof ApiError ? e.message : '无法读取空间，请关闭后重试')
      })
    return () => {
      controller.abort()
      active.current?.abort()
    }
  }, [username, retry])
  useEffect(() => {
    if (!space || busy || (!space.training && space.indexStatus !== 'syncing')) return
    const controller = new AbortController()
    const { signal } = controller
    let timer: ReturnType<typeof setTimeout>
    async function poll() {
      try {
        const next = await api<Space>('POST', url, { action: 'open', username, focus: room ?? null }, { signal })
        if (!signal.aborted && !active.current && next.rooms) setSpace(old => old && old.revision > next.revision ? old : next)
      } catch {
        if (!signal.aborted) timer = setTimeout(poll, 3000)
      }
    }
    timer = setTimeout(poll, 1100)
    return () => { clearTimeout(timer); controller.abort() }
  }, [space, busy, username, room])
  const runId = space?.run?.id
  useEffect(() => {
    track(runId ?? (running ? 'sending' : undefined))
    return () => track(undefined)
  }, [runId, running, track])

  // A status read started before opening this run cannot confirm its completion.
  const finished = !!runId && status?.observedFor === runId && status.run?.id !== runId
  useEffect(() => {
    if (!finished) return
    const controller = new AbortController()
    const { signal } = controller
    let timer: ReturnType<typeof setTimeout>
    async function refresh() {
      try {
        const updated = await api<Space>('POST', url, { action: 'open', username, focus: space?.run?.room ?? null }, { signal })
        if (signal.aborted) return
        setSpace(updated)
        setDrafts(previous => reconcileDrafts(previous, updated))
        setRoom(updated.run?.room ?? space?.run?.room ?? updated.rooms[0]?.id)
        window.dispatchEvent(new Event('smbot:projects-changed'))
      } catch (e) {
        if (signal.aborted) return
        if (e instanceof ApiError && e.status === 403) close()
        else timer = setTimeout(refresh, 2000)
      }
    }
    void refresh()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [runId, space?.run?.room, username, close, finished])

  async function stop() {
    const turn = sending.current
    if (turn) turn.stopping = true
    if (window.matchMedia('(pointer: fine)').matches) composer.current?.focus({ preventScroll: true })
    const id = turn?.id ?? space?.run?.id
    if (!id) return
    function markStopping(stopping: boolean) {
      setDrafts(previous => previous.pending && previous.pending.id === id
        ? { ...previous, pending: { ...previous.pending, stopping } } : previous)
    }
    markStopping(true)
    await api('POST', url, { action: 'stop', username, id }).catch(() => {
      if (turn && turn !== sending.current) return
      if (turn) turn.stopping = false
      markStopping(false)
      setError('未能停止任务，请重试')
    })
  }

  async function loadPage(index: number) {
    if (busy || !space || !current) return
    setHit(undefined)
    setTask('page')
    try {
      const result = await api<{ messages: AssistantMessage[] }>('POST', url, { action: 'page', username, revision: space.revision, room: current.id, index })
      setEarlier({ ...result, index })
    } catch { setError('无法读取历史消息，请重试') }
    finally { setTask('') }
  }

  useEffect(() => {
    if (matched.current && !minimized) matched.current.scrollIntoView({ block: 'center' })
  }, [room, earlier, hit, minimized])
  useEffect(() => {
    // Do not move focus back from the page when a background request finishes.
    if (space && document.activeElement === title.current && window.matchMedia('(pointer: fine)').matches) {
      composer.current?.focus({ preventScroll: true })
    }
  }, [space, title])

  function clearComposer() {
    setPlugin('')
    setFollow(undefined)
    setDraft('')
    setFile('')
  }

  // Keep sending locked until the saved room and its revision are both available.
  // A stopped turn must take precedence over the previous window selection.
  async function refreshTurn(turn: SendingTurn, signal: AbortSignal, error: unknown, preserveDraft = false) {
    try {
      const next = await api<Space | { requiresPhrase: true }>('POST', url, { action: 'open', username, focus: turn.room ?? null }, { signal })
      if (signal.aborted || 'requiresPhrase' in next) return
      const recovered = recoverAssistantTurn(next, turn)
      setSpace(next)
      setRoom(recovered.room)
      setDrafts(previous => reconcileDrafts(previous, next))
      if (recovered.clearComposer && !preserveDraft) {
        clearComposer()
        // The saved reply already reports the stop. Keep the warning for delegated work.
        const saved = next.rooms.find(r => r.id === recovered.room)?.messages.find(m => m.requestId === turn.id)
        if (error instanceof ApiError && error.status === 422 && !saved?.executor) setError('')
      }
    } catch (e) {
      if (signal.aborted) return
      if (e instanceof ApiError && e.status === 403) close()
      else setError('暂时无法同步对话，请重新打开助理核对记录')
    }
  }

  async function submit(action: string, args: object) {
    if (active.current) return
    setError('')
    const controller = new AbortController()
    active.current = controller
    setHit(undefined)
    setTask(action)
    try {
      const next = await api<Space>('POST', url, { action, username, revision: space?.revision, focus: room ?? null, ...args }, { signal: controller.signal })
      if (controller.signal.aborted) return
      if (action === 'open') {
        setPhrase('')
        openSpace(next)
        return
      }
      setSpace(next)
      if (next.projectChanged) window.dispatchEvent(new Event('smbot:projects-changed'))
      if (action === 'send') {
        setRoom(next.rooms[0]?.id)
        const delivered = next.rooms[0]?.messages.at(-1)?.content?.blocks?.find(b => b?.type === 'file')
        if (edition && delivered && next.artifacts?.some(i => i.id === delivered.id && i.series === edition.series))
          setPreview({ id: delivered.id, room })
      }
      if (action === 'remove' || action === 'upload') setPreview(undefined)
      if (action === 'forget') {
        setDrafts(previous => {
          const restored = reconcileDrafts(previous, next)
          if ('room' in args && typeof args.room === 'string') restored.texts.delete(args.room)
          return restored
        })
        if (current && !next.rooms.some(r => r.id === current.id)) select(next.main)
      }
      if (action === 'send' || action === 'forget') setEarlier(undefined)
      if (action === 'send' && !('resumeComputer' in args)) clearComposer()
      if (action === 'upload') { setFile(next.files.at(-1)!.name); setPane('对话') }
      if (action === 'remove' && !next.files.some(f => f.name === file)) setFile('')
    } catch (e) {
      if (controller.signal.aborted) setError('已停止等待，重新打开可核对保存结果')
      else if (space && e instanceof ApiError && e.status === 403) close()
      else {
        setError(e instanceof ApiError ? e.message : '连接失败，请重试')
        const turn = sending.current
        if (action === 'send' && turn) await refreshTurn(turn, controller.signal, e, 'resumeComputer' in args)
        else if (action === 'decision') setRetry(n => n + 1)
      }
    } finally { sending.current = undefined; active.current = null; setTask('') }
  }

  async function upload(input: HTMLInputElement) {
    const selected = input.files?.[0]
    input.value = ''
    if (!selected) return
    if (selected.size > 65536) return setError('文件不能超过 64 KiB')
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(await selected.arrayBuffer())
      await submit('upload', { file: { name: selected.name, text } })
    } catch { setError('请选择 UTF-8 文本文件') }
  }
  async function openConversation(id?: string, page?: number, match?: number) {
    if (!id) return select()
    if (active.current || busy || !space) return
    if (!page && space.rooms.some(r => r.id === id)) return select(id, match)
    const controller = new AbortController()
    active.current = controller
    setTask('conversation')
    setError('')
    const { signal } = controller
    try {
      const next = await api<Space>('POST', url, { action: 'open', username, focus: id }, { signal })
      if (signal.aborted) return
      if (!next.rooms?.some(r => r.id === id)) return setError('对话已不可用，请刷新历史')
      const segment = page ? await api<{ messages: AssistantMessage[] }>('POST', url,
        { action: 'page', username, revision: next.revision, room: id, index: page }, { signal }) : undefined
      if (signal.aborted) return
      setSpace(next)
      select(next.run?.room ?? id, next.run ? undefined : match)
      if (page && segment && !next.run) setEarlier({ index: page, messages: segment.messages })
    } catch (e) {
      if (!signal.aborted) setError(e instanceof ApiError ? e.message : '无法读取对话，请重试')
    } finally {
      if (active.current === controller) active.current = null
      setTask('')
    }
  }

  function select(id?: string, match?: number) {
    setHit(match)
    setFollow(undefined)
    setEarlier(undefined)
    setPlugin('')
    setRoom(id)
    setPreview(undefined)
    setFile('')
    setPane('对话')
    setError('')
  }
  function changePane(next: string) {
    setPreview(undefined)
    if (next !== '简报') setBriefSource(undefined)
    setPane(next)
    title.current?.focus()
  }
  function send(message = draft, ordinary = false) {
    if (!space?.model || busy || active.current || !message.trim()) return
    if(!ordinary && itemCount!==undefined && !readOnly && !following && !plugin && !file && message===draft && isStrategyIntent(message)){
      setStrategy(message)
      return
    }
    setEarlier(undefined)
    const turn = { id: requestId(), room: current?.id, stopping: false }
    sending.current = turn
    setDrafts(previous => ({ ...previous, pending: { ...turn } }))
    const selectedReport = !file && !plugin && !following && edition && /\.md$/i.test(edition.name) &&
      /(?:这份|该|这版|当前|正在看|打开的)(?:[^，。\n]{0,8})(?:报告|简报|周报|纪要|方案)/u.test(message) ? edition.id : undefined
    void submit('send', { edition: selectedReport, taskId: !file && !plugin ? following?.id : undefined, installationId: !file && plugin || undefined, requestId: turn.id, readOnly, text: message, room: turn.room, file: file || undefined, model: space.model, modelRevision: space.modelRevision })
  }

  function resumeComputer(ticket: string) {
    const text = current?.messages.at(-2)?.text
    if (!text || !space?.model || !current || current.messages.at(-1)?.computerNext !== ticket ||
      busy || active.current || readOnly || minimized || earlier) return
    sending.current = { id: ticket, room: current.id, stopping: false }
    void submit('send', { resumeComputer: true, requestId: ticket, room: current.id, text,
      model: space.model, modelRevision: space.modelRevision })
  }

  const interpretBrief = useEffectEvent((question: string) => {
    clearBriefRequest()
    if (!space?.model || busy || active.current || draft || file || plugin || following) {
      toast.info('请先选择模型，处理完当前对话和草稿后再试')
      return
    }
    changePane('对话')
    send(question)
  })
  useEffect(() => {
    if (space && briefRequest) interpretBrief(briefRequest)
  }, [space, briefRequest])

  function toggleFull() {
    setMode(full ? 'floating' : 'full')
  }
  const welcome = !current && !running
  const canCreate = !busy && !!(current || file || plugin || following || pane !== '对话')
  const navigation = {
    count: itemCount, busy,
    settings: () => {
      openSettings()
      if (window.location.pathname === '/personal-assistant') setMode('minimized')
    },
    work: () => changePane('事项'),
    briefs: () => { setBriefSource(undefined); changePane('简报') },
    events: () => { changePane('对话'); setStrategy('') },
  }
  const header = <div className="assistant-window-heading flex shrink-0 select-none items-center gap-1" data-minimized={minimized}
    onDoubleClick={e => {
      if (!minimized && !(e.target as Element).closest('button, [role="menu"]')) toggleFull()
    }}>
    <DialogTitle tabIndex={full ? -1 : 0} ref={title} {...layoutControls.move}
      title={full ? '双击还原窗口' : minimized ? '拖动或用方向键移动窗口' : '双击全屏，拖动或用方向键移动窗口'}
      className={'flex min-w-0 flex-1 items-center gap-2 @container ' + (full ? '' : 'cursor-grab touch-none self-stretch select-none active:cursor-grabbing')}>
      <span className="hidden @min-[7rem]:inline-flex"><AssistantCat portrait working={running} resting={!status} /></span>
      <span className="truncate" title={assistantName || undefined}>
        {assistantName ? <><span className="sr-only">超级助理 </span>{assistantName}</> : '超级助理'}
      </span>
      {full && current && <span className="hidden min-w-0 truncate text-sm font-normal text-muted-foreground lg:block">/　{current.title}</span>}
    </DialogTitle>
    {minimized && busy && <span role="status" aria-label="正在处理"><Spinner /></span>}
    {!minimized && space && <>
      <div className={full && pane !== '事项' && pane !== '简报' ? 'flex lg:hidden' : 'flex'}>
        <WindowAction label="新对话" icon={SquarePen} disabled={!canCreate} onClick={() => select()} />
        <WindowAction label="历史对话" icon={History} onClick={() => changePane(pane === '历史' ? '对话' : '历史')} />
        <AssistantMenu {...navigation} ratios={layoutControls.menu} />
      </div>
      {full && <div className="hidden lg:block">
        <WindowAction label={pane === '文件' ? '关闭工作文件栏' : '打开工作文件栏'} icon={FolderOpen}
          onClick={() => changePane(pane === '文件' ? '对话' : '文件')} />
      </div>}
      <Separator orientation="vertical" className="my-1" />
    </>}
    <WindowAction label={full ? '退出全屏' : '全屏'} icon={full ? Minimize2 : Maximize2}
      onClick={toggleFull} />
    <WindowAction label={minimized ? '还原超级助理' : '最小化超级助理'} icon={minimized ? ChevronUp : Minus}
      onClick={() => setMode(minimized ? 'floating' : 'minimized')} />
    <WindowAction label="关闭超级助理" icon={X} onClick={close} />
  </div>
  const alert = error && <Alert variant="destructive" role="alert"><AlertDescription>{error}</AlertDescription></Alert>
  if (!space) return <>{header}{!minimized && <div className="flex flex-1 flex-col gap-4 overflow-auto">
    {alert}
    {!legacy ? error ? <Button type="button" variant="outline" onClick={() => { setError(''); setRetry(n => n + 1) }}>重试</Button>
      : <div role="status" aria-label="加载超级助理" className="flex flex-1 flex-col gap-3">
        <Skeleton className="h-5 w-1/3" /><Skeleton className="h-4 w-2/3" /><Skeleton className="mt-auto h-24" />
      </div> : <form className="flex flex-col gap-4" onSubmit={e => {
      e.preventDefault()
      void submit('open', { phrase })
    }}>
      <Label htmlFor="space-pass">原空间口令</Label>
      <p className="text-muted-foreground">此空间以前设置过口令。验证后将保留原有内容，以后登录平台即可直接使用。</p>
      <Input id="space-pass" type="password" autoComplete="off" minLength={10} maxLength={128} required value={phrase} onChange={e => setPhrase(e.target.value)} />
      <Button type="submit" disabled={busy}>{busy && <Spinner />}验证并移除空间口令</Button>
    </form>}
  </div>}</>

  const layout = (name: string) => 'min-h-0 min-w-0 flex-col gap-3 ' + (pane === name ? 'flex' : full && name !== '文件' ? 'hidden lg:flex' : 'hidden')
  const back = <div className={full ? 'lg:hidden' : undefined}>
    <Button type="button" size="sm" variant="ghost" onClick={() => changePane('对话')}><ArrowLeft data-icon="inline-start" />返回对话</Button>
  </div>
  return <>{header}
    {/* Keep the workspace mounted while collapsed so requests and drafts survive. */}
    <div className={minimized ? 'hidden' : 'flex min-h-0 flex-1 flex-col gap-3'}>
      {alert}
      {(pane === '事项' || pane === '简报') && <Suspense fallback={<Spinner aria-label="正在加载事项" />}>
        <AssistantItems username={username} initial={briefSource}
          briefs={pane === '简报'} setBriefs={open => changePane(open ? '简报' : '事项')}
          ask={busy || !space.model || draft || file || plugin || following ? undefined : message => { changePane('对话'); send(message) }}
          back={() => changePane('对话')} onCount={setItemCount} navigate={() => setMode('minimized')} />
      </Suspense>}
      <div className={pane === '事项' || pane === '简报' ? 'hidden' : 'grid min-h-0 flex-1 grid-cols-1 grid-rows-1 gap-4 ' + (showing && docked
        ? 'lg:grid-cols-[clamp(13rem,17vw,18rem)_minmax(0,1fr)_minmax(0,35vw)]'
        : full ? pane === '文件'
        ? 'lg:grid-cols-[clamp(15rem,21vw,21rem)_minmax(0,1fr)_clamp(14rem,20vw,20rem)]'
        : 'lg:grid-cols-[clamp(15rem,21vw,21rem)_minmax(0,1fr)]' : '')}>
        <section aria-label="历史对话" className={layout('历史') + (full ? ' assistant-history lg:border-r lg:pr-4' : '')}>
          {back}
          {full && <AssistantNavigation {...navigation} canCreate={canCreate} create={() => select()} />}
          <FollowUps tasks={space.tasks} busy={busy} submit={submit}
            resume={id => { select(); setFollow(id); composer.current?.focus() }} />
          <div className="flex min-h-32 min-w-0 flex-1 flex-col gap-3">
            <ConversationList rooms={space.rooms} main={space.main} room={room} busy={busy} sidebar={full}
              source={space.roomCount === undefined ? undefined : {
                username, revision: space.revision, total: space.roomCount,
                visible: !minimized && (full || pane === '历史'), refresh: () => setRetry(n => n + 1),
              }}
              select={openConversation} forget={id => void submit('forget', { room: id })} />
          </div>
          {full && <Button type="button" variant="ghost" className="hidden shrink-0 justify-start lg:flex"
            disabled={busy} onClick={navigation.settings}><Settings />超级助理设置</Button>}
        </section>
        <section aria-label="当前对话" data-welcome={welcome}
          className={layout('对话') + ' assistant-thread mx-auto w-full max-w-3xl overflow-y-auto p-1'}>
          {strategy !== undefined && <StrategyPlan initial={strategy} onClose={published => {
            setStrategy(undefined)
            if (published && strategy && draft === strategy) setDraft('')
          }} sendChat={strategy ? () => { setStrategy(undefined); send(strategy, true) } : undefined} />}
          {space.tasks.some(t => !t.done) && !following && <div className={'flex items-center gap-2 ' + (full ? 'lg:hidden' : '')}>
            <Button type="button" variant="ghost" size="sm" className="min-w-0 max-w-full" onClick={() => changePane('历史')}>
              待跟进 {space.tasks.filter(t => !t.done).length}
              <span className="truncate">{space.tasks.find(t => !t.done)?.text}</span><ChevronRight data-icon="inline-end" />
            </Button>
          </div>}
          {welcome ? <div className="assistant-welcome flex min-h-0 flex-col overflow-y-auto p-1">
            <AssistantWelcome full={full} name={displayName !== username ? displayName : undefined}
              file={!!file} delegate={!!space.delegateCount && !readOnly && !plugin} busy={busy}
              choose={text => { setDraft(text); composer.current?.focus() }} />
          </div> : <MessageScrollerProvider key={JSON.stringify([room, earlier?.index])}
            autoScroll={!earlier && hit === undefined} defaultScrollPosition={earlier || hit !== undefined ? 'start' : 'end'}>
            <MessageScroller className={transcriptSpace}>
              <MessageScrollerViewport role="log" aria-label="助理消息">
                <MessageScrollerContent className={full ? 'gap-8 p-2' : 'gap-5 p-1'}>
                  {!!current?.pages && <div className="flex flex-wrap items-center gap-2">
                    {(earlier ? earlier.index > 1 : true) && <Button type="button" size="sm" variant="ghost" disabled={busy}
                      onClick={() => void loadPage(earlier ? earlier.index - 1 : current.pages!)}>更早消息</Button>}
                    {earlier && earlier.index < current.pages && <Button type="button" size="sm" variant="ghost" disabled={busy}
                      onClick={() => void loadPage(earlier.index + 1)}>后续消息</Button>}
                    {earlier && <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => { setHit(undefined); setEarlier(undefined) }}>回到最新</Button>}
                  </div>}
                  {current && (earlier?.messages ?? current.messages).map((m, i, messages) => {
                    const last = !earlier && i === messages.length - 1
                    const prev = messages[i - 1]
                    return <MessageScrollerItem key={m.requestId ? m.requestId + m.role + i : i} messageId={String(i)}>
                      <div ref={hit === i ? matched : undefined}>
                        <AssistantTurn message={m} question={prev?.role === 'user' ? prev.text : undefined}
                          room={current.id} username={username} full={full} last={last} archived={!!earlier}
                          busy={busy} readOnly={readOnly} resume={resumeComputer}
                          ticket={!busy && last && !minimized && pane === '对话' && space.model ? m.computerNext : undefined}
                          privateChat={last && !!current.chatPreview} pending={last && !!current.pending}
                          expired={expired()} decide={async accept => {
                            // A background tab may not have received the expiry timer yet.
                            if (accept && readOnly) return
                            if (accept && expired()) return refreshExpiry(n => n + 1)
                            await submit('decision', { room: current.id, accept })
                          }}
                          submit={submit} calls={space.pluginCalls} artifacts={artifacts} show={showEdition}
                          showImage={image => { setPane('对话'); setPreview({ image, room }) }}
                          navigate={close} brief={value => { setBriefSource(value); changePane('简报') }} />
                      </div>
                    </MessageScrollerItem>
                  })}
                  {running && <RunningTurn status={status} text={space.run?.text ?? draft} />}
                </MessageScrollerContent>
              </MessageScrollerViewport>
              <MessageScrollerButton aria-label="回到最新消息" title="回到最新消息" />
            </MessageScroller>
          </MessageScrollerProvider>}
          {!minimized && (pane === '对话' || (full && (pane === '文件' || pane === '历史'))) &&
            <ChatNoticeSlot register={slot} />}
          {space.chatSummaries && !minimized && <ChatNotices username={username} revision={space.revision}
            notices={status?.username === username ? status.chatNotices : undefined} enabled={space.chatReplies}
            busy={busy} readOnly={readOnly} refresh={refreshStatus} close={close} />}
          <AssistantComposer input={composer} full={full} busy={busy} running={running} readOnly={readOnly}
            model={space.model} name={assistantName} draft={draft} edit={setDraft} send={() => send()} stop={() => void stop()}
            file={file} toggleFiles={() => changePane(pane === '文件' ? '对话' : '文件')} removeFile={() => setFile('')}
            computer={() => openComputer(true)} plugins={space.plugins} plugin={plugin} selectPlugin={setPlugin}
            follow={following?.text} removeFollow={() => setFollow(undefined)}
            context={<AssistantContext summary={current?.summary} summarized={current?.summarized}
              base={file ? space.fileContext : space.context} memory={space.memory} messages={current?.messages ?? []}
              draft={draft} file={space.files.find(f => f.name === file)} model={space.models.find(m => m.id === space.model)} />} />
          {computerOpen && <ComputerDialog username={username} readOnly={readOnly} chooseTargets={prefix => {
            setDraft(prefix + draft.replace(/^在「[^」]+」(?:和「[^」]+」)*电脑上，/u, ''))
            requestAnimationFrame(() => composer.current?.focus())
          }} close={() => openComputer(false)} />}
        </section>
        <section aria-label="工作文件" className={showing && docked ? 'hidden' : layout('文件') + ' overflow-auto' + (full ? ' lg:border-l lg:pl-4' : '')}>
          {back}
          <Label htmlFor="private-file">工作文件</Label>
          <Input id="private-file" type="file" accept=".txt,.csv,.tsv,.json,.md" disabled={busy} onChange={e => void upload(e.target)} />
          <p className="text-xs text-muted-foreground">UTF-8 的 TXT、CSV、TSV、JSON 或 MD，单个不超过 64 KiB。点击文件名附到本轮对话。</p>
          {space.files.map(f => <div key={f.name} className="flex items-center gap-1">
            <Button type="button" size="sm" className="min-w-0 flex-1 justify-start" disabled={busy} variant={file === f.name ? 'secondary' : 'ghost'} onClick={() => { setFile(f.name); setPane('对话') }}><span className="truncate">{f.name}</span></Button>
            <Button type="button" size="icon-sm" variant="ghost" aria-label={'预览 ' + f.name} onClick={() => {
              const latest = artifacts.filter(item => item.name === f.name).at(-1)
              setPreview(latest ? { id: latest.id, room } : { name: f.name, room })
            }}><Eye /></Button>
            <Button type="button" size="icon-sm" variant="ghost" aria-label={'下载' + f.name} onClick={() => download(f)}><Download /></Button>
            <Remove title={f.name} busy={busy} remove={() => void submit('remove', { name: f.name })} />
          </div>)}
        </section>
        {showing && <AssistantPreview item={edition} items={artifacts} file={localFile} docked={docked}
          choose={id => setPreview({ id, room })} close={() => setPreview(undefined)} />}
      </div>
    </div>
  </>
}
