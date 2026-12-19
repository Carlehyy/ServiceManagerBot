import { useEffect, useState, type FormEvent, type KeyboardEvent } from 'react'
import { ArrowDown, Bot, Copy, MessagesSquare, Send, ShieldAlert, Square } from 'lucide-react'
import { toast } from 'sonner'
import { EmptyState } from '@/components/layout'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameDescription, FrameFooter, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Spinner } from '@/components/spinner'
import { Bubble, BubbleContent } from '@/components/ui/bubble'
import { Button } from '@/components/ui/button'
import { InputGroup, InputGroupAddon, InputGroupTextarea } from '@/components/ui/input-group'
import { Marker, MarkerContent, MarkerIcon } from '@/components/ui/marker'
import { Message, MessageAvatar, MessageContent, MessageFooter } from '@/components/ui/message'
import { MessageScroller, MessageScrollerButton, MessageScrollerContent, MessageScrollerItem, MessageScrollerProvider, MessageScrollerViewport } from '@/components/ui/message-scroller'
import { Skeleton } from '@/components/ui/skeleton'
import { AskForm } from './AskForm'
import { ChatMarkdown } from './chatMarkdown'
import type { DigitalEmployeeAgent, DigitalEmployeeAsk, DigitalEmployeeConversation, DigitalEmployeeMessage } from './digitalEmployeeApi'
import { CONVERSATION_STATUS_LABELS, EMPLOYEE_INTERRUPT_NOTICES, conversationStatusVariant, employeeAnswerText, employeeCompanionOf, employeeQuestionLabel, formatEmployeeTime, isConversationActive } from './digitalEmployeeFlow'
import { usePacedText } from './usePacedText'

/** 输入框随内容自动增高，超过这个高度后在框内滚动。 */
const COMPOSER_MAX_HEIGHT = 200
/** 新会话里放在输入框上方的起始建议，点一下直接发送。 */
const STARTER_SUGGESTIONS = ['介绍一下你能帮我做什么', '帮我把一份材料总结成三条要点', '帮我起草一封工作邮件']
const PRESET_LABELS: Record<string, string> = { zcode: 'ZCode', codeagent: 'CodeAgent', deepseek: 'DeepSeek' }

function RetryAlert({ title, error, busy, onRetry }: { title: string; error: string; busy?: boolean; onRetry: () => void }) {
  return <Alert variant="destructive">
    <AlertTitle>{title}</AlertTitle>
    <AlertDescription>{error}</AlertDescription>
    <AlertAction><Button type="button" variant="outline" size="sm" disabled={busy} onClick={onRetry}>
      {busy && <Spinner data-icon="inline-start" />}重试
    </Button></AlertAction>
  </Alert>
}

function ListSkeleton() {
  return <div className="flex flex-col gap-2" role="status" aria-label="正在加载">
    {[0, 1, 2].map(item => <Skeleton key={item} className="h-8 w-full" />)}
  </div>
}

