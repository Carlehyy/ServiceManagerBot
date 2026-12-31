import { ComputerCards, ComputerDialog } from './computer-actions'
import { Monitor } from 'lucide-react'
import { ChatNotices, type ChatNotice } from './assistant-chat-replies'
import { AssistantPreview, ReplyArtifact, ReplyQr, usePreviewDock, type Artifact } from './assistant-artifacts'
import { EventLinks } from "@/pages/admin/smart-routing/EventLinks"
import { useContext } from 'react'
import { isStrategyIntent } from '@/pages/admin/smart-routing/smartRoutingFlow'
import { StrategyPlan } from '@/pages/admin/smart-routing/StrategyPlan'
import { DecisionSlot } from '@/pages/admin/smart-routing/decisionSlot'
import { ChatNoticeSlot, transcriptSpace } from '@/pages/admin/smart-routing/ChatNoticeSlot'
import { OPEN_ASSISTANT_BRIEFS_EVENT } from '@/pages/admin/smart-routing/smartRoutingApi'
import { AssistantCat } from '@/components/assistant-cat'
import { AssistantBriefsDrawer } from '@/components/assistant-briefs-drawer'
import { type Activity, AssistantLauncher, assistantState, DEFAULT_ASSISTANT_NAME } from '@/components/assistant-launcher'
import { useAssistantEntrance, useAssistantWindow, type LaunchOrigin, type WindowMode } from '@/components/assistant-window'
import { AssistantMessageBody, ConversationList, type Conversation } from './assistant-conversation'
import { AssistantSession } from './assistant-session'
import { useSidebar } from '@/components/ui/sidebar'
import { AssistantContext, type AssistantMessage, type ContextBase } from '@/components/assistant-context'
import { DialogContent } from '@/components/dialog-content'
import { lazy, Suspense, useCallback, useEffect, useEffectEvent, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowUp, ChevronRight, ChevronUp, Copy, Download, Eye, FolderOpen, History, Maximize2, Minimize2, Minus, Plus, Settings, Square, SquarePen, X, type LucideIcon } from 'lucide-react'
import { api, ApiError } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupTextarea } from '@/components/ui/input-group'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { Separator } from '@/components/ui/separator'
import { Skeleton } from '@/components/ui/skeleton'
import { Badge } from '@/components/reui/badge'
import { FollowUps, Outcome, Remove, type PersonalLearning } from './assistant-learning'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { copyContent } from './ai-content/actions'
import {
  MessageScroller, MessageScrollerButton, MessageScrollerContent, MessageScrollerItem,
  MessageScrollerProvider, MessageScrollerViewport,
} from '@/components/ui/message-scroller'
import { Message } from '@/components/ui/message'
import { Bubble, BubbleContent } from '@/components/ui/bubble'
import { Alert, AlertDescription } from '@/components/reui/alert'
import { Spinner } from '@/components/spinner'
import { toast } from 'sonner'

import { requestId } from '@/lib/request-id'
import { editDraft, readDrafts, reconcileDrafts, saveDrafts } from '@/lib/assistantDrafts'
import { lastAssistantRoom, rememberAssistantRoom, restoreAssistantRoom } from '@/lib/assistantRoom'
import { recoverAssistantTurn, type SendingTurn } from '@/lib/assistantTurn'
import { PluginCall, Receipt, type Call } from './plugin-call'

