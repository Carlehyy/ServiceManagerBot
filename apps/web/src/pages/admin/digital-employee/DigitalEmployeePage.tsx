import { useCallback, useEffect, useRef, useState } from 'react'
import { Plus } from 'lucide-react'
import { PageHead } from '@/components/layout'
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Spinner } from '@/components/spinner'
import { Button } from '@/components/ui/button'
import { ConversationView, DigitalEmployeeSidebar } from './DigitalEmployeeView'
import {
  answerDigitalEmployeeAsk,
  cancelDigitalEmployeeConversation,
  createDigitalEmployeeConversation,
  digitalEmployeeErrorMessage,
  drainDigitalEmployeeEvents,
  listDigitalEmployeeAgents,
  listDigitalEmployeeConversations,
  loadDigitalEmployeeConversationSnapshot,
  resolveDigitalEmployeeMessageRequest,
  sendDigitalEmployeeMessage,
  type DigitalEmployeeAgent,
  type DigitalEmployeeAsk,
  type DigitalEmployeeConversation,
  type DigitalEmployeeEvent,
  type DigitalEmployeeMessage,
  type DigitalEmployeeMessageRequest,
  type EmployeeConversationStatus,
  type EmployeeEventId,
} from './digitalEmployeeApi'
import { isConversationActive, mergeEmployeeMessage, upsertEmployeeAsk, upsertEmployeeConversation } from './digitalEmployeeFlow'

interface Selection {
  agentId: string
  conversationId: string
}

const EMPTY_SELECTION: Selection = { agentId: '', conversationId: '' }

