import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import {
  answerDigitalEmployeeAsk,
  cancelDigitalEmployeeConversation,
  createDigitalEmployeeConversation,
  deleteDigitalEmployeeConversation,
  digitalEmployeeErrorMessage,
  drainDigitalEmployeeEvents,
  listDigitalEmployeeAgents,
  listDigitalEmployeeConversations,
  loadDigitalEmployeeConversationSnapshot,
  renameDigitalEmployeeConversation,
  resolveDigitalEmployeeMessageRequest,
  sendDigitalEmployeeMessage,
  type DigitalEmployeeAsk,
  type DigitalEmployeeConversation,
  type DigitalEmployeeEvent,
  type DigitalEmployeeMessage,
  type DigitalEmployeeMessageRequest,
  type EmployeeEventId,
} from './digitalEmployeeApi'
import { copyText } from '@/lib/clipboard'
import {
  advanceEmployeeReadPosition,
  clearEmployeeDrafts,
  clearSentEmployeeDraft,
  employeeConversationNeedsSnapshot,
  employeeDraftKey,
  employeeQueueKey,
  employeeQueueText,
  employeeSnapshotIsBlocking,
  ensureEmployeeReadPositions,
  loadFreshEmployeeSnapshot,
  moveEmployeeDraft,
  normalizeEmployeeReadPosition,
  setEmployeeQueue,
} from './digitalEmployeeController'
import { buildConversationTranscript, employeeConversationNotices, hasOtherActiveEmployeeConversation, isConversationActive, isContinuationNotice, mergeEmployeeMessage, upsertEmployeeAsk, type EmployeeConversationNotice } from './digitalEmployeeFlow'
import { firstUnread } from './employeeInbox'
import { employeeAgentBlock } from './employeeRoster'
import { sameSelection, type EmployeeSelection, type EmployeeWorkspace } from './useEmployeeWorkspace'

type SnapshotReason = 'foreground' | 'preserve' | 'retry' | 'silent'

const BACKGROUND_REFRESH_MS = 30_000
const BACKGROUND_RETRY_MS = 60_000
const OTHER_ACTIVE_REFRESH_MS = 5_000

/** 只有桌面主动操作默认恢复输入焦点；移动端如果已在输入，则由发送流程单独保留焦点。 */
export function shouldFocusComposerOnOpen(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(min-width: 1024px)').matches
}

/** 发送目标：缺省是当前选中的会话；排队消息与名册上的「新会话」会指定别的目标。 */
export interface EmployeeSendTarget {
  agentId: string
  conversationId: string
  /** 这一条是从排队条里发出来的：文字取自排队键，发送失败时放回输入框而不是继续自动重试。 */
  fromQueue?: boolean
}

/**
 * 当前会话的消息流：快照、事件轮询、发送 / 回答 / 停止，以及会话的新建、重命名、删除与排队消息。
 * 只依赖 useEmployeeWorkspace 提供的列表与选择，不反向依赖。
 */
