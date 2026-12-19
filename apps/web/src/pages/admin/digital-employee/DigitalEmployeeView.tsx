import { Fragment, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent, type RefObject } from 'react'
import { ArrowDown, ArrowLeft, Copy, Info, MessagesSquare, Plus, Send, ShieldAlert, Square } from 'lucide-react'
import { toast } from 'sonner'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { Spinner } from '@/components/spinner'
import { Bubble, BubbleContent } from '@/components/ui/bubble'
import { Button } from '@/components/ui/button'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { InputGroup, InputGroupAddon, InputGroupTextarea } from '@/components/ui/input-group'
import { Marker, MarkerContent, MarkerIcon } from '@/components/ui/marker'
import { Message, MessageContent, MessageFooter } from '@/components/ui/message'
import { MessageScroller, MessageScrollerButton, MessageScrollerContent, MessageScrollerItem, MessageScrollerProvider, MessageScrollerViewport, useMessageScroller, useMessageScrollerVisibility } from '@/components/ui/message-scroller'
import { Popover, PopoverContent, PopoverDescription, PopoverHeader, PopoverTitle, PopoverTrigger } from '@/components/ui/popover'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import { AskForm } from './AskForm'
import { ChatMarkdown } from './chatMarkdown'
import { EmployeeAvatar, EmployeeHistory } from './EmployeeContacts'
import type { DigitalEmployeeAgent, DigitalEmployeeAsk, DigitalEmployeeConversation, DigitalEmployeeMessage } from './digitalEmployeeApi'
import { CONVERSATION_STATUS_LABELS, EMPLOYEE_INTERRUPT_NOTICES, conversationStatusVariant, employeeAnswerText, employeeCompanionOf, employeeQuestionLabel, isConversationActive } from './digitalEmployeeFlow'
import { contactTime, startsTimeGroup, type ReadPositions } from './employeeInbox'
import { usePacedText } from './usePacedText'

export { DigitalEmployeeSidebar } from './EmployeeContacts'

/** 输入框随内容自动增高，超过这个高度后在框内滚动。 */
const COMPOSER_MAX_HEIGHT = 200
/** 新对话里放在空态中的起始建议，点一下直接发送。 */
const STARTER_SUGGESTIONS = ['介绍一下你能帮我做什么', '帮我把一份材料总结成三条要点', '帮我起草一封工作邮件']
const PRESET_LABELS: Record<string, string> = { zcode: 'ZCode', codeagent: 'CodeAgent', deepseek: 'DeepSeek' }
const MESSAGE_WIDTH = 'max-w-[92%] sm:max-w-[80%]'