/** 数字员工：可用助手、多会话、持久消息与 ASK 结构化回答。数据与权限均以服务端为准。 */
export function DigitalEmployeePage() {
  const [agents, setAgents] = useState<DigitalEmployeeAgent[]>([])
  const [conversations, setConversations] = useState<DigitalEmployeeConversation[]>([])
  const [selection, setSelection] = useState<Selection>(EMPTY_SELECTION)
  const [workspaceLoading, setWorkspaceLoading] = useState(true)
  const [workspaceError, setWorkspaceError] = useState<string | null>(null)
  const [workspaceReload, setWorkspaceReload] = useState(0)

  const [messages, setMessages] = useState<DigitalEmployeeMessage[]>([])
  const [asks, setAsks] = useState<DigitalEmployeeAsk[]>([])
  const [askHistory, setAskHistory] = useState<DigitalEmployeeAsk[]>([])
  const [notice, setNotice] = useState<string | null>(null)
  const [messagesLoading, setMessagesLoading] = useState(false)
  const [messagesError, setMessagesError] = useState<string | null>(null)
  const [messagesReload, setMessagesReload] = useState(0)
  const [readyConversationId, setReadyConversationId] = useState<string | null>(null)
  const [pollingError, setPollingError] = useState<string | null>(null)
  const [pollingReload, setPollingReload] = useState(0)
  const [runtimeError, setRuntimeError] = useState<string | null>(null)

  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const draft = drafts[selection.conversationId] ?? ''
  const updateDraft = (id: string, value: string) => setDrafts(current => ({ ...current, [id]: value }))
  const [creating, setCreating] = useState(false)
  const [sending, setSending] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [operationError, setOperationError] = useState<string | null>(null)
  const [sendError, setSendError] = useState<string | null>(null)
  const [answeringAskId, setAnsweringAskId] = useState<string | null>(null)
  const [askError, setAskError] = useState<{ askId: string; message: string } | null>(null)

  const eventCursorRef = useRef<EmployeeEventId>(0)
  const messageRequestRef = useRef<DigitalEmployeeMessageRequest | null>(null)
  const selectionRef = useRef(selection)
  selectionRef.current = selection

  const selectedConversation = conversations.find(item => item.id === selection.conversationId) ?? null
  const selectedAgent = agents.find(item => item.id === selection.agentId) ?? null
  const selectedConversationId = selectedConversation?.id ?? null
  const selectedConversationStatus = selectedConversation?.status ?? null

  const updateConversationStatus = useCallback((id: string, status: EmployeeConversationStatus) => {
    setConversations(current => current.map(item => item.id === id ? { ...item, status } : item))
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    let cancelled = false
    setWorkspaceLoading(true)
    setWorkspaceError(null)
    Promise.all([
      listDigitalEmployeeAgents(controller.signal),
      listDigitalEmployeeConversations(undefined, controller.signal),
    ]).then(([agentResult, conversationResult]) => {
      if (cancelled) return
      const nextAgents = agentResult.agents
      const nextConversations = conversationResult.conversations
      setAgents(nextAgents)
      setConversations(nextConversations)
      setSelection(current => {
        const preferredId = current.conversationId || window.history.state?.digitalEmployeeConversation
        const currentConversation = nextConversations.find(item => item.id === preferredId)
        const agentId = currentConversation?.agentId ?? nextAgents.find(item => item.id === current.agentId)?.id
          ?? nextConversations[0]?.agentId ?? nextAgents.find(item => !item.offline)?.id ?? nextAgents[0]?.id ?? ''
        return { agentId, conversationId: currentConversation?.id ?? nextConversations.find(item => item.agentId === agentId)?.id ?? '' }
      })
    }).catch((reason: unknown) => {
      if (cancelled || controller.signal.aborted) return
      setWorkspaceError(digitalEmployeeErrorMessage(reason, '数字员工工作区加载失败，请稍后重试'))
    }).finally(() => { if (!cancelled) setWorkspaceLoading(false) })
    return () => { cancelled = true; controller.abort() }
  }, [workspaceReload])

  useEffect(() => {
    if (!selectedConversationId) return
    window.history.replaceState({ ...window.history.state, digitalEmployeeConversation: selectedConversationId }, '')
  }, [selectedConversationId])

  /** 首次进入会话先定位游标，再读取持久消息及待答问题。 */
  useEffect(() => {
    const id = selectedConversationId
    setReadyConversationId(null)
    setPollingError(null)
    setRuntimeError(null)
    setSendError(null)
    setAskError(null)
    eventCursorRef.current = 0
    if (!id) {
      setMessages([])
      setAsks([])
      setAskHistory([])
      setMessagesLoading(false)
      setMessagesError(null)
      return
    }
    const controller = new AbortController()
    let cancelled = false
    setMessagesLoading(true)
    setMessagesError(null)
    setMessages([])
    setAsks([])
    setAskHistory([])
    loadDigitalEmployeeConversationSnapshot(id, controller.signal).then(result => {
      if (cancelled) return
      setMessages(result.messages)
      setAsks(result.asks)
      setAskHistory(result.askHistory)
      eventCursorRef.current = result.lastEventId
      updateConversationStatus(id, result.status)
      setReadyConversationId(id)
    }).catch((reason: unknown) => {
      if (cancelled || controller.signal.aborted) return
      setMessagesError(digitalEmployeeErrorMessage(reason, '聊天记录加载失败，请稍后重试'))
    }).finally(() => { if (!cancelled) setMessagesLoading(false) })
    return () => { cancelled = true; controller.abort() }
  }, [messagesReload, selectedConversationId, updateConversationStatus])

  const consumeEvents = useCallback((events: DigitalEmployeeEvent[]) => {
    for (const event of events) {
      if (event.type === 'message') setMessages(current => mergeEmployeeMessage(current, event.message))
      else if (event.type === 'ask') {
        const ask = event.ask
        // 带回答的 ask 事件表示这张表单已经提交：从待答里移除并归入聊天记录。
        if (ask.status === 'answered') {
          setAsks(current => current.filter(item => item.id !== ask.id))
          setAskHistory(current => upsertEmployeeAsk(current, ask))
        } else setAsks(current => current.some(item => item.id === ask.id) ? current : [...current, ask])
      }
      else if (event.type === 'error') setRuntimeError(event.error)
      else if (event.type === 'status') {
        // 运行中的说明（如授权请求被自动拒绝）随状态事件带来；状态变化时清掉。
        setNotice(event.notice ?? null)
        if (selectedConversationId) updateConversationStatus(selectedConversationId, event.status)
      }
    }
  }, [selectedConversationId, updateConversationStatus])

  /** 串行轮询避免请求叠加；仅运行中与等待回答时开启，空闲会话不保留计时器。 */
  useEffect(() => {
    const id = selectedConversationId
    const status = selectedConversationStatus
    if (!id || readyConversationId !== id || !status || !isConversationActive(status)) return
    const controller = new AbortController()
    let cancelled = false
    let failed = false
    let shouldPoll = true
    let timer: number | undefined
    const poll = async () => {
      try {
        const result = await drainDigitalEmployeeEvents(id, eventCursorRef.current, controller.signal)
        if (cancelled) return
        failed = false
        shouldPoll = isConversationActive(result.status)
        eventCursorRef.current = result.lastEventId
        consumeEvents(result.events)
        if (result.status !== 'waiting_input') setAsks([])
        updateConversationStatus(id, result.status)
        setPollingError(null)
      } catch (reason: unknown) {
        failed = true
        if (!cancelled && !controller.signal.aborted) setPollingError(digitalEmployeeErrorMessage(reason, '实时更新暂时不可用，正在自动重试'))
      } finally {
        if (!cancelled && shouldPoll) timer = window.setTimeout(poll, failed ? 2500 : 1200)
      }
    }
    void poll()
    return () => {
      cancelled = true
      controller.abort()
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [consumeEvents, pollingReload, readyConversationId, selectedConversationId, selectedConversationStatus, updateConversationStatus])

  const selectAgent = (agentId: string) => {
    if (agentId === selection.agentId) return
    setSelection({ agentId, conversationId: conversations.find(item => item.agentId === agentId)?.id ?? '' })
    setOperationError(null)
  }

  const selectConversation = (conversationId: string) => {
    const conversation = conversations.find(item => item.id === conversationId)
    if (!conversation) return
    setSelection({ agentId: conversation.agentId, conversationId })
    setOperationError(null)
  }

  const createConversation = async () => {
    const agentId = selection.agentId
    if (!agentId || creating) return
    setCreating(true)
    setOperationError(null)
    try {
      const result = await createDigitalEmployeeConversation({ agentId })
      setConversations(current => upsertEmployeeConversation(current, result.conversation))
      if (selectionRef.current === selection) setSelection({ agentId, conversationId: result.conversation.id })
    } catch (reason: unknown) {
      setOperationError(digitalEmployeeErrorMessage(reason, '新建会话失败，请稍后重试'))
    } finally { setCreating(false) }
  }

  /** 发送输入框里的内容；点击起始建议时直接发送建议文字。 */
  const sendMessage = async (suggestion?: string) => {
    const conversation = selectedConversation
    const text = (suggestion ?? draft).trim()
    if (!conversation || !text || sending || isConversationActive(conversation.status)) return
    const id = conversation.id
    const request = resolveDigitalEmployeeMessageRequest(messageRequestRef.current, id, text)
    messageRequestRef.current = request
    setSending(true)
    setSendError(null)
    setRuntimeError(null)
    try {
      const result = await sendDigitalEmployeeMessage(id, { clientMessageId: request.clientMessageId, text: request.text })
      if (messageRequestRef.current === request) messageRequestRef.current = null
      if (selectionRef.current.conversationId === id) {
        setMessages(current => mergeEmployeeMessage(current, result.message))
      }
      updateDraft(id, '')
      const started = result.conversation ?? conversation
      setConversations(current => upsertEmployeeConversation(current, { ...started, status: 'running' }))
    } catch (reason: unknown) {
      if (selectionRef.current.conversationId === id) setSendError(digitalEmployeeErrorMessage(reason, '消息发送失败，请检查网络后重试'))
    } finally { setSending(false) }
  }

  const answerAsk = async (ask: DigitalEmployeeAsk, answers: string[][]) => {
    const id = selectedConversationId
    if (!id || answeringAskId) return
    setAnsweringAskId(ask.id)
    setAskError(null)
    try {
      await answerDigitalEmployeeAsk(id, ask.id, answers)
      if (selectionRef.current.conversationId === id) {
        setAsks(current => current.filter(item => item.id !== ask.id))
        setAskHistory(current => upsertEmployeeAsk(current, { ...ask, status: 'answered', answers }))
      }
      updateConversationStatus(id, 'running')
    } catch (reason: unknown) {
      setAskError({ askId: ask.id, message: digitalEmployeeErrorMessage(reason, '回答提交失败，请稍后重试') })
    } finally { setAnsweringAskId(null) }
  }

  const cancelConversation = async () => {
    const id = selectedConversationId
    if (!id || cancelling) return
    setCancelling(true)
    setOperationError(null)
    try {
      await cancelDigitalEmployeeConversation(id)
      updateConversationStatus(id, 'idle')
      if (selectionRef.current.conversationId === id) {
        setAsks([])
        setMessagesReload(value => value + 1)
      }
    } catch (reason: unknown) {
      setOperationError(digitalEmployeeErrorMessage(reason, '停止当前任务失败，请稍后重试'))
    } finally { setCancelling(false) }
  }

  return <div className="flex min-w-0 flex-col gap-6">
    <PageHead
      title="数字员工"
      desc="与当前成员可用助手对话，会话与聊天记录持续保存"
      right={<Button type="button" disabled={!selection.agentId || selectedAgent?.offline || creating || workspaceLoading || Boolean(workspaceError)} onClick={() => { void createConversation() }}>
        {creating ? <Spinner data-icon="inline-start" /> : <Plus data-icon="inline-start" aria-hidden />}新建会话
      </Button>}
    />
    {operationError && <Alert variant="destructive"><AlertTitle>操作失败</AlertTitle><AlertDescription>{operationError}</AlertDescription></Alert>}
    {/* 宽屏下工作区占满可视高度：页面本身不滚动，助手列表保持可见，只有消息区滚动。 */}
    <div className="grid min-w-0 gap-6 lg:h-[calc(100dvh-13.125rem)] lg:grid-cols-[280px_minmax(0,1fr)]">
      <DigitalEmployeeSidebar
        agents={agents}
        conversations={conversations}
        selectedAgentId={selection.agentId}
        selectedConversationId={selection.conversationId}
        loading={workspaceLoading}
        error={workspaceError}
        onRetry={() => setWorkspaceReload(value => value + 1)}
        onSelectAgent={selectAgent}
        onSelectConversation={selectConversation}
      />
      <ConversationView
        key={selectedConversationId ?? selection.agentId}
        conversation={selectedConversation}
        agent={selectedAgent}
        messages={messages}
        asks={asks}
        askHistory={askHistory}
        notice={notice}
        loading={messagesLoading || (readyConversationId !== selectedConversationId && !messagesError)}
        error={messagesError}
        pollingError={selectedConversationStatus && isConversationActive(selectedConversationStatus) ? pollingError : null}
        sendError={sendError}
        draft={draft}
        sending={sending}
        cancelling={cancelling}
        answeringAskId={answeringAskId}
        askError={askError}
        onRetry={() => setMessagesReload(value => value + 1)}
        onRetryPolling={() => { setPollingError(null); setPollingReload(value => value + 1) }}
        onDraftChange={value => updateDraft(selection.conversationId, value)}
        onSend={() => { void sendMessage() }}
        onCancel={() => { void cancelConversation() }}
        onAnswerAsk={(ask, answers) => { void answerAsk(ask, answers) }}
        onSuggestion={text => { void sendMessage(text) }}
      />
    </div>
  </div>
}