export function DigitalEmployeeSidebar({ agents, conversations, selectedAgentId, selectedConversationId, loading, error, onRetry, onSelectAgent, onSelectConversation }: {
  agents: DigitalEmployeeAgent[]
  conversations: DigitalEmployeeConversation[]
  selectedAgentId: string
  selectedConversationId: string
  loading: boolean
  error: string | null
  onRetry: () => void
  onSelectAgent: (id: string) => void
  onSelectConversation: (id: string) => void
}) {
  const visibleConversations = conversations.filter(item => item.agentId === selectedAgentId)
  return <Frame spacing="sm" className="min-w-0 self-start lg:self-stretch" aria-label="助手与会话">
    <FrameHeader>
      <FrameTitle><h2>助手与会话</h2></FrameTitle>
      <Button variant="ghost" size="sm" type="button" disabled={loading} onClick={onRetry}>刷新列表</Button>
    </FrameHeader>
    <FramePanel fit>
      <section className="flex flex-col gap-3" aria-labelledby="employee-agents-title">
        <h3 id="employee-agents-title" className="text-sm font-medium">可用助手</h3>
        {loading ? <ListSkeleton /> : error ? <RetryAlert title="助手加载失败" error={error} onRetry={onRetry} /> : agents.length === 0 ? (
          <EmptyState
            title="暂无可用助手"
            desc="请先在助手管理中启用自己的助手"
            icon={<Bot aria-hidden />}
            action={<Button asChild variant="outline" size="sm"><a href="/assistants">管理助手</a></Button>}
          />
        ) : <ul className="flex flex-col gap-1">
          {agents.map(agent => <li key={agent.id}>
            <Button
              type="button"
              variant={agent.id === selectedAgentId ? 'secondary' : 'ghost'}
              size="sm"
              className="w-full justify-start"
              aria-pressed={agent.id === selectedAgentId}
              title={agent.description || agent.name}
              onClick={() => onSelectAgent(agent.id)}
            >
              <Bot data-icon="inline-start" aria-hidden /><span className="truncate">{agent.name}</span>{agent.offline && <Badge variant="warning-light">离线</Badge>}
            </Button>
          </li>)}
        </ul>}
      </section>
    </FramePanel>
    {/* 会话多时只在面板内滚动，助手列表始终可见。 */}
    <FramePanel>
      <div className="flex max-h-72 flex-col overflow-y-auto px-(--frame-panel-px) py-(--frame-panel-py) lg:absolute lg:inset-0 lg:max-h-none">
        <section className="flex flex-col gap-3" aria-labelledby="employee-conversations-title">
          <h3 id="employee-conversations-title" className="text-sm font-medium">历史会话</h3>
          {loading ? <ListSkeleton /> : error ? <p className="text-xs text-muted-foreground">助手恢复加载后可查看历史会话</p> : !selectedAgentId ? (
            <p className="text-sm text-muted-foreground">选择助手后查看会话</p>
          ) : visibleConversations.length === 0 ? (
            <EmptyState title="还没有会话" desc="点击页头的新建会话开始对话" icon={<MessagesSquare aria-hidden />} />
          ) : <ul className="flex flex-col gap-1">
            {visibleConversations.map(conversation => <li key={conversation.id}>
              <Button
                type="button"
                variant={conversation.id === selectedConversationId ? 'secondary' : 'ghost'}
                size="sm"
                className="w-full justify-start"
                aria-pressed={conversation.id === selectedConversationId}
                title={conversation.title}
                onClick={() => onSelectConversation(conversation.id)}
              >
                <MessagesSquare data-icon="inline-start" aria-hidden /><span className="truncate">{conversation.title || '新会话'}</span>
              </Button>
            </li>)}
          </ul>}
        </section>
      </div>
    </FramePanel>
  </Frame>
}

/** 聊天记录里已经回答过的提问：每题一行，保留用户当时填写的答案。 */
function AnsweredAsks({ asks }: { asks: DigitalEmployeeAsk[] }) {
  return <div className="flex flex-col gap-1.5 border-l-2 border-border pl-3" aria-label="已回答的提问">
    <p className="text-xs font-medium text-foreground">已回答助手的提问</p>
    <ul className="flex flex-col gap-1 text-xs">
      {asks.map(ask => ask.questions.map((question, index) => {
        // 「自定义回答」输入框不单独记一行：它有内容时显示在所属选择题的答案后面。
        if (employeeCompanionOf(ask.questions, index) !== null) return null
        const companionIndex = ask.questions.findIndex((_, candidate) => employeeCompanionOf(ask.questions, candidate) === index)
        const custom = companionIndex >= 0 ? employeeAnswerText(ask, companionIndex) : ''
        const answer = employeeAnswerText(ask, index)
        return <li key={`${ask.id}-${index}`} className="flex flex-col gap-0.5">
        <span className="text-muted-foreground">{employeeQuestionLabel(question)}</span>
        <span className="whitespace-pre-wrap break-words text-foreground">{custom && custom !== '未填写' ? custom : answer}</span>
      </li>}))}
    </ul>
  </div>
}

