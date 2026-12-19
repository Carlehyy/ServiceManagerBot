import { useCallback, useEffect, useRef, useState } from 'react'
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { DigitalEmployeeSidebar } from './EmployeeContacts'
import { ConversationView } from './DigitalEmployeeView'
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
import {
  advanceEmployeeReadPosition,
  clearSentEmployeeDraft,
  employeeConversationNeedsSnapshot,
  employeeDraftKey,
  employeeMessagePreview,
  employeeReadPositionsKey,
  employeeSnapshotIsBlocking,
  ensureEmployeeReadPositions,
  loadFreshEmployeeSnapshot,
  mergeEmployeeConversation,
  moveEmployeeDraft,
  normalizeEmployeeReadPosition,
  reconcileEmployeeConversations,
} from './digitalEmployeeController'
import { isConversationActive, mergeEmployeeMessage, upsertEmployeeAsk, upsertEmployeeConversation } from './digitalEmployeeFlow'
import { firstUnread, initialPositions, type ReadPositions } from './employeeInbox'

interface Selection {
  agentId: string
  conversationId: string
}

type SnapshotReason = 'foreground' | 'preserve' | 'retry' | 'silent'

const EMPTY_SELECTION: Selection = { agentId: '', conversationId: '' }
const BACKGROUND_REFRESH_MS = 30_000
const BACKGROUND_RETRY_MS = 60_000

function sameSelection(left: Selection, right: Selection): boolean {
  return left.agentId === right.agentId && left.conversationId === right.conversationId
}

/** 只有桌面主动操作默认恢复输入焦点；移动端如果已在输入，则由发送流程单独保留焦点。 */
function shouldFocusComposerOnOpen(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(min-width: 1024px)').matches
}

