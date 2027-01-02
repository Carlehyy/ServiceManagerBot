import { withCodexTurn, type CodexLiveTurn } from './codexLive'
import { replyContentChunk } from '@/lib/route-chunks'
import { DeliveryContext, MessageDeliveries } from './Deliveries'
import { Avatar, AvatarImage, AvatarFallback } from '@/components/ui/avatar'
import { useReplyScroll } from './useReplyScroll'
import { useMessageWindow } from './useMessageWindow'
import { QuestionRail } from './QuestionRail'
import { MobileChatMenu, MobileMessageMenu, MobileSession, useMobilePrompt, type MobileMessage } from './MobileConversation'
import { island } from '@/lib/island'
import { useShortViewport } from '../smart-routing/useNoticeActivity'
import { ChatNoticeSlot, transcriptSpace, type NoticeTarget } from '../smart-routing/ChatNoticeSlot'
import { type QueueItem, type QueueMode } from './digitalEmployeeApi'
import { exportConversation, formats } from './employeeExport'
import { Fragment, lazy, Suspense, useContext, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactElement, type RefObject } from 'react'
import { History, RefreshCw, Library, Quote, GitBranch, Search, ArrowUp, ArrowDown, ArrowLeft, Clock, Copy, ChevronDown, Download, Lock, MessagesSquare, MoreHorizontal, PanelRightClose, PanelRightOpen, Paperclip, X, Pencil, Plus, RotateCcw, Send, Square, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { daemonProgressText } from '../daemonProgress'
import { Badge } from '@/components/reui/badge'
import { Spinner } from '@/components/spinner'
import { Bubble, BubbleContent } from '@/components/ui/bubble'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger, ContextMenuTrigger } from '@/components/ui/context-menu'
import { DropdownMenu, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { InputGroup, InputGroupAddon, InputGroupTextarea } from '@/components/ui/input-group'
import { Marker, MarkerContent, MarkerIcon } from '@/components/ui/marker'
import { Message, MessageContent, MessageFooter } from '@/components/ui/message'
import { MessageScroller, MessageScrollerButton, MessageScrollerContent, MessageScrollerItem, MessageScrollerProvider, MessageScrollerViewport, useMessageScroller, useMessageScrollerVisibility } from '@/components/ui/message-scroller'
import { Skeleton } from '@/components/ui/skeleton'
import { copyText } from '@/lib/clipboard'
import { cn } from '@/lib/utils'
import { EMPLOYEE_MESSAGE_LIMIT } from '../../../../../smbot/src/admin/employee-quick-input-contract'
import { AskForm } from './AskForm'
import { EmployeeAvatar, EmployeeContactAvatar, employeeTone } from './EmployeeAvatar'
import { isImage, MessageFile } from './MessageFile'
import type { DigitalEmployeeAgent, DigitalEmployeeAsk, DigitalEmployeeConversation, DigitalEmployeeMessage } from './digitalEmployeeApi'
import { CONVERSATION_STATUS_LABELS, EMPLOYEE_INTERRUPT_NOTICES, EMPLOYEE_STOP_UNKNOWN, conversationStatusVariant, employeeAnsweredEntries, employeeAskStatus, isConversationActive, retryablePrompt } from './digitalEmployeeFlow'
import { employeeAgentBlock, employeeAgentBlockText, type EmployeeAgentBlock } from './employeeRoster'
import { displayDeliveryText, insertEmployeeQuickInput, splitAttachments, splitQuote, withAttachments } from './employeeAttachments'
import { AttachFiles, ModelPicker, fileUrl } from './EmployeeTools'
import { EmployeeQuickInputs } from './EmployeeQuickInputs'
import { ContextRing } from './ContextRing'
import { EmployeeCatalogContext } from './useEmployeeCatalog'
import { type ReadPositions } from './employeeInbox'

/** 新对话里放在空态中的起始建议，点一下直接发送。 */
const STARTER_SUGGESTIONS = ['介绍一下你能帮我做什么', '帮我把一份材料总结成三条要点', '帮我起草一封工作邮件']
const MESSAGE_WIDTH = 'max-w-[92%] sm:max-w-[80%]'

/** 普通的 Enter（不带 Shift、不是输入法组字）：只有它会被拦截，其余按键保留原生行为。 */
export function isPlainComposerEnter({ key, shiftKey, isComposing, keyCode }: { key: string; shiftKey: boolean; isComposing: boolean; keyCode: number }) {
  return key === 'Enter' && !shiftKey && !isComposing && keyCode !== 229
}

/** 可发送时普通 Enter 提交；其余情况保留原生换行，IME 始终交给输入法。 */
export function shouldSubmitComposerKey({ key, shiftKey, isComposing, keyCode, canSend }: { key: string; shiftKey: boolean; isComposing: boolean; keyCode: number; canSend: boolean }) {
  return canSend && isPlainComposerEnter({ key, shiftKey, isComposing, keyCode })
}

/** 助手还在回复时普通 Enter 改为排队：这一条等本轮正常结束后自动发出。 */
export function shouldQueueComposerKey({ key, shiftKey, isComposing, keyCode, canQueue }: { key: string; shiftKey: boolean; isComposing: boolean; keyCode: number; canQueue: boolean }) {
  return canQueue && isPlainComposerEnter({ key, shiftKey, isComposing, keyCode })
}

/** 从真实可见集合中只选最高的已结束助手消息；旧读位置不在当前历史时停止，避免父级过滤后反复上报。 */
export function selectVisibleReadCandidate(messages: DigitalEmployeeMessage[], visibleMessageIds: readonly string[], currentReadId = '', reportedId?: string) {
  const visible = new Set(visibleMessageIds)
  const currentIndex = currentReadId ? messages.findIndex(message => message.id === currentReadId) : -1
  if (currentReadId && currentIndex < 0) return undefined
  const reportedIndex = reportedId ? messages.findIndex(message => message.id === reportedId) : -1
  const floor = Math.max(currentIndex, reportedIndex)
  for (let index = messages.length - 1; index > floor; index -= 1) {
    const message = messages[index]
    if (message.role === 'assistant' && message.status !== 'running' && visible.has(message.id)) return message.id
  }
  return undefined
}

/** 原语的可见 ID 再经过实际视口矩形复核：display:none、零尺寸和屏幕外估高都不算已读。 */
export function hasVisibleMessageRect(viewport: { top: number; bottom: number; width: number; height: number }, message: { top: number; bottom: number }) {
  return viewport.width > 0 && viewport.height > 0 && message.bottom > viewport.top && message.top < viewport.bottom
}

export function canReportVisibleMessages({ positioned, pageVisible, documentVisible }: { positioned: boolean; pageVisible: boolean; documentVisible: boolean }) {
  return positioned && pageVisible && documentVisible
}

export function resolveOpenFocusTarget(focusOnOpen: boolean | undefined, composerDisabled: boolean, loading = false, focusMoved = false): 'composer' | 'heading' | null {
  if (!focusOnOpen || loading || focusMoved) return null
  return composerDisabled ? 'heading' : 'composer'
}

function RetryAlert({ title, error, busy, onRetry }: { title: string; error: string; busy?: boolean; onRetry: () => void }) {
  return <Alert variant="destructive">
    <AlertTitle>{title}</AlertTitle>
    <AlertDescription>{error}</AlertDescription>
    <AlertAction><Button type="button" variant="outline" size="sm" disabled={busy} onClick={onRetry}>
      {busy && <Spinner data-icon="inline-start" />}重试
    </Button></AlertAction>
  </Alert>
}

/** 聊天记录里已经回答过的提问：每题一行，保留用户当时填写的答案（口径与「复制对话」共用）。 */
function AnsweredAsks({ asks }: { asks: DigitalEmployeeAsk[] }) {
  return <>{asks.map(ask => <div key={ask.id} className="flex flex-col gap-1.5 border-l-2 border-border pl-3" aria-label={employeeAskStatus(ask)}>
    <p className="text-sm font-medium text-foreground">{employeeAskStatus(ask)}</p>
    <ul className="flex flex-col gap-1 text-sm">
      {employeeAnsweredEntries([ask]).map(entry => <li key={`${entry.askId}-${entry.index}`} className="flex flex-col gap-0.5">
        <span className="break-words text-muted-foreground [overflow-wrap:anywhere]">{entry.label}</span>
        {!!ask.answers?.length && <span className="whitespace-pre-wrap break-words text-foreground">{entry.answer}</span>}
      </li>)}
    </ul>
  </div>)}</>
}

/** 等待助手输出时的状态行：显示已等待时长；等得较久时说明可能需要几分钟，并提醒可以停止。 */
function ThinkingStatus({ waiting, startedAt, phone }: { waiting: boolean; startedAt: number; phone: boolean }) {
  const [seconds, setSeconds] = useState(0)
  useEffect(() => {
    // 等待时长必须按真实时钟计算；后台标签页的定时器被节流后也不会虚报等待时间。
    const update = () => setSeconds(Math.max(0, Math.floor(Date.now() / 1000 - startedAt)))
    update()
    const timer = window.setInterval(update, 1000)
    return () => window.clearInterval(timer)
  }, [startedAt])
  const waited = [Math.floor(seconds / 60),seconds % 60].map(n => String(n).padStart(2,'0')).join(':')
  return <span role="status" className="flex flex-wrap items-center gap-2 leading-6 text-muted-foreground">
    <Spinner />{waiting ? '需要你补充信息' : phone ? '执行中' : '正在思考…'}
    {waited && !waiting && <span className="text-xs">{waited}</span>}
  </span>
}

// 名册与空会话不需要 Markdown、表格和图表解析器。等待模块时只显示 React 转义的文本。
const AIContent = replyContentChunk.Component

/** 助手的一条回复：正文到达前显示等待状态，失败显示原因，被停止时保留停止前已生成的内容。 */
function AssistantBody({ message, waiting, question, phone }: { phone: boolean; question?: string; message: DigitalEmployeeMessage; waiting: boolean }) {
  const shown = message.status === 'running' && !message.livePreview ? '' : message.text
  if (message.status === 'failed') {
    return <Bubble variant="destructive" className={MESSAGE_WIDTH}><BubbleContent className="whitespace-pre-wrap">{message.text || '助手运行失败，请稍后重试'}</BubbleContent></Bubble>
  }
  // 中断且没有任何正文时，原因显示在下面的一行提示里，这里不再排一段正文。
  if (message.status === 'interrupted' && EMPLOYEE_INTERRUPT_NOTICES.includes(message.text)) return null
  return <Bubble variant={phone ? 'ghost' : 'muted'} className={phone ? 'w-full' : MESSAGE_WIDTH}>
    <BubbleContent className={phone ? 'w-full' : undefined}>
      {message.status === 'running' && !shown ? <ThinkingStatus phone={phone} startedAt={message.createdAt} waiting={waiting} /> : <Suspense fallback={<span className="whitespace-pre-wrap wrap-anywhere">{shown}</span>}>
        <AIContent text={shown} question={question} />
      </Suspense>}
    </BubbleContent>
  </Bubble>
}

function replyDuration(ms?: number, precise = false) {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return
  if (ms < 1000) return '不到 1 秒'
  if (ms < 60_000) return Math.floor(ms / 1000) + ' 秒'
  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.floor(ms / 1000) % 60
  if (minutes < 60) return minutes + ' 分' + (precise && seconds ? ' ' + seconds + ' 秒' : '')
  const hours = Math.floor(minutes / 60) + ' 小时'
  return minutes % 60 ? hours + ' ' + (minutes % 60) + ' 分' : hours
}

// 只有当前页内相邻、已完成的问答才能共用一行。页首孤立的回复仍须显示自己的用时。
function mobileTurnTime(messages: DigitalEmployeeMessage[], index: number, unread?: string) {
  const start = messages[index]?.role === 'user' ? index : index - 1
  const question = messages[start]
  const reply = messages[start + 1]
  if (question?.role === 'user' && question.status === 'complete' &&
      reply?.role === 'assistant' && reply.status === 'complete' && reply.id !== unread) {
    return replyDuration(reply.elapsedMs, true)
  }
}

function messageTime(seconds: number) {
  const date = new Date(seconds * 1000)
  return (date.getMonth() + 1) + '月' + date.getDate() + '日 ' + String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0')
}

function CopyButton({ text, mine, size }: { text: string; mine: boolean; size: 'icon-xs' | 'icon' }) {
  const label = mine ? '复制这条消息' : '复制这条回复'
  return <Button
    type="button"
    variant="ghost"
    size={size}
    aria-label={label}
    title={label}
    // 同事多用局域网 IP 打开后台，页面不是安全上下文、navigator.clipboard 不存在；copyText 自带回退。
    onClick={() => { void copyText(text).then(copied => toast(copied ? '已复制消息内容' : '复制失败，请手动选择文字')) }}
  >
    <Copy aria-hidden />
  </Button>
}

/** 最后一条回复失败或被停止时的「重试」：把这一轮的问题原样再发一次，是正常的一轮发送。 */
function RetryButton({ onRetry, disabled }: { onRetry: () => void; disabled?: boolean }) {
  return <Button type="button" variant="ghost" size="xs" aria-label="重试这一轮" title="把这一轮的问题重新发给助手" disabled={disabled} onClick={onRetry}>
    <RotateCcw data-icon="inline-start" aria-hidden />重试
  </Button>
}

function QuotedMessage({ value, remove, locate }: { locate?: () => void; value: ReturnType<typeof splitQuote>; remove?: () => void }) {
  if (!value.prefix) return null
  return <div className="flex min-w-0 items-start gap-2">
    <blockquote className="relative min-w-0 flex-1 border-s-2 border-ring ps-2 text-sm text-muted-foreground">
      {locate ? <Button type="button" variant="link" size="xs" className="max-w-full after:absolute after:inset-0" aria-label="跳转到原消息" onClick={locate}>
        <Quote /><span className="truncate">{value.author}</span><ArrowUp />
      </Button> : <span className="block truncate font-medium">{value.author}</span>}
      <span className="line-clamp-2 whitespace-pre-wrap wrap-anywhere" title={value.excerpt}>{value.excerpt}</span>
    </blockquote>
    {remove && <Button type="button" size="icon-xs" variant="ghost" aria-label="取消引用" onClick={remove}><X /></Button>}
  </div>
}

function ChatMessageRow({ mobile, question, agent, locate, quote, branch, regenerate, ownerAgent, message, waiting, answered, latest, runtimeError, onRetry, retryDisabled }: { mobile?: MobileMessage; question?: string; agent: DigitalEmployeeAgent | null; locate?: () => void; quote?: () => void; branch?: () => void; regenerate?: () => void; ownerAgent?: string; message: DigitalEmployeeMessage; waiting: boolean; answered: DigitalEmployeeAsk[]; latest: boolean; runtimeError?: string | null; onRetry?: () => void; retryDisabled?: boolean }) {
  const mine = message.role === 'user'
  const parts = message.desktop ? { paths: [], text: message.text } : splitAttachments(message.text)
  const quoted = splitQuote(parts.text)
  const unsent = !mine && message.status === 'interrupted' && /^(请将目标电脑上的 Daemon 升级到 [\d.]+ 或更高版本|电脑不可用或助手权限已变化)，本轮未发送$/.test(message.text)
  if (unsent) message = { ...message, status: 'failed' }
  const stopped = message.status === 'interrupted'
  const stoppedText = runtimeError || (message.text === '原生任务已中断' ? '本轮已停止' : EMPLOYEE_INTERRUPT_NOTICES.includes(message.text) ? message.text : '已停止生成，以上是停止前已经生成的内容')
  const shown = message.status === 'running' && !message.livePreview ? '' : message.text
  const elapsed = replyDuration(message.elapsedMs, !!mobile)
  const iconSize = mobile ? 'icon' : 'icon-xs'
  const prompt = useMobilePrompt(mine && parts.text ? mobile : undefined, quoted.body)
  const body = mobile ? prompt.content : <span className={agent ? employeeTone(agent) : undefined}><span className="employee-ink">{quoted.body}</span></span>
  const showFooter = message.status !== 'running'
  const time = <time dateTime={new Date(message.createdAt * 1000).toISOString()}>{messageTime(message.createdAt)}</time>
  const showMenu = !!mobile && !!(branch || regenerate || (mine && quote))
  const desk = useContext(DeliveryContext)
  const paths = showFooter && !mine && desk?.cid === message.conversationId && desk.agent === ownerAgent
    ? desk.files?.filter(file => file.messageId === message.id).map(file => file.path) : undefined
  const display = paths?.length ? displayDeliveryText(shown, desk?.cwd, paths,
    mobile && message.status === 'complete' ? paths.filter(isImage) : undefined) : shown
  return <>
    <Message align={mine ? 'end' : 'start'}>
      {!mobile && !mine && agent && <EmployeeAvatar agent={agent} size="sm" mood={message.status === 'running' ? waiting ? 'waiting' : 'working'
        : message.status === 'failed' ? 'failed' : latest && message.status === 'complete' ? 'happy' : 'idle'} />}
      <MessageContent>
        {mine ? <>
          {parts.paths.map(path => ownerAgent
            ? <MessageFile key={path} agent={ownerAgent} conversation={message.conversationId} path={path} />
            : <span key={path}>{path.split('/').at(-1)}</span>)}
          {parts.text && <Bubble variant="default" align="end" className={mobile ? 'w-full max-w-full' : MESSAGE_WIDTH}><BubbleContent className={cn('whitespace-pre-wrap', mobile && 'w-full')}>
            <QuotedMessage value={quoted} locate={locate} />
            {body}
          </BubbleContent></Bubble>}
        </> : <>
          {answered.length > 0 && <AnsweredAsks asks={answered} />}
          {message.status === 'complete' && !mobile?.turnTime && elapsed !== undefined && <span className="employee-elapsed inline-flex items-center gap-1 text-xs text-muted-foreground tabular-nums">
            <Clock className="size-3" />用时 {elapsed}
          </span>}
          {!mobile?.conflict && (message.status !== 'complete' || !!display.trim()) && <AssistantBody phone={!!mobile} question={question} message={{ ...message, text: display }} waiting={waiting} />}
          {(!message.desktop || mobile) && ownerAgent && message.status === 'complete' && <MessageDeliveries
            mobile={!!mobile} desktop={message.desktop} agent={ownerAgent} cid={message.conversationId} mid={message.id} text={message.text} />}
        </>}
        <MessageFooter aria-hidden={!showFooter} className={cn('gap-1', mobile && 'flex-wrap', mobile && mine && 'w-full', !showFooter && (mobile ? 'hidden' : 'invisible'))}>
          {prompt.action}
          {mine && mobile?.turnTime && <span className="employee-elapsed inline-flex flex-1 items-center whitespace-nowrap tabular-nums">
            用时 {mobile.turnTime}
          </span>}
          {mobile?.conflict && <Badge variant="destructive-light">本条未发送</Badge>}
          {message.desktop && <span>桌面同步</span>}
          {(!mobile || (mine && !showMenu)) && time}
          {!showFooter && <Button type="button" variant="ghost" size="icon-xs" disabled><Spinner /></Button>}
          {showFooter && message.text && <CopyButton text={message.text} mine={mine} size={iconSize} />}
          {showFooter && quote && !(mobile && mine) && <Button type="button" size={iconSize} variant="ghost" title="引用消息" aria-label="引用消息" onClick={quote}><Quote /></Button>}
          {showFooter && showMenu && <MobileMessageMenu mine={mine} time={time} quote={quote} branch={branch} regenerate={regenerate} retryDisabled={retryDisabled} />}
          {!mobile && showFooter && branch && <Button type="button" size={iconSize} variant="ghost" title="从此处分支" aria-label="从此处分支" onClick={branch}><GitBranch /></Button>}
          {!mobile && !mine && showFooter && regenerate && <Button type="button" size={iconSize} variant="ghost" title="重新生成" aria-label="重新生成" disabled={retryDisabled} onClick={regenerate}><RotateCcw /></Button>}
          {mobile && !mine && time}
          {!mobile?.conflict && !mine && message.status === 'failed' && <Badge variant="destructive-light">失败</Badge>}
          {!mobile?.conflict && !mine && message.status === 'failed' && onRetry && <RetryButton onRetry={onRetry} disabled={retryDisabled} />}
        </MessageFooter>
      </MessageContent>
    </Message>
    {!mine && stopped && <Marker variant="default" className="text-xs">
      <MarkerIcon><Square aria-hidden /></MarkerIcon>
      <MarkerContent>{stoppedText}</MarkerContent>
      {onRetry && <RetryButton onRetry={onRetry} disabled={retryDisabled} />}
    </Marker>}
  </>
}

/** 按真实消息的形状铺的加载骨架：右侧一条用户气泡，左侧几行助手回复。 */
function MessageSkeleton() {
  return <div className="mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col gap-5 overflow-hidden px-3 py-4 sm:px-5" role="status" aria-label="正在加载消息">
    <div className="flex items-center justify-center gap-2 text-sm text-muted-foreground">
      <Spinner aria-hidden className="motion-reduce:hidden" />
      <span>正在加载消息…</span>
    </div>
    <div className="flex justify-end"><Skeleton className="h-10 w-64 max-w-[80%]" /></div>
    <div className="flex max-w-[80%] flex-col gap-2">
      <Skeleton className="h-4 w-24" /><Skeleton className="h-4 w-full" /><Skeleton className="h-4 w-5/6" /><Skeleton className="h-4 w-2/3" />
    </div>
  </div>
}

function StarterButtons({ disabled, onSuggestion }: { disabled: boolean; onSuggestion: (text: string) => void }) {
  return STARTER_SUGGESTIONS.map(text => <Button key={text} type="button" variant="outline" size="sm"
    disabled={disabled} onClick={() => onSuggestion(text)}>{text}</Button>)
}

function ConversationIntro({ agent, block, showStarters, disabled, onSuggestion, welcome = false }: { welcome?: boolean; agent: DigitalEmployeeAgent | null; block: EmployeeAgentBlock | null; showStarters: boolean; disabled: boolean; onSuggestion: (text: string) => void }) {
  const IntroAvatar = welcome ? EmployeeContactAvatar : EmployeeAvatar
  const description = !agent
    ? '选择助手后可以开始聊天或查看会话记录'
    : block === 'host_offline'
      ? '当前电脑离线，恢复连接后即可对话'
      : block === 'disabled'
        ? '助手已停用，这个会话只能查看'
        : agent.shared ? '这是同事共享的助手。直接输入任务或问题，回复会显示在这里' : '直接输入任务或问题，回复会显示在这里'
  return <Empty>
    <EmptyHeader>
      <EmptyMedia variant={agent ? 'default' : 'icon'}>
        {agent ? <IntroAvatar agent={agent} size="lg" /> : <MessagesSquare aria-hidden />}
      </EmptyMedia>
      <EmptyTitle>{agent ? `我是 ${agent.name}` : '选择一位助手开始对话'}</EmptyTitle>
      <EmptyDescription>{description}</EmptyDescription>
    </EmptyHeader>
    {showStarters && <EmptyContent className="max-w-none flex-row flex-wrap justify-center" aria-label="可以这样开始">
      <StarterButtons disabled={disabled} onSuggestion={onSuggestion} />
    </EmptyContent>}
  </Empty>
}

function usePageVisible() {
  const [visible, setVisible] = useState(() => typeof document === 'undefined' || document.visibilityState === 'visible')
  useEffect(() => {
    const update = () => setVisible(document.visibilityState === 'visible')
    document.addEventListener('visibilitychange', update)
    update()
    return () => document.removeEventListener('visibilitychange', update)
  }, [])
  return visible
}

type ScrollAreaMeasurement = Pick<HTMLDivElement, 'getBoundingClientRect' | 'getClientRects'>
type ScrollAreaObservation = { disconnect: () => void }

/** 首次滚动区只在真实可测量后释放一次；零尺寸期间不挂载底层原语，也不轮询。 */
export function observeInitialScrollArea(
  element: ScrollAreaMeasurement,
  onMeasurable: () => void,
  observe: (callback: () => void) => ScrollAreaObservation,
) {
  let disposed = false
  let observation: ScrollAreaObservation | undefined
  const stop = () => {
    if (disposed) return
    disposed = true
    observation?.disconnect()
  }
  const measure = () => {
    if (disposed) return
    const rect = element.getBoundingClientRect()
    if (element.getClientRects().length === 0 || rect.width <= 0 || rect.height <= 0) return
    stop()
    onMeasurable()
  }
  measure()
  if (!disposed) {
    observation = observe(measure)
    // 自定义观察器即使在注册时同步回调，也不能留下未断开的观察。
    if (disposed) observation.disconnect()
  }
  return stop
}

function useInitialScrollAreaMeasurable(ref: RefObject<HTMLDivElement | null>, mobileChatOpen: boolean, enabled: boolean) {
  // 静态渲染保留消息树；浏览器中的首次挂载由真实布局决定。
  const [measurable, setMeasurable] = useState(() => typeof document === 'undefined')
  useLayoutEffect(() => {
    if (measurable || !enabled) return
    const element = ref.current
    if (!element) return
    return observeInitialScrollArea(element, () => setMeasurable(true), callback => {
      if (typeof ResizeObserver === 'undefined') {
        // mobileChatOpen 的变化会重跑本布局效应；resize 只作无 ResizeObserver 时的事件型补充。
        window.addEventListener('resize', callback)
        return { disconnect: () => window.removeEventListener('resize', callback) }
      }
      const observer = new ResizeObserver(callback)
      observer.observe(element)
      return { disconnect: () => observer.disconnect() }
    })
  }, [enabled, measurable, mobileChatOpen, ref])
  return measurable
}

function isMessageActuallyVisible(viewport: HTMLDivElement, messageId: string) {
  if (viewport.getClientRects().length === 0) return false
  const escaped = typeof CSS === 'undefined' ? messageId.replace(/["\\]/g, '\\$&') : CSS.escape(messageId)
  const element = viewport.querySelector(`[data-message-id="${escaped}"]`)
  if (!element || element.getClientRects().length === 0) return false
  return hasVisibleMessageRect(viewport.getBoundingClientRect(), element.getBoundingClientRect())
}

/** 一次性定位只负责打开时的滚动；已读则持续选择当前视口内最高的终态助手消息。 */
function UnreadObserver({ conversationId, messages, readPositionId, unreadMessageId, onRead, onAnchorConsumed, viewportRef }: {
  conversationId: string
  messages: DigitalEmployeeMessage[]
  readPositionId: string
  unreadMessageId?: string
  onRead?: (messageId: string) => void
  onAnchorConsumed: (messageId: string) => void
  viewportRef: RefObject<HTMLDivElement | null>
}) {
  const { scrollToMessage } = useMessageScroller()
  const { visibleMessageIds } = useMessageScrollerVisibility()
  const pageVisible = usePageVisible()
  const [positioned, setPositioned] = useState(false)
  const reportedRef = useRef<string | undefined>(undefined)
  // 文本流式增长不触发已读计算；增删消息、角色或 running 终态变化才产生新版本。
  const readSequence = JSON.stringify(messages.map(message => [message.id, message.role, message.status]))

  useEffect(() => { reportedRef.current = undefined }, [conversationId])

  useEffect(() => {
    setPositioned(false)
    const target = selectVisibleReadCandidate(messages, unreadMessageId ? [unreadMessageId] : [], readPositionId, reportedRef.current)
    if (target) scrollToMessage(`unread-${target}`, { align: 'start', behavior: 'auto' })
    let secondFrame = 0
    const firstFrame = window.requestAnimationFrame(() => {
      secondFrame = window.requestAnimationFrame(() => setPositioned(true))
    })
    return () => {
      window.cancelAnimationFrame(firstFrame)
      if (secondFrame) window.cancelAnimationFrame(secondFrame)
    }
    // messages 与 readPositionId 的后续更新只推进已读，绝不能二次执行一次性定位。
  }, [conversationId, scrollToMessage, unreadMessageId])

  useEffect(() => {
    if (!onRead || !canReportVisibleMessages({ positioned, pageVisible, documentVisible: document.visibilityState === 'visible' })) return
    const viewport = viewportRef.current
    if (!viewport) return
    const actuallyVisibleIds = visibleMessageIds.filter(messageId => isMessageActuallyVisible(viewport, messageId))
    const candidate = selectVisibleReadCandidate(messages, actuallyVisibleIds, readPositionId, reportedRef.current)
    if (!candidate) return
    reportedRef.current = candidate
    if (unreadMessageId) {
      const anchorIndex = messages.findIndex(message => message.id === unreadMessageId)
      const candidateIndex = messages.findIndex(message => message.id === candidate)
      if (anchorIndex >= 0 && candidateIndex >= anchorIndex) onAnchorConsumed(unreadMessageId)
    }
    onRead(candidate)
    // readSequence 代替 messages：流式正文更新不重复扫描视口或上报。
  }, [onAnchorConsumed, onRead, pageVisible, positioned, readPositionId, readSequence, unreadMessageId, viewportRef, visibleMessageIds])

  return null
}

// Historical failures keep their original text. Only coalesce an explicit
// pre-send rejection while the same history warning is still active.
const historyWarnings = ['原会话已有其他消息', '无法确认桌面与平台的会话记录一致']
const sessionNotices = new Map([
  ['desktop', ['桌面端正在使用此会话', '释放会话后将自动检查，草稿会保留。']],
  ['offline', ['桌面助手未连接', '请在目标电脑打开客户端，连接后可继续发送。']],
  ['changed', ['无法确认会话记录一致', '已暂停发送。请核对桌面记录，或从已确认的回复创建分支。']],
  ['uncertain', ['上次提交结果待确认', '请先核对桌面记录，避免重复执行。可从已确认的回复创建分支。']],
])

export type Collaboration = {
  realtime?: boolean
  platformQueue?: boolean
  live?: CodexLiveTurn
  available: boolean
  enabled: boolean
  revision: string | null
  eventId: number
  automatic: boolean
  reason?: string
  since?: number
}

const desktopReasons = new Map([
  ['running', '桌面端正在生成回复'],
  ['approval', '请在桌面端确认审批'],
  ['input', '桌面端正在等待输入'],
  ['queued', '桌面端还有排队消息'],
  ['visible', '桌面端已打开此会话'],
  ['writer', '其他进程持有会话写入权'],
  ['directory', '原会话的工作目录已变化'],
])

// 仅在有待发内容且持续受阻时挂载。恢复、清空或切换会话都会取消计时。
function DelayedSendHint() {
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    const timer = window.setTimeout(() => setVisible(true), 10_000)
    return () => window.clearTimeout(timer)
  }, [])
  return visible && <span role="status" className="text-sm text-muted-foreground">暂时无法发送，请稍后再试。</span>
}

interface ConversationViewProps {
  collaboration?: Collaboration
  onSync?: (enabled: boolean) => void
  control?: string
  noticeSlot?: NoticeTarget
  jump?: { id: string }
  onBranches?: () => void
  onLocate?: (id: string) => void
  onSearch?: () => void
  onBranch?: (messageId: string) => void
  hasOlder?: boolean
  conversation: DigitalEmployeeConversation | null
  agent: DigitalEmployeeAgent | null
  messages: DigitalEmployeeMessage[]
  asks: DigitalEmployeeAsk[]
  askHistory: DigitalEmployeeAsk[]
  notice: string | null
  loading: boolean
  error: string | null
  pollingError: string | null
  sendError: string | null
  draft: string
  sending: boolean
  cancelling: boolean
  answeringAskId: string | null
  askError: { askId: string; message: string } | null
  onRetry: () => void
  onRetryPolling: () => void
  onDraftChange: (value: string) => void
  onSend: () => void
  onCancel: (turn?: string) => void
  onAnswerAsk: (ask: DigitalEmployeeAsk, answers: string[][], action?: 'decline' | 'cancel') => void
  onSuggestion: (text: string) => void
  positions?: ReadPositions
  onCreate?: () => void
  creating?: boolean
  onHistory?: () => void
  collapsed?: boolean
  onAttach?: (path: string) => void
  quickInputsFor?: string
  onModel?: (model: string, thought: string) => Promise<void>
  onRestore?: () => void
  onBack?: () => void
  unreadMessageId?: string
  onRead?: (messageId: string) => void
  focusOnOpen?: boolean
  mobileChatOpen?: boolean
  mobileLayout?: boolean
  runtimeError?: string | null
  /** 聊天区右键菜单与灵动岛下拉菜单共用会话操作。 */
  onCopyConversation?: () => void
  onRename?: () => void
  onDelete?: () => void
  /** 重命名或删除进行中：菜单暂时不可用。 */
  managing?: boolean
  /** 最后一条回复失败或被停止时，把它这一轮的问题原样再发一次（走正常发送）。 */
  onRetryReply?: (text: string) => void
  /** 排到本轮结束后发送的那一条；没有时为空串。 */
  queue?: QueueItem[]
  onQueue?: (mode?: QueueMode, turn?: string) => void
  onResumeQueue?: () => void
  onEditQueued?: (item: QueueItem) => void
  onRemoveQueued?: (item: QueueItem) => void
  /** 冷会话接续上下文的说明，按所属的助手回复 id 归位。 */
  continuations?: Record<string, string>
}

const EmployeeResults = lazy(() => import('./EmployeeResults'))

const stopNotices = new Map([
  ['employee_stop_requested', '已请求停止，正在等待目标电脑确认'],
  ['employee_stop_received', '目标电脑正在停止任务'],
  ['employee_stop_offline', '已请求停止，电脑重连后将继续核对'],
  ['employee_stop_waiting', '尚未确认停止，正在核对目标电脑'],
])

export function ConversationView({ collaboration, onSync, control, notice: commandNotice, noticeSlot, jump, onBranch, onBranches, onLocate, onSearch, conversation, agent, messages: liveMessages, hasOlder = false, asks, askHistory: liveAnswers, loading, error, pollingError, sendError, draft, sending, cancelling, answeringAskId, askError, onRetry, onRetryPolling, onDraftChange, onSend, onCancel, onAnswerAsk, onSuggestion, positions, onCreate, creating = false, onHistory, collapsed, onAttach, quickInputsFor, onModel, onRestore, onBack, unreadMessageId, onRead, focusOnOpen = false, mobileChatOpen = false, mobileLayout: phone = false, runtimeError, onCopyConversation, onRetryReply, onRename, onDelete, managing = false, queue: localQueue = [], onQueue, onEditQueued, onRemoveQueued, onResumeQueue }: ConversationViewProps) {
  const [sessionOpen, setSessionOpen] = useState(false)
  const [results, showResults] = useState(false)
  const desk = useContext(DeliveryContext)
  const composerRef = useRef<HTMLTextAreaElement>(null)
  const caretPlaced = useRef(false)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const viewportRef = useRef<HTMLDivElement>(null)
  const windowed = useMessageWindow(conversation?.id, {
    messages: liveMessages, askHistory: liveAnswers, hasOlder, hasNewer: false,
  }, viewportRef, loading || error ? undefined : jump)
  const live = collaboration?.realtime && collaboration.enabled ? collaboration.live : undefined
  const nativeQueue = live?.pending?.map(item => ({ clientMessageId: item.key, text: item.text, turn: live.turn })) ?? []
  const queue = [...nativeQueue, ...localQueue]
  const { askHistory } = windowed
  const messages = live && conversation && !windowed.hasNewer
    ? withCodexTurn(windowed.messages, conversation.id, live, collaboration?.since ?? conversation.updatedAt * 1000) : windowed.messages
  const messageAreaRef = useRef<HTMLDivElement>(null)
  const initialScrollAreaMeasurable = useInitialScrollAreaMeasurable(messageAreaRef, mobileChatOpen, !loading && !error)
  const replyScroll = useReplyScroll(viewportRef, initialScrollAreaMeasurable && !loading && !error && !windowed.browsing, messages[0]?.id, messages.at(-1)?.id, phone)
  const shortViewport = useShortViewport(699)
  const focusHandledRef = useRef(false)
  const focusMovedWhileLoadingRef = useRef(false)
  const initialScrollPositionRef = useRef<'start' | 'end' | undefined>(undefined)
  const [consumedAnchorId, setConsumedAnchorId] = useState<string | undefined>(undefined)
  const active = conversation ? isConversationActive(conversation.status) : false
  const waiting = conversation?.status === 'waiting_input'
  // 发送请求和助手运行期间仍可继续写草稿；禁用输入框会让焦点和正在输入的内容上下文一起丢失。
  // 助手停用：会话只能看；电脑没连上：输入框暂不可用，恢复后接着聊。
  const agentBlock = employeeAgentBlock(agent)
  const parts = splitAttachments(draft)
  const quoted = splitQuote(parts.text)
  const hasInput = Boolean(quoted.body.trim() || parts.paths.length)
  const receive = useRef<((files: FileList) => void) | null>(null)
  const [uploading, setUploading] = useState(false)
  const readOnly = agentBlock === 'disabled' || conversation?.archived
  const required = agent?.requiredDaemon || ((conversation?.model || conversation?.thought) && agent?.selectionDaemon)
    || ((conversation?.thought || draft.trim() === '/compact') && agent?.controlsDaemon)
  const stopping = active && commandNotice ? stopNotices.get(commandNotice) : undefined
  const lastMessage = liveMessages.at(-1)
  const held = lastMessage?.status === 'interrupted' && lastMessage.text === EMPLOYEE_STOP_UNKNOWN
  const composerLocked = !!stopping || held || creating || uploading || Boolean(readOnly) || !agent || agentBlock !== null || loading || Boolean(error)
  const mirror = collaboration?.enabled
  const syncing = control === 'changed' && collaboration?.reason === 'syncing'
  // 例行核对期间仍应拦住直接发送，不能用是否显示提示来判断发送权限。
  const desktopQueue = !active && mirror && collaboration?.available && (control === 'desktop' || syncing || control === 'checking')
  const sessionPending = control === 'checking' || syncing || (control === 'platform' && !active)
  const sessionBlocked = !!control && !agentBlock && !required && (sessionPending || sessionNotices.has(control))
  const runningShown = collaboration?.reason === 'running' && (active || (desktopQueue && live && !live.paused))
  const notice = sessionBlocked && !sessionPending && !(control === 'desktop' && runningShown)
    ? sessionNotices.get(control) : undefined
  const canConfigure = collaboration && onSync && (mirror || (collaboration.available && !active && !agentBlock &&
    (control === 'ready' || control === 'changed' || control === 'desktop')))
  // 仅合并当前确认为桌面历史冲突的重复提示。已提交、结果待确认或历史失败必须展示原文。
  const conflict = phone && !!notice && control === 'changed'
  const failedTurn = conflict && lastMessage?.role === 'assistant' && lastMessage.status === 'failed' &&
    historyWarnings.some(prefix => lastMessage.text.startsWith(prefix + '，本次未发送。')) ? lastMessage : undefined
  const refused = conflict && historyWarnings.some(prefix => sendError?.startsWith(prefix + '，请核对桌面记录') ||
    sendError?.startsWith(prefix + '。请核对桌面记录'))
  const confirmed = conflict && onLocate && [...liveMessages].reverse().find(message => message.role === 'assistant' && message.status === 'complete')
  const visible = collaboration?.reason === 'visible'
  const reason = (live || notice && (control === 'desktop' || control === 'changed')) && desktopReasons.get(collaboration?.reason ?? '')
  const conflictReason = conflict ? [
    reason, visible && '请在桌面端切换到其他会话。',
    refused || failedTurn ? '本次未发送。请核对桌面记录，或从已确认的回复创建分支。' : notice[1],
  ].filter(Boolean).join(' ') : undefined
  const steer = live?.steer && onQueue && !waiting && !parts.paths.length && draft.trim() !== '/compact' && (live.replyId
    ? active && lastMessage?.id === live.replyId && lastMessage.status === 'running'
    : !active && control === 'desktop') ? live.turn : undefined
  const connecting = collaboration?.realtime && !live && !waiting && (active || control === 'checking' || control === 'desktop' && collaboration.reason === 'running')
  const canSend = !sessionBlocked && !required && !composerLocked && !sending && !active && hasInput
  const canQueue = (!!desktopQueue || (!sessionBlocked && active)) && !required && !composerLocked && !sending && hasInput
  const showResumeQueue = !active && !nativeQueue.length && !collaboration?.automatic && !!queue[0]?.clientMessageId
  const waitingToSend = sessionPending && !active && !required && !composerLocked && !sending && !sendError && !pollingError &&
    ((hasInput && !desktopQueue) || showResumeQueue)
  const readPositionId = conversation ? positions?.[conversation.id] ?? '' : ''
  const anchorMessageId = windowed.browsing || windowed.hit ? undefined : selectVisibleReadCandidate(messages, unreadMessageId ? [unreadMessageId] : [], readPositionId, consumedAnchorId)
  const positioningVisibility = anchorMessageId ? '[content-visibility:visible]' : undefined
  if (initialScrollPositionRef.current === undefined && !loading && !error) initialScrollPositionRef.current = anchorMessageId ? 'start' : 'end'
  // 连接状态由头像表示，顶栏只标注需要关注的会话状态。
  const status = !agentBlock && live && !live.paused ? collaboration?.reason === 'input' ? 'waiting_input' : 'running'
    : !agentBlock && conversation && conversation.status !== 'idle' ? conversation.status : null
  const stacked = Boolean(agent && (onModel || status))

  // 输入框随内容增高；清空后回到一行的高度。
  useLayoutEffect(() => {
    const field = composerRef.current
    if (!field) return
    field.style.height = 'auto'
    field.style.height = `${field.scrollHeight}px`
    field.style.overflowY = 'auto'
  }, [agent?.id, draft, conversation?.id, phone, mobileChatOpen])

  useEffect(() => {
    if (focusHandledRef.current) return
    // 打开操作本身先于这里的被动监听；等待期间后续进入按钮等任意控件都接管焦点，不限于可编辑元素。
    if (focusOnOpen && loading) {
      const markFocusMoved = () => { focusMovedWhileLoadingRef.current = true }
      document.addEventListener('focusin', markFocusMoved)
      return () => document.removeEventListener('focusin', markFocusMoved)
    }
    const focusMoved = focusMovedWhileLoadingRef.current
    const target = resolveOpenFocusTarget(focusOnOpen, composerLocked, loading, focusMoved)
    // 加载中不消费请求；加载结束后才决定 composer 或确实不可编辑时的标题。用户已移焦则消费请求，不再抢回。
    if (!target) {
      if (focusMoved) focusHandledRef.current = true
      return
    }
    const userMovedToEditable = () => {
      const activeElement = document.activeElement
      if (activeElement === composerRef.current || activeElement === headingRef.current) return false
      return activeElement instanceof HTMLInputElement || activeElement instanceof HTMLTextAreaElement || activeElement instanceof HTMLSelectElement || (activeElement instanceof HTMLElement && activeElement.isContentEditable)
    }
    // 等待期间用户已进入搜索等编辑区域，或区域在窄屏隐藏时，放弃本次请求而非延迟抢焦点。
    if (userMovedToEditable()) { focusHandledRef.current = true; return }
    const element = target === 'composer' ? composerRef.current : headingRef.current
    if (!element || element.getClientRects().length === 0) { focusHandledRef.current = true; return }
    focusHandledRef.current = true
    const frame = window.requestAnimationFrame(() => {
      if (!userMovedToEditable() && element.isConnected && element.getClientRects().length > 0) element.focus({ preventScroll: true })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [composerLocked, focusOnOpen, loading])

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!canSend) return
    composerRef.current?.focus({ preventScroll: true })
    // 回看实时页内的旧消息时也要跟到刚发送的提问，而不只是在翻过页时。
    if (windowed.browsing || (phone && replyScroll.showJump)) windowed.latest()
    if (phone) replyScroll.resume()
    onSend()
  }
  const onComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const pressed = { key: event.key, shiftKey: event.shiftKey, isComposing: event.nativeEvent.isComposing, keyCode: event.keyCode }
    if (shouldSubmitComposerKey({ ...pressed, canSend })) {
      event.preventDefault()
      event.currentTarget.form?.requestSubmit()
    } else if (shouldQueueComposerKey({ ...pressed, canQueue: canQueue && !connecting })) {
      event.preventDefault()
      if (steer) onQueue?.('steer', steer)
      else onQueue?.()
    }
  }

  // 排队条的说明：本轮还在进行；或本轮正常结束、马上发出；失败与被停止的一轮不自动接着发，如实说明。
  // 重试只给会话末尾那一轮的失败或停止；发送中禁用，免得连点开出两轮。
  const retryPrompt = !held && onRetryReply && !windowed.hasNewer ? retryablePrompt(messages) : ''
  const retry = retryPrompt && onRetryReply ? () => onRetryReply(retryPrompt) : undefined
  const showStarters = !required && !uploading && !parts.paths.length && !readOnly && Boolean(agent && agentBlock === null) && messages.length === 0 && asks.length === 0 && !active && !loading && !error
  const offlineHint = agentBlock === 'host_offline' ? '助手所在电脑未连接，恢复后可继续对话' : null
  const composerHint = required ? '请先升级 Daemon 后再发送' : offlineHint ?? (
    sessionPending && !desktopQueue && !active ? '可以继续写草稿'
      : connecting ? '可以先写草稿，稍后再补充或排队'
      : steer ? 'Enter 补充到当前任务，Shift + Enter 换行'
      : canQueue ? 'Enter 排到本轮结束后发送，Shift + Enter 换行'
      : active ? '回复完成后才能发送下一条'
      : 'Enter 发送，Shift + Enter 换行')
  const placeholder = !agent
    ? '先选择一位助手'
    : conflict ? '可以继续写草稿'
    : steer ? '补充到当前任务…' : offlineHint ?? (waiting
      ? '请先回答上面的提问'
      : active
        ? '助手正在回复，你可以先写好下一条'
        : phone && messages.length ? '继续追问…' : `给 ${agent.name} 发送消息`)

  // Let the dropdown release its focus trap before a modal takes keyboard focus.
  const afterMenu = useRef<(() => void) | null>(null)
  const openDialog = (action: () => void) => { afterMenu.current = action }
  const releaseMenu = (event: Event) => {
    const action = afterMenu.current
    if (!action) return
    event.preventDefault()
    afterMenu.current = null
    action()
  }
  const quote = (message: DigitalEmployeeMessage) => {
    const source = splitAttachments(message.text)
    const content = [...source.paths.map(path => '[附件] ' + path.split('/').at(-1)), source.text].join('\n').trim()
    const excerpt = Array.from(content).slice(0, 1200).join('')
    const prefix = '> 引用 · ' + (message.role === 'user' ? '我' : agent?.name ?? '助手') + ' ⟦' + message.id + '⟧\n> ' +
      excerpt.replace(/\n/g, '\n> ') + (excerpt.length < content.length ? '…' : '') + '\n\n'
    const next = withAttachments(prefix + quoted.body, parts.paths)
    if (next.length > EMPLOYEE_MESSAGE_LIMIT) return toast.error('引用后消息过长，请缩短草稿')
    onDraftChange(next)
    requestAnimationFrame(() => {
      const field = composerRef.current
      field?.focus()
      field?.setSelectionRange(field.value.length, field.value.length)
    })
  }
  const insertQuickInput = (content: string) => {
    const field = composerRef.current
    if (!field || composerLocked) return false
    const next = insertEmployeeQuickInput(draft, content, caretPlaced.current ? field.selectionStart : undefined)
    if (!next) {
      toast.error('插入后消息过长，请缩短草稿')
      return false
    }
    if ('error' in next) {
      toast.error('这段文字会被识别为附件或引用，请在快捷内容设置中调整后再插入')
      return false
    }
    onDraftChange(next.value)
    caretPlaced.current = true
    requestAnimationFrame(() => {
      if (composerRef.current !== field || field.disabled) return
      field.focus({ preventScroll: true })
      field.setSelectionRange(next.caret, next.caret)
    })
    return true
  }
  const canPick = agent && !agent.shared && agent.description !== 'OpenBot' && onModel
  const session = !!conversation && ['codex', 'zcode', 'deepseek'].includes(agent?.description ?? '')
  const modelDisabled = sessionBlocked || composerLocked || sending || active || creating || !!conversation?.archived
  const createDisabled = !agent || agentBlock !== null || creating || uploading
  const actions = conversation && (onCopyConversation || onSearch || onBranches || onRename || onDelete)
  const compactMenu = island || phone
  const contextEnabled = !compactMenu && !!actions && !managing
  const model = canPick ? { session, thought: conversation ? conversation.thought : agent.defaultThought,
    agent, model: conversation?.model, disabled: modelDisabled, onChange: onModel } : undefined
  const MenuItem = compactMenu ? DropdownMenuItem : ContextMenuItem
  const MenuSeparator = compactMenu ? DropdownMenuSeparator : ContextMenuSeparator
  const MenuSub = compactMenu ? DropdownMenuSub : ContextMenuSub
  const MenuSubTrigger = compactMenu ? DropdownMenuSubTrigger : ContextMenuSubTrigger
  const MenuSubContent = compactMenu ? DropdownMenuSubContent : ContextMenuSubContent
  const exportItems = actions && formats.map(([key, title]) =>
    <MenuItem key={key} onSelect={() => void exportConversation(conversation.id, key)}>{title}</MenuItem>)
  const menuItems = actions && <>
    {onCopyConversation && <MenuItem disabled={loading} onSelect={onCopyConversation}><Copy />复制对话</MenuItem>}
    {onSearch && <MenuItem onSelect={() => openDialog(onSearch)}><Search />搜索当前会话</MenuItem>}
    {onBranches && <MenuItem onSelect={() => openDialog(onBranches)}><GitBranch />会话分支</MenuItem>}
    {!phone && <MenuSub>
      <MenuSubTrigger><Download />导出会话</MenuSubTrigger>
      <MenuSubContent>{exportItems}</MenuSubContent>
    </MenuSub>}
    {onRename && <MenuItem disabled={managing} onSelect={() => openDialog(onRename)}><Pencil />重命名会话</MenuItem>}
  </>
  const deleteItem = actions && onDelete && <>
    <MenuSeparator />
    <MenuItem variant="destructive" disabled={managing} onSelect={() => openDialog(onDelete)}><Trash2 />删除会话</MenuItem>
  </>
  const withMenu = (area: ReactElement, enabled: boolean) => (
    <ContextMenu>
      <ContextMenuTrigger asChild disabled={!enabled}
        tabIndex={enabled ? 0 : undefined} aria-keyshortcuts={enabled ? 'Shift+F10' : undefined} className="select-text"
        onContextMenuCapture={event => {
          // Keep native text, link and form actions available.
          if (enabled && event.target instanceof Element && (event.target.closest('a, input, textarea, [contenteditable=true]') ||
              window.getSelection()?.toString())) event.stopPropagation()
        }}
        onKeyDown={event => {
          if (!enabled || !(event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) return
          if (event.target instanceof Element && event.target.closest('a, input, textarea, [contenteditable=true]')) return
          event.preventDefault()
          const rect = (event.target as Element).getBoundingClientRect()
          event.currentTarget.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rect.left + 12, clientY: rect.top + 12 }))
        }}>
        {area}
      </ContextMenuTrigger>
      {enabled && <ContextMenuContent aria-label="会话操作" collisionPadding={8} onCloseAutoFocus={releaseMenu}>
        {menuItems}
        {deleteItem}
      </ContextMenuContent>}
    </ContextMenu>
  )
  const backButton = onBack && (
    <Button type="button" variant="ghost" size={island ? 'icon-sm' : 'icon-lg'} className="lg:hidden"
      aria-label="返回助手列表" title="返回助手列表" onClick={onBack}><ArrowLeft aria-hidden /></Button>
  )
  const welcome = !island && showStarters && !conversation?.archived && !pollingError && !sendError && !queue.length

  const latestQuestion = [...liveMessages].reverse().find(m => m.role === 'user')
  const previousPrompt = latestQuestion?.text
  const compacting = active && previousPrompt === '/compact'
  const compact = useContext(EmployeeCatalogContext)?.state?.compact
  const compactDisabled = sessionBlocked || composerLocked || sending || !conversation || !liveMessages.length || active || !!queue.length
  const onCompact = () => { if (!compactDisabled) onSuggestion('/compact') }
  const attachments = agent && !agent.shared && agent.description !== 'OpenBot' && onAttach &&
    <AttachFiles phone={phone} receive={receive} conversation={conversation?.id} onCompact={onCompact} compactDisabled={compactDisabled}
      agent={agent} disabled={composerLocked || sending || creating} onBusy={setUploading} onAttach={onAttach} />
  const quickInputs = attachments && quickInputsFor &&
    <EmployeeQuickInputs phone={phone} username={quickInputsFor} disabled={composerLocked} onInsert={insertQuickInput} />
  const picker = model && <div className="min-w-0"><ModelPicker phone={phone} key={conversation?.id ?? agent?.id} {...model} /></div>
  const toolSize = phone ? 'default' : 'sm'
  const toolIconSize = phone ? 'icon' : 'icon-sm'
  const queueActions = (steer || connecting) && hasInput ? <>
    <Button type="button" size={toolSize} disabled={!canQueue || !steer} title="补充到当前任务" onClick={() => onQueue?.('steer', steer)}>
      {sending ? <Spinner /> : <Send aria-hidden />}补充
    </Button>
    <DropdownMenu>
      <DropdownMenuTrigger asChild><Button type="button" size={toolIconSize} variant="outline" disabled={!canQueue} aria-label="发送方式" title="发送方式"><ChevronDown /></Button></DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={() => steer && !collaboration?.platformQueue ? onQueue?.('queue', steer) : onQueue?.('tail')}>排队到下一轮</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  </> : active && hasInput && <>
    <Button type="button" variant="outline" size={toolIconSize} disabled={!canQueue} aria-label="排队发送" title="排队发送" onClick={() => onQueue?.('tail')}><Send /></Button>
    <DropdownMenu>
      <DropdownMenuTrigger asChild><Button type="button" size={toolIconSize} variant="outline" disabled={!canQueue} aria-label="发送方式" title="发送方式"><ChevronDown /></Button></DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={() => onQueue?.('first')}>插到队首</DropdownMenuItem>
        <DropdownMenuItem onSelect={() => onQueue?.('now')}>立即插入（停止当前回复）</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  </>
  const usage = <ContextRing phone={phone} key={conversation?.id ?? agent?.id} usage={conversation?.usage} empty={!liveMessages.length && !loading && !error}
    unsupported={agent?.description === 'OpenBot'} compacting={compacting} compactDisabled={compactDisabled}
    onCompact={compact && agent?.shared === false && agent.description !== 'OpenBot' ? onCompact : undefined} />
  const syncOptions = canConfigure && <div className="flex flex-wrap items-center justify-between gap-1 text-xs text-muted-foreground">
    <span>{collaboration.realtime && collaboration.platformQueue ? (live && !live.steer ? '终端正在运行，排队消息将在交接后发送' : '终端消息同步已开启') : collaboration.realtime ? '双向实时同步已开启' : mirror ? '本会话已开启桌面问答同步' : '开启后，上次对齐以来的桌面问答将保存到本会话。'}</span>
    <Button type="button" variant="ghost" size={phone ? 'sm' : 'xs'} disabled={sending} onClick={() => {
      if (phone) setSessionOpen(false)
      onSync?.(!mirror)
    }}>{mirror ? '停止同步' : '同步桌面消息'}</Button>
  </div>
  // 与提醒并排。没有提醒时放在输入栏开头，避免占用额外一行或与发送按钮相邻。
  const reading = phone && !welcome && !loading && !error && (windowed.browsing || replyScroll.showJump)
  const jumpButton = reading && <Button type="button" variant="outline" size="sm" aria-label="回到最新消息"
    className="employee-latest shrink-0 rounded-full" onMouseDown={event => event.preventDefault()}
    onClick={windowed.latest}><ArrowDown data-icon="inline-start" />最新</Button>
  const sendButton = connecting && !active ? null : desktopQueue && !steer ? <Button type="button" size={toolSize} disabled={!canQueue} onClick={() => onQueue?.('tail')}>
      <Send aria-hidden />排队发送
    </Button> : active || steer ? <Button className="rounded-full" type="button" variant="secondary" size="icon" aria-label="中断生成" title="中断生成" disabled={cancelling || !!stopping} onClick={() => onCancel(live?.steer ? live.turn : undefined)}>
      {cancelling ? <Spinner /> : <Square aria-hidden />}
    </Button> : <Button className="rounded-full" type="submit" size="icon" aria-label="发送" title="发送"
      variant={canSend ? 'default' : 'secondary'} aria-disabled={!canSend} disabled={sessionBlocked || !!required || composerLocked || sending}>
      {sending ? <Spinner /> : <ArrowUp aria-hidden />}
    </Button>
  return <section data-welcome={welcome} data-mobile-chat={phone ? mobileChatOpen : undefined}
    onDragOver={event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault() }}
    onDrop={event => {
      if (!event.dataTransfer.files.length) return
      event.preventDefault()
      receive.current?.(event.dataTransfer.files)
    }}
    onPaste={event => {
      if (!event.clipboardData.files.length || !receive.current) return
      event.preventDefault()
      receive.current(event.clipboardData.files)
    }} className={cn('flex min-h-0 min-w-0 flex-1 flex-col bg-background', noticeSlot && 'overflow-y-auto')} aria-label="当前聊天">
    <div className="@container shrink-0">
    <header className={cn(
      'flex min-w-0 shrink-0 items-center border-b border-border',
      phone ? 'min-h-15 gap-1 p-2' : 'h-14 gap-2 px-3 sm:px-4',
      !compactMenu && !stacked && '@max-[480px]:h-auto @max-[480px]:flex-col @max-[480px]:items-stretch @max-[480px]:gap-1 @max-[480px]:py-1',
      !compactMenu && stacked && '@max-[560px]:h-auto @max-[560px]:flex-col @max-[560px]:items-stretch @max-[560px]:gap-1 @max-[560px]:py-1',
    )}>
      <div className={cn('flex min-w-0 flex-1 items-center gap-2', !compactMenu && !stacked && '@max-[480px]:flex-none', !compactMenu && stacked && '@max-[560px]:w-full @max-[560px]:flex-none')}>
        {!island && backButton}
        {agent && !welcome && !phone && <EmployeeContactAvatar agent={agent} mood={waiting ? 'waiting' : active ? 'working' : conversation?.lastFailed ? 'failed' : 'idle'} />}
        <div className="flex min-w-0 flex-col gap-0.5">
          <div className="flex min-w-0 items-center gap-2">
            <h2 ref={headingRef} tabIndex={-1} title={phone ? conversation?.title : agent?.name} className={cn('min-w-0 truncate font-semibold', phone ? 'text-base' : 'text-sm')}>{welcome || phone ? conversation?.title || '新对话' : agent?.name ?? '数字员工'}</h2>
            {status && <Badge variant={conversationStatusVariant(status)}>{CONVERSATION_STATUS_LABELS[status]}</Badge>}
            {agent?.shared && <Badge variant="outline">共享</Badge>}
          </div>
          {phone && agent && <EmployeeContactAvatar agent={agent} compact />}
          {!phone && !welcome && <p title={conversation?.title} className="truncate text-sm text-muted-foreground">{conversation?.title || (agent ? '新对话' : '从名册选择一位助手')}</p>}
        </div>
      </div>
      <div className={cn('flex max-w-full shrink-0 items-center gap-1', !compactMenu && !stacked && '@max-[480px]:self-end', !compactMenu && stacked && '@max-[560px]:self-end')}>
        {phone && readOnly && jumpButton}
        {island && backButton}
        {island && <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="ghost" size="icon-sm" aria-label="会话操作" title="会话操作" disabled={managing}>
              <MoreHorizontal aria-hidden />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-60 max-w-[85vw]" collisionPadding={12} onCloseAutoFocus={releaseMenu}>
            {onCreate && <DropdownMenuItem disabled={createDisabled} onSelect={onCreate}><Plus />新建会话</DropdownMenuItem>}
            {onHistory && <DropdownMenuItem onSelect={() => openDialog(onHistory)}><Clock />会话记录</DropdownMenuItem>}
            {actions && <DropdownMenuSeparator />}
            {menuItems}
            {deleteItem}
          </DropdownMenuContent>
        </DropdownMenu>}
        {!island && <>
          {!phone && model && <div className="min-w-0 overflow-hidden">
            <ModelPicker key={conversation?.id ?? agent?.id} {...model} />
          </div>}
          {conversation && <Button type="button" variant="ghost" size={phone ? 'icon-lg' : 'icon-sm'} aria-label="会话成果" title="会话成果"
            disabled={loading || !!error} onClick={() => { desk?.show(); showResults(true) }}><Library /></Button>}
          {!phone && onCreate && <Button type="button" variant="secondary" size="sm" aria-label="新建会话" title="新建会话" disabled={createDisabled} onClick={onCreate}>
            {creating ? <Spinner data-icon="inline-start" /> : <Plus data-icon="inline-start" aria-hidden />}
            <span className="hidden @min-[400px]:inline @min-[560px]:hidden">新建</span>
            <span className="hidden @min-[560px]:inline">新建会话</span>
          </Button>}
          {phone && onHistory && <Button type="button" variant="ghost" size="icon-lg" aria-label="会话记录" onClick={onHistory}>
            <History className="size-5" />
          </Button>}
          {phone && <MobileChatMenu disabled={managing} model={model} formats={exportItems} deleteItem={deleteItem} defer={openDialog} onClose={releaseMenu}>
            {onCreate && <DropdownMenuItem disabled={createDisabled} onSelect={onCreate}><Plus />新建会话</DropdownMenuItem>}
            {canConfigure && <DropdownMenuItem onSelect={() => openDialog(() => setSessionOpen(true))}>
              <RefreshCw />桌面消息同步{mirror && ' · 已开启'}
            </DropdownMenuItem>}
            {actions && <DropdownMenuSeparator />}
            {menuItems}
          </MobileChatMenu>}
          {!phone && onHistory && <Button type="button" variant="outline" size="icon-sm" aria-label={collapsed ? '展开会话侧栏' : '收起会话侧栏'}
            title={collapsed ? '展开会话侧栏' : '收起会话侧栏'} onClick={onHistory}>
            {collapsed ? <PanelRightOpen aria-hidden /> : <PanelRightClose aria-hidden />}
          </Button>}
        </>}
      </div>
    </header>
    </div>
    {results && conversation && onLocate && !error && <Suspense fallback={<Spinner aria-label="打开会话成果" />}>
      <EmployeeResults key={JSON.stringify([conversation.id, liveMessages.at(-1)?.id, liveMessages.at(-1)?.status])}
        cid={conversation.id} close={() => showResults(false)} locate={onLocate}
        ask={readOnly || composerLocked ? undefined : quote} />
    </Suspense>}
    {agent?.daemonUpdate && <div role="status" className="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2 text-xs">
      <Spinner aria-hidden />
      <span className="tabular-nums">{daemonProgressText(agent.daemonUpdate)}</span>
      {(agent.daemonUpdate.state === 'applying' || agent.daemonUpdate.state === 'reconnecting') &&
        <span className="text-muted-foreground">本机预览将自动恢复，云端文件可用</span>}
    </div>}

    {withMenu(<div ref={messageAreaRef} inert={welcome} className={cn('employee-stream relative flex min-w-0 flex-col',
      noticeSlot && !welcome ? transcriptSpace : 'min-h-0 flex-1')}>
      {loading || (!error && !initialScrollAreaMeasurable) ? <MessageSkeleton /> : error ? <div className="p-3 sm:p-4"><RetryAlert title="消息加载失败" error={error} onRetry={onRetry} /></div>
        : <MessageScrollerProvider autoScroll={false} defaultScrollPosition={initialScrollPositionRef.current ?? 'end'}>
          {!compactMenu && messages.some(m => m.role === 'user') &&
            <QuestionRail key={conversation?.id} messages={messages} viewportRef={viewportRef} />}
          <UnreadObserver conversationId={conversation?.id ?? agent?.id ?? ''} messages={messages} readPositionId={readPositionId} unreadMessageId={windowed.browsing ? undefined : unreadMessageId} onRead={windowed.hasNewer ? undefined : onRead} onAnchorConsumed={setConsumedAnchorId} viewportRef={viewportRef} />
          <MessageScroller>
            {windowed.loading && <div className={cn('absolute inset-x-0 z-10 flex justify-center pointer-events-none', windowed.loading === 'before' ? 'top-2' : 'bottom-2')} role="status">
              <Spinner /><span className="sr-only">正在加载聊天记录</span>
            </div>}
            <MessageScrollerViewport ref={viewportRef} {...windowed.events} preserveScrollOnPrepend={false} aria-label="聊天消息" data-browsing={windowed.browsing}>
              {/* 手机定位第一条未读时允许停在底部，避免为了顶对齐而把短提问挤出视口。 */}
              <MessageScrollerContent spacerClassName={phone ? 'hidden' : undefined} className="w-full gap-4 px-3 py-4 sm:px-5 sm:py-5">
                {pollingError && <MessageScrollerItem messageId={`polling-error-${conversation?.id ?? agent?.id ?? ''}`} className={positioningVisibility}><RetryAlert title="实时更新中断" error={pollingError} onRetry={onRetryPolling} /></MessageScrollerItem>}
                {!welcome && messages.length === 0 && asks.length === 0 && <MessageScrollerItem messageId="conversation-empty" className={cn('flex flex-1 items-stretch', positioningVisibility)}>
                  <ConversationIntro agent={agent} block={agentBlock} showStarters={showStarters} disabled={sessionBlocked || !!required || composerLocked || sending || active} onSuggestion={onSuggestion} />
                </MessageScrollerItem>}
                {messages.map((message, index) => {
                  const last = !windowed.hasNewer && index === messages.length - 1
                  return <Fragment key={message.id}>
                    {message.id === anchorMessageId && <MessageScrollerItem messageId={`unread-${message.id}`} className={positioningVisibility}><Marker variant="separator"><MarkerContent>新消息</MarkerContent></Marker></MessageScrollerItem>}
                    <MessageScrollerItem messageId={message.id} data-question={message.role === 'user' ? '' : undefined} data-history-id={message.id}
                      className={cn(positioningVisibility, windowed.hit === message.id && 'bg-accent ring-1 ring-ring [content-visibility:visible]')}>
                      <ChatMessageRow mobile={phone ? {
                        older: message.id !== latestQuestion?.id,
                        readPrompt: replyScroll.readPrompt, target: windowed.hit === message.id ? jump : undefined,
                        conflict: failedTurn?.id === message.id, turnTime: mobileTurnTime(messages, index, anchorMessageId),
                      } : undefined} agent={agent} question={messages[index - 1]?.role === 'user' ? messages[index - 1]?.text : undefined}
                        locate={onLocate && message.quoteId ? () => onLocate(message.quoteId!) : undefined}
                        quote={!message.id.startsWith('live-') && !readOnly && !composerLocked && message.text && message.status === 'complete' ? () => quote(message) : undefined}
                        branch={!message.id.startsWith('live-') && onBranch && agentBlock === null && message.status === 'complete' && !sending && !creating && !uploading ? () => onBranch(message.id) : undefined}
                        regenerate={last && message.status === 'complete' && previousPrompt && previousPrompt !== '/compact' && onRetryReply && !readOnly ? () => onRetryReply(previousPrompt) : undefined}
                        ownerAgent={agent && !agent.shared && agent.description !== 'OpenBot' && agent.enabled !== false ? agent.id : undefined} message={message} waiting={waiting} answered={message.role === 'assistant' ? askHistory.filter(ask => ask.messageId === message.id) : []} latest={last} runtimeError={last ? runtimeError : null} onRetry={last ? retry : undefined} retryDisabled={sessionBlocked || !!required || composerLocked || active || sending} />
                    </MessageScrollerItem>
                  </Fragment>
                })}
                {/* 待回答的提问作为助手发出的一张卡片，显示在消息流末尾。 */}
                {!windowed.hasNewer && asks.map(ask => <MessageScrollerItem key={ask.id} messageId={`ask-${ask.id}`} className={positioningVisibility}>
                  <Message align="start">
                    <MessageContent>
                      <Bubble variant="outline" className="w-full max-w-[96%] sm:max-w-[82%]">
                        <BubbleContent className="w-full">
                          <AskForm ask={ask} busy={answeringAskId === ask.id} error={askError?.askId === ask.id ? askError.message : null} onSubmit={(answers, action) => onAnswerAsk(ask, answers, action)} />
                        </BubbleContent>
                      </Bubble>
                    </MessageContent>
                  </Message>
                </MessageScrollerItem>)}
              </MessageScrollerContent>
            </MessageScrollerViewport>
            {!phone && (windowed.browsing ? <Button variant="secondary" size="icon-sm" aria-label="回到最新消息" title="回到最新消息" className="absolute bottom-4 left-1/2 -translate-x-1/2" onClick={windowed.latest}>
              <ArrowDown />
            </Button> : <MessageScrollerButton hidden={!replyScroll.showJump} onClick={replyScroll.resume}>
              <ArrowDown aria-hidden />
              <span className="sr-only">回到最新消息</span>
            </MessageScrollerButton>)}
          </MessageScroller>
        </MessageScrollerProvider>}
    </div>, contextEnabled && !welcome)}

    {noticeSlot ? <ChatNoticeSlot register={noticeSlot} welcome={welcome} className="mx-auto w-full max-w-3xl p-1">
      {jumpButton}
    </ChatNoticeSlot> : readOnly && jumpButton}
    {conversation?.archived ? <div className="flex items-center justify-center gap-2 border-t p-3 text-sm">
      此会话已归档<Button size="sm" variant="outline" onClick={onRestore}>恢复会话</Button>
    </div> : readOnly && agent
      ? <div className="flex shrink-0 border-t border-border bg-background px-3 py-2 sm:px-4">
        <Alert variant="warning">
          <Lock aria-hidden />
          <AlertTitle>这个会话只能查看</AlertTitle>
          <AlertDescription>{employeeAgentBlockText(agent, 'disabled')}。聊天记录不会删除。</AlertDescription>
          {!agent.shared && <AlertAction><Button asChild variant="outline" size="sm"><a href="/assistants">去助手管理</a></Button></AlertAction>}
        </Alert>
      </div>
      : <form className="flex shrink-0 flex-col gap-2 border-t border-border bg-background px-3 py-2 sm:px-4" onSubmit={submit} aria-label="发送消息">
      {welcome && withMenu(<div>
        <ConversationIntro welcome agent={agent} block={agentBlock} showStarters={false} disabled={composerLocked} onSuggestion={onSuggestion} />
      </div>, contextEnabled)}
      {!island && agent && offlineHint && <Alert variant="warning" role="status">
        <AlertTitle>助手所在电脑未连接</AlertTitle>
        <AlertDescription>{agent.shared ? '请联系助手所有者恢复连接。' : '电脑恢复连接后可在此继续对话。'}</AlertDescription>
        {!agent.shared && <AlertAction><Button asChild variant="outline" size="sm">
          <a href={agent.hostId ? '/assistants#computers/' + encodeURIComponent(agent.hostId) : '/assistants#computers'}>查看电脑连接</a>
        </Button></AlertAction>}
      </Alert>}
      {stopping && <Alert variant="info" role="status">
        <Clock aria-hidden />
        <AlertTitle>{stopping}</AlertTitle>
        <AlertDescription>确认前不会自动发送下一条消息。</AlertDescription>
      </Alert>}
      {waitingToSend && <DelayedSendHint key={conversation?.id} />}
      {live && active && !steer && !notice && reason && !runningShown &&
        <span role="status" className="text-xs text-muted-foreground">{reason}</span>}
      {active && !waiting && !agentBlock && !loading && !error && commandNotice === 'employee_silent_command' &&
        <Alert variant="info" role="status">
          <Clock aria-hidden />
          <AlertTitle>命令仍在执行</AlertTitle>
          <AlertDescription>已连续 1 小时没有新输出。可以继续等待，或点「中断生成」停止本轮。</AlertDescription>
        </Alert>}
      {notice && !conflict && !steer && <Alert variant={desktopQueue ? "info" : "warning"} role="status">
        <Lock aria-hidden />
        <AlertTitle>{reason || notice[0]}{control === 'desktop' && collaboration?.since
          ? ' · ' + new Date(collaboration.since).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + ' 起' : ''}</AlertTitle>
        <AlertDescription>{visible && '请在桌面端切换到其他会话。'}{desktopQueue
          ? '可以排队，原会话空闲且同步完成后按顺序发送。' : notice[1]}</AlertDescription>
      </Alert>}
      {phone ? (conflict || canConfigure) && <MobileSession open={sessionOpen} onOpenChange={setSessionOpen}
        conflict={conflict} sync={syncOptions} reason={conflictReason}
        onLocate={confirmed && onLocate ? () => onLocate(confirmed.id) : undefined} /> : syncOptions}
      {sending && <span role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
        <Spinner />{active ? '正在提交消息…' : '正在发送…'}
      </span>}
      {!sending && active && !liveMessages.some(message => message.status === 'running') && !waiting &&
        <span role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Spinner />正在思考…</span>}
      {required && agent && !agentBlock && <Alert variant="warning" role="status">
        <AlertTitle>需要 Daemon {required} 或更高版本</AlertTitle>
        <AlertDescription>{agent.shared ? '请联系助手所有者更新电脑上的 Daemon。' : '请先升级助手所在电脑，草稿会保留。'}</AlertDescription>
        {!agent.shared && <AlertAction><Button asChild variant="outline" size="sm">
          <a href={agent.hostId ? '/assistants#computers/' + encodeURIComponent(agent.hostId) : '/assistants#computers'}>查看电脑升级</a>
        </Button></AlertAction>}
      </Alert>}
      {sendError && !refused && !required && <Alert variant="destructive">
        <AlertTitle>消息发送失败</AlertTitle><AlertDescription>{sendError}</AlertDescription>
        <AlertAction><Button type="button" variant="outline" size="sm" disabled={!canSend} onClick={() => { composerRef.current?.focus(); onSend() }}>重试</Button></AlertAction>
      </Alert>}
      {queue.length > 0 && <Card size="sm" role="status" aria-label="排队发送的消息">
        <CardContent className="flex max-h-40 flex-col gap-2 overflow-y-auto">
          <div className="flex items-center gap-2">
            <Clock aria-hidden className="size-4 text-muted-foreground" />
            <span>{live?.paused ? '已暂停，可移除或在原客户端继续' : nativeQueue.length ? '原会话排队中' : active && !stopping ? '本轮结束后自动发送' : collaboration?.automatic ? '同步后自动发送' : '等待发送'} · {queue.length}</span>
            {showResumeQueue && <Button type="button" size="sm" disabled={sessionBlocked || !!required || sending || composerLocked} onClick={onResumeQueue}>继续发送</Button>}
          </div>
          {queue.map((item, index) => <div key={item.clientMessageId} className="flex items-center gap-2">
            <span className="text-xs text-muted-foreground">{index + 1}</span>
            <span className="min-w-0 flex-1 truncate" title={splitQuote(splitAttachments(item.text).text).body}>{item.clientMessageId ? splitQuote(splitAttachments(item.text).text).body || '附件' : '旧版草稿 · ' + item.text}</span>
            <Button type="button" variant="outline" size="sm" disabled={sending} onClick={() => onEditQueued?.(item)}>编辑</Button>
            <Button type="button" variant="outline" size="sm" disabled={sending} aria-label="移除排队消息" onClick={() => onRemoveQueued?.(item)}>移除</Button>
          </div>)}
        </CardContent>
      </Card>}
      {uploading && <span role="status" className="text-xs text-muted-foreground">正在上传…</span>}
      {parts.paths.length > 0 && <div className="flex max-h-24 flex-wrap gap-1 overflow-auto">
        {parts.paths.map((path, i) => <Button key={path} type="button" variant="outline" size="sm" className="max-w-full"
          title="从消息移除，工作空间保留文件" aria-label={'移除附件 ' + path.split('/').at(-1)}
          onClick={() => onDraftChange(withAttachments(parts.text, parts.paths.filter((_, n) => i !== n)))}>
          {agent && isImage(path) ? <Avatar size="sm"><AvatarImage alt="" src={fileUrl(agent.id,conversation?.id,path) + '&preview=1'} /><AvatarFallback><Paperclip /></AvatarFallback></Avatar> : <Paperclip />}<span className="truncate">{path.split('/').at(-1)}</span><X />
        </Button>)}
      </div>}
      <QuotedMessage value={quoted} locate={onLocate && quoted.id ? () => onLocate(quoted.id!) : undefined} remove={() => onDraftChange(withAttachments(quoted.body, parts.paths))} />
      <span id="employee-message-hint" className={offlineHint && quoted.body ? 'text-xs text-muted-foreground' : 'sr-only'}>{composerHint}</span>
      <InputGroup data-fold-tools={phone && (shortViewport || windowed.browsing || replyScroll.reading)
        && !draft && !active && !welcome && !uploading && !sending && !queue.length && !desktopQueue}>
        <InputGroupTextarea
          ref={composerRef}
          id="employee-message"
          aria-label="发送消息"
          className="min-h-10"
          value={quoted.body}
          disabled={composerLocked}
          rows={1}
          placeholder={placeholder}
          title={composerHint}
          aria-describedby="employee-message-hint"
          onPointerDown={() => { caretPlaced.current = true }}
          onSelect={() => { caretPlaced.current = true }}
          onChange={event => {
            caretPlaced.current = true
            onDraftChange(withAttachments(quoted.prefix + event.target.value, parts.paths))
          }}
          onKeyDown={onComposerKeyDown}
        />
        {jumpButton}
        {/* 上传、菜单和输入框始终挂在同一位置，窄屏仅通过布局调整工具顺序。 */}
        <InputGroupAddon align="block-end" className={phone ? 'flex-wrap gap-1' : undefined}>
          {attachments}
          {phone ? <>
            <div className="employee-edit-tools flex min-w-0 flex-1 items-center gap-0.5">
              {quickInputs}
              <span className="flex-1" />
              {usage}
              {picker}
              {queueActions}
            </div>
            <div className="employee-submit flex shrink-0 items-center gap-1">
              {sendButton}
            </div>
          </> : <>
            {quickInputs}
            {island && picker}
            <span className="flex-1" />
            {queueActions}
            {usage}
            {sendButton}
          </>}
        </InputGroupAddon>
      </InputGroup>
      {welcome && <div className="flex flex-wrap justify-center gap-2" aria-label="可以这样开始">
        <StarterButtons disabled={sessionBlocked || !!required || composerLocked || sending} onSuggestion={onSuggestion} />
      </div>}
    </form>}
  </section>
}