// 侧栏只需要助理状态。打开事项时再加载表格、时间线和处理设置。
const AssistantItems = lazy(() => import('./assistant-items').then(m => ({ default: m.AssistantItems })))
const url = '/api/personal-assistant'
type Run = { id: string; state: 'queued' | 'running'; text?: string; room?: string }
type Status = { chatNotices?: ChatNotice[]; routingCount?: number; pluginCalls?:Call[]; activity: Activity | null; username: string; assistantName: string; run?: Run; executor?: AssistantMessage['executor']; fallbackLabel?: string }
export type Space = PersonalLearning & {
  chatSummaries: boolean
  chatReplies: boolean
  plugins?:{id:string;name:string}[]
  pluginCalls?:Call[]
  assistantName: string
  revision: number
  main?: string
  run?: Run
  skill: string
  memory: string
  memories: { text: string; scope?: string; source: 'member' | 'assistant'; paused: boolean }[]
  model: string
  fallback?: string
  modelRevision: number
  projectChanged?: boolean
  delegateCount?: number
  context?: ContextBase
  fileContext?: ContextBase
  models: { id: string; preferred: boolean; label: string; contextWindow?: number; defaultWindow?: boolean }[]
  roomCount?: number
  rooms: Conversation[]
  artifacts?: Artifact[]
  files: { name: string; text: string }[]
}

function download(file: Space['files'][number]) {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([file.text], { type: 'text/plain;charset=utf-8' }))
  a.download = file.name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
}

type Member = { username: string; displayName?: string }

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

const projectSuggestion = '列出我负责的逾期任务，按截止日期排序'
const suggestions = [
  '帮我起草一封客户回访邮件',
  '分析这份 CSV，找出需要关注的数据',
]

type Observation = Status & { observedFor?: string }