/** 数字员工：通栏主从工作区。数据与权限以服务端为准，读位置按浏览器用户隔离。 */
export function DigitalEmployeePage({ username }: { username: string }) {
  const [agents, setAgents] = useState<DigitalEmployeeAgent[]>([])
  const [conversations, setConversationsState] = useState<DigitalEmployeeConversation[]>([])
  const conversationsRef = useRef(conversations)
  const updateConversations = useCallback((update: (current: DigitalEmployeeConversation[]) => DigitalEmployeeConversation[]) => {
    const next = update(conversationsRef.current)
    conversationsRef.current = next
    setConversationsState(next)
    return next
  }, [])

  const [selection, setSelectionState] = useState<Selection>(EMPTY_SELECTION)
  const selectionRef = useRef(selection)
  const updateSelection = useCallback((update: Selection | ((current: Selection) => Selection)) => {
    const next = typeof update === 'function' ? update(selectionRef.current) : update
    selectionRef.current = next
    setSelectionState(next)
  }, [])
  const [mobileChatOpen, setMobileChatOpen] = useState(false)
  const [focusOnOpen, setFocusOnOpen] = useState(false)

  const [workspaceLoading, setWorkspaceLoading] = useState(true)
  const [workspaceError, setWorkspaceError] = useState<string | null>(null)
  const [refreshError, setRefreshError] = useState<string | null>(null)
  const [workspaceReload, setWorkspaceReload] = useState(0)
  const selectionInitializedRef = useRef(false)

  const readStorageKey = employeeReadPositionsKey(username)
  const [positions, setPositionsState] = useState<ReadPositions>({})
  const positionsRef = useRef(positions)
  const positionsInitializedRef = useRef(false)
  const readVersionsRef = useRef(new Map<string, number>())
  const commitPositions = useCallback((next: ReadPositions, persist = false) => {
    positionsRef.current = next
    setPositionsState(next)
    if (!persist) return
    try { window.localStorage.setItem(readStorageKey, JSON.stringify(next)) } catch { /* 隐私模式或配额不足不影响本次阅读 */ }
  }, [readStorageKey])
  const ensurePositions = useCallback((items: DigitalEmployeeConversation[]) => {
    if (!positionsInitializedRef.current) return
    const next = ensureEmployeeReadPositions(positionsRef.current, items)
    if (next !== positionsRef.current) commitPositions(next)
  }, [commitPositions])

  const [messages, setMessages] = useState<DigitalEmployeeMessage[]>([])
  const messagesRef = useRef(messages)
  messagesRef.current = messages
  const [asks, setAsks] = useState<DigitalEmployeeAsk[]>([])
  const [askHistory, setAskHistory] = useState<DigitalEmployeeAsk[]>([])
  const [notice, setNotice] = useState<string | null>(null)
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

  const [drafts, setDraftsState] = useState<Record<string, string>>({})
  const draftsRef = useRef(drafts)
  const updateDrafts = useCallback((update: (current: Record<string, string>) => Record<string, string>) => {
    const next = update(draftsRef.current)
    draftsRef.current = next
    setDraftsState(next)
  }, [])
  const updateDraft = useCallback((key: string, value: string) => {
    updateDrafts(current => ({ ...current, [key]: value }))
  }, [updateDrafts])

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

  const eventCursorRef = useRef<EmployeeEventId>(0)
  const messageRequestsRef = useRef<Record<string, DigitalEmployeeMessageRequest | undefined>>({})
  const conversationVersionsRef = useRef(new Map<string, number>())
  const touchConversation = useCallback((id: string) => {
    conversationVersionsRef.current.set(id, (conversationVersionsRef.current.get(id) ?? 0) + 1)
  }, [])
  const saveConversation = useCallback((incoming: DigitalEmployeeConversation) => {
    touchConversation(incoming.id)
    updateConversations(current => {
      const existing = current.find(item => item.id === incoming.id)
      return upsertEmployeeConversation(current, existing ? mergeEmployeeConversation(existing, incoming) : incoming)
    })
  }, [touchConversation, updateConversations])
  const updateConversationStatus = useCallback((id: string, status: EmployeeConversationStatus) => {
    const current = conversationsRef.current.find(item => item.id === id)
    if (!current || current.status === status) return
    touchConversation(id)
    updateConversations(items => items.map(item => item.id === id ? { ...item, status } : item))
  }, [touchConversation, updateConversations])
  const updateConversationReply = useCallback((id: string, message: DigitalEmployeeMessage) => {
    const current = conversationsRef.current.find(item => item.id === id)
    if (!current) return
    const preview = employeeMessagePreview(message.text, current.preview)
    const lastReplyId = message.role === 'assistant' && message.status !== 'running' ? message.id : current.lastReplyId
    if (preview === current.preview && lastReplyId === current.lastReplyId) return
    touchConversation(id)
    updateConversations(items => items.map(item => item.id === id ? { ...item, preview, lastReplyId } : item))
  }, [touchConversation, updateConversations])
  const applyConversationRefresh = useCallback((incoming: DigitalEmployeeConversation[], baseline: ReadonlyMap<string, number>) => {
    const previous = conversationsRef.current
    const next = updateConversations(current => {
      const changed = new Set<string>()
      const ids = new Set([...current.map(item => item.id), ...incoming.map(item => item.id)])
      for (const id of ids) {
        if (conversationVersionsRef.current.get(id) !== baseline.get(id)) changed.add(id)
      }
      return reconcileEmployeeConversations(current, incoming, changed)
    })
    const previousById = new Map(previous.map(item => [item.id, item]))
    // 列表带回来的新活动也会推进版本：进行中的快照必须重取，且 ready=null 会阻止它竞争事件游标。
    for (const item of next) {
      const before = previousById.get(item.id)
      if (before && (before.updatedAt !== item.updatedAt || before.status !== item.status || before.lastReplyId !== item.lastReplyId || before.preview !== item.preview)) {
        touchConversation(item.id)
      }
    }
    return next
  }, [touchConversation, updateConversations])

  const selectedConversation = conversations.find(item => item.id === selection.conversationId) ?? null
  const selectedAgent = agents.find(item => item.id === selection.agentId) ?? null
  const selectedConversationId = selectedConversation?.id ?? null
  const selectedConversationStatus = selectedConversation?.status ?? null
  const currentDraftKey = employeeDraftKey(selection.agentId, selection.conversationId)
  const draft = drafts[currentDraftKey] ?? ''
  const storedReadId = selectedConversationId ? positions[selectedConversationId] ?? '' : ''
  const viewReadId = normalizeEmployeeReadPosition(messages, storedReadId, messagesCompleteRef.current)
  const conversationPositions = selectedConversationId && viewReadId !== storedReadId
    ? { ...positions, [selectedConversationId]: viewReadId }
    : positions

  useEffect(() => {
    const controller = new AbortController()
    let cancelled = false
    const baseline = new Map(conversationVersionsRef.current)
    setWorkspaceLoading(true)
    setFocusOnOpen(false)
    setWorkspaceError(null)
    setRefreshError(null)
    Promise.all([
      listDigitalEmployeeAgents(controller.signal),
      listDigitalEmployeeConversations(undefined, controller.signal),
    ]).then(([agentResult, conversationResult]) => {
      if (cancelled) return
      const nextAgents = agentResult.agents
      const nextConversations = applyConversationRefresh(conversationResult.conversations, baseline)
      setAgents(nextAgents)
      if (!positionsInitializedRef.current) {
        let stored: string | null = null
        try { stored = window.localStorage.getItem(readStorageKey) } catch { /* 无法读取时从当前历史位置开始 */ }
        commitPositions(initialPositions(nextConversations, stored))
        positionsInitializedRef.current = true
      } else ensurePositions(nextConversations)

      const hadSelection = selectionInitializedRef.current
      updateSelection(current => {
        const historyId = hadSelection ? '' : window.history.state?.digitalEmployeeConversation
        const preferredId = current.conversationId || (typeof historyId === 'string' ? historyId : '')
        const preferred = nextConversations.find(item => item.id === preferredId)
        if (preferred) return { agentId: preferred.agentId, conversationId: preferred.id }
        // 手动刷新不能把正在输入首条消息的“助手草稿”自动替换成已有会话。
        if (hadSelection && current.agentId && !current.conversationId && nextAgents.some(item => item.id === current.agentId)) return current
        const agentId = nextAgents.find(item => item.id === current.agentId)?.id
          ?? nextConversations[0]?.agentId ?? nextAgents.find(item => !item.offline)?.id ?? nextAgents[0]?.id ?? ''
        return { agentId, conversationId: nextConversations.find(item => item.agentId === agentId)?.id ?? '' }
      })
      selectionInitializedRef.current = true
    }).catch((reason: unknown) => {
      if (cancelled || controller.signal.aborted) return
      setWorkspaceError(digitalEmployeeErrorMessage(reason, '数字员工工作区加载失败，请稍后重试'))
    }).finally(() => { if (!cancelled) setWorkspaceLoading(false) })
    return () => { cancelled = true; controller.abort() }
  }, [applyConversationRefresh, commitPositions, ensurePositions, readStorageKey, updateSelection, workspaceReload])

  /**
   * 其它会话只低频读取列表，不读取事件流。递归 timeout 和 in-flight 标记保证串行；
   * 回到前台立即刷新，后台标签页不积累请求。当前会话仍由下方独立事件轮询负责。
   */
  useEffect(() => {
    if (workspaceLoading || workspaceError) return
    let disposed = false
    let timer: number | undefined
    let requestController: AbortController | null = null

    function schedule(waitMs: number) {
      if (!disposed) timer = window.setTimeout(() => { void run() }, waitMs)
    }
    async function run(): Promise<void> {
      if (disposed || requestController) return
      if (document.visibilityState === 'hidden') { schedule(BACKGROUND_REFRESH_MS); return }
      const controller = new AbortController()
      requestController = controller
      const baseline = new Map(conversationVersionsRef.current)
      const selectedIdAtStart = selectionRef.current.conversationId
      const selectedBefore = conversationsRef.current.find(item => item.id === selectedIdAtStart)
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
        if (!disposed) schedule(failed ? BACKGROUND_RETRY_MS : BACKGROUND_REFRESH_MS)
      }
    }
    function onVisibilityChange() {
      if (document.visibilityState !== 'visible' || requestController) return
      if (timer !== undefined) window.clearTimeout(timer)
      void run()
    }

    timer = window.setTimeout(() => { void run() }, BACKGROUND_REFRESH_MS)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      disposed = true
      if (timer !== undefined) window.clearTimeout(timer)
      requestController?.abort()
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [applyConversationRefresh, ensurePositions, requestSnapshot, updateSelection, workspaceError, workspaceLoading])

  useEffect(() => {
    if (!selectedConversationId) return
    window.history.replaceState({ ...window.history.state, digitalEmployeeConversation: selectedConversationId }, '')
  }, [selectedConversationId])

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
      setRuntimeError(null)
      messagesCompleteRef.current = false
      messagesRef.current = []
      setMessages([])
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
      setMessages([])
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
            setMessages(accepted.messages)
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
        if (selectionRef.current.conversationId === id) setMessages(current => mergeEmployeeMessage(current, event.message))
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
        if (selectionRef.current.conversationId === id) setNotice(event.notice ?? null)
        updateConversationStatus(id, event.status)
      }
    }
  }, [updateConversationReply, updateConversationStatus])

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

  const selectAgent = (agentId: string) => {
    const current = selectionRef.current
    const conversationId = current.agentId === agentId
      ? current.conversationId
      : conversationsRef.current.find(item => item.agentId === agentId)?.id ?? ''
    updateSelection({ agentId, conversationId })
    setMobileChatOpen(true)
    setFocusOnOpen(shouldFocusComposerOnOpen())
    setOperationError(null)
  }

  const selectConversation = (conversationId: string) => {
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
  }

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

  const acceptCreatedConversation = useCallback((origin: Selection, conversation: DigitalEmployeeConversation, focusComposer: boolean) => {
    saveConversation(conversation)
    ensurePositions([conversation])
    const sourceKey = employeeDraftKey(origin.agentId, origin.conversationId)
    const targetKey = employeeDraftKey(conversation.agentId, conversation.id)
    if (!origin.conversationId) updateDrafts(current => moveEmployeeDraft(current, sourceKey, targetKey))
    if (sameSelection(selectionRef.current, origin)) {
      updateSelection({ agentId: conversation.agentId, conversationId: conversation.id })
      setMobileChatOpen(true)
      setFocusOnOpen(focusComposer)
    }
  }, [ensurePositions, saveConversation, updateDrafts, updateSelection])

  const createConversation = async () => {
    const origin = selectionRef.current
    const agentId = origin.agentId
    const focusComposer = shouldFocusComposerOnOpen()
    if (!agentId || creatingRef.current || sendingRef.current || agents.find(item => item.id === agentId)?.offline) return
    creatingRef.current = true
    setCreating(true)
    setOperationError(null)
    try {
      const result = await createDigitalEmployeeConversation({ agentId })
      acceptCreatedConversation(origin, result.conversation, focusComposer)
    } catch (reason: unknown) {
      if (sameSelection(selectionRef.current, origin)) setOperationError(digitalEmployeeErrorMessage(reason, '新建会话失败，请稍后重试'))
    } finally {
      creatingRef.current = false
      setCreating(false)
    }
  }

  /** 没有会话时先创建并迁移草稿；每份失败草稿独立保留幂等键，切换或改写不影响重试。 */
  const sendMessage = async (suggestion?: string) => {
    const origin = selectionRef.current
    const restoreComposerFocus = shouldFocusComposerOnOpen() || document.activeElement?.id === 'employee-message'
    const sourceKey = employeeDraftKey(origin.agentId, origin.conversationId)
    const text = (suggestion ?? draftsRef.current[sourceKey] ?? '').trim()
    let conversation = conversationsRef.current.find(item => item.id === origin.conversationId) ?? null
    const agent = agents.find(item => item.id === origin.agentId)
    if (!origin.agentId || !text || sendingRef.current || creatingRef.current || agent?.offline) return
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
          acceptCreatedConversation(origin, conversation, restoreComposerFocus)
        } catch (reason: unknown) {
          if (sameSelection(selectionRef.current, origin)) setOperationError(digitalEmployeeErrorMessage(reason, '新建会话失败，请稍后重试'))
          return
        } finally {
          creatingRef.current = false
          setCreating(false)
        }
      }
      if (!conversation) return
      const id = conversation.id
      const requestKey = JSON.stringify([id, text])
      const request = resolveDigitalEmployeeMessageRequest(messageRequestsRef.current[requestKey] ?? null, id, text)
      messageRequestsRef.current[requestKey] = request
      try {
        const result = await sendDigitalEmployeeMessage(id, { clientMessageId: request.clientMessageId, text: request.text })
        if (messageRequestsRef.current[requestKey] === request) delete messageRequestsRef.current[requestKey]
        if (selectionRef.current.conversationId === id) setMessages(current => mergeEmployeeMessage(current, result.message))
        const targetKey = employeeDraftKey(conversation.agentId, id)
        updateDrafts(current => clearSentEmployeeDraft(current, [sourceKey, targetKey], text))
        const started = result.conversation ?? conversation
        saveConversation({ ...started, status: 'running' })
      } catch (reason: unknown) {
        if (selectionRef.current.conversationId === id) setSendError(digitalEmployeeErrorMessage(reason, '消息发送失败，请检查网络后重试'))
      }
    } finally {
      sendingRef.current = false
      setSending(false)
    }
  }

  const answerAsk = async (ask: DigitalEmployeeAsk, answers: string[][]) => {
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
  }

  const cancelConversation = async () => {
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
  }

  return <div className="flex h-full min-h-0 min-w-0 flex-col bg-background">
    <h1 className="sr-only">数字员工</h1>
    {operationError && <Alert variant="destructive" className="shrink-0"><AlertTitle>操作失败</AlertTitle><AlertDescription>{operationError}</AlertDescription></Alert>}
    <div className="flex min-h-0 min-w-0 flex-1">
      <div className={`${mobileChatOpen ? 'hidden' : 'flex'} h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-card lg:flex lg:w-[clamp(248px,25%,340px)] lg:shrink-0 lg:border-r lg:border-border`}>
        <DigitalEmployeeSidebar
          agents={agents}
          conversations={conversations}
          selectedAgentId={selection.agentId}
          selectedConversationId={selection.conversationId}
          loading={workspaceLoading}
          error={workspaceError}
          refreshError={refreshError}
          positions={positions}
          onRetry={() => setWorkspaceReload(value => value + 1)}
          onSelectAgent={selectAgent}
          onSelectConversation={selectConversation}
        />
      </div>
      <div className={`${mobileChatOpen ? 'flex' : 'hidden'} h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background lg:flex`}>
        <ConversationView
          key={selectedConversationId ?? `agent:${selection.agentId}`}
          conversation={selectedConversation}
          agent={selectedAgent}
          history={conversations.filter(item => item.agentId === selection.agentId)}
          positions={conversationPositions}
          messages={messages}
          asks={asks}
          askHistory={askHistory}
          notice={notice}
          loading={(messagesLoading || displayedConversationId !== selectedConversationId) && !messagesError}
          error={messagesError}
          pollingError={snapshotRefreshError ?? (selectedConversationStatus && isConversationActive(selectedConversationStatus) ? pollingError : null)}
          runtimeError={runtimeError}
          sendError={sendError}
          draft={draft}
          sending={sending}
          cancelling={cancelling}
          creating={creating}
          answeringAskId={answeringAskId}
          askError={askError}
          unreadMessageId={unreadMessageId}
          focusOnOpen={focusOnOpen}
          mobileChatOpen={mobileChatOpen}
          onBack={() => { setMobileChatOpen(false); setFocusOnOpen(false) }}
          onCreate={() => { void createConversation() }}
          onSelectConversation={selectConversation}
          onRead={markRead}
          onRetry={() => requestSnapshot('retry')}
          onRetryPolling={() => {
            if (snapshotRefreshError) { requestSnapshot('retry'); return }
            setPollingError(null)
            setPollingReload(value => value + 1)
          }}
          onDraftChange={(value: string) => updateDraft(currentDraftKey, value)}
          onSend={() => { void sendMessage() }}
          onCancel={() => { void cancelConversation() }}
          onAnswerAsk={(ask: DigitalEmployeeAsk, answers: string[][]) => { void answerAsk(ask, answers) }}
          onSuggestion={(text: string) => { void sendMessage(text) }}
        />
      </div>
    </div>
  </div>
}
