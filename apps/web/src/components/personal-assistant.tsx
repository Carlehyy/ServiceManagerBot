import { Suspense, useCallback, useContext, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { readDrafts } from '@/lib/assistantDrafts'
import { lastAssistantRoom } from '@/lib/assistantRoom'
import { createOpeningRequest } from '@/lib/opening-request'
import { assistantWorkspaceChunk, replyContentChunk } from '@/lib/route-chunks'
import { api, ApiError } from '@/lib/api'
import { useSidebar } from '@/components/ui/sidebar'
import { Dialog, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { Skeleton } from '@/components/ui/skeleton'
import { OPEN_ASSISTANT_BRIEFS_EVENT } from '@/pages/admin/smart-routing/smartRoutingApi'
import { AssistantBriefsDrawer } from './assistant-briefs-drawer'
import { type Activity, AssistantLauncher, assistantState, DEFAULT_ASSISTANT_NAME } from './assistant-launcher'
import { AssistantSession } from './assistant-session'
import { useAssistantWindow, type LaunchOrigin, type WindowMode } from './assistant-window'
import type { ChatNotice } from './assistant-chat-replies'
import type { Artifact } from './assistant-artifacts'
import type { HistorySource } from './use-conversation-history'
import type { Conversation } from './assistant-conversation'
import type { AssistantMessage, ContextBase } from './assistant-context'
import type { PersonalLearning } from './assistant-learning'
import type { Call } from './plugin-call'

const Workspace = assistantWorkspaceChunk.Component
const url = '/api/personal-assistant'
type Run = { pause?: 'available' | 'requested' | 'paused'; id: string; state: 'queued' | 'running'; text?: string; room?: string }
type Status = { trace?: { visualStatus?: string; id: string; calls: string[]; active?: string }; chatNotices?: ChatNotice[]; routingCount?: number; pluginCalls?:Call[]; activity: Activity | null; username: string; assistantName: string; run?: Run; executor?: AssistantMessage['executor']; fallbackLabel?: string }
export type Space = PersonalLearning & {
  folders?: boolean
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
  models: { id: string; images?: boolean; preferred: boolean; label: string; contextWindow?: number; defaultWindow?: boolean }[]
  roomCount?: number
  recent?: HistorySource['recent']
  rooms: Conversation[]
  media?: import("../../../smbot/src/personal-assistant/attachments").Media[]
  artifacts?: Artifact[]
  files: { name: string; text: string }[]
}

type Member = { username: string; displayName?: string }

export type Observation = Status & { observedFor?: string }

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

export type AssistantOpening = ReturnType<typeof createOpeningRequest<Space | { requiresPhrase: true }>>
export type WorkspaceProps = Member & {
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
  const [opening] = useState(() => createOpeningRequest<Space | { requiresPhrase: true }>())
  const opened = mode !== null
  const { username, linkedRoom } = props
  useLayoutEffect(() => {
    if (!opened) return
    const focus = linkedRoom ?? readDrafts(username).pending?.room ?? lastAssistantRoom(username)
    opening.start(JSON.stringify([username, focus]), async signal => {
      const result = await api<Space | { requiresPhrase: true }>('POST', url, { action: 'open', username, focus, includeRecent: true }, { signal })
      if (!signal.aborted && 'rooms' in result && result.rooms.some(r => r.messages.some(m => m.role === 'assistant'))) {
        replyContentChunk.prefetch()
      }
      return result
    })
    return opening.cancel
  }, [opened, username, linkedRoom, opening])
  return <Dialog modal={false} open={mode !== null} onOpenChange={open => { if (!open) props.close() }}>
    <DialogContent showCloseButton={false} returnFocusTo={() => trigger.current ?? document.querySelector('[data-slot="sidebar-trigger"]')}
      className="assistant-window flex transition-colors translate-x-0 translate-y-0 flex-col overflow-hidden sm:max-w-[calc(100%-2rem)]"
      data-full={mode === 'full'} style={layout.style}
      onOpenAutoFocus={e => { e.preventDefault(); title.current?.focus() }}
      onInteractOutside={e => e.preventDefault()}
      onEscapeKeyDown={e => {
        const focused = document.activeElement
        // Radix handles Escape in capture. Let an open source list close first.
        if (focused?.closest('[data-sources-open="true"]') || !title.current?.closest('[role="dialog"]')?.contains(focused)) {
          e.preventDefault()
        }
      }}>
      <DialogDescription className="sr-only">个人对话、记忆和文件。拖动标题移动窗口，拖动四边或四角调整大小，也可以使用方向键。双击标题栏切换全屏。</DialogDescription>
      <Suspense fallback={<><DialogTitle>超级助理</DialogTitle><Skeleton role="status" aria-label="加载对话" className="flex-1" /></>}>
        <Workspace key={props.username} opening={opening} {...props} mode={mode ?? 'floating'} title={title} layoutControls={layout} />
      </Suspense>
      {layout.handles}
    </DialogContent>
  </Dialog>
}