// The sidebar sheet unmounts on mobile. Keep both the poller and the dialog outside it.
export function usePersonalAssistant(member: Member | undefined, openSettings: () => void) {
  const session = useContext(AssistantSession)
  const setReadOnly = session?.setReadOnly
  const username = member?.username
  const { open, isMobile, setOpenMobile } = useSidebar()
  const [status, setStatus] = useState<Observation | null>()
  const [assistantName, setAssistantName] = useState('')
  const [retry, setRetry] = useState(0)
  const [tracking, setTracking] = useState<string>()
  const [mode, setMode] = useState<WindowMode | null>(null)
  const [briefTrigger, setBriefTrigger] = useState<HTMLButtonElement | null>(null)
  const [briefRequest, setBriefRequest] = useState<string>()
  const clearBriefRequest = useCallback(() => setBriefRequest(undefined), [])
  const trigger = useRef<HTMLButtonElement>(null)
  const origin = useRef<DOMRect | undefined>(undefined)
  const [linkedRoom,setLinkedRoom]=useState<string>()
  useEffect(()=>{
    const openRoom=(e:Event)=>{
      const {username,room}=(e as CustomEvent).detail
      if(username===member?.username&&room){setLinkedRoom(room);setMode('floating')}
    }
    window.addEventListener('smbot:plugin-room',openRoom)
    return ()=>window.removeEventListener('smbot:plugin-room',openRoom)
  },[member?.username])
  useEffect(() => {
    if (!username) return
    const openBriefs = (event: Event) => {
      const button = (event as CustomEvent<HTMLButtonElement>).detail
      if (button instanceof HTMLButtonElement) setBriefTrigger(button)
    }
    window.addEventListener(OPEN_ASSISTANT_BRIEFS_EVENT, openBriefs)
    return () => window.removeEventListener(OPEN_ASSISTANT_BRIEFS_EVENT, openBriefs)
  }, [username])
  const close = useCallback(() => {
    setLinkedRoom(undefined)
    setBriefRequest(undefined)
    setBriefTrigger(null)
    setMode(null)
    setReadOnly?.(false)
  }, [setReadOnly])
  useImperativeHandle(session?.launcher, () => ({
    minimize: () => setMode(current => current ? 'minimized' : null),
    open: room => {
      if (room && session?.chat.current) session.chat.current.select(room)
      else setLinkedRoom(room)
      setMode('floating')
    },
    refresh: name => {
      setAssistantName(name)
      setRetry(n => n + 1)
    },
  }))
  const opened = mode !== null
  const notified = useRef(0)
  const chatToast = useRef<string | number | undefined>(undefined)
  const dismissChatToast = useCallback(() => {
    // Sonner schedules dismissal on the next frame. Dismissing an absent toast on
    // mount can remove the first notice if the status request returns immediately.
    if (chatToast.current !== undefined) toast.dismiss(chatToast.current)
    chatToast.current = undefined
  }, [])
  const latest = status?.username === username ? status?.chatNotices?.find(n => n.count > 0) : undefined
  useEffect(() => {
    if (!latest || latest.last <= notified.current || !username) return
    notified.current = latest.last
    if (mode && mode !== 'minimized') return
    chatToast.current = toast(assistantName || DEFAULT_ASSISTANT_NAME, {
      id: 'team-chat-digest', description: latest.name + ' · ' + (latest.replyError || latest.summary || '私聊暂时无法概括，请查看原消息。'),
      action: { label: '查看摘要', onClick: () => setMode('floating') },
    })
  }, [latest, mode, username, assistantName])
  useEffect(() => {
    notified.current = 0
    return dismissChatToast
  }, [username, dismissChatToast])
  useEffect(() => {
    if (!latest || (mode && mode !== 'minimized')) dismissChatToast()
  }, [latest, mode, dismissChatToast])
  useEffect(() => {
    if (!username) return
    let timer: ReturnType<typeof setTimeout>
    let controller: AbortController | undefined
    async function poll(event?: Event) {
      clearTimeout(timer)
      controller?.abort()
      if (document.hidden) return
      controller = new AbortController()
      const { signal } = controller
      let delay = 30_000
      try {
        const result = await api<Status>('GET', url, undefined, { signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) })
        if (signal.aborted) return
        if (result?.username !== username) {
          close()
          setStatus(undefined)
          return
        }
        setAssistantName(result.assistantName ?? '')
        setStatus({ ...result, observedFor: tracking })
        if (result.chatNotices) delay = 5000
        if (tracking || result.run) delay = 1200
      } catch (e) {
        if (signal.aborted) return
        if (e instanceof ApiError && [401, 403, 404].includes(e.status)) {
          close()
          setStatus(undefined)
          return
        }
        if (event?.type === 'visibilitychange') close()
        setStatus(previous => previous !== undefined || (e instanceof ApiError && e.status === 503) ? null : undefined)
        delay = 5000
      }
      timer = setTimeout(poll, delay)
    }
    void poll()
    document.addEventListener('visibilitychange', poll)
    return () => {
      controller?.abort()
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', poll)
    }
  }, [username, tracking, opened, close, assistantName, retry])

  if (!member || status === undefined || (status && status.username !== member.username)) return null
  function toggle() {
    if (!mode || mode === 'minimized') {
      const cat = trigger.current?.closest('.assistant-launcher')?.querySelector('.assistant-cat')
      origin.current = (cat ?? trigger.current)?.getBoundingClientRect()
    }
    if (isMobile) setOpenMobile(false)
    setMode(mode && mode !== 'minimized' ? 'minimized' : 'floating')
  }
  return {
    launcher: <AssistantLauncher name={assistantName} activity={status?.activity ?? null} retry={() => setRetry(n => n + 1)}
      compact={!isMobile && !open} state={assistantState(status, !!tracking)} mode={mode} trigger={trigger} toggle={toggle} />,
    dialog: <>
      <AssistantDialog linkedRoom={linkedRoom} briefRequest={briefRequest} clearBriefRequest={clearBriefRequest}
        {...member} mode={mode} setMode={setMode} trigger={trigger} origin={origin}
        assistantName={assistantName} openSettings={openSettings} refreshStatus={() => setRetry(n => n + 1)} status={status} track={setTracking} close={close} />
      {briefTrigger && <AssistantBriefsDrawer username={member.username} trigger={briefTrigger} close={() => setBriefTrigger(null)} ask={question => {
        setLinkedRoom(undefined)
        setBriefRequest(question)
        setMode(previous => previous === 'full' ? 'full' : 'floating')
      }} />}
    </>,
  }
}