/** 普通 Enter 且当前可发送时才提交；其余情况保留原生换行，IME 始终交给输入法。 */
export function shouldSubmitComposerKey({ key, shiftKey, isComposing, keyCode, canSend }: { key: string; shiftKey: boolean; isComposing: boolean; keyCode: number; canSend: boolean }) {
  return canSend && key === 'Enter' && !shiftKey && !isComposing && keyCode !== 229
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

/** 聊天记录里已经回答过的提问：每题一行，保留用户当时填写的答案。 */
function AnsweredAsks({ asks }: { asks: DigitalEmployeeAsk[] }) {
  return <div className="flex flex-col gap-1.5 border-l-2 border-border pl-3" aria-label="已回答的提问">
    <p className="text-sm font-medium text-foreground">已回答助手的提问</p>
    <ul className="flex flex-col gap-1 text-sm">
      {asks.map(ask => ask.questions.map((question, index) => {
        // 「自定义回答」输入框不单独记一行：它有内容时显示在所属选择题的答案后面。
        if (employeeCompanionOf(ask.questions, index) !== null) return null
        const companionIndex = ask.questions.findIndex((_, candidate) => employeeCompanionOf(ask.questions, candidate) === index)
        const custom = companionIndex >= 0 ? employeeAnswerText(ask, companionIndex) : ''
        const answer = employeeAnswerText(ask, index)
        return <li key={`${ask.id}-${index}`} className="flex flex-col gap-0.5">
          <span className="text-muted-foreground">{employeeQuestionLabel(question)}</span>
          <span className="whitespace-pre-wrap break-words text-foreground">{custom && custom !== '未填写' ? custom : answer}</span>
        </li>
      }))}
    </ul>
  </div>
}

/** 等待助手输出时的状态行：显示已等待时长；等得较久时说明可能需要几分钟，并提醒可以停止。 */
function ThinkingStatus({ waiting }: { waiting: boolean }) {
  const [seconds, setSeconds] = useState(0)
  useEffect(() => {
    // 等待时长必须按真实时钟计算；后台标签页的定时器被节流后也不会虚报等待时间。
    const started = Date.now()
    const timer = window.setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 1000)
    return () => window.clearInterval(timer)
  }, [])
  const waited = seconds >= 45
    ? `已等待 ${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒。较长的问题可能需要几分钟，可以随时点击停止`
    : seconds >= 8 ? `已等待 ${seconds} 秒` : ''
  return <span role="status" className="inline-flex flex-wrap items-center gap-2 text-muted-foreground">
    <Spinner />{waiting ? '需要你补充信息' : '正在思考…'}
    {waited && !waiting && <span className="text-xs">{waited}</span>}
  </span>
}

/** 助手的一条回复：生成中的正文逐步出现，失败显示原因，被停止时保留停止前已生成的内容。 */
function AssistantBody({ message, waiting }: { message: DigitalEmployeeMessage; waiting: boolean }) {
  const streaming = message.status === 'running'
  const shown = usePacedText(message.text, streaming)
  if (message.status === 'failed') {
    return <Bubble variant="destructive" className={MESSAGE_WIDTH}><BubbleContent className="whitespace-pre-wrap">{message.text || '助手运行失败，请稍后重试'}</BubbleContent></Bubble>
  }
  // 中断且没有任何正文时，原因显示在下面的一行提示里，这里不再排一段正文。
  if (message.status === 'interrupted' && EMPLOYEE_INTERRUPT_NOTICES.includes(message.text)) return null
  if (!shown) return <Bubble variant="muted" className={MESSAGE_WIDTH}><BubbleContent><ThinkingStatus waiting={waiting} /></BubbleContent></Bubble>
  return <Bubble variant="muted" className={MESSAGE_WIDTH}>
    <BubbleContent>
      <ChatMarkdown text={streaming ? `${shown} ▍` : shown} />
    </BubbleContent>
  </Bubble>
}

function CopyButton({ text, always }: { text: string; always: boolean }) {
  return <Button
    type="button"
    variant="ghost"
    size="icon-xs"
    aria-label="复制这条回复"
    title="复制回复"
    // 触屏上始终可见；桌面上更早的回复在悬停或键盘聚焦时出现。
    className={cn('max-sm:opacity-100', !always && 'opacity-0 focus-visible:opacity-100 group-hover/message:opacity-100')}
    onClick={() => {
      const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard
      if (!clipboard) { toast('当前浏览器不支持一键复制，请手动选择文字'); return }
      clipboard.writeText(text).then(() => toast('已复制回复内容'), () => toast('复制失败，请手动选择文字'))
    }}
  >
    <Copy aria-hidden />
  </Button>
}