export function useEmployeeStream({ workspace, drafts, draftsRef, updateDrafts }: {
  workspace: EmployeeWorkspace
  drafts: Record<string, string>
  draftsRef: RefObject<Record<string, string>>
  updateDrafts: (update: (current: Record<string, string>) => Record<string, string>) => Record<string, string>
}) {
  const {
    agentsRef, conversationsRef, updateConversations, selectionRef, updateSelection, selectedConversation, selectedAgent, selectedConversationId,
    setMobileChatOpen, setFocusOnOpen, workspaceLoading, workspaceError, setRefreshError, setAgents, positionsRef, commitPositions, ensurePositions,
    readVersionsRef, conversationVersionsRef, saveConversation, updateConversationStatus, updateConversationReply, applyConversationRefresh,
  } = workspace

  const [messages, setMessagesState] = useState<DigitalEmployeeMessage[]>([])
  const messagesRef = useRef(messages)
  messagesRef.current = messages
  // 消息树的每次改动都同步推进 ref：事件处理与排队判定在同一个 tick 里读到的是最新消息，不是上一次渲染的。
  const applyMessages = useCallback((update: (current: DigitalEmployeeMessage[]) => DigitalEmployeeMessage[]) => {
    const next = update(messagesRef.current)
    messagesRef.current = next
    setMessagesState(next)
  }, [])
  const [asks, setAsks] = useState<DigitalEmployeeAsk[]>([])
  const [askHistory, setAskHistory] = useState<DigitalEmployeeAsk[]>([])
  const askHistoryRef = useRef(askHistory)
  askHistoryRef.current = askHistory
  const [notice, setNotice] = useState<string | null>(null)
  /** 冷会话接续上下文的说明：挂在它所属的那条助手回复下，本轮结束后也留着（刷新后不再显示）。 */
  const [continuations, setContinuations] = useState<Record<string, string>>({})
  const continuationsRef = useRef(continuations)
  continuationsRef.current = continuations
  const [messagesLoading, setMessagesLoading] = useState(false)
  const [messagesError, setMessagesError] = useState<string | null>(null)
  const [messagesReload, setMessagesReload] = useState(0)
  const snapshotReasonRef = useRef<SnapshotReason>('retry')
  const [readyConversationId, setReadyConversationId] = useState<string | null>(null)
  const readyConversationIdRef = useRef(readyConversationId)
  readyConversationIdRef.current = readyConversationId
  const [displayedConversationId, setDisplayedConversationId] = useState<string | null>(null)
  const displayedConversationIdRef = useRef(displayedConversationId)
  displayedConversationIdRef.current = displayedConversationId
  const messagesCompleteRef = useRef(false)
  const snapshotInFlightRef = useRef<object | null>(null)
  const [pollingError, setPollingError] = useState<string | null>(null)
  const [snapshotRefreshError, setSnapshotRefreshError] = useState<string | null>(null)
  const [pollingReload, setPollingReload] = useState(0)
  const [runtimeError, setRuntimeError] = useState<string | null>(null)
  const [unreadMessageId, setUnreadMessageId] = useState<string | undefined>()
  const openedConversationRef = useRef<string | null>(null)
  const requestSnapshot = useCallback((reason: SnapshotReason) => {
    snapshotReasonRef.current = reason
    setMessagesReload(value => value + 1)
  }, [])

  const [creating, setCreating] = useState(false)
  const creatingRef = useRef(false)
  const [sending, setSending] = useState(false)
  const sendingRef = useRef(false)
  const [cancelling, setCancelling] = useState(false)
  const cancellingRef = useRef(false)
  const [operationError, setOperationError] = useState<string | null>(null)
  const [sendError, setSendError] = useState<string | null>(null)
  const [answeringAskId, setAnsweringAskId] = useState<string | null>(null)
  const answeringAskRef = useRef<string | null>(null)
  const [askError, setAskError] = useState<{ askId: string; message: string } | null>(null)
  /** 重命名、删除进行中的会话：对话框据此显示进行中并禁止关闭。 */
  const [managingId, setManagingId] = useState<string | null>(null)

  const eventCursorRef = useRef<EmployeeEventId>(0)
  const messageRequestsRef = useRef<Record<string, DigitalEmployeeMessageRequest | undefined>>({})
  const [notices, setNotices] = useState<EmployeeConversationNotice[]>([])
  const notifiedNoticeKeysRef = useRef(new Set<string>())
  const runningElsewhere = hasOtherActiveEmployeeConversation(
    workspace.conversations,
    workspace.selection.conversationId || null,
  )

  const selectedConversationStatus = selectedConversation?.status ?? null
  const currentDraftKey = employeeDraftKey(selectionRef.current.agentId, selectionRef.current.conversationId)
  const draft = drafts[currentDraftKey] ?? ''
  const queuedText = selectedConversationId ? employeeQueueText(drafts, selectedConversationId) : ''
  const storedReadId = selectedConversationId ? positionsRef.current[selectedConversationId] ?? '' : ''
  const viewReadId = normalizeEmployeeReadPosition(messages, storedReadId, messagesCompleteRef.current)
  const conversationPositions = selectedConversationId && viewReadId !== storedReadId
    ? { ...workspace.positions, [selectedConversationId]: viewReadId }
    : workspace.positions

  /**
   * 其它会话只低频读取列表，不读取事件流。递归 timeout 和 in-flight 标记保证串行；
   * 回到前台立即刷新，后台标签页不积累请求。当前会话仍由下方独立事件轮询负责。
   */
  useEffect(() => {
    if (workspaceLoading || workspaceError) return
    let disposed = false
    let timer: number | undefined
    let requestController: AbortController | null = null

    function nextDelay() {
      return runningElsewhere ? OTHER_ACTIVE_REFRESH_MS : BACKGROUND_REFRESH_MS
    }

    function schedule(waitMs: number) {
      if (!disposed) timer = window.setTimeout(() => { void run() }, waitMs)
    }
    async function run(): Promise<void> {
      if (disposed || requestController) return
      if (document.visibilityState === 'hidden') { schedule(BACKGROUND_REFRESH_MS); return }
      const controller = new AbortController()
      requestController = controller
      const baseline = new Map(conversationVersionsRef.current)
      const beforeRefresh = [...conversationsRef.current]
      const selectedIdAtStart = selectionRef.current.conversationId
      const selectedBefore = beforeRefresh.find(item => item.id === selectedIdAtStart)
      let failed = false
      try {
        // 两个请求也依次执行，任一失败都不会留下另一个仍在飞的请求或半批状态。
        const agentResult = await listDigitalEmployeeAgents(controller.signal)
        if (disposed) return
        const conversationResult = await listDigitalEmployeeConversations(undefined, controller.signal)
        if (disposed) return
        // 在线状态与列表在同一串行批次提交；失败时两者都保留上一批可用数据。
        setAgents(agentResult.agents)
        const next = applyConversationRefresh(conversationResult.conversations, baseline)
        const outcome = employeeConversationNotices(beforeRefresh, next, selectionRef.current.conversationId || null, notifiedNoticeKeysRef.current)
        for (const key of outcome.keys) notifiedNoticeKeysRef.current.add(key)
        if (outcome.notices.length) setNotices(current => [...current, ...outcome.notices])
        const currentSelection = selectionRef.current
        if (currentSelection.conversationId && !next.some(item => item.id === currentSelection.conversationId)) {
          const fallback = next.find(item => item.agentId === currentSelection.agentId)
          setFocusOnOpen(false)
          updateSelection({ agentId: currentSelection.agentId, conversationId: fallback?.id ?? '' })
        }
        const selectedAfter = next.find(item => item.id === selectedIdAtStart)
        const selectionStable = selectionRef.current.conversationId === selectedIdAtStart
        const eventStreamCoversChange = selectedBefore && isConversationActive(selectedBefore.status) && readyConversationIdRef.current === selectedIdAtStart
        if (
          selectionStable && employeeConversationNeedsSnapshot(selectedBefore, selectedAfter)
          && messagesCompleteRef.current && displayedConversationIdRef.current === selectedIdAtStart
          && !snapshotInFlightRef.current && !sendingRef.current && !creatingRef.current && !answeringAskRef.current
          && !eventStreamCoversChange
        ) requestSnapshot('silent')
        ensurePositions(next)
        setRefreshError(null)
      } catch (reason: unknown) {
        failed = true
        if (!disposed && !controller.signal.aborted) {
          setRefreshError(digitalEmployeeErrorMessage(reason, '助手与会话列表暂时未刷新，将在稍后自动重试'))
        }
      } finally {
        if (requestController === controller) requestController = null
        if (!disposed) schedule(failed ? BACKGROUND_RETRY_MS : nextDelay())
      }
    }
    function onVisibilityChange() {
      if (document.visibilityState !== 'visible' || requestController) return
      if (timer !== undefined) window.clearTimeout(timer)
      void run()
    }

    // 切离一个运行中的会话时立即取一次列表；有其它活动会话时后续每 5 秒刷新。
    timer = window.setTimeout(() => { void run() }, runningElsewhere ? 0 : BACKGROUND_REFRESH_MS)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      disposed = true
      if (timer !== undefined) window.clearTimeout(timer)
      requestController?.abort()
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [applyConversationRefresh, ensurePositions, requestSnapshot, runningElsewhere, workspace.selection.conversationId, setAgents, setFocusOnOpen, setRefreshError, updateSelection, workspaceError, workspaceLoading])

  /**
   * 显式换会话才清空内容；同会话前台恢复、停止和重试都在原消息树上后台更新。
   * ready=null 会暂停旧轮询。旧快照整份重取，新鲜快照才一起提交消息、ASK、状态与游标。
   */
  useEffect(() => {
    const id = selectedConversationId
    const opening = openedConversationRef.current !== id
    openedConversationRef.current = id
    const reason = opening ? 'open' : snapshotReasonRef.current
    const readId = id ? positionsRef.current[id] ?? '' : ''
    const readVersion = id ? readVersionsRef.current.get(id) ?? 0 : 0
    const blocking = id ? employeeSnapshotIsBlocking(messagesCompleteRef.current, displayedConversationId, id) : false
    const positionOnLoad = opening || reason === 'foreground' || (reason === 'retry' && blocking)

    setReadyConversationId(null)
    setPollingError(null)
    setSnapshotRefreshError(null)
    setAskError(null)
    setNotice(null)
    setMessagesError(null)
    if (opening) {
      eventCursorRef.current = 0
      setContinuations({})
      setRuntimeError(null)
      messagesRef.current = []
      setMessagesState([])
      setAsks([])
      setAskHistory([])
      setUnreadMessageId(undefined)
      setSendError(null)
      setDisplayedConversationId(id)
      setMessagesLoading(Boolean(id))
    } else {
      // 初次失败后的重试仍是阻断加载；已有完整内容（包括空历史）则保持原消息树。
      setMessagesLoading(blocking)
      // 前台恢复以当前有效读位置定位；若加载期间继续阅读，响应不得再移动锚点。
      if (reason === 'foreground' && id && messagesCompleteRef.current) {
        const nextUnreadId = firstUnread(messagesRef.current, readId)
        if (nextUnreadId) setUnreadMessageId(nextUnreadId)
      }
    }
    if (!id) {
      snapshotInFlightRef.current = null
      messagesCompleteRef.current = false
      messagesRef.current = []
      setMessagesState([])
      setAsks([])
      setAskHistory([])
      setDisplayedConversationId(null)
      setMessagesLoading(false)
      return
    }

    const snapshotId = id
    const snapshotToken = {}
    snapshotInFlightRef.current = snapshotToken
    const controller = new AbortController()
    let cancelled = false
    async function load(): Promise<void> {
      try {
        await loadFreshEmployeeSnapshot({
          load: () => loadDigitalEmployeeConversationSnapshot(snapshotId, controller.signal),
          version: () => conversationVersionsRef.current.get(snapshotId) ?? 0,
          knownLastReplyId: () => conversationsRef.current.find(item => item.id === snapshotId)?.lastReplyId,
          cancelled: () => cancelled,
          commit: accepted => {
            // 检查与提交同步执行，消息、ASK、状态和游标属于同一份新鲜快照。
            messagesRef.current = accepted.messages
            messagesCompleteRef.current = true
            setMessagesState(accepted.messages)
            setAsks(accepted.asks)
            setAskHistory(accepted.askHistory)
            if (positionOnLoad && (readVersionsRef.current.get(snapshotId) ?? 0) === readVersion) {
              const nextUnreadId = firstUnread(accepted.messages, readId)
              // 前台恢复没有新消息时保留用户正在回看的锚点；显式打开/重试仍允许回到无未读态。
              if (nextUnreadId || reason !== 'foreground') setUnreadMessageId(nextUnreadId)
            }
            eventCursorRef.current = accepted.lastEventId
            updateConversationStatus(snapshotId, accepted.status)
            setDisplayedConversationId(snapshotId)
            setSnapshotRefreshError(null)
            setReadyConversationId(snapshotId)
          },
        })
      } catch (reason: unknown) {
        if (cancelled || controller.signal.aborted) return
        const message = digitalEmployeeErrorMessage(reason, '聊天记录加载失败，请稍后重试')
        if (blocking) setMessagesError(message)
        else {
          // 已有内容只显示非阻断错误；恢复 ready 后活动会话可继续走事件流，空闲会话可显式重试。
          setSnapshotRefreshError(message)
          setReadyConversationId(snapshotId)
        }
      }
    }
    void load().finally(() => {
      if (snapshotInFlightRef.current === snapshotToken) snapshotInFlightRef.current = null
      if (!cancelled) setMessagesLoading(false)
    })
    return () => {
      cancelled = true
      controller.abort()
      if (snapshotInFlightRef.current === snapshotToken) snapshotInFlightRef.current = null
    }
  }, [messagesReload, selectedConversationId, updateConversationStatus])

  /** 空闲会话回到前台时补一次快照；活动会话继续用原游标，避免两个请求竞争游标。 */
  useEffect(() => {
    function onVisibilityChange() {
      if (document.visibilityState !== 'visible' || !selectedConversationId || readyConversationId !== selectedConversationId) return
      if (selectedConversationStatus && isConversationActive(selectedConversationStatus)) return
      requestSnapshot('foreground')
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => document.removeEventListener('visibilitychange', onVisibilityChange)
  }, [readyConversationId, requestSnapshot, selectedConversationId, selectedConversationStatus])

  const consumeEvents = useCallback((id: string, events: DigitalEmployeeEvent[]) => {
    for (const event of events) {
      if (event.type === 'message') {
        if (selectionRef.current.conversationId === id) applyMessages(current => mergeEmployeeMessage(current, event.message))
        updateConversationReply(id, event.message)
      } else if (event.type === 'ask') {
        if (selectionRef.current.conversationId !== id) continue
        const ask = event.ask
        if (ask.status === 'answered') {
          setAsks(current => current.filter(item => item.id !== ask.id))
          setAskHistory(current => upsertEmployeeAsk(current, ask))
        } else setAsks(current => current.some(item => item.id === ask.id) ? current : [...current, ask])
      } else if (event.type === 'error') {
        if (selectionRef.current.conversationId === id) setRuntimeError(event.error)
      } else if (event.type === 'status') {
        if (selectionRef.current.conversationId === id) {
          if (isContinuationNotice(event.notice)) {
            // 接续说明属于正在生成的这条回复：挂在它下面，不占用只在本轮运行中显示的授权提示。
            const reply = [...messagesRef.current].reverse().find(message => message.role === 'assistant' && message.status === 'running')
            if (reply && continuationsRef.current[reply.id] !== event.notice) {
              setContinuations(current => ({ ...current, [reply.id]: event.notice ?? '' }))
            }
          } else setNotice(event.notice ?? null)
        }
        updateConversationStatus(id, event.status)
      }
    }
  }, [applyMessages, updateConversationReply, updateConversationStatus])

  /** 当前活动会话串行轮询；终态停止计时器，切走或快照重启会 abort 旧请求。 */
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
        consumeEvents(id, result.events)
        if (selectionRef.current.conversationId === id && result.status !== 'waiting_input') setAsks([])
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

  const markRead = useCallback((messageId: string) => {
    if (document.visibilityState !== 'visible') return
    const conversationId = selectionRef.current.conversationId
    if (!conversationId) return
    const candidate = messagesRef.current.find(message => message.id === messageId)
    if (!candidate || candidate.conversationId !== conversationId) return
    const currentId = positionsRef.current[conversationId] ?? ''
    const nextId = advanceEmployeeReadPosition(messagesRef.current, currentId, messageId, messagesCompleteRef.current)
    if (nextId === currentId) return
    readVersionsRef.current.set(conversationId, (readVersionsRef.current.get(conversationId) ?? 0) + 1)
    commitPositions({ ...positionsRef.current, [conversationId]: nextId }, true)
  }, [commitPositions])

  const selectAgent = useCallback((agentId: string) => {
    const current = selectionRef.current
    const conversationId = current.agentId === agentId
      ? current.conversationId
      : conversationsRef.current.find(item => item.agentId === agentId)?.id ?? ''
    updateSelection({ agentId, conversationId })
    setMobileChatOpen(true)
    setFocusOnOpen(shouldFocusComposerOnOpen())
    setOperationError(null)
  }, [setFocusOnOpen, setMobileChatOpen, updateSelection])

  const selectConversation = useCallback((conversationId: string) => {
    const conversation = conversationsRef.current.find(item => item.id === conversationId)
    if (!conversation) return
    if (selectionRef.current.conversationId === conversationId) {
      // 从窄屏列表重新进入同一会话：以最新已读位置定位，但不重请求或卸载已有历史。
      const readId = positionsRef.current[conversationId] ?? ''
      setUnreadMessageId(firstUnread(messagesRef.current, readId))
    } else setUnreadMessageId(undefined)
    updateSelection({ agentId: conversation.agentId, conversationId })
    setMobileChatOpen(true)
    setFocusOnOpen(shouldFocusComposerOnOpen())
    setOperationError(null)
  }, [setFocusOnOpen, setMobileChatOpen, updateSelection])

  const acceptCreatedConversation = useCallback((conversation: DigitalEmployeeConversation, options: { migrateFrom: EmployeeSelection | null; select: boolean; focusComposer: boolean }) => {
    saveConversation(conversation)
    ensurePositions([conversation])
    const origin = options.migrateFrom
    if (origin) updateDrafts(current => moveEmployeeDraft(current, employeeDraftKey(origin.agentId, origin.conversationId), employeeDraftKey(conversation.agentId, conversation.id)))
    if (options.select) {
      updateSelection({ agentId: conversation.agentId, conversationId: conversation.id })
      setMobileChatOpen(true)
      setFocusOnOpen(options.focusComposer)
    }
  }, [ensurePositions, saveConversation, setFocusOnOpen, setMobileChatOpen, updateDrafts, updateSelection])

  /** 在某个助手下新建会话并切过去；缺省是当前选中的助手。 */
  const createConversation = useCallback(async (agentId: string = selectionRef.current.agentId) => {
    const origin = selectionRef.current
    const focusComposer = shouldFocusComposerOnOpen()
    if (!agentId || creatingRef.current || sendingRef.current || employeeAgentBlock(agentsRef.current.find(item => item.id === agentId)) !== null) return
    creatingRef.current = true
    setCreating(true)
    setOperationError(null)
    try {
      const result = await createDigitalEmployeeConversation({ agentId })
      // 正停在这个助手的「新对话」上时，输入到一半的首条消息跟着迁到新会话里。
      const migrateFrom = !origin.conversationId && origin.agentId === result.conversation.agentId ? origin : null
      acceptCreatedConversation(result.conversation, { migrateFrom, select: true, focusComposer })
    } catch (reason: unknown) {
      setOperationError(digitalEmployeeErrorMessage(reason, '新建会话失败，请稍后重试'))
    } finally {
      creatingRef.current = false
      setCreating(false)
    }
  }, [acceptCreatedConversation])

  /** 没有会话时先创建并迁移草稿；每份失败草稿独立保留幂等键，切换或改写不影响重试。 */
  const sendMessage = useCallback(async (suggestion?: string, target?: EmployeeSendTarget) => {
    const origin = target ? { agentId: target.agentId, conversationId: target.conversationId } : selectionRef.current
    const restoreComposerFocus = !target && (shouldFocusComposerOnOpen() || document.activeElement?.id === 'employee-message')
    const sourceKey = target?.fromQueue && target.conversationId
      ? employeeQueueKey(target.conversationId)
      : employeeDraftKey(origin.agentId, origin.conversationId)
    const text = (suggestion ?? draftsRef.current[sourceKey] ?? '').trim()
    let conversation = conversationsRef.current.find(item => item.id === origin.conversationId) ?? null
    const agent = agentsRef.current.find(item => item.id === origin.agentId)
    if (!origin.agentId || !text || sendingRef.current || creatingRef.current || employeeAgentBlock(agent) !== null) return
    if (origin.conversationId && !conversation) {
      setSendError('当前会话不可用，请刷新列表后重试')
      return
    }
    if (conversation && isConversationActive(conversation.status)) return

    sendingRef.current = true
    setSending(true)
    setSendError(null)
    setRuntimeError(null)
    setOperationError(null)
    try {
      if (!conversation) {
        creatingRef.current = true
        setCreating(true)
        try {
          const result = await createDigitalEmployeeConversation({ agentId: origin.agentId })
          conversation = result.conversation
          acceptCreatedConversation(conversation, { migrateFrom: origin, select: sameSelection(selectionRef.current, origin), focusComposer: restoreComposerFocus })
        } catch (reason: unknown) {
          if (sameSelection(selectionRef.current, origin)) setOperationError(digitalEmployeeErrorMessage(reason, '新建会话失败，请稍后重试'))
          return
        } finally {
          creatingRef.current = false
          setCreating(false)
        }
      }
      if (!conversation) return
      const { id } = conversation
      const requestKey = JSON.stringify([id, text])
      const request = resolveDigitalEmployeeMessageRequest(messageRequestsRef.current[requestKey] ?? null, id, text)
      messageRequestsRef.current[requestKey] = request
      try {
        const result = await sendDigitalEmployeeMessage(id, { clientMessageId: request.clientMessageId, text: request.text })
        if (messageRequestsRef.current[requestKey] === request) delete messageRequestsRef.current[requestKey]
        if (selectionRef.current.conversationId === id) applyMessages(current => mergeEmployeeMessage(current, result.message))
        const targetKey = employeeDraftKey(conversation.agentId, id)
        updateDrafts(current => clearSentEmployeeDraft(current, [sourceKey, targetKey], text))
        const started = result.conversation ?? conversation
        saveConversation({ ...started, status: 'running' })
      } catch (reason: unknown) {
        if (selectionRef.current.conversationId === id) setSendError(digitalEmployeeErrorMessage(reason, '消息发送失败，请检查网络后重试'))
        if (target?.fromQueue) {
          // 排队的那一条没有发出去：放回输入框（输入框里已有别的内容时仍留在排队条里），不再自动重试。
          const composerKey = employeeDraftKey(origin.agentId, id)
          updateDrafts(current => {
            if (current[composerKey]?.trim()) return current
            return { ...clearEmployeeDrafts(current, [sourceKey]), [composerKey]: text }
          })
        }
      }
    } finally {
      sendingRef.current = false
      setSending(false)
    }
  }, [acceptCreatedConversation, applyMessages, saveConversation, updateDrafts])

  /**
   * 排队消息在本轮正常结束后自动发出。只在当前显示的会话里判断：看得到最后一条回复是不是完整的；
   * 失败或被停止的一轮不自动接着发，留给用户决定。发送期间不重入，发送失败时文字已回到输入框。
   */
  useEffect(() => {
    const id = selectedConversationId
    const agentId = selectedAgent?.id
    if (!id || !agentId || sending || creating || displayedConversationId !== id || !messagesCompleteRef.current) return
    if (!queuedText || !selectedConversation || isConversationActive(selectedConversation.status)) return
    const lastReply = [...messages].reverse().find(message => message.role === 'assistant')
    if (!lastReply || lastReply.status !== 'complete') return
    void sendMessage(queuedText, { agentId, conversationId: id, fromQueue: true })
  }, [creating, displayedConversationId, messages, queuedText, selectedAgent?.id, selectedConversation, selectedConversationId, sendMessage, sending])

  const queueMessage = useCallback(() => {
    const id = selectionRef.current.conversationId
    const text = (draftsRef.current[employeeDraftKey('', id)] ?? '').trim()
    if (!id || !text) return
    const composerKey = employeeDraftKey('', id)
    updateDrafts(current => ({ ...setEmployeeQueue(current, id, text), [composerKey]: '' }))
  }, [updateDrafts])

  /** 把当前会话整段复制成可粘贴的文本。没有可带的正文时不写剪贴板；结果交给页面提示。 */
  const copyConversation = useCallback(async (): Promise<'copied' | 'empty' | 'failed'> => {
    const current = selectionRef.current
    const conversation = conversationsRef.current.find(item => item.id === current.conversationId)
    const agent = agentsRef.current.find(item => item.id === current.agentId) ?? null
    const text = conversation ? buildConversationTranscript(conversation, agent, messagesRef.current, askHistoryRef.current) : ''
    if (!text) return 'empty'
    return (await copyText(text)) ? 'copied' : 'failed'
  }, [])

  /** 把排队的一条放回输入框继续编辑；输入框里已经有内容时不动，由调用方提示。 */
  const editQueued = useCallback((): boolean => {
    const id = selectionRef.current.conversationId
    if (!id) return false
    const composerKey = employeeDraftKey('', id)
    if (draftsRef.current[composerKey]?.trim()) return false
    const text = employeeQueueText(draftsRef.current, id)
    if (!text) return false
    updateDrafts(current => ({ ...clearEmployeeDrafts(current, [employeeQueueKey(id)]), [composerKey]: text }))
    return true
  }, [updateDrafts])

  const removeQueued = useCallback((conversationId: string = selectionRef.current.conversationId) => {
    updateDrafts(current => clearEmployeeDrafts(current, [employeeQueueKey(conversationId)]))
  }, [updateDrafts])

  const answerAsk = useCallback(async (ask: DigitalEmployeeAsk, answers: string[][]) => {
    const id = selectedConversationId
    if (!id || answeringAskRef.current) return
    answeringAskRef.current = ask.id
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
      if (selectionRef.current.conversationId === id) {
        setAskError({ askId: ask.id, message: digitalEmployeeErrorMessage(reason, '回答提交失败，请稍后重试') })
      }
    } finally {
      answeringAskRef.current = null
      setAnsweringAskId(null)
    }
  }, [selectedConversationId, updateConversationStatus])

  const cancelConversation = useCallback(async () => {
    const id = selectedConversationId
    if (!id || cancellingRef.current) return
    cancellingRef.current = true
    setCancelling(true)
    setOperationError(null)
    try {
      await cancelDigitalEmployeeConversation(id)
      updateConversationStatus(id, 'idle')
      if (selectionRef.current.conversationId === id) {
        setAsks([])
        setFocusOnOpen(false)
        requestSnapshot('preserve')
      }
    } catch (reason: unknown) {
      if (selectionRef.current.conversationId === id) setOperationError(digitalEmployeeErrorMessage(reason, '停止当前任务失败，请稍后重试'))
    } finally {
      cancellingRef.current = false
      setCancelling(false)
    }
  }, [requestSnapshot, selectedConversationId, setFocusOnOpen, updateConversationStatus])

  /** 重命名：成功后更新列表里的标题（不动更新时间与排序）；失败时返回给用户看的原因。 */
  const renameConversation = useCallback(async (id: string, title: string): Promise<string | null> => {
    setManagingId(id)
    try {
      const result = await renameDigitalEmployeeConversation(id, title)
      saveConversation(result.conversation)
      return null
    } catch (reason: unknown) {
      return digitalEmployeeErrorMessage(reason, '重命名失败，请稍后重试')
    } finally {
      setManagingId(null)
    }
  }, [saveConversation])

  /** 删除会话：正在跑的一轮由服务端先停止。删掉的是当前会话时，回到同一助手下最近的一段会话。 */
  const dismissNotice = useCallback((key: string) => {
    setNotices(current => current.filter(item => item.key !== key))
  }, [])

  const deleteConversation = useCallback(async (id: string): Promise<string | null> => {
    setManagingId(id)
    try {
      await deleteDigitalEmployeeConversation(id)
    } catch (reason: unknown) {
      return digitalEmployeeErrorMessage(reason, '删除失败，请稍后重试')
    } finally {
      setManagingId(null)
    }
    updateConversations(current => current.filter(item => item.id !== id))
    if (positionsRef.current[id] !== undefined) {
      commitPositions(Object.fromEntries(Object.entries(positionsRef.current).filter(([key]) => key !== id)), true)
    }
    updateDrafts(current => clearEmployeeDrafts(current, [employeeDraftKey('', id), employeeQueueKey(id)]))
    if (selectionRef.current.conversationId === id) {
      const agentId = selectionRef.current.agentId
      const fallback = conversationsRef.current.find(item => item.agentId === agentId)
      setFocusOnOpen(false)
      if (!fallback) setMobileChatOpen(false)
      updateSelection({ agentId, conversationId: fallback?.id ?? '' })
    }
    return null
  }, [commitPositions, setFocusOnOpen, setMobileChatOpen, updateConversations, updateDrafts, updateSelection])

  return {
    messages,
    asks,
    askHistory,
    notice,
    continuations,
    messagesLoading,
    messagesError,
    pollingError,
    snapshotRefreshError,
    runtimeError,
    unreadMessageId,
    displayedConversationId,
    selectedConversationStatus,
    currentDraftKey,
    draft,
    queuedText,
    conversationPositions,
    creating,
    sending,
    cancelling,
    operationError,
    sendError,
    answeringAskId,
    askError,
    managingId,
    requestSnapshot,
    markRead,
    selectAgent,
    selectConversation,
    createConversation,
    sendMessage,
    queueMessage,
    editQueued,
    removeQueued,
    copyConversation,
    notices,
    dismissNotice,
    answerAsk,
    cancelConversation,
    renameConversation,
    deleteConversation,
    retryPolling: () => {
      if (snapshotRefreshError) { requestSnapshot('retry'); return }
      setPollingError(null)
      setPollingReload(value => value + 1)
    },
  }
}

export type EmployeeStream = ReturnType<typeof useEmployeeStream>