type WorkspaceProps = Member & {
  linkedRoom?:string
  briefRequest?: string
  clearBriefRequest: () => void
  origin: LaunchOrigin
  assistantName: string; openSettings: () => void
  mode: WindowMode; setMode: (mode: WindowMode) => void; close: () => void
  refreshStatus: () => void
  status: Observation | null; track: (id?: string) => void
}

function AssistantDialog({ trigger, mode, ...props }: Omit<WorkspaceProps, 'mode'> & {
  mode: WindowMode | null; trigger: React.RefObject<HTMLButtonElement | null>
}) {
  const title = useRef<HTMLHeadingElement>(null)
  const layout = useAssistantWindow(mode)
  return <Dialog modal={false} open={mode !== null} onOpenChange={open => { if (!open) props.close() }}>
    <DialogContent showCloseButton={false} returnFocusTo={() => trigger.current ?? document.querySelector('[data-slot="sidebar-trigger"]')}
      className="assistant-window flex transition-colors translate-x-0 translate-y-0 flex-col overflow-hidden sm:max-w-[calc(100%-2rem)]"
      data-full={mode === 'full'} style={layout.style}
      onOpenAutoFocus={e => { e.preventDefault(); title.current?.focus() }}
      onInteractOutside={e => e.preventDefault()}
      onEscapeKeyDown={e => {
        if (!title.current?.closest('[role="dialog"]')?.contains(document.activeElement)) e.preventDefault()
      }}>
      <DialogDescription className="sr-only">个人对话、记忆和文件。拖动标题移动窗口，拖动四边或四角调整大小，也可以使用方向键。双击标题栏切换全屏。</DialogDescription>
      <Workspace key={props.username} {...props} mode={mode ?? 'floating'} title={title} layoutControls={layout} />
      {layout.handles}
    </DialogContent>
  </Dialog>
}

function Processing({ status }: { status: Observation | null }) {
  const executor = status?.executor
  const queued = status?.run?.state === 'queued'
  return <div role="status" className="flex items-center gap-2">
    <Spinner />
    <span className="wrap-anywhere">{executor ? executor.name + ' 正在执行…' : queued ? '正在排队…'
      : status?.fallbackLabel ? '已切换至 ' + status.fallbackLabel + '，继续处理…' : '正在处理…'}</span>
    {executor?.shared && <Badge variant="outline">共享</Badge>}
  </div>
}

const AssistantSources = lazy(() => import('./assistant-sources'))

