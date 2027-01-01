import { documentContext, MAX_VISUALS } from '../../../../smbot/src/personal-assistant/context'
import { lazy, Suspense, useContext, useEffect, useEffectEvent, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react'
import { ArrowLeft, ChevronRight, ChevronUp, Download, Eye, FolderOpen, Library, History, Maximize2, Minimize2, Minus, Settings, SquarePen, X, type LucideIcon } from 'lucide-react'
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
import { AssistantCat } from '../assistant-cat'
import { AssistantPreview, usePreviewDock } from '../assistant-artifacts'
import { useAssistantEntrance, type useAssistantWindow } from '../assistant-window'
import { ConversationList } from '../assistant-conversation'
import { AssistantSession } from '../assistant-session'
import { FollowUps, Remove } from '../assistant-learning'
import { ComputerDialog } from '../computer-actions'
import { ChatNotices } from '../assistant-chat-replies'
import type { AssistantOpening, Space, WorkspaceProps } from '../personal-assistant'
import { autoSelection, pictureCount, followImages, type Selection } from './documentSelection'
import { Attachment } from '@/components/uistacks/attachment'
import { accepted, encodeFile, kind, MediaTray, mediaUrl, imageFile, pastedFiles } from './AssistantFiles'
import { FolderPanel } from './FolderPanel'
import { FolderDialog } from './FolderDialog'
import { SaveCopy, type FolderTools } from './FolderOutputs'
import { folderUrl, forTurn, leaf, pagedFile, parent, textFile as isTextFile, type FolderAction, type FolderEntry,
  type FolderLocation, type FolderPreview, type FolderSelection } from './folder'
import { AssistantComposer } from './AssistantComposer'
import { AssistantWelcome } from './AssistantWelcome'
import { AssistantTurn, RunningTurn } from './AssistantTurn'
import type { AssistantMessage } from '../assistant-context'
import { AssistantContext } from './AssistantContext'
import { AssistantMenu, AssistantNavigation } from './AssistantNavigation'
import { JumpToLatest } from '@/components/uistacks/jump-to-latest'
import { requestId } from '@/lib/request-id'
import { editDraft, readDrafts, reconcileDrafts, saveDrafts } from '@/lib/assistantDrafts'
import { lastAssistantRoom, rememberAssistantRoom, restoreAssistantRoom } from '@/lib/assistantRoom'
import { recoverAssistantTurn, type SendingTurn } from '@/lib/assistantTurn'

const AssistantResults = lazy(() => import('./AssistantResults'))
const StrategyPlan = lazy(() => import('@/pages/admin/smart-routing/StrategyPlan').then(m => ({ default: m.StrategyPlan })))
const AssistantItems = lazy(() => import('../assistant-items').then(m => ({ default: m.AssistantItems })))
const DocumentIntake = lazy(() => import('./DocumentIntake'))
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

export default function Workspace({ opening, linkedRoom, briefRequest, clearBriefRequest, username, displayName, assistantName, openSettings, mode, setMode, title, close, status, track, layoutControls, origin, refreshStatus }: WorkspaceProps & {
  opening: AssistantOpening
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
  const [textFile, setTextFile] = useState('')
  const [documents, setDocuments] = useState<Selection[]>([])
  const [readingId, readDocument] = useState('')
  const reading = space?.media?.find(m => m.id === readingId)
  const [location, navigate] = useState<FolderLocation>({ tab: 'files', path: '' })
  const [folderAction, editFolder] = useState<FolderAction>()
  const [folder, setFolder] = useState<FolderSelection>()
  const [picking, pickFolderPages] = useState(false)
  const [folderRevision, reloadFolder] = useState(0)
  const file = folder ? '个人目录' + (folder.entry.path ? ' / ' + folder.entry.path : '') : textFile || documents[0]?.id || ''
  function setFile(name: string) {
    setFolder(undefined)
    pickFolderPages(false)
    setTextFile(name)
    setDocuments([])
    readDocument('')
  }
  function addMedia(items: NonNullable<Space['media']>) {
    setTextFile('')
    setDocuments(list => [...list, ...items.filter(m => !list.some(d => d.id === m.id))
      .map(({ id, name }): Selection => imageFile(name) ? { id, visual: true } : { id, pending: true })])
    setPane('对话')
  }
  const [uploading, setUploading] = useState<File>()
  const [failedFile, failFile] = useState<File[]>()
  const selectedMedia = documents.length > 0
  const pendingDocument = documents.find(d => d.pending)?.id
  const [progress, setProgress] = useState('')
  useEffect(() => {
    if (!pendingDocument) return
    const controller = new AbortController()
    const { signal } = controller
    const id = pendingDocument
    setProgress('正在打开文档')
    const finish = (selection: Selection) => {
      if (!signal.aborted) setDocuments(list => list.map(d => d.id === id && d.pending ? selection : d))
    }
    void import('./scanDocument').then(({ scanDocument }) =>
      scanDocument(mediaUrl(id) + '&preview=1', signal, true, (page, scan) =>
        setProgress('正在解析 ' + page + '/' + scan.texts.length + ' 页')))
      .then(scan => finish(autoSelection(id, scan)))
      .catch(() => finish({ id, problem: '解析失败，请选页重试' }))
    return () => controller.abort()
  }, [pendingDocument])
  const [drafts, setDrafts] = useState(() => readDrafts(username))
  const [computerOpen, openComputer] = useState(false)
  const [pane, setPane] = useState('对话')
  const [results, setResults] = useState(false)
  const [reference, refer] = useState<{ room?:string; id:string }>()
  useEffect(() => { setResults(false); refer(undefined) }, [room])
  const [briefSource, setBriefSource] = useState<import('../../../../smbot/src/personal-assistant/references').BriefSource>()
  const [strategy, setStrategy] = useState<string>()
  const [itemCount, setItemCount] = useState<number>()
  useEffect(() => { setItemCount(status?.routingCount) }, [status?.routingCount])
  const [error, setError] = useState('')
  const [task, setTask] = useState('')
  const active = useRef<AbortController | null>(null)
  const positions = useRef(new Map<string, number>())
  const [sent, setSent] = useState(0)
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
  const busy = !!task || running || !!uploading
  const current = space?.rooms.find(r => r.id === room)
  const [preview, setPreview] = useState<{ id?: string; name?: string; room?: string; image?: Blob; media?: string; initialPage?: number; folder?: FolderPreview }>()
  const docked = usePreviewDock(full)
  const artifacts = space?.artifacts ?? []
  const cited = reference?.room === room && artifacts.find(item => item.id === reference?.id)
  const activePreview = !minimized && preview?.room === room && (pane === '对话' || pane === '文件')
  const edition = activePreview ? artifacts.find(item => item.id === preview?.id) : undefined
  const localFile = !activePreview ? undefined : preview?.image ? { name: '二维码.png', image: preview.image }
    : space?.files.find(item => item.name === preview?.name)
  const mediaPreview = activePreview ? space?.media?.find(item => item.id === preview?.media) : undefined
  const previewMedia = (media: string, initialPage?: number) => setPreview({ media, room, initialPage })
  const folderPreview = activePreview && space?.folders ? preview?.folder : undefined
  const showing = !!edition || !!localFile || !!mediaPreview || !!folderPreview
  const showEdition = (id: string) => { setPane('对话'); setPreview({ id, room }) }
  const draft = drafts.texts.get(current?.id ?? 'new') ?? ''
  const [dismissed, dismiss] = useState<string>()
  const last = current?.messages.at(-1)
  const previousVision = last?.vision ?? (/(?:刚才|前面|之前|上一|上面).{0,8}(?:图片|截图|扫描件|照片|图中|张图)/u.test(draft)
    ? current?.messages.slice().reverse().find(m => m.vision)?.vision : undefined)
  const again = !file && !plugin && !following && !earlier && !edition && !reference && last?.requestId && last.requestId !== dismissed &&
    !current?.pending && space && !isStrategyIntent(draft) ? followImages(draft, previousVision, space.model, space.modelRevision) : []
  const selected = selectedMedia ? documents : again
  const pictures = pictureCount(selected)
  const contextFile = folder ? documentContext([{ name: file, pages: folder.pages }]) : selected.length ? documentContext(selected.map(d => ({
    name: space?.media?.find(m => m.id === d.id)?.name ?? '', pages: d.pages, visual: d.visual,
  }))) : space?.files.find(f => f.name === file)
  const imageSupport = space?.models.find(m => m.id === space.model)?.images
  const warning = again.some(d => !space?.media?.some(m => m.id === d.id)) ? '原附件已删除，请选择不带图或重新上传。'
    : pictures > MAX_VISUALS ? '每轮最多读取 8 张图片或扫描页，请减少页数。'
    : pictures && !imageSupport ? '当前模型未启用图片输入，请切换模型或调整读取方式。' : ''
  function suggest(text: string) {
    const combined = draft ? draft + '\n' + text : text
    if (combined.length > 4096) return toast.error('草稿已满，请先精简内容')
    setDraft(combined)
    composer.current?.focus({ preventScroll: true })
  }
  function setDraft(text: string) {
    if (!text) refer(undefined)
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
  // Plugin approval deadlines use the server's wall-clock timestamp. Recheck it on click after sleep.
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
    const focus = linkedRoom ?? drafts.pending?.room ?? lastAssistantRoom(username)
    const request = opening.take(JSON.stringify([username, focus]), signal)
      ?? api<Space | { requiresPhrase: true }>('POST', url, { action: 'open', username, focus, includeRecent: true }, { signal })
    request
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
      const next = await api<Space>('POST', action === 'attach' ? url + '/attachments' : url, { action, username, revision: space?.revision, focus: room ?? null, ...args }, { signal: controller.signal })
      if (controller.signal.aborted) return
      if (action === 'open') {
        setPhrase('')
        openSpace(next)
        return
      }
      setSpace(next)
      if (next.folders && (action === 'send' || action === 'decision')) reloadFolder(value => value + 1)
      if (next.projectChanged) window.dispatchEvent(new Event('smbot:projects-changed'))
      if (action === 'send') {
        refer(undefined)
        setRoom(next.rooms[0]?.id)
        const delivered = next.rooms[0]?.messages.at(-1)?.content?.blocks?.find(b => b?.type === 'file')
        if (edition && delivered && next.artifacts?.some(i => i.id === delivered.id && i.series === edition.series))
          setPreview({ id: delivered.id, room })
      }
      if (['remove','upload','attach','detach'].includes(action)) setPreview(undefined)
      if (action === 'attach') addMedia(next.media!.filter(m => !space?.media?.some(f => f.id === m.id)))
      if (action === 'detach') setDocuments(list => list.filter(d => next.media?.some(m => m.id === d.id)))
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
      if (action === 'remove' && !selectedMedia && !next.files.some(f => f.name === file)) setFile('')
      return true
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

  async function upload(files: File[]) {
    const selected = files[0]
    if (!selected || busy || active.current) return
    failFile(undefined)
    if (folder) return setError('请先移除本轮个人目录选择，再上传附件')
    if (plugin || following) return setError('请先移除已关联的插件或跟进事项')
    const extensions = accepted.split(',')
    if (files.some(f => !extensions.some(ext => f.name.toLowerCase().endsWith(ext)))) return setError('暂不支持这种文件格式')
    const text = files.some(f => /\.(txt|csv|tsv|json|md)$/i.test(f.name))
    if ((text && (files.length > 1 || selectedMedia)) || (!text && textFile)) return setError('文本工作文件需单独使用，请先移除本轮附件')
    if (documents.length + files.length > 5) return setError('每轮最多选择五份图片或文档')
    if (files.reduce((size, file) => size + file.size, 0) > (text ? 65536 : 8 * 1024 * 1024))
      return setError(text ? '文本文件不能超过 64 KiB' : '每次上传不能超过 8 MiB，请分批添加')
    setUploading(selected)
    const name = selected.name
    try {
      const ok = text
        ? await submit('upload', { file: { name, text: new TextDecoder('utf-8', { fatal: true }).decode(await selected.arrayBuffer()) } })
        : await submit('attach', { name, data: await encodeFile(selected),
            others: await Promise.all(files.slice(1).map(async f => ({ name: f.name, data: await encodeFile(f) }))) })
      if (!ok) failFile(files)
    } catch {
      failFile(files)
      setError(text ? '请选择 UTF-8 文本文件' : '读取失败，请重新选择文件')
    } finally { setUploading(undefined) }
  }
  function receive(files: FileList) {
    void upload(Array.from(files))
  }
  async function openConversation(id?: string, page?: number, match?: number, reportId?: string) {
    if (!id) return select()
    if (active.current || busy || !space) return
    if (!reportId && !page && space.rooms.some(r => r.id === id)) return select(id, match)
    if (reportId) setHit(undefined)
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
      if (reportId) {
        const messages = segment?.messages ?? next.rooms.find(r => r.id === id)?.messages
        const index = messages?.findIndex(m => m.content?.blocks.some(b => b.type === 'file' && b.id === reportId))
        if (next.run || !index || index < 1 || messages?.[index - 1]?.role !== 'user') {
          toast.error('原消息位置已变化，请重新打开来源')
          return
        }
        match = index - 1
      }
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
    setResults(false)
    refer(undefined)
    failFile(undefined)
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
    setResults(false)
    setPreview(undefined)
    if (next !== '简报') setBriefSource(undefined)
    setPane(next)
    title.current?.focus()
  }
  function send(message = draft, ordinary = false) {
    if (!space?.model || busy || active.current || !message.trim()) return
    if (reference && (!cited || file || plugin || following)) return toast.error('报告引用已失效或与其他附件冲突，请移除后重试')
    if (folder && (!space.folders || selectedMedia || textFile || plugin || following))
      return setError('请移除本轮个人目录选择，再重新选择范围')
    if (failedFile) return setError('请重试或移除上传失败的附件')
    if (pendingDocument) return setError('正在解析，请稍候再发送')
    if (documents.some(d => d.problem)) return setError('请先调整文档读取范围')
    if (warning) return setError(warning)
    const refs = selectedMedia ? documents.map(({ id, visual, pages }) => ({ id, visual, pages }))
      : message === draft && !ordinary ? again : []
    if (refs.some(d => !space.media?.some(m => m.id === d.id))) return setError('附件已失效，请重新选择')
    if (selectedMedia && contextFile && new TextEncoder().encode(contextFile.text).length > 65536)
      return setError('本轮所选文字超过 64 KiB，请减少页数')
    if(!ordinary && itemCount!==undefined && !readOnly && !following && !plugin && !file && message===draft && isStrategyIntent(message)){
      setStrategy(message)
      return
    }
    setEarlier(undefined)
    const turn = { id: requestId(), room: current?.id, stopping: false }
    positions.current.delete(JSON.stringify([room, undefined]))
    setSent(n => n + 1)
    sending.current = turn
    setDrafts(previous => ({ ...previous, pending: { ...turn } }))
    const selectedReport = cited ? cited.id : !file && !plugin && !following && edition && /\.md$/i.test(edition.name) &&
      /(?:这份|该|这版|当前|正在看|打开的)(?:[^，。\n]{0,8})(?:报告|简报|周报|纪要|方案)/u.test(message) ? edition.id : undefined
    void submit('send', { edition: selectedReport, taskId: !file && !plugin ? following?.id : undefined, installationId: !file && plugin || undefined, requestId: turn.id, readOnly, text: message, room: turn.room, file: !selectedMedia && !folder && file || undefined,
      ...(folder && forTurn(folder)),
      documents: refs.length ? refs : undefined, model: space.model, modelRevision: space.modelRevision })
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

  function chooseEntry(entry: FolderEntry) {
    if (busy) return
    if (plugin || following || selectedMedia || textFile || failedFile)
      return toast.error('请先移除本轮附件、插件或跟进事项')
    setError('')
    setPreview(undefined)
    setFolder({ entry })
    setPane('对话')
    requestAnimationFrame(() => composer.current?.focus())
  }

  function locate(entry: FolderEntry, open = entry.directory) {
    navigate(open ? { tab: 'folder', path: entry.path }
      : { tab: 'folder', path: parent(entry.path), locate: entry.path, version: entry.version })
    changePane('文件')
  }

  const folders: FolderTools | undefined = space?.folders ? {
    locate,
    preview: entry => setPreview({ room, folder: { entry } }),
    saveAs: !readOnly ? source => editFolder({ op: 'saveAs', path: location.path, source }) : undefined,
    revise: !busy && !readOnly && !file && !plugin && !following && !draft && !failedFile ? entry => {
      chooseEntry(entry)
      suggest('请修订选中的文件，修改要求是')
    } : undefined,
  } : undefined

  function toggleFull() {
    setMode(full ? 'floating' : 'full')
  }
  const positionKey = JSON.stringify([room, earlier?.index])
  const lastReply = current?.messages.at(-1)
  const welcome = !current && !running
  const canCreate = !busy && !!(current || file || plugin || following || pane !== '对话')
  const navigation = {
    count: itemCount, busy,
    results: () => { changePane('对话'); setResults(!results) },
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
      {full && <div className="hidden lg:flex">
        <WindowAction label="会话成果" icon={Library} onClick={navigation.results} />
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

  const attachments = <>
    <Label htmlFor="private-file">工作文件</Label>
    <Input id="private-file" type="file" multiple accept={accepted} disabled={busy || !!folder} onChange={e => { if (e.target.files?.length) receive(e.target.files); e.target.value = '' }} />
    <p className="text-xs text-muted-foreground">图片、PDF、DOCX、XLSX、PPTX 每轮可选 5 份，每次上传共 8 MiB 以内。UTF-8 文本、CSV、TSV、JSON、MD 单独使用，最多 64 KiB。可拖入对话或粘贴截图。</p>
    {space.media?.map(m => <div key={m.id} className="flex min-w-0 items-center gap-1">
      <Button type="button" size="sm" className="min-w-0 flex-1 justify-start" disabled={busy || !!plugin || !!following || !!folder}
        variant={documents.some(d => d.id === m.id) ? 'secondary' : 'ghost'} onClick={() => {
          if (textFile) return toast.error('请先移除本轮文本文件')
          if (documents.length >= 5 && !documents.some(d => d.id === m.id)) return toast.error('每轮最多选择五份图片或文档')
          addMedia([m])
        }}>
        <span className="truncate">{m.name}</span></Button>
      <Button type="button" size="icon-sm" variant="ghost" aria-label={'预览 ' + m.name} onClick={() => previewMedia(m.id)}><Eye /></Button>
      <Button size="icon-sm" variant="ghost" asChild><a href={mediaUrl(m.id) + '&download=1'} download={m.name} aria-label={'下载 ' + m.name}><Download /></a></Button>
      {folders?.saveAs && <SaveCopy busy={busy} save={folders.saveAs} source={{ source: 'media', id: m.id, name: m.name }} />}
      <Remove title={m.name} busy={busy} remove={() => void submit('detach', { id: m.id })} />
    </div>)}
    {space.files.map(f => <div key={f.name} className="flex items-center gap-1">
      <Button type="button" size="sm" className="min-w-0 flex-1 justify-start" disabled={busy || !!folder} variant={file === f.name ? 'secondary' : 'ghost'} onClick={() => { if (selectedMedia) return toast.error('请先移除本轮图片或文档'); setFile(f.name); setPane('对话') }}><span className="truncate">{f.name}</span></Button>
      <Button type="button" size="icon-sm" variant="ghost" aria-label={'预览 ' + f.name} onClick={() => {
        const latest = artifacts.filter(item => item.name === f.name).at(-1)
        setPreview(latest ? { id: latest.id, room } : { name: f.name, room })
      }}><Eye /></Button>
      <Button type="button" size="icon-sm" variant="ghost" aria-label={'下载' + f.name} onClick={() => download(f)}><Download /></Button>
      {folders?.saveAs && <SaveCopy busy={busy} save={folders.saveAs} source={{ source: 'file', id: f.name, name: f.name }} />}
      <Remove title={f.name} busy={busy} remove={() => void submit('remove', { name: f.name })} />
    </div>)}
  </>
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
      <div className={pane === '事项' || pane === '简报' ? 'hidden' : 'grid min-h-0 flex-1 grid-cols-1 grid-rows-1 gap-4 ' + ((showing || results) && docked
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
                username, revision: space.revision, total: space.roomCount, recent: space.recent,
                visible: !minimized && (full || pane === '历史'), refresh: () => setRetry(n => n + 1),
              }}
              select={openConversation} forget={id => void submit('forget', { room: id })} />
          </div>
          {full && <Button type="button" variant="ghost" className="hidden shrink-0 justify-start lg:flex"
            disabled={busy} onClick={navigation.settings}><Settings />超级助理设置</Button>}
        </section>
        <section aria-label="当前对话" data-welcome={welcome}
          onDragOver={e => { if (e.dataTransfer.types.includes('Files')) e.preventDefault() }}
          onDrop={e => { if (e.dataTransfer.files.length) { e.preventDefault(); receive(e.dataTransfer.files) } }}
          onPaste={e => { if (e.clipboardData.files.length) { e.preventDefault(); void upload(pastedFiles(Array.from(e.clipboardData.files), space.media ?? [])) } }}
          className={layout('对话') + ' assistant-thread mx-auto w-full max-w-3xl overflow-y-auto p-1'}>
          {strategy !== undefined && <Suspense fallback={<Spinner />}><StrategyPlan initial={strategy} onClose={published => {
            setStrategy(undefined)
            if (published && strategy && draft === strategy) setDraft('')
          }} sendChat={strategy ? () => { setStrategy(undefined); send(strategy, true) } : undefined} /></Suspense>}
          {space.tasks.some(t => !t.done) && !following && <div className={'flex items-center gap-2 ' + (full ? 'lg:hidden' : '')}>
            <Button type="button" variant="ghost" size="sm" className="min-w-0 max-w-full" onClick={() => changePane('历史')}>
              待跟进 {space.tasks.filter(t => !t.done).length}
              <span className="truncate">{space.tasks.find(t => !t.done)?.text}</span><ChevronRight data-icon="inline-end" />
            </Button>
          </div>}
          {welcome ? <div className="assistant-welcome flex min-h-0 flex-col overflow-y-auto p-1">
            <AssistantWelcome full={full} name={displayName !== username ? displayName : undefined}
              file={!!file} delegate={!!space.delegateCount && !readOnly && !plugin} busy={busy}
              choose={suggest} />
          </div> : <JumpToLatest key={positionKey} height="100%" className={transcriptSpace}
              initialTop={hit !== undefined ? 0 : positions.current.get(positionKey) ?? (earlier ? 0 : undefined)}
              remember={top => {
                if (top === undefined) positions.current.delete(positionKey)
                else positions.current.set(positionKey, top)
              }}
              jumpKey={sent} replyKey={lastReply?.requestId + '/' + current?.messages.length}>
              <div className={'flex min-w-0 flex-col ' + (full ? 'gap-8 p-2' : 'gap-5 p-1')}>
                  {!!current?.pages && <div className="flex flex-wrap items-center gap-2">
                    {(earlier ? earlier.index > 1 : true) && <Button type="button" size="sm" variant="ghost" disabled={busy}
                      onClick={() => void loadPage(earlier ? earlier.index - 1 : current.pages!)}>更早消息</Button>}
                    {earlier && earlier.index < current.pages && <Button type="button" size="sm" variant="ghost" disabled={busy}
                      onClick={() => void loadPage(earlier.index + 1)}>后续消息</Button>}
                    {earlier && <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => { positions.current.delete(JSON.stringify([room, undefined])); setHit(undefined); setEarlier(undefined) }}>回到最新</Button>}
                  </div>}
                  {current && (earlier?.messages ?? current.messages).map((m, i, messages) => {
                    const last = !earlier && i === messages.length - 1
                    const prev = messages[i - 1]
                    return <div className="min-w-0" key={m.requestId ? m.requestId + m.role + i : i}>
                      <div ref={hit === i ? matched : undefined} className={hit === i ? 'bg-accent' : undefined}>
                        <AssistantTurn message={m} question={prev?.role === 'user' ? prev.text : undefined}
                          room={current.id} username={username} full={full} last={last} archived={!!earlier}
                          busy={busy} readOnly={readOnly} resume={resumeComputer}
                          ticket={!busy && last && !minimized && pane === '对话' && space.model ? m.computerNext : undefined}
                          folderPreview={last && !!current.folderPreview} privateChat={last && !!current.chatPreview} pending={last && !!current.pending}
                          expired={expired()} decide={async accept => {
                            // A background tab may not have received the expiry timer yet.
                            if (accept && readOnly) return
                            if (accept && expired()) return refreshExpiry(n => n + 1)
                            await submit('decision', { room: current.id, accept, ...(current.folderPreview && { readOnly }) })
                          }}
                          media={space.media} previewMedia={previewMedia} folders={folders}
                          choose={!file && !plugin && !following && !draft && !readOnly ? (text, item) => {
                            if (artifacts.some(a => a.series === item.series && a.version > item.version)
                              || !space.files.some(f => f.name === item.name)) return toast.error('请先选择最新版本')
                            setFile(item.name)
                            suggest(text)
                          } : undefined}
                          submit={async (action,args) => { await submit(action,args) }} calls={space.pluginCalls} artifacts={artifacts} show={showEdition}
                          showImage={image => { setPane('对话'); setPreview({ image, room }) }}
                          navigate={close} brief={value => { setBriefSource(value); changePane('简报') }} />
                      </div>
                    </div>
                  })}
                  {running && <RunningTurn hold={async (id,pause) => {
                    try { await api('POST',url,{action:'hold',id,pause,username}); refreshStatus() }
                    catch { toast.error('任务状态已变化，请核对当前进度'); refreshStatus() }
                  }} status={status?.run?.id === (space.run?.id ?? sending.current?.id) ? status : null} text={space.run?.text ?? draft} />}
                </div>
            </JumpToLatest>}
          {!minimized && (pane === '对话' || (full && (pane === '文件' || pane === '历史'))) &&
            <ChatNoticeSlot register={slot} />}
          {space.chatSummaries && !minimized && <ChatNotices username={username} revision={space.revision}
            notices={status?.username === username ? status.chatNotices : undefined} enabled={space.chatReplies}
            busy={busy} readOnly={readOnly} refresh={refreshStatus} close={close} />}
          {uploading ? <Attachment name={uploading.name} status="uploading" kind={kind(uploading.name)} />
            : failedFile ? <Attachment name={failedFile[0]!.name} status="error" kind={kind(failedFile[0]!.name)}
                onRemove={() => { failFile(undefined); setError('') }} onRetry={() => void upload(failedFile)} /> : null}
          {selectedMedia && !running && <div className="flex max-h-36 shrink-0 flex-col gap-2 overflow-auto p-1" aria-label="本轮附件">
            {documents.map(d => {
              const item = space.media?.find(m => m.id === d.id)
              const remove = () => setDocuments(list => list.filter(m => m.id !== d.id))
              return item ? <MediaTray key={d.id} item={item} busy={busy} preview={() => previewMedia(d.id)}
                selection={d} progress={d.id === pendingDocument ? progress : undefined} remove={remove}
                read={() => imageFile(item.name)
                  ? setDocuments(list => list.map(row => row.id === d.id ? { id: row.id, visual: row.visual ? undefined : true } : row))
                  : readDocument(d.id)} />
                : <Button key={d.id} type="button" variant="outline" size="sm" onClick={remove}>移除不可用附件</Button>
            })}
          </div>}
          {!!again.length && !running && <div className="flex max-h-28 min-w-0 shrink-0 flex-wrap overflow-y-auto items-center gap-1 text-xs text-muted-foreground">
            追问时将再次发送
            {again.map(d => {
              const item = space.media?.find(m => m.id === d.id)
              return <Button key={d.id} type="button" size="sm" variant="ghost" disabled={!item} className="min-w-0 max-w-full"
                onClick={() => previewMedia(d.id, d.pages?.[0]?.page)}><Eye /><span className="truncate">{item?.name ?? '附件已删除'}</span>
                {d.pages && '第 ' + d.pages.map(p => p.page).join('、') + ' 页'}</Button>
            })}
            <Button type="button" size="sm" variant="outline" onClick={() => dismiss(last?.requestId)}>不带图</Button>
          </div>}
          {!running && (warning || (selectedMedia && pictures > 0)) && <p role="status" className="text-xs text-muted-foreground">
            {warning || '将向当前模型发送 ' + pictures + ' 张图像，追问时可再次引用。'}
          </p>}
          {reading && <Suspense fallback={<Spinner />}><DocumentIntake item={reading} key={reading.id}
            initialMode={documents.find(d => d.id === reading.id)?.mode}
            previous={documents.find(d => d.id === reading.id)?.pages} close={() => readDocument('')}
            confirm={(pages, mode) => {
              setDocuments(list => list.map(d => d.id === reading.id ? { id: d.id, mode, pages: pages.length ? pages : undefined } : d))
              readDocument('')
            }} /></Suspense>}
          {folder && !folder.entry.directory && !running && !isTextFile(folder.entry.path) &&
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Button type="button" size="sm" variant="ghost" onClick={() => setPreview({ room, folder: { entry: folder.entry } })}>
                <Eye />预览
              </Button>
              {pagedFile(folder.entry.path) && <Button type="button" variant="outline" size="sm" disabled={busy}
                onClick={() => pickFolderPages(true)}>{folder.pages?.length ? '已选 ' + folder.pages.length + ' 页' : '选择页码'}</Button>}
              {!folder.pages?.length && <span className="text-xs text-muted-foreground">仅预览，模型未读取原件</span>}
            </div>}
          {picking && folder && <Suspense fallback={<Spinner />}><DocumentIntake
            item={{ id: folder.entry.version, name: leaf(folder.entry.path) }} previous={folder.pages}
            previewUrl={folderUrl(folder.entry) + '&preview=1'} close={() => pickFolderPages(false)}
            confirm={pages => {
              setFolder({ entry: folder.entry, pages: pages.length ? pages : undefined })
              pickFolderPages(false)
            }} /></Suspense>}
          {reference && <div className="flex min-w-0 items-center gap-1 text-xs">
            <span className="truncate">{cited ? '引用 ' + cited.name + ' · 第 ' + cited.version + ' 版' : '引用的报告已不可用'}</span>
            <Button type="button" size="icon-xs" variant="ghost" aria-label="移除报告引用" onClick={() => refer(undefined)}><X /></Button>
          </div>}
          <AssistantComposer input={composer} full={full} busy={busy} running={running} readOnly={readOnly}
            preventSend={!!pendingDocument || !!warning || documents.some(d => !!d.problem)}
            model={space.model} name={assistantName} draft={draft} edit={setDraft} send={() => send()} stop={() => void stop()}
            file={selectedMedia ? '' : file} folder={!!folder} hasMedia={!!selectedMedia} toggleFiles={() => changePane(pane === '文件' ? '对话' : '文件')} removeFile={() => setFile('')}
            computer={() => openComputer(true)} plugins={space.plugins} plugin={plugin} selectPlugin={setPlugin}
            follow={following?.text} removeFollow={() => setFollow(undefined)}
            context={<AssistantContext summary={current?.summary} summarized={current?.summarized}
              pictures={pictures} base={file || again.length ? space.fileContext : space.context} memory={space.memory} messages={current?.messages ?? []}
              draft={draft} file={contextFile} model={space.models.find(m => m.id === space.model)} />} />
          {computerOpen && <ComputerDialog username={username} readOnly={readOnly} chooseTargets={prefix => {
            setDraft(prefix + draft.replace(/^在「[^」]+」(?:和「[^」]+」)*电脑上，/u, ''))
            requestAnimationFrame(() => composer.current?.focus())
          }} close={() => openComputer(false)} />}
        </section>
        <section aria-label="工作文件" className={showing && docked ? 'hidden' : layout('文件') + ' overflow-auto' + (full ? ' lg:border-l lg:pl-4' : '')}>
          {back}
          {folders ? <FolderPanel key={folderRevision} session={{ username, readOnly }} location={location}
            navigate={navigate} edit={editFolder} select={chooseEntry} busy={busy}
            preview={value => setPreview({ room, folder: value })} active={pane === '文件' && !minimized}>
            {attachments}
          </FolderPanel> : attachments}
        </section>
        {folders && !minimized && folderAction && <FolderDialog session={{ username, readOnly }} action={folderAction} busy={busy}
          close={() => { editFolder(undefined); reloadFolder(value => value + 1) }} saved={(entry, conflict) => {
            editFolder(undefined)
            reloadFolder(value => value + 1)
            if (conflict) toast.warning('原件已更改，已另存为 ' + entry.path)
            else toast.success((folderAction.op === 'trash' ? '已移入回收站 ' : '已保存 ') + entry.path)
            if (folderAction.op === 'trash') navigate({ tab: 'folder', path: location.path })
            else locate(entry, false)
          }} />}
        {results && !minimized && !showing && <Suspense fallback={<Skeleton aria-label="打开会话成果" className="min-h-24" />}>
          <AssistantResults key={JSON.stringify([room,space.revision])} room={current} space={space} username={username} docked={docked}
            close={() => { setResults(false); title.current?.focus() }}
            locate={(index,page) => {
              setResults(false)
              setEarlier(page)
              setHit(index)
              requestAnimationFrame(() => matched.current?.scrollIntoView({ block:'center' }))
            }}
            preview={target => { setResults(false); setPreview({ ...target,room }) }}
            ask={!busy && !file && !plugin && !following && space.model ? (name,report) => {
              const text = report ? '关于这份报告「' + name + '」第 ' + report.version + ' 版，' : '关于「' + name + '」，'
              if (draft.length + text.length + 1 > 4096) return toast.error('草稿已满，请先精简内容')
              setResults(false)
              setEarlier(undefined)
              refer(report ? { room,id:report.id } : undefined)
              suggest(text)
              requestAnimationFrame(() => composer.current?.focus())
            } : undefined} />
        </Suspense>}
        {showing && <AssistantPreview folder={folderPreview} media={mediaPreview} initialPage={preview?.initialPage} item={edition} items={artifacts} file={localFile} docked={docked}
          actions={{
            locate: busy ? undefined : ({ origin }) => {
              if (origin) void openConversation(origin.room, origin.page, origin.index, edition?.id)
            },
            navigate: close,
            brief: value => { setPreview(undefined); setBriefSource(value); changePane('简报') },
          }}
          choose={id => setPreview({ id, room })} close={() => setPreview(undefined)} />}
      </div>
    </div>
  </>
}