function ChatMessageRow({ message, waiting, answered, latest, notice, runtimeError }: { message: DigitalEmployeeMessage; waiting: boolean; answered: DigitalEmployeeAsk[]; latest: boolean; notice: string | null; runtimeError?: string | null }) {
  const mine = message.role === 'user'
  const stopped = message.status === 'interrupted'
  const stoppedText = runtimeError || (EMPLOYEE_INTERRUPT_NOTICES.includes(message.text) ? message.text : '已停止生成，以上是停止前已经生成的内容')
  const showFooter = !mine && ((message.status === 'complete' && Boolean(message.text)) || message.status === 'failed')
  return <>
    <Message align={mine ? 'end' : 'start'}>
      <MessageContent>
        {mine
          ? <Bubble variant="default" align="end" className={MESSAGE_WIDTH}><BubbleContent className="whitespace-pre-wrap">{message.text}</BubbleContent></Bubble>
          : <>
            {answered.length > 0 && <AnsweredAsks asks={answered} />}
            <AssistantBody message={message} waiting={waiting} />
          </>}
        {showFooter && <MessageFooter>
          {!mine && message.status === 'complete' && message.text && <CopyButton text={message.text} always={latest} />}
          {!mine && message.status === 'failed' && <Badge variant="destructive-light">失败</Badge>}
        </MessageFooter>}
      </MessageContent>
    </Message>
    {!mine && message.status === 'running' && notice && latest && <Marker variant="default" className="text-xs">
      <MarkerIcon><ShieldAlert aria-hidden /></MarkerIcon>
      <MarkerContent>{notice}</MarkerContent>
    </Marker>}
    {!mine && stopped && <Marker variant="default" className="text-xs">
      <MarkerIcon><Square aria-hidden /></MarkerIcon>
      <MarkerContent>{stoppedText}</MarkerContent>
    </Marker>}
  </>
}

/** 按真实消息的形状铺的加载骨架：右侧一条用户气泡，左侧几行助手回复。 */
function MessageSkeleton() {
  return <div className="flex w-full flex-col gap-5 px-3 py-4 sm:px-5" role="status" aria-label="正在加载消息">
    <div className="flex justify-end"><Skeleton className="h-10 w-64 max-w-[80%]" /></div>
    <div className="flex max-w-[80%] flex-col gap-2">
      <Skeleton className="h-4 w-24" /><Skeleton className="h-4 w-full" /><Skeleton className="h-4 w-5/6" /><Skeleton className="h-4 w-2/3" />
    </div>
  </div>
}