function Workspace({ linkedRoom, briefRequest, clearBriefRequest, username, displayName, assistantName, openSettings, mode, setMode, title, close, status, track, layoutControls, origin, refreshStatus }: WorkspaceProps & {
  title: React.RefObject<HTMLHeadingElement | null>; layoutControls: ReturnType<typeof useAssistantWindow>
}) {
  const full = mode === 'full'
  useAssistantEntrance(title, origin, mode)
  const slot = useContext(DecisionSlot)
  const minimized = mode === 'minimized'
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
  const [computerOpen,openComputer]=useState(false)
  const [pane, setPane] = useState('对话')
  const [briefSource, setBriefSource] = useState<import('../../../smbot/src/personal-assistant/references').BriefSource>()
  const [strategy,setStrategy]=useState<string>()
  const [itemCount, setItemCount] = useState<number>()
  useEffect(() => { setItemCount(status?.routingCount) }, [status?.routingCount])
  const [error, setError] = useState('')
  const [task, setTask] = useState('')
  const active = useRef<AbortController | null>(null)
  const [hit, setHit] = useState<number>()
  const matched = useRef<HTMLDivElement>(null)
  const sending = useRef<SendingTurn | undefined>(undefined)
  const [plugin,setPlugin]=useState('')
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
  const examples = [
    space?.delegateCount && !file ? '委派合适的助手整理会议待办' : '帮我整理这段会议记录，列出待办事项',
    file ? '根据以下工作内容写一份周报' : projectSuggestion,
    ...suggestions,
    '提醒我',
  ]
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

  const [clock,setClock]=useState(()=>new Date().getTime())
  useEffect(()=>{
    if(!current?.pending)return
    const timer=setInterval(()=>setClock(new Date().getTime()),1000)
    return ()=>clearInterval(timer)
  },[current?.pending])
  const pendingCall=space?.pluginCalls?.find(c=>c.room===current?.id&&c.requestId===current?.messages.at(-1)?.requestId&&c.effect==='write')
  const invalidPlan=pendingCall&&(pendingCall.status!=='pending'||pendingCall.time+600000<=clock)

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
      <Badge variant="outline" className="hidden @min-[10rem]:inline-flex">预览</Badge>
    </DialogTitle>
    {minimized && busy && <span role="status" aria-label="正在处理"><Spinner /></span>}
    {!minimized && space && <>
      <WindowAction label="新对话" icon={SquarePen} disabled={busy || (!current && !file && !plugin && pane === '对话')} onClick={() => select()} />
      <div className={full ? 'lg:hidden' : undefined}>
        <WindowAction label="历史对话" icon={History} onClick={() => changePane(pane === '历史' ? '对话' : '历史')} />
      </div>
      {full && <div className="hidden lg:block">
        <WindowAction label={pane === '文件' ? '关闭工作文件栏' : '打开工作文件栏'} icon={FolderOpen}
          onClick={() => changePane(pane === '文件' ? '对话' : '文件')} />
      </div>}
      <WindowAction label="超级助理设置" icon={Settings} disabled={busy} onClick={() => {
        openSettings()
        if (window.location.pathname === '/personal-assistant') setMode('minimized')
      }} />
      <Separator orientation="vertical" className="my-1" />
    </>}
    {layoutControls.menu}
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
        <section aria-label="历史对话" className={layout('历史') + (full ? ' lg:border-r lg:pr-4' : '')}>
          {back}
          <FollowUps tasks={space.tasks} busy={busy} submit={submit}
            resume={id => { select(); setFollow(id); composer.current?.focus() }} />
          <ConversationList rooms={space.rooms} main={space.main} room={room} busy={busy}
            source={space.roomCount === undefined ? undefined : {
              username, revision: space.revision, total: space.roomCount,
              visible: !minimized && (full || pane === '历史'), refresh: () => setRetry(n => n + 1),
            }}
            select={openConversation} forget={id => void submit('forget', { room: id })} />
        </section>
        <section aria-label="当前对话" className={layout('对话') + ' mx-auto w-full max-w-3xl overflow-y-auto'}>
          {strategy!==undefined && <StrategyPlan initial={strategy} onClose={published=>{setStrategy(undefined);if(published&&strategy&&draft===strategy)setDraft('')}}
            sendChat={strategy?()=>{setStrategy(undefined);send(strategy,true)}:undefined}/>}
          {itemCount !== undefined && <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={()=>setStrategy('')}>管理事件</Button>
            <Button type="button" size="sm" variant="outline" aria-label="工作事项" onClick={() => changePane('事项')}>
              工作事项{itemCount > 0 && <Badge variant="warning-light">{itemCount} 待处理</Badge>}<ChevronRight data-icon="inline-end" />
            </Button>
          </div>}
          {space.tasks.some(t => !t.done) && !following && <div className={'flex items-center gap-2 ' + (full ? 'lg:hidden' : '')}>
            <Button type="button" variant="ghost" size="sm" className="min-w-0 max-w-full" onClick={() => changePane('历史')}>
              待跟进 {space.tasks.filter(t => !t.done).length}
              <span className="truncate">{space.tasks.find(t => !t.done)?.text}</span><ChevronRight data-icon="inline-end" />
            </Button>
          </div>}
          <MessageScrollerProvider key={JSON.stringify([room, earlier?.index])}
            autoScroll={!earlier && hit === undefined} defaultScrollPosition={earlier || hit !== undefined ? 'start' : 'end'}>
            <MessageScroller className={transcriptSpace}>
              <MessageScrollerViewport role="log" aria-label="助理消息">
                <MessageScrollerContent className={full ? 'gap-7 py-3' : 'gap-4 py-1'}>
                  {!current && !running && <div className={full ? 'my-auto flex flex-col items-center gap-5 py-6 text-center' : 'flex flex-col gap-5 pt-4'}>
                    {full && <AssistantCat portrait />}
                    <div className="flex flex-col gap-1">
                      <h3 className={full ? 'text-xl font-semibold wrap-anywhere' : 'font-medium wrap-anywhere'}>{displayName && displayName !== username ? '你好，' + displayName : '你好，今天想处理什么？'}</h3>
                      <p className="text-muted-foreground">{space.delegateCount && !file ? '我可以处理文件，也可以把本条消息委派给已启用的助手。' : '我可以帮你整理文字、分析数据和处理附件。'}</p>
                    </div>
                    <div role="group" aria-label="试试这样问" className="flex flex-col items-start">
                      <p className="mb-1 text-xs font-medium text-muted-foreground">试试这样问</p>
                      {examples.map(text => <Button type="button" variant="ghost" size="sm" key={text} disabled={busy}
                        className="max-w-full justify-start text-muted-foreground" onClick={() => {
                          setDraft(text === projectSuggestion ? text : text + '：')
                          composer.current?.focus()
                        }}>
                        <ChevronRight data-icon="inline-start" /><span className="truncate">{text}</span>
                      </Button>)}
                    </div>
                  </div>}
                  {!!current?.pages && <div className="flex flex-wrap items-center gap-2">
                    {(earlier ? earlier.index > 1 : true) && <Button type="button" size="sm" variant="ghost" disabled={busy}
                      onClick={() => void loadPage(earlier ? earlier.index - 1 : current.pages!)}>更早消息</Button>}
                    {earlier && earlier.index < current.pages && <Button type="button" size="sm" variant="ghost" disabled={busy}
                      onClick={() => void loadPage(earlier.index + 1)}>后续消息</Button>}
                    {earlier && <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => { setHit(undefined); setEarlier(undefined) }}>回到最新</Button>}
                  </div>}
                  {(earlier?.messages ?? current?.messages)?.map((m, i, messages) => <MessageScrollerItem key={i} messageId={String(i)}>
                    <Message ref={hit === i ? matched : undefined} align={m.role === 'user' ? 'end' : 'start'}>
                      {m.role === 'assistant' && full && <span className="hidden shrink-0 sm:block"><AssistantCat portrait /></span>}
                      <Bubble className={m.role === 'assistant' ? 'w-full gap-2' : undefined} variant={m.role === 'user' ? 'default' : 'ghost'} align={m.role === 'user' ? 'end' : 'start'}>
                        {m.executor && <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                          <span className="wrap-anywhere">执行助手 · {m.executor.name}</span>
                          {m.executor.shared && <Badge variant="outline">共享</Badge>}
                        </div>}
                        {m.requestId&&space.pluginCalls?.filter(c=>c.room===current?.id&&c.requestId===m.requestId).map(c=><PluginCall key={c.id} row={c} detail/>)}
                        {!earlier && current?.chatPreview && i === current.messages.length - 1
                          ? <BubbleContent className="whitespace-pre-wrap wrap-anywhere">{m.text}</BubbleContent>
                          : <AssistantMessageBody message={m} question={messages[i-1]?.role === 'user' ? messages[i-1]?.text : undefined} />}
                        {m.computerJobs?.length ? <ComputerCards key={m.requestId} username={username} ids={m.computerJobs} readOnly={readOnly}
                          ticket={!busy && !earlier && !minimized && pane === '对话' && i === messages.length - 1 && space.model ? m.computerNext : undefined}
                          onComplete={resumeComputer} /> : null}
                        {m.references && <Suspense fallback={<Skeleton className="min-h-20" aria-label="加载来源" />}>
                          <AssistantSources key={m.requestId} references={m.references} navigate={close}
                            open={value => { setBriefSource(value); changePane('简报') }} />
                        </Suspense>}
                        {m.content && <ReplyArtifact message={m} items={artifacts} show={showEdition} />}
                        {m.outcome && !m.computerJobs?.length && current && <Outcome message={m} room={current.id} busy={busy}
                          submit={submit} archived={!!earlier} />}
                        {!earlier&&m.role==='assistant'&&current&&i===current.messages.length-1&&current.messages[i-1]?.role==='user'&&<EventLinks key={current.id+i} question={current.messages[i-1]!.text} navigate={close}/>}
                        {m.role === 'assistant' && m.qrCode && <ReplyQr key={m.requestId} value={m.qrCode}
                          show={image => { setPane('对话'); setPreview({ image, room }) }} />}
                        {m.requestId&&space.pluginCalls?.some(c=>c.room===current?.id&&c.requestId===m.requestId&&c.effect==='write'&&c.status==='ok')&&<Receipt text={m.text}/>}
                        {m.drill && <span className="text-xs wrap-anywhere text-muted-foreground">
                          {m.drill.simulated ? '限流演练 · 模拟 ' + m.drill.primary + ' 返回 HTTP 429'
                            : m.fallbackLabel ? '恢复验证 · 主模型暂不可用' : '恢复验证 · 主模型已回复 · ' + m.drill.primary}
                        </span>}
                        {m.fallbackLabel && <span className="text-xs wrap-anywhere text-muted-foreground">本轮已切换至 {m.fallbackLabel}</span>}
                        {m.role === 'assistant' && m.text && <Button type="button" variant="ghost" size="icon-xs"
                          className="self-start text-muted-foreground" title="复制这条回复" aria-label="复制这条回复"
                          onClick={() => copyContent(m.text, '回复')}><Copy /></Button>}
                      </Bubble>
                    </Message>
                  </MessageScrollerItem>)}
                  {!earlier && current?.pending && <div role="group" aria-label={current.chatPreview ? '核对私聊' : '核对变更'} className="flex flex-wrap gap-2">
                    {invalidPlan?<span>确认已失效，请重新发起。</span>:<Button size="sm" type="button" disabled={busy} onClick={() => void submit('decision', { room: current.id, accept: true })}>{current.chatPreview ? '确认发送' : '确认执行'}</Button>}
                    <Button size="sm" type="button" variant="outline" disabled={busy} onClick={() => void submit('decision', { room: current.id, accept: false })}>{current.chatPreview ? '取消发送' : '取消变更'}</Button>
                  </div>}
                  {running && (space.run?.text || draft) ? <Message align="end">
                    <Bubble variant="default" align="end"><BubbleContent className="whitespace-pre-wrap wrap-anywhere">{space.run?.text ?? draft}</BubbleContent></Bubble>
                  </Message> : null}
                  {running&&status?.pluginCalls?.map(c=><PluginCall key={c.id} row={c}/>)}
                  {running && <Processing status={status} />}
                </MessageScrollerContent>
              </MessageScrollerViewport>
              <MessageScrollerButton aria-label="回到最新消息" title="回到最新消息" />
            </MessageScroller>
          </MessageScrollerProvider>
          {!minimized && (pane === '对话' || (full && (pane === '文件' || pane === '历史'))) &&
            <ChatNoticeSlot register={slot} />}
          {space.chatSummaries && !minimized && <ChatNotices username={username} revision={space.revision}
            notices={status?.username === username ? status.chatNotices : undefined} enabled={space.chatReplies}
            busy={busy} readOnly={readOnly} refresh={refreshStatus} close={close} />}
          <div className="flex shrink-0 flex-col gap-2">
            {following && !file && !plugin && <div className="flex min-w-0 items-center gap-2">
              <span className="truncate text-xs text-muted-foreground">跟进 · {following.text}</span>
              <WindowAction label="取消关联" icon={X} onClick={() => setFollow(undefined)} disabled={busy} />
            </div>}
            {!file&&!!space.plugins?.length&&<div className="flex min-w-0 flex-wrap gap-2">
              {plugin?<Button type="button" size="sm" variant="secondary" disabled={busy} onClick={()=>setPlugin('')}>@ {space.plugins.find(i=>i.id===plugin)?.name??'插件已失效'}<X data-icon="inline-end"/></Button>:
              <Select disabled={busy} value="" onValueChange={v=>{if(v){setPlugin(v);setDraft(draft.replace(/@$/u,''));composer.current?.focus()}}}>
                <SelectTrigger aria-label="指定插件" size="sm"><SelectValue placeholder="@ 插件"/></SelectTrigger>
                <SelectContent>{space.plugins.map(p=><SelectItem key={p.id} value={p.id}>{p.name}</SelectItem>)}</SelectContent>
              </Select>}
              {!plugin&&draft.endsWith('@')&&space.plugins.map(p=><Button size="sm" disabled={busy} key={p.id} variant="outline" onClick={()=>{setDraft(draft.slice(0,-1));setPlugin(p.id);composer.current?.focus()}}>{p.name}</Button>)}
            </div>}
            {file && <Button type="button" size="sm" variant="secondary" disabled={busy} className="max-w-full self-start" aria-label={'移除附件' + file} onClick={() => setFile('')}><span className="truncate">{file}</span><X data-icon="inline-end" /></Button>}
            <InputGroup className="bg-card">
              <InputGroupTextarea ref={composer} aria-label="消息" placeholder={`向${assistantName || '超级助理'}提问…`} value={running ? '' : draft}
                maxLength={4096} readOnly={busy} className="max-h-32 overflow-auto" onChange={e => setDraft(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229 && !busy && draft.trim() && space.model) {
                    e.preventDefault()
                    send()
                  }
                }} />
              <InputGroupAddon align="block-end">
                <WindowAction label="工作文件" icon={Plus} onClick={() => changePane(pane === '文件' ? '对话' : '文件')} />
                <WindowAction label="我的电脑" icon={Monitor} onClick={()=>openComputer(true)} />
                {computerOpen&&<ComputerDialog username={username} readOnly={readOnly} close={()=>openComputer(false)}/>}
                {readOnly && <Badge variant="outline">临时只读</Badge>}
                <AssistantContext summary={current?.summary} summarized={current?.summarized} base={file ? space.fileContext : space.context} memory={space.memory} messages={current?.messages ?? []}
                  draft={draft} file={space.files.find(f => f.name === file)} model={space.models.find(m => m.id === space.model)} />
                {running ? <InputGroupButton type="button" size="icon-sm" variant="default" aria-label="停止" title="停止生成"
                  className="relative" onClick={() => void stop()}>
                  <Spinner aria-hidden="true" className="absolute size-6 motion-reduce:animate-none" />
                  <Square aria-hidden="true" className="scale-50 fill-current" />
                </InputGroupButton>
                  : <InputGroupButton type="button" variant="default" size="icon-sm" aria-label="发送"
                    aria-disabled={busy || !draft.trim() || !space.model} onClick={() => send()}><ArrowUp /></InputGroupButton>}
              </InputGroupAddon>
            </InputGroup>
            {!space.model && <p role="status" className="text-center text-xs text-muted-foreground">请先在顶部的超级助理设置中选择对话模型</p>}
          </div>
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