/** 等待助手输出时的状态行：显示已等待时长；等得较久时说明可能需要几分钟，并提醒可以停止。 */
function ThinkingStatus({ waiting }: { waiting: boolean }) {
  const [seconds, setSeconds] = useState(0)
  useEffect(() => {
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
    return <Bubble variant="destructive"><BubbleContent className="whitespace-pre-wrap">{message.text || '助手运行失败，请稍后重试'}</BubbleContent></Bubble>
  }
  // 中断且没有任何正文时，原因显示在下面的一行提示里，这里不再排一段正文。
  if (message.status === 'interrupted' && EMPLOYEE_INTERRUPT_NOTICES.includes(message.text)) return null
  if (!shown) return <ThinkingStatus waiting={waiting} />
  return <Bubble variant="ghost" className="w-full">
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
    // 最新一条回复的复制按钮常驻，更早的在鼠标移到这条消息上时出现。
    className={always ? undefined : 'opacity-0 focus-visible:opacity-100 group-hover/message:opacity-100'}
    onClick={() => {
      const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard
      if (!clipboard) { toast('当前浏览器不支持一键复制，请手动选择文字'); return }
      clipboard.writeText(text).then(() => toast('已复制回复内容'), () => toast('复制失败，请手动选择文字'))
    }}
  >
    <Copy />
  </Button>
}

function ChatMessageRow({ message, waiting, answered, latest, notice }: { message: DigitalEmployeeMessage; waiting: boolean; answered: DigitalEmployeeAsk[]; latest: boolean; notice: string | null }) {
  const mine = message.role === 'user'
  const time = formatEmployeeTime(message.createdAt)
  const stopped = message.status === 'interrupted'
  const stoppedText = EMPLOYEE_INTERRUPT_NOTICES.includes(message.text) ? message.text : '已停止生成，以上是停止前已经生成的内容'
  return <>
    <Message align={mine ? 'end' : 'start'}>
      {!mine && <MessageAvatar><Bot aria-hidden className="size-4 text-muted-foreground" /></MessageAvatar>}
      <MessageContent>
        {mine
          ? <Bubble variant="muted" align="end"><BubbleContent className="whitespace-pre-wrap">{message.text}</BubbleContent></Bubble>
          : <>
            {answered.length > 0 && <AnsweredAsks asks={answered} />}
            <AssistantBody message={message} waiting={waiting} />
          </>}
        <MessageFooter>
          {time && <time dateTime={new Date(message.createdAt * 1000).toISOString()}>{time}</time>}
          {!mine && message.status === 'complete' && message.text && <CopyButton text={message.text} always={latest} />}
          {!mine && message.status === 'failed' && <Badge variant="destructive-light">失败</Badge>}
        </MessageFooter>
      </MessageContent>
    </Message>
    {!mine && message.status === 'running' && notice && latest && <Marker variant="border">
      <MarkerIcon><ShieldAlert aria-hidden className="size-3" /></MarkerIcon>
      <MarkerContent>{notice}</MarkerContent>
    </Marker>}
    {!mine && stopped && <Marker variant="border">
      <MarkerIcon><Square aria-hidden className="size-3" /></MarkerIcon>
      <MarkerContent>{stoppedText}</MarkerContent>
    </Marker>}
  </>
}

/** 按真实消息的形状铺的加载骨架：右侧一条用户气泡，左侧几行助手回复。 */
function MessageSkeleton() {
  return <div className="mx-auto flex w-full max-w-3xl flex-col gap-6" role="status" aria-label="正在加载消息">
    <div className="flex justify-end"><Skeleton className="h-10 w-64 rounded-xl" /></div>
    <div className="flex flex-col gap-2">
      <Skeleton className="h-4 w-24" /><Skeleton className="h-4 w-full" /><Skeleton className="h-4 w-5/6" /><Skeleton className="h-4 w-2/3" />
    </div>
  </div>
}

function ConversationIntro({ agent }: { agent: DigitalEmployeeAgent | null }) {
  const preset = agent?.description ? PRESET_LABELS[agent.description] ?? agent.description : ''
  return <div className="flex flex-col items-center gap-3 py-10 text-center">
    <div className="flex size-12 items-center justify-center rounded-full bg-muted"><Bot aria-hidden className="size-6 text-muted-foreground" /></div>
    <div className="flex flex-col gap-1">
      <h3 className="text-base font-semibold tracking-tight">{agent ? `我是 ${agent.name}` : '开始对话'}</h3>
      <p className="text-sm text-muted-foreground">{preset ? `基于 ${preset}。` : ''}直接输入任务或问题，回复会显示在这里</p>
    </div>
  </div>
}

export function ConversationView({ conversation, agent, messages, asks, askHistory, notice, loading, error, pollingError, sendError, draft, sending, cancelling, answeringAskId, askError, onRetry, onRetryPolling, onDraftChange, onSend, onCancel, onAnswerAsk, onSuggestion }: {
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
}) {
  const active = conversation ? isConversationActive(conversation.status) : false
  const waiting = conversation?.status === 'waiting_input'
  const composerLocked = !conversation || agent?.offline || sending || loading || Boolean(error)
  const canSend = !composerLocked && !active && Boolean(draft.trim())

  // 输入框随内容增高；清空后回到一行的高度。
  useEffect(() => {
    const field = document.getElementById('employee-message')
    if (!(field instanceof HTMLTextAreaElement)) return
    field.style.height = 'auto'
    field.style.height = `${Math.min(field.scrollHeight, COMPOSER_MAX_HEIGHT)}px`
  }, [draft, conversation?.id])

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (canSend) onSend()
  }
  const onComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
    event.preventDefault()
    // 运行中不发送：回车不提交，避免把没发出去的内容清掉。
    if (!canSend) return
    event.currentTarget.form?.requestSubmit()
  }

  const showStarters = Boolean(conversation) && messages.length === 0 && asks.length === 0 && !active && !loading && !error

  return <Frame spacing="sm" className="min-w-0 lg:h-full" aria-label="当前聊天">
    <FrameHeader className="shrink-0 flex-row items-start justify-between gap-3">
      <div className="flex min-w-0 flex-col gap-1">
        <FrameTitle><h2 className="truncate">{conversation?.title || '数字员工聊天'}</h2></FrameTitle>
        <FrameDescription>{agent ? `${agent.name} · ${agent.offline ? '电脑离线，只能查看聊天记录' : '聊天记录已保存；长时间空闲后，助手可能不记得之前的对话'}` : '选择助手和会话后开始对话'}</FrameDescription>
      </div>
      {conversation && <Badge variant={conversationStatusVariant(conversation.status)}>{CONVERSATION_STATUS_LABELS[conversation.status]}</Badge>}
    </FrameHeader>
    <FramePanel>
      <div className="flex h-[70dvh] min-w-0 flex-col px-(--frame-panel-px) py-(--frame-panel-py) lg:absolute lg:inset-0 lg:h-auto">
        {!conversation ? <div className="min-h-48"><EmptyState title="选择一个会话" desc="从左侧选择历史会话，或点击新建会话" icon={<MessagesSquare aria-hidden />} /></div>
          : loading ? <MessageSkeleton />
            : error ? <RetryAlert title="消息加载失败" error={error} onRetry={onRetry} />
              : <MessageScrollerProvider autoScroll>
                <MessageScroller>
                  <MessageScrollerViewport aria-label="聊天消息">
                    <MessageScrollerContent className="mx-auto w-full max-w-3xl">
                      {pollingError && <div><RetryAlert title="实时更新中断" error={pollingError} onRetry={onRetryPolling} /></div>}
                      {messages.length === 0 && asks.length === 0 ? <div className="flex flex-1 items-center justify-center"><ConversationIntro agent={agent} /></div> : null}
                      {messages.map((message, index) => <MessageScrollerItem key={message.id} messageId={message.id} scrollAnchor={message.role === 'user'}>
                        <ChatMessageRow message={message} waiting={waiting} answered={message.role === 'assistant' ? askHistory.filter(ask => ask.messageId === message.id) : []} latest={index === messages.length - 1} notice={notice} />
                      </MessageScrollerItem>)}
                      {/* 待回答的提问作为助手发出的一张卡片，显示在消息流末尾；卡片占满消息列，气泡默认的宽度限制在这里放开。 */}
                      {asks.map(ask => <MessageScrollerItem key={ask.id} messageId={`ask-${ask.id}`}>
                        <Message align="start">
                          <MessageAvatar><Bot aria-hidden className="size-4 text-muted-foreground" /></MessageAvatar>
                          <MessageContent>
                            <Bubble variant="outline" className="w-full max-w-full">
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
                    <ArrowDown />
                    <span className="sr-only">回到最新消息</span>
                  </MessageScrollerButton>
                </MessageScroller>
              </MessageScrollerProvider>}
      </div>
    </FramePanel>
    {conversation && <FrameFooter className="shrink-0">
      <form className="mx-auto flex w-full max-w-3xl flex-col gap-2" onSubmit={submit} aria-label="发送消息">
        {showStarters && <div className="flex flex-wrap gap-2" aria-label="可以这样开始">
          {STARTER_SUGGESTIONS.map(text => <Button key={text} type="button" variant="outline" size="sm" disabled={composerLocked} onClick={() => onSuggestion(text)}>{text}</Button>)}
        </div>}
        <InputGroup className="h-auto flex-col items-stretch">
          <InputGroupTextarea
            id="employee-message"
            aria-label="发送消息"
            className="min-h-10"
            value={draft}
            disabled={composerLocked}
            rows={1}
            placeholder={waiting ? '请先回答上面的提问' : active ? '助手正在回复，你可以先写好下一条' : `给 ${agent?.name ?? '助手'} 发送消息`}
            aria-describedby="employee-message-hint"
            onChange={event => onDraftChange(event.target.value)}
            onKeyDown={onComposerKeyDown}
          />
          <InputGroupAddon align="block-end" className="justify-between">
            <span id="employee-message-hint" className="text-xs text-muted-foreground">{active ? '回复完成后才能发送下一条' : 'Enter 发送，Shift + Enter 换行'}</span>
            <span className="flex items-center gap-1">
              {active && <Button type="button" variant="secondary" size="icon-sm" aria-label="停止生成" title="停止生成" disabled={cancelling} onClick={onCancel}>
                {cancelling ? <Spinner /> : <Square />}
              </Button>}
              {(!active || Boolean(draft.trim())) && <Button type="submit" size="icon-sm" aria-label="发送" title="发送" disabled={!canSend}>
                {sending ? <Spinner /> : <Send />}
              </Button>}
            </span>
          </InputGroupAddon>
        </InputGroup>
        {sendError && <Alert variant="destructive"><AlertTitle>消息发送失败</AlertTitle><AlertDescription>{sendError}</AlertDescription></Alert>}
      </form>
    </FrameFooter>}
  </Frame>
}
