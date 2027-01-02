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
  listDigitalEmployeeMessages, MESSAGE_PAGE_SIZE,
  loadDigitalEmployeeConversationSnapshot,
  renameDigitalEmployeeConversation,
  resolveDigitalEmployeeMessageRequest, newClientMessageId,
  sendDigitalEmployeeMessage, takeQueuedMessage, type QueueItem, type QueueMode,
  type DigitalEmployeeAsk,
  type DigitalEmployeeConversation,
  type DigitalEmployeeEvent,
  type DigitalEmployeeMessage,
  type DigitalEmployeeMessageRequest,
  type EmployeeEventId,
} from './digitalEmployeeApi'
import { island, islandConnected, watchIsland } from '@/lib/island'
import { copyText } from '@/lib/clipboard'
import {
  advanceEmployeeReadPosition,
  clearEmployeeDrafts,
  clearSentEmployeeDraft,
  employeeDraftKey,
  employeeQueueKey,
  employeeQueueText,
  employeeSnapshotIsBlocking,
  ensureEmployeeReadPositions,
  loadFreshEmployeeSnapshot,
  moveEmployeeDraft,
  normalizeEmployeeReadPosition,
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
    openingSnapshot, snapshotKey, agentsRef, conversationsRef, updateConversations, selectionRef, updateSelection, selectedConversation, selectedAgent, selectedConversationId,
    setMobileChatOpen, setFocusOnOpen, workspaceLoading, workspaceError, setRefreshError, setAgents, positionsRef, commitPositions, ensurePositions,
    readVersionsRef, reportRead, conversationVersionsRef, saveConversation, updateConversationStatus, updateConversationReply, applyConversationRefresh,
  } = workspace

  const [hasOlder, setHasOlder] = useState(false)
  const [messages, setMessagesState] = useState<DigitalEmployeeMessage[]>([])
  const messagesRef = useRef(messages)
  messagesRef.current = messages
  // 消息树的每次改动都同步推进 ref：事件处理与排队判定在同一个 tick 里读到的是最新消息，不是上一次渲染的。
  const applyMessages = useCallback((update: (current: DigitalEmployeeMessage[]) => DigitalEmployeeMessage[]) => {
    const merged = update(messagesRef.current)
    const next = merged.length > MESSAGE_PAGE_SIZE ? merged.slice(-MESSAGE_PAGE_SIZE) : merged
    if (next !== merged) {
      setHasOlder(true)
      const ids = new Set(next.map(message => message.id))
      setAskHistory(history => history.filter(ask => ask.messageId && ids.has(ask.messageId)))
    }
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
  const [displayedConversationId, setDisplayedConversationId] = useState<string | null>(null)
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
  const [sendingKey, setSendingKey] = useState<string | null>(null)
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

  const refreshWorkspace = useRef<(() => void) | null>(null)
  const wakePoll = useRef<((stream: boolean) => void) | null>(null)
  const eventCursorRef = useRef<EmployeeEventId>(0)
  const refreshIfBehind = useCallback((id: string, eventId: number) => {
    if (!snapshotInFlightRef.current && selectionRef.current.conversationId === id && eventId > Number(eventCursorRef.current))
      requestSnapshot('silent')
  }, [requestSnapshot, selectionRef])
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
  const [pending, setPending] = useState<{ id: string; items: QueueItem[] }>()
  const queued = pending?.id === selectedConversationId ? pending?.items ?? [] : []
  // 旧版未发出的单条消息只供手动取回，避免刷新后重复执行。
  const legacy = selectedConversationId ? employeeQueueText(drafts, selectedConversationId) : ''
  const queue = legacy ? [...queued, { clientMessageId: '', text: legacy }] : queued
  const storedReadId = selectedConversationId ? positionsRef.current[selectedConversationId] ?? '' : ''
  const viewReadId = normalizeEmployeeReadPosition(messages, storedReadId, messagesCompleteRef.current)
  const conversationPositions = selectedConversationId && viewReadId !== storedReadId
    ? { ...workspace.positions, [selectedConversationId]: viewReadId }
    : workspace.positions

  /**
   * 其它会话收到变更时刷新列表，不读取事件流。定时刷新与推送共用一个在途批次；
   * 回到前台立即刷新，后台标签页不积累请求。当前会话仍由下方独立事件轮询负责。
   */
  useEffect(() => {
    if (workspaceLoading || workspaceError) return
    let disposed = false
    let timer: number | undefined
    let requestController: AbortController | null = null

    let dirty = false
    function nextDelay() {
      // The session stream may resume before the roster refreshes. Never
      // leave a reconnected user's composer disabled for the full 30 seconds.
      const current = agentsRef.current.find(agent => agent.id === selectionRef.current.agentId)
      if (employeeAgentBlock(current) === 'host_offline') return 2500
      if (agentsRef.current.some(agent => agent.daemonUpdate)) return 2500
      if (island && !islandConnected()) return 2000
      return runningElsewhere ? OTHER_ACTIVE_REFRESH_MS : BACKGROUND_REFRESH_MS
    }

    function schedule(waitMs: number) {
      clearTimeout(timer)
      if (!disposed) timer = window.setTimeout(() => { void run() }, waitMs)
    }
    function refresh() {
      if (requestController) dirty = true
      else schedule(0)
    }
    async function run(): Promise<void> {
      if (disposed || requestController) return
      if (document.visibilityState === 'hidden') { schedule(BACKGROUND_REFRESH_MS); return }
      dirty = false
      const controller = new AbortController()
      requestController = controller
      const baseline = new Map(conversationVersionsRef.current)
      const beforeRefresh = [...conversationsRef.current]
      let failed = false
      try {
        // 两项并行读取，仍整批提交，避免在跨网同步路径上多等一次往返。
        const [agentResult, conversationResult] = await Promise.all([
          listDigitalEmployeeAgents(controller.signal),
          listDigitalEmployeeConversations(undefined, controller.signal),
        ])
        if (disposed) return
        // 任一失败时保留上一批可用数据。
        setAgents(agentResult.agents)
        const next = applyConversationRefresh(conversationResult.conversations, baseline)
        const outcome = employeeConversationNotices(beforeRefresh, next, selectionRef.current.conversationId || null, notifiedNoticeKeysRef.current)
        for (const key of outcome.keys) notifiedNoticeKeysRef.current.add(key)
        if (outcome.notices.length) setNotices(current => [...current, ...outcome.notices])
        const currentSelection = selectionRef.current
        if (currentSelection.conversationId && !next.some(item => item.id === currentSelection.conversationId)) {
          const fallback = next.find(item => !item.archived && item.agentId === currentSelection.agentId)
          setFocusOnOpen(false)
          updateSelection({ agentId: currentSelection.agentId, conversationId: fallback?.id ?? '' })
        }
        ensurePositions(next)
        setRefreshError(null)
      } catch (reason: unknown) {
        failed = true
        if (!disposed && !controller.signal.aborted) {
          controller.abort()
          setRefreshError(digitalEmployeeErrorMessage(reason, '助手与会话列表暂时未刷新，将在稍后自动重试'))
        }
      } finally {
        if (requestController === controller) requestController = null
        if (!disposed) schedule(dirty ? 0 : failed ? (island ? 3000 : BACKGROUND_RETRY_MS) : nextDelay())
      }
    }
    function onVisibilityChange() {
      if (document.visibilityState !== 'visible' || requestController) return
      if (timer !== undefined) window.clearTimeout(timer)
      void run()
    }

    // 切离一个运行中的会话时立即取一次列表；有其它活动会话时后续每 5 秒刷新。
    schedule(runningElsewhere || island ? 0 : nextDelay())
    refreshWorkspace.current = refresh
    const onOffline = () => setRefreshError('网络已断开，恢复连接后将自动刷新')
    window.addEventListener('offline', onOffline)
    window.addEventListener('online', refresh)
    // The always-on-top island stays visible while the user edits assistants in the browser.
    if (island) window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      disposed = true
      if (timer !== undefined) window.clearTimeout(timer)
      refreshWorkspace.current = null
      window.removeEventListener('offline', onOffline)
      window.removeEventListener('online', refresh)
      if (island) window.removeEventListener('focus', refresh)
      requestController?.abort()
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [applyConversationRefresh, ensurePositions, runningElsewhere, workspace.selection.agentId, workspace.selection.conversationId, selectedAgent?.online, setAgents, setFocusOnOpen, setRefreshError, updateSelection, workspaceError, workspaceLoading])

  useEffect(() => {
    if (workspaceLoading || workspaceError) return
    return watchIsland(hint => {
      if (hint !== 'stream') refreshWorkspace.current?.()
      if (hint !== 'offline') wakePoll.current?.(hint === 'stream')
    })
  }, [workspaceLoading, workspaceError])

  /**
   * 显式换会话才清空内容；同会话前台恢复、停止和重试都在原消息树上后台更新。
   * ready=null 会暂停旧轮询。旧快照整份重取，新鲜快照才一起提交消息、ASK、状态与游标。
   */
  useEffect(() => {
    const id = selectedConversationId
    const opening = openedConversationRef.current !== id
    openedConversationRef.current = id
    const reason = opening ? 'open' : snapshotReasonRef.current
    snapshotReasonRef.current = 'silent'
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
      messagesCompleteRef.current = false
      eventCursorRef.current = 0
      setContinuations({})
      setRuntimeError(null)
      setHasOlder(false)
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
      setHasOlder(false)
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
          load: () => openingSnapshot.take(snapshotKey(snapshotId), controller.signal)
            ?? loadDigitalEmployeeConversationSnapshot(snapshotId, controller.signal),
          version: () => conversationVersionsRef.current.get(snapshotId) ?? 0,
          knownLastReplyId: () => conversationsRef.current.find(item => item.id === snapshotId)?.lastReplyId,
          cancelled: () => cancelled,
          commit: accepted => {
            // 检查与提交同步执行，消息、ASK、状态和游标属于同一份新鲜快照。
            if (snapshotInFlightRef.current === snapshotToken) snapshotInFlightRef.current = null
            setHasOlder(!!accepted.hasOlder)
            messagesRef.current = accepted.messages
            messagesCompleteRef.current = true
            setPending({ id: snapshotId, items: accepted.queue ?? [] })
            setMessagesState(accepted.messages)
            setNotice(accepted.notice ?? null)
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
        if (snapshotInFlightRef.current === snapshotToken) snapshotInFlightRef.current = null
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
  }, [messagesReload, selectedConversationId, updateConversationStatus, workspace.snapshotRevision, openingSnapshot, snapshotKey])

  // A change notification may have been consumed just before the snapshot request failed.
  useEffect(() => {
    if (!island || (!snapshotRefreshError && !messagesError) || !selectedConversationId) return
    const timer = window.setTimeout(() => requestSnapshot('retry'), 3000)
    return () => window.clearTimeout(timer)
  }, [messagesError, snapshotRefreshError, selectedConversationId, requestSnapshot])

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
        if (ask.status && ask.status !== 'pending') {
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

  /** 当前会话串行消费同一个游标。空闲时只响应变更，收到提示即读取增量，不等待名册和历史快照。 */
  useEffect(() => {
    const id = selectedConversationId
    const status = selectedConversationStatus
    if (!id || snapshotInFlightRef.current || readyConversationId !== id || !status || (!island && !isConversationActive(status))) return
    const controller = new AbortController()
    let cancelled = false
    let failed = false
    let shouldPoll = isConversationActive(status)
    let timer: number | undefined
    let inFlight = false
    let dirty = false
    const poll = async () => {
      if (cancelled) return
      if (inFlight) { dirty = true; return }
      clearTimeout(timer)
      inFlight = true
      dirty = false
      try {
        const result = await drainDigitalEmployeeEvents(id, eventCursorRef.current, controller.signal)
        if (cancelled || selectionRef.current.conversationId !== id || snapshotInFlightRef.current) return
        failed = false
        shouldPoll = isConversationActive(result.status)
        eventCursorRef.current = result.lastEventId
        setPending({ id, items: result.queue ?? [] })
        consumeEvents(id, result.events)
        if (selectionRef.current.conversationId === id && result.status !== 'waiting_input') setAsks([])
        updateConversationStatus(id, result.status)
        if (!shouldPoll) refreshWorkspace.current?.()
        setPollingError(null)
      } catch (reason: unknown) {
        failed = true
        if (!cancelled && !controller.signal.aborted) setPollingError(digitalEmployeeErrorMessage(reason, '实时更新暂时不可用，正在自动重试'))
      } finally {
        inFlight = false
        // 无推送的前台网页在生成时缩短读取间隔，等待用户输入和后台页沿用原频率。
        const streaming = status === 'running' && !islandConnected() && document.visibilityState === 'visible'
        if (!cancelled && (shouldPoll || dirty || failed)) timer = window.setTimeout(poll, failed ? 2500 : dirty ? 0 : streaming ? 350 : 1200)
      }
    }
    wakePoll.current = stream => {
      if (document.visibilityState !== 'hidden' && (!stream || shouldPoll)) void poll()
    }
    if (shouldPoll) void poll()
    return () => {
      wakePoll.current = null
      cancelled = true
      controller.abort()
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [consumeEvents, pollingReload, readyConversationId, selectedConversationId, selectedConversationStatus, updateConversationStatus])

  const markRead = useCallback((messageId: string) => {
    if (document.visibilityState !== 'visible' || document.body.classList.contains('island-folded')) return
    const conversationId = selectionRef.current.conversationId
    if (!conversationId) return
    const candidate = messagesRef.current.find(message => message.id === messageId)
    if (!candidate || candidate.conversationId !== conversationId) return
    const currentId = positionsRef.current[conversationId] ?? ''
    const nextId = advanceEmployeeReadPosition(messagesRef.current, currentId, messageId, messagesCompleteRef.current)
    if (nextId === currentId) return
    reportRead(conversationId, nextId)
  }, [reportRead])

  const selectAgent = useCallback((agentId: string) => {
    const current = selectionRef.current
    const conversationId = current.agentId === agentId && (current.conversationId || draftsRef.current[employeeDraftKey(agentId, '')])
      ? current.conversationId
      : conversationsRef.current.find(item => !item.archived && item.agentId === agentId)?.id ?? ''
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
  const createConversation = useCallback(async (agentId: string = selectionRef.current.agentId, cwd?: string, onError?: (reason: string) => void) => {
    const origin = selectionRef.current
    const focusComposer = shouldFocusComposerOnOpen()
    if (!agentId || creatingRef.current || sendingRef.current || employeeAgentBlock(agentsRef.current.find(item => item.id === agentId)) !== null) return
    creatingRef.current = true
    setCreating(true)
    setOperationError(null)
    try {
      const result = await createDigitalEmployeeConversation({ agentId, cwd })
      // 正停在这个助手的「新对话」上时，输入到一半的首条消息跟着迁到新会话里。
      const migrateFrom = !origin.conversationId && origin.agentId === result.conversation.agentId ? origin : null
      acceptCreatedConversation(result.conversation, { migrateFrom, select: true, focusComposer })
      return result.conversation
    } catch (reason: unknown) {
      const report = onError ?? setOperationError
      report(digitalEmployeeErrorMessage(reason, '新建会话失败，请稍后重试'))
    } finally {
      creatingRef.current = false
      setCreating(false)
    }
  }, [acceptCreatedConversation])

  const runningReply = (id: string) => messagesRef.current.find(message =>
    message.conversationId === id && message.role === 'assistant' && message.status === 'running')?.id

  /** 没有会话时先创建并迁移草稿；每份失败草稿独立保留幂等键。 */
  const sendMessage = useCallback(async (suggestion?: string, mode: QueueMode = 'tail', resume?: QueueItem, turn?: string) => {
    const origin = selectionRef.current
    const restoreComposerFocus = shouldFocusComposerOnOpen() || document.activeElement?.id === 'employee-message'
    const sourceKey = employeeDraftKey(origin.agentId, origin.conversationId)
    const text = (resume?.text ?? suggestion ?? draftsRef.current[sourceKey] ?? '').trim()
    let conversation = conversationsRef.current.find(item => item.id === origin.conversationId) ?? null
    const agent = agentsRef.current.find(item => item.id === origin.agentId)
    if (!origin.agentId || !text || sendingRef.current || creatingRef.current || employeeAgentBlock(agent) !== null) return
    if (origin.conversationId && !conversation) {
      setSendError('当前会话不可用，请刷新列表后重试')
      return
    }

    sendingRef.current = true
    setSendingKey(sourceKey)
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
          setSendingKey(employeeDraftKey(conversation.agentId, conversation.id))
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
      // Reuse the same id if the server committed the write but its HTTP response was lost.
      // Only a manual retry can submit it, even after reloading the window.
      const storageKey = 'digital-employee:pending:' + JSON.stringify([workspace.username, id])
      if (!resume && !messageRequestsRef.current[requestKey]) {
        try {
          const previous = JSON.parse(sessionStorage.getItem(storageKey) ?? 'null')
          if (previous?.conversationId === id && previous.text === text && /^[a-f0-9]{32}$/.test(previous.clientMessageId)) {
            messageRequestsRef.current[requestKey] = previous
          }
        } catch { /* in-memory retry still works */ }
      }
      const request = resume ? { ...resume, conversationId: id } : resolveDigitalEmployeeMessageRequest(messageRequestsRef.current[requestKey] ?? null, id, text)
      messageRequestsRef.current[requestKey] = request
      if (!resume) {
        try { sessionStorage.setItem(storageKey, JSON.stringify(request)) } catch { /* session storage unavailable */ }
      }
      const version = conversationVersionsRef.current.get(id)
      try {
        const result = await sendDigitalEmployeeMessage(id, {
          clientMessageId: request.clientMessageId, text: request.text, mode, turn, resume: resume?.clientMessageId,
          replyId: mode === 'now' ? runningReply(id) ?? '' : undefined,
        })
        if (!resume) {
          try { sessionStorage.removeItem(storageKey) } catch { /* session storage unavailable */ }
        }
        if (messageRequestsRef.current[requestKey] === request) delete messageRequestsRef.current[requestKey]
        const stale = conversationVersionsRef.current.get(id) !== version || !conversationsRef.current.some(c => c.id === id)
        if (!stale && selectionRef.current.conversationId === id) {
          setPending({ id, items: result.queue ?? [] })
          const message = result.message
          if (message) applyMessages(current => mergeEmployeeMessage(current, message))
        }
        const targetKey = employeeDraftKey(conversation.agentId, id)
        if (!resume) updateDrafts(current => clearSentEmployeeDraft(current, [sourceKey, targetKey], text))
        if (!stale && result.conversation) saveConversation(result.conversation)
        if (stale) refreshWorkspace.current?.()
      } catch (reason: unknown) {
        if (selectionRef.current.conversationId === id) {
          // A generic retry could start a new turn after the target expired.
          if (turn) setOperationError(digitalEmployeeErrorMessage(reason, '结果待确认，请核对原会话。草稿已保留。'))
          else setSendError(digitalEmployeeErrorMessage(reason, '消息发送失败，请检查网络后重试'))
        }
      }
    } finally {
      sendingRef.current = false
      setSendingKey(null)
    }
  }, [acceptCreatedConversation, applyMessages, saveConversation, updateDrafts])

  const queueMessage = (mode: QueueMode = 'tail', turn?: string) => { void sendMessage(undefined, mode, undefined, turn) }
  const resumeQueue = () => { if (queued[0]) void sendMessage(undefined, 'tail', queued[0]) }

  /** 把当前会话整段复制成可粘贴的文本。没有可带的正文时不写剪贴板；结果交给页面提示。 */
  const copyConversation = useCallback(async (): Promise<'copied' | 'empty' | 'failed'> => {
    const current = selectionRef.current
    const conversation = conversationsRef.current.find(item => item.id === current.conversationId)
    const agent = agentsRef.current.find(item => item.id === current.agentId) ?? null
    if (!conversation) return 'empty'
    let full
    try {
      if (hasOlder) full = await listDigitalEmployeeMessages(conversation.id)
    } catch { return 'failed' }
    if (selectionRef.current.conversationId !== conversation.id) return 'failed'
    const text = buildConversationTranscript(conversation, agent, full?.messages ?? messagesRef.current, full?.askHistory ?? askHistoryRef.current)
    if (!text) return 'empty'
    return (await copyText(text)) ? 'copied' : 'failed'
  }, [hasOlder])

  const removeQueued = async (item: QueueItem, edit = false) => {
    const id = selectionRef.current.conversationId
    if (!id || sendingRef.current) return
    const key = employeeDraftKey('', id)
    if (edit && draftsRef.current[key]?.trim()) {
      setSendError('请先发送或清空输入框，再编辑排队消息')
      return
    }
    sendingRef.current = true
    try {
      if (item.clientMessageId) {
        const result = item.turn
          ? await sendDigitalEmployeeMessage(id, { clientMessageId: newClientMessageId(), text: item.text, turn: item.turn, item: item.clientMessageId, mode: 'remove' })
          : await takeQueuedMessage(id, item.clientMessageId)
        if (selectionRef.current.conversationId === id) setPending({ id, items: result.queue ?? [] })
      } else updateDrafts(current => clearEmployeeDrafts(current, [employeeQueueKey(id)]))
      if (edit) updateDrafts(current => ({ ...current, [key]: [current[key], item.text].filter(Boolean).join('\n') }))
      setSendError(null)
    } catch (reason) {
      if (selectionRef.current.conversationId === id) {
        setSendError(digitalEmployeeErrorMessage(reason, '操作失败，请重试'))
        requestSnapshot('preserve')
      }
    } finally {
      sendingRef.current = false
    }
  }

  const answerAsk = useCallback(async (ask: DigitalEmployeeAsk, answers: string[][], action?: 'decline' | 'cancel') => {
    const id = selectedConversationId
    if (!id || answeringAskRef.current) return
    answeringAskRef.current = ask.id
    setAnsweringAskId(ask.id)
    setAskError(null)
    try {
      await answerDigitalEmployeeAsk(id, ask.id, answers, action)
      if (selectionRef.current.conversationId === id) {
        setAsks(current => current.filter(item => item.id !== ask.id))
        // Delivery can advance before HTTP returns. Never overwrite a newer event.
        if (!ask.codexAsync) setAskHistory(current => upsertEmployeeAsk(current, { ...ask, status: 'answered', answers }))
      }
      if (!ask.codexAsync) updateConversationStatus(id, 'running')
    } catch (reason: unknown) {
      if (selectionRef.current.conversationId === id) {
        setAskError({ askId: ask.id, message: digitalEmployeeErrorMessage(reason, '回答提交失败，请稍后重试') })
      }
    } finally {
      answeringAskRef.current = null
      setAnsweringAskId(null)
    }
  }, [selectedConversationId, updateConversationStatus])

  const cancelConversation = useCallback(async (turn?: string) => {
    const id = selectedConversationId
    if (!id || cancellingRef.current) return
    const replyId = runningReply(id)
    if (!replyId && !turn) { requestSnapshot('silent'); setOperationError('正在同步最新回复，请稍后重试'); return }
    cancellingRef.current = true
    setCancelling(true)
    setOperationError(null)
    try {
      const result = await cancelDigitalEmployeeConversation(id, replyId, turn)
      if (!result?.stopping && runningReply(id) === replyId) updateConversationStatus(id, 'idle')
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
      const fallback = conversationsRef.current.find(item => !item.archived && item.agentId === agentId)
      setFocusOnOpen(false)
      if (!fallback) setMobileChatOpen(false)
      updateSelection({ agentId, conversationId: fallback?.id ?? '' })
    }
    return null
  }, [commitPositions, setFocusOnOpen, setMobileChatOpen, updateConversations, updateDrafts, updateSelection])

  return {
    hasOlder,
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
    queue,
    conversationPositions,
    creating,
    sending: sendingKey !== null && sendingKey === currentDraftKey,
    cancelling,
    operationError,
    sendError,
    answeringAskId,
    askError,
    managingId,
    requestSnapshot,
    refreshIfBehind,
    markRead,
    selectAgent,
    selectConversation,
    createConversation,
    sendMessage,
    queueMessage,
    resumeQueue,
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