function ConversationIntro({ agent, showStarters, disabled, onSuggestion }: { agent: DigitalEmployeeAgent | null; showStarters: boolean; disabled: boolean; onSuggestion: (text: string) => void }) {
  return <Empty>
    <EmptyHeader>
      <EmptyMedia variant={agent ? 'default' : 'icon'}>
        {agent ? <EmployeeAvatar agent={agent} size="lg" /> : <MessagesSquare aria-hidden />}
      </EmptyMedia>
      <EmptyTitle>{agent ? `我是 ${agent.name}` : '选择助手开始对话'}</EmptyTitle>
      <EmptyDescription>{agent?.offline ? '当前电脑离线，恢复连接后即可对话' : agent ? '直接输入任务或问题，回复会显示在这里' : '从助手列表选择一位在线助手'}</EmptyDescription>
    </EmptyHeader>
    {showStarters && <EmptyContent className="max-w-none flex-row flex-wrap justify-center" aria-label="可以这样开始">
      {STARTER_SUGGESTIONS.map(text => <Button key={text} type="button" variant="outline" size="sm" disabled={disabled} onClick={() => onSuggestion(text)}>{text}</Button>)}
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

interface ConversationViewProps {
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
  onCancel: () => void
  onAnswerAsk: (ask: DigitalEmployeeAsk, answers: string[][]) => void
  onSuggestion: (text: string) => void
  history?: DigitalEmployeeConversation[]
  positions?: ReadPositions
  onSelectConversation?: (id: string) => void
  onCreate?: () => void
  creating?: boolean
  onBack?: () => void
  unreadMessageId?: string
  onRead?: (messageId: string) => void
  focusOnOpen?: boolean
  mobileChatOpen?: boolean
  runtimeError?: string | null
}

export function ConversationView({ conversation, agent, messages, asks, askHistory, notice, loading, error, pollingError, sendError, draft, sending, cancelling, answeringAskId, askError, onRetry, onRetryPolling, onDraftChange, onSend, onCancel, onAnswerAsk, onSuggestion, history, positions, onSelectConversation, onCreate, creating = false, onBack, unreadMessageId, onRead, focusOnOpen = false, mobileChatOpen = false, runtimeError }: ConversationViewProps) {
  const composerRef = useRef<HTMLTextAreaElement>(null)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const viewportRef = useRef<HTMLDivElement>(null)
  const messageAreaRef = useRef<HTMLDivElement>(null)
  const initialScrollAreaMeasurable = useInitialScrollAreaMeasurable(messageAreaRef, mobileChatOpen, !loading && !error)
  const focusHandledRef = useRef(false)
  const focusMovedWhileLoadingRef = useRef(false)
  const initialScrollPositionRef = useRef<'start' | 'end' | undefined>(undefined)
  const [consumedAnchorId, setConsumedAnchorId] = useState<string | undefined>(undefined)
  const active = conversation ? isConversationActive(conversation.status) : false
  const waiting = conversation?.status === 'waiting_input'
  // 发送请求和助手运行期间仍可继续写草稿；禁用输入框会让焦点和正在输入的内容上下文一起丢失。
  const composerLocked = !agent || agent.offline || loading || Boolean(error)
  const canSend = !composerLocked && !sending && !active && Boolean(draft.trim())
  const preset = agent?.description ? PRESET_LABELS[agent.description] ?? agent.description : ''
  const readPositionId = conversation ? positions?.[conversation.id] ?? '' : ''
  const anchorMessageId = selectVisibleReadCandidate(messages, unreadMessageId ? [unreadMessageId] : [], readPositionId, consumedAnchorId)
  const positioningVisibility = anchorMessageId ? '[content-visibility:visible]' : undefined
  if (initialScrollPositionRef.current === undefined && !loading && !error) initialScrollPositionRef.current = anchorMessageId ? 'start' : 'end'
  const status = agent?.offline
    ? { label: '离线', variant: 'destructive-light' as const }
    : conversation && conversation.status !== 'idle'
      ? { label: CONVERSATION_STATUS_LABELS[conversation.status], variant: conversationStatusVariant(conversation.status) }
      : null

  // 输入框随内容增高；清空后回到一行的高度。
  useEffect(() => {
    const field = composerRef.current
    if (!field) return
    field.style.height = 'auto'
    field.style.height = `${Math.min(field.scrollHeight, COMPOSER_MAX_HEIGHT)}px`
    field.style.overflowY = field.scrollHeight > COMPOSER_MAX_HEIGHT ? 'auto' : 'hidden'
  }, [agent?.id, draft, conversation?.id])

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
    composerRef.current?.focus()
    onSend()
  }
  const onComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!shouldSubmitComposerKey({ key: event.key, shiftKey: event.shiftKey, isComposing: event.nativeEvent.isComposing, keyCode: event.keyCode, canSend })) return
    event.preventDefault()
    event.currentTarget.form?.requestSubmit()
  }

  const showStarters = Boolean(agent && !agent.offline) && messages.length === 0 && asks.length === 0 && !active && !loading && !error
  const composerHint = active ? '回复完成后才能发送下一条' : 'Enter 发送，Shift + Enter 换行'
  const placeholder = !agent
    ? '先选择一位助手'
    : agent.offline
      ? '助手离线，恢复连接后可继续对话'
      : waiting
        ? '请先回答上面的提问'
        : active
          ? '助手正在回复，你可以先写好下一条'
          : `给 ${agent.name} 发送消息`

  return <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-background" aria-label="当前聊天">
    <div className="@container shrink-0">
    <header className={cn(
      'flex h-14 min-w-0 shrink-0 items-center gap-2 border-b border-border px-3 sm:px-4',
      status && '@max-[640px]:h-auto @max-[640px]:flex-col @max-[640px]:items-stretch @max-[640px]:gap-1 @max-[640px]:py-1',
    )}>
      <div className={cn('flex min-w-0 flex-1 items-center gap-2', status && '@max-[640px]:w-full @max-[640px]:flex-none')}>
        {onBack && <Button type="button" variant="ghost" size="icon-lg" className="lg:hidden" aria-label="返回助手列表" title="返回助手列表" onClick={onBack}><ArrowLeft aria-hidden /></Button>}
        {agent && <EmployeeAvatar agent={agent} size="default" />}
        <div className="flex min-w-0 flex-col gap-0.5">
          <div className="flex min-w-0 items-center gap-2">
            <h2 ref={headingRef} tabIndex={-1} className="truncate text-sm font-semibold">{agent?.name ?? '数字员工'}</h2>
            {status && <Badge variant={status.variant}>{status.label}</Badge>}
          </div>
          <p className="truncate text-sm text-muted-foreground">{conversation?.title || (agent ? '新对话' : '从助手列表选择联系人')}</p>
        </div>
      </div>
      <div className={cn('flex shrink-0 items-center gap-1 sm:gap-2', status && '@max-[640px]:self-end')}>
        {preset && <Badge variant="outline" className="hidden @min-[560px]:inline-flex">{preset}</Badge>}
        {agent && <Popover>
          <PopoverTrigger asChild><Button type="button" variant="ghost" size="icon-lg" aria-label="对话上下文说明" title="对话上下文说明"><Info aria-hidden /></Button></PopoverTrigger>
          <PopoverContent align="end">
            <PopoverHeader><PopoverTitle>对话上下文</PopoverTitle></PopoverHeader>
            <PopoverDescription>聊天记录会持续保存；长时间空闲后，助手可能不记得之前的对话</PopoverDescription>
          </PopoverContent>
        </Popover>}
        {history && positions && onSelectConversation && <EmployeeHistory conversations={history} selectedConversationId={conversation?.id ?? ''} positions={positions} onSelectConversation={onSelectConversation} />}
        {onCreate && <Button type="button" variant="ghost" size="lg" aria-label="新建会话" title="新建会话" disabled={!agent || agent.offline || creating} onClick={onCreate}>
          {creating ? <Spinner data-icon="inline-start" /> : <Plus data-icon="inline-start" aria-hidden />}
          <span className="hidden @min-[400px]:inline @min-[560px]:hidden">新建</span>
          <span className="hidden @min-[560px]:inline">新建会话</span>
        </Button>}
      </div>
    </header>
    </div>

    <div ref={messageAreaRef} className="flex min-h-0 min-w-0 flex-1 flex-col">
      {loading ? <MessageSkeleton /> : error ? <div className="p-3 sm:p-4"><RetryAlert title="消息加载失败" error={error} onRetry={onRetry} /></div>
        : !initialScrollAreaMeasurable ? null : <MessageScrollerProvider autoScroll defaultScrollPosition={initialScrollPositionRef.current ?? 'end'}>
          <UnreadObserver conversationId={conversation?.id ?? agent?.id ?? ''} messages={messages} readPositionId={readPositionId} unreadMessageId={unreadMessageId} onRead={onRead} onAnchorConsumed={setConsumedAnchorId} viewportRef={viewportRef} />
          <MessageScroller>
            <MessageScrollerViewport ref={viewportRef} aria-label="聊天消息">
              <MessageScrollerContent className="w-full gap-4 px-3 py-4 sm:px-5 sm:py-5">
                {pollingError && <MessageScrollerItem messageId={`polling-error-${conversation?.id ?? agent?.id ?? ''}`} className={positioningVisibility}><RetryAlert title="实时更新中断" error={pollingError} onRetry={onRetryPolling} /></MessageScrollerItem>}
                {messages.length === 0 && asks.length === 0 && <MessageScrollerItem messageId="conversation-empty" className={cn('flex flex-1 items-stretch', positioningVisibility)}>
                  <ConversationIntro agent={agent} showStarters={showStarters} disabled={composerLocked || sending || active} onSuggestion={onSuggestion} />
                </MessageScrollerItem>}
                {messages.map((message, index) => {
                  const previous = messages[index - 1]
                  const last = index === messages.length - 1
                  return <Fragment key={message.id}>
                    {startsTimeGroup(message.createdAt, previous?.createdAt) && <MessageScrollerItem messageId={`time-${message.id}`} className={positioningVisibility}><Marker variant="separator" className="text-xs"><MarkerContent>{contactTime(message.createdAt, new Date(), true)}</MarkerContent></Marker></MessageScrollerItem>}
                    {message.id === anchorMessageId && <MessageScrollerItem messageId={`unread-${message.id}`} className={positioningVisibility}><Marker variant="separator"><MarkerContent>新消息</MarkerContent></Marker></MessageScrollerItem>}
                    <MessageScrollerItem messageId={message.id} scrollAnchor={message.role === 'user'} className={positioningVisibility}>
                      <ChatMessageRow message={message} waiting={waiting} answered={message.role === 'assistant' ? askHistory.filter(ask => ask.messageId === message.id) : []} latest={last} notice={notice} runtimeError={last ? runtimeError : null} />
                    </MessageScrollerItem>
                  </Fragment>
                })}
                {/* 待回答的提问作为助手发出的一张卡片，显示在消息流末尾。 */}
                {asks.map(ask => <MessageScrollerItem key={ask.id} messageId={`ask-${ask.id}`} className={positioningVisibility}>
                  <Message align="start">
                    <MessageContent>
                      <Bubble variant="outline" className="w-full max-w-[96%] sm:max-w-[82%]">
                        <BubbleContent className="w-full">
                          <AskForm ask={ask} busy={answeringAskId === ask.id} error={askError?.askId === ask.id ? askError.message : null} onSubmit={answers => onAnswerAsk(ask, answers)} />
                        </BubbleContent>
                      </Bubble>
                    </MessageContent>
                  </Message>
                </MessageScrollerItem>)}
              </MessageScrollerContent>
            </MessageScrollerViewport>
            <MessageScrollerButton>
              <ArrowDown aria-hidden />
              <span className="sr-only">回到最新消息</span>
            </MessageScrollerButton>
          </MessageScroller>
        </MessageScrollerProvider>}
    </div>

    <form className="flex shrink-0 flex-col gap-2 border-t border-border bg-background px-3 py-2 sm:px-4" onSubmit={submit} aria-label="发送消息">
      {sendError && <Alert variant="destructive">
        <AlertTitle>消息发送失败</AlertTitle><AlertDescription>{sendError}</AlertDescription>
        <AlertAction><Button type="button" variant="outline" size="sm" disabled={!canSend} onClick={() => { composerRef.current?.focus(); onSend() }}>重试</Button></AlertAction>
      </Alert>}
      <InputGroup>
        <InputGroupTextarea
          ref={composerRef}
          id="employee-message"
          aria-label="发送消息"
          className="min-h-10"
          value={draft}
          disabled={composerLocked}
          rows={1}
          placeholder={placeholder}
          title={composerHint}
          aria-describedby="employee-message-hint"
          onChange={event => onDraftChange(event.target.value)}
          onKeyDown={onComposerKeyDown}
        />
        <span id="employee-message-hint" className="sr-only">{composerHint}</span>
        <InputGroupAddon align="inline-end" className="self-end">
          {active ? <Button type="button" variant="secondary" size="icon" aria-label="停止生成" title="停止生成" disabled={cancelling} onClick={onCancel}>
            {cancelling ? <Spinner /> : <Square aria-hidden />}
          </Button> : <Button type="submit" size="icon" aria-label="发送" title="发送" disabled={!canSend}>
            {sending ? <Spinner /> : <Send aria-hidden />}
          </Button>}
        </InputGroupAddon>
      </InputGroup>
    </form>
  </section>
}
