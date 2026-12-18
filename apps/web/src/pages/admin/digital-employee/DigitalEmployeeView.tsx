import type { FormEvent, KeyboardEvent } from 'react'
import { Bot, MessagesSquare, Plus, Send, Square } from 'lucide-react'
import { EmptyState } from '@/components/layout'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameDescription, FrameFooter, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Spinner } from '@/components/spinner'
import { Button } from '@/components/ui/button'
import { Field, FieldDescription, FieldLabel } from '@/components/ui/field'
import { Skeleton } from '@/components/ui/skeleton'
import { Textarea } from '@/components/ui/textarea'
import { AskForm } from './AskForm'
import type { DigitalEmployeeAgent, DigitalEmployeeAsk, DigitalEmployeeConversation, DigitalEmployeeMessage } from './digitalEmployeeApi'
import { CONVERSATION_STATUS_LABELS, conversationStatusVariant, employeeMessageRole, formatEmployeeTime, isConversationActive } from './digitalEmployeeFlow'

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
  return <Frame spacing="sm" className="min-w-0 self-start" aria-label="助手与会话">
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
    <FramePanel fit>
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
    </FramePanel>
  </Frame>
}

function MessageList({ messages }: { messages: DigitalEmployeeMessage[] }) {
  return <ol className="flex min-h-48 flex-col gap-4" aria-label="聊天消息" aria-live="polite" aria-relevant="additions">
    {messages.map(message => {
      const time = formatEmployeeTime(message.createdAt)
      return <li key={message.id} className="flex flex-col gap-1.5 border-b pb-4 last:border-b-0 last:pb-0">
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">{employeeMessageRole(message.role)}</span>
          {time && <time dateTime={new Date(message.createdAt * 1000).toISOString()}>{time}</time>}
          {message.status === 'running' && <span className="inline-flex items-center gap-1" role="status"><Spinner />正在回复</span>}
          {message.status === 'failed' && <Badge variant="destructive-light">失败</Badge>}
          {message.status === 'interrupted' && <Badge variant="warning-light">已中断</Badge>}
        </div>
        <p className="whitespace-pre-wrap break-words text-sm leading-6">{message.text || (message.status === 'running' ? '等待助手输出…' : message.status === 'interrupted' ? '任务已中断，请重新发送消息' : '助手没有返回文字')}</p>
      </li>
    })}
  </ol>
}

function MessageSkeleton() {
  return <div className="flex min-h-48 flex-col gap-4" role="status" aria-label="正在加载消息">
    {[0, 1, 2].map(item => <div key={item} className="flex flex-col gap-2">
      <Skeleton className="h-4 w-24" /><Skeleton className="h-16 w-full" />
    </div>)}
  </div>
}

export function ConversationView({ conversation, agent, messages, asks, loading, error, pollingError, runtimeError, sendError, draft, sending, cancelling, answeringAskId, askError, onRetry, onRetryPolling, onDraftChange, onSend, onCancel, onAnswerAsk }: {
  conversation: DigitalEmployeeConversation | null
  agent: DigitalEmployeeAgent | null
  messages: DigitalEmployeeMessage[]
  asks: DigitalEmployeeAsk[]
  loading: boolean
  error: string | null
  pollingError: string | null
  runtimeError: string | null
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
}) {
  const active = conversation ? isConversationActive(conversation.status) : false
  const disabled = !conversation || agent?.offline || sending || active || loading || Boolean(error)
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!disabled && draft.trim()) onSend()
  }
  const onComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
    event.preventDefault()
    event.currentTarget.form?.requestSubmit()
  }

  return <Frame spacing="sm" className="min-w-0" aria-label="当前聊天">
    <FrameHeader className="flex-row items-start justify-between gap-3">
      <div className="flex min-w-0 flex-col gap-1">
        <FrameTitle><h2 className="truncate">{conversation?.title || '数字员工聊天'}</h2></FrameTitle>
        <FrameDescription>{agent ? `${agent.name} · ${agent.offline ? '电脑离线，仅可查看历史' : '历史已保存，断线或长时间空闲后助手可能不记得上文'}` : '选择助手和会话后开始对话'}</FrameDescription>
      </div>
      {conversation && <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
        <Badge variant={conversationStatusVariant(conversation.status)}>{CONVERSATION_STATUS_LABELS[conversation.status]}</Badge>
        {active && <Button type="button" variant="outline" size="sm" disabled={cancelling} onClick={onCancel}>
          {cancelling ? <Spinner data-icon="inline-start" /> : <Square data-icon="inline-start" aria-hidden />}停止
        </Button>}
      </div>}
    </FrameHeader>
    <FramePanel>
      {!conversation ? <div className="min-h-48"><EmptyState title="选择一个会话" desc="从左侧选择历史会话，或点击新建会话" icon={<MessagesSquare aria-hidden />} /></div>
        : loading ? <MessageSkeleton />
          : error ? <RetryAlert title="消息加载失败" error={error} onRetry={onRetry} />
            : <div className="flex min-w-0 flex-col gap-4">
              {pollingError && <RetryAlert title="实时更新中断" error={pollingError} onRetry={onRetryPolling} />}
              {runtimeError && <Alert variant="destructive"><AlertTitle>助手执行失败</AlertTitle><AlertDescription>{runtimeError}</AlertDescription></Alert>}
              {messages.length === 0 ? <EmptyState title="开始第一场对话" desc="在下方输入消息，发送给当前助手" icon={<MessagesSquare aria-hidden />} /> : <MessageList messages={messages} />}
            </div>}
    </FramePanel>
    {conversation && !loading && !error && asks.map(ask => <FramePanel fit key={ask.id}>
      <AskForm ask={ask} busy={answeringAskId === ask.id} error={askError?.askId === ask.id ? askError.message : null} onSubmit={answers => onAnswerAsk(ask, answers)} />
    </FramePanel>)}
    {conversation && <FrameFooter>
      <form className="flex flex-col gap-3" onSubmit={submit}>
        <Field>
          <FieldLabel htmlFor="employee-message">发送消息</FieldLabel>
          <Textarea
            id="employee-message"
            className="min-h-24"
            value={draft}
            disabled={disabled}
            placeholder={active ? '助手正在处理当前消息' : '输入要交给助手处理的问题'}
            aria-describedby="employee-message-hint"
            onChange={event => onDraftChange(event.target.value)}
            onKeyDown={onComposerKeyDown}
          />
          <FieldDescription id="employee-message-hint">Enter 发送，Shift + Enter 换行；运行中或等待回答时不能发送新消息</FieldDescription>
        </Field>
        {sendError && <Alert variant="destructive"><AlertTitle>消息发送失败</AlertTitle><AlertDescription>{sendError}</AlertDescription></Alert>}
        <div className="flex justify-end">
          <Button type="submit" variant={asks.length > 0 ? 'outline' : 'default'} disabled={disabled || !draft.trim()}>
            {sending ? <Spinner data-icon="inline-start" /> : <Send data-icon="inline-start" aria-hidden />}发送
          </Button>
        </div>
      </form>
    </FrameFooter>}
  </Frame>
}
