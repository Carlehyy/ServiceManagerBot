import { useCallback, useEffect, useRef, useState } from 'react'
import { createOpeningRequest } from '@/lib/opening-request'
import { replyContentChunk } from '@/lib/route-chunks'
import { toast } from 'sonner'
import { island } from '@/lib/island'
import { PAGE_ANCHOR_EVENT } from '@/lib/router'
import { acknowledgeReply, digitalEmployeeErrorMessage, listDigitalEmployeeAgents, listDigitalEmployeeConversations, loadDigitalEmployeeConversationSnapshot, type DigitalEmployeeConversationSnapshot, type DigitalEmployeeAgent, type DigitalEmployeeConversation, type DigitalEmployeeMessage, type EmployeeConversationStatus } from './digitalEmployeeApi'
import {
  employeeConversationFromSearch,
  resolveEmployeeEntry,
  employeeConversationNeedsSnapshot,
  employeeMessagePreview,
  employeeReadPositionsKey,
  ensureEmployeeReadPositions,
  mergeEmployeeConversation,
  reconcileEmployeeConversations,
  withEmployeeConversationParam,
} from './digitalEmployeeController'
import { upsertEmployeeConversation } from './digitalEmployeeFlow'
import { employeeAgentBlock, enabledEmployeeAgents, islandRoster } from './employeeRoster'
import { initialPositions, type ReadPositions } from './employeeInbox'

export interface EmployeeSelection {
  agentId: string
  conversationId: string
}

export const EMPTY_EMPLOYEE_SELECTION: EmployeeSelection = { agentId: '', conversationId: '' }

export function sameSelection(left: EmployeeSelection, right: EmployeeSelection): boolean {
  return left.agentId === right.agentId && left.conversationId === right.conversationId
}

/**
 * 名册与选择：可用助手、会话列表、当前选中的会话、已读位置，以及低频列表刷新之外的全部列表维护。
 * 消息流与发送在 useEmployeeStream 里，它只依赖这里，不反向依赖。
 * 数据与权限以服务端为准；读位置按浏览器用户隔离。
 */
export function useEmployeeWorkspace(username: string) {
  const [agents, setAgentsState] = useState<DigitalEmployeeAgent[]>([])
  const agentsRef = useRef(agents)
  agentsRef.current = agents
  const visibleRoster = useRef<ReturnType<typeof islandRoster> | null>(null)

  const [conversations, setConversationsState] = useState<DigitalEmployeeConversation[]>([])
  const conversationsRef = useRef(conversations)
  const updateConversations = useCallback((update: (current: DigitalEmployeeConversation[]) => DigitalEmployeeConversation[]) => {
    // Also guard late message snapshots arriving after an assistant was disabled.
    const items = update(conversationsRef.current)
    const next = visibleRoster.current ? items.filter(visibleRoster.current.includesConversation) : items
    conversationsRef.current = next
    setConversationsState(next)
    return next
  }, [])

  const [selection, setSelectionState] = useState<EmployeeSelection>(EMPTY_EMPLOYEE_SELECTION)
  const selectionRef = useRef(selection)
  const conversationVersionsRef = useRef(new Map<string, number>())
  const [openingSnapshot] = useState(() => createOpeningRequest<DigitalEmployeeConversationSnapshot>())
  useEffect(() => openingSnapshot.cancel, [openingSnapshot])
  const snapshotKey = useCallback((id: string) =>
    JSON.stringify([username, id, conversationVersionsRef.current.get(id) ?? 0]), [username])
  const updateSelection = useCallback((update: EmployeeSelection | ((current: EmployeeSelection) => EmployeeSelection)) => {
    const next = typeof update === 'function' ? update(selectionRef.current) : update
    const id = next.conversationId
    if (id !== selectionRef.current.conversationId) {
      // 只使用名册已确认的会话，地址栏或本地历史的原始值不能直接触发下载。
      const target = id && conversationsRef.current.find(item => item.id === id && item.agentId === next.agentId)
      if (target) {
        openingSnapshot.start(snapshotKey(id), signal => loadDigitalEmployeeConversationSnapshot(id, signal))
        if (target.lastReplyId) replyContentChunk.prefetch()
      } else openingSnapshot.cancel()
    }
    selectionRef.current = next
    setSelectionState(next)
  }, [openingSnapshot, snapshotKey])
  const [mobileChatOpen, setMobileChatOpen] = useState(false)
  const [focusOnOpen, setFocusOnOpen] = useState(false)

  const setAgents = useCallback((all: DigitalEmployeeAgent[]) => {
    const roster = island ? islandRoster(all) : null
    visibleRoster.current = roster
    const next = roster?.agents ?? all
    agentsRef.current = next
    setAgentsState(next)
    const { agentId, conversationId } = selectionRef.current
    if (agentId && (roster || !conversationId) && !next.some(agent => agent.id === agentId && employeeAgentBlock(agent) !== 'disabled')) {
      updateSelection(EMPTY_EMPLOYEE_SELECTION)
      setMobileChatOpen(false)
      setFocusOnOpen(false)
    }
    return next
  }, [updateSelection])

  const [workspaceLoading, setWorkspaceLoading] = useState(true)
  const [workspaceError, setWorkspaceError] = useState<string | null>(null)
  const [refreshError, setRefreshError] = useState<string | null>(null)
  const [workspaceReload, setWorkspaceReload] = useState(0)
  const selectionInitializedRef = useRef(false)
  // 地址栏里的会话只在挂载时读一次：之后的地址栏由本页维护，还没选出会话时会先去掉参数，等列表回来再读就晚了。
  const [initialAgent] = useState(() => typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('agent'))
  const selectionKey = `digital-employee:selection:${encodeURIComponent(username)}`
  const [explicitLink] = useState(() => typeof window !== 'undefined' && !!employeeConversationFromSearch(window.location.search))
  const [initialConversationId] = useState(() => {
    if (typeof window === 'undefined') return ''
    let remembered = ''
    try { remembered = window.sessionStorage.getItem(selectionKey) ?? '' } catch { /* 隐私模式下只读地址栏 */ }
    return employeeConversationFromSearch(window.location.search, remembered)
  })
  const [selectionReady, setSelectionReady] = useState(false)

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
  // Keep the newest visible receipt pending across network failures. A delayed list response
  // cannot roll the local marker back while a newer receipt is in flight.
  const pendingReads = useRef(new Map<string, string>())
  const writingReads = useRef(new Set<string>())
  const flushRead = useCallback(async (id: string) => {
    if (writingReads.current.has(id)) return
    writingReads.current.add(id)
    try {
      while (pendingReads.current.has(id)) {
        const messageId = pendingReads.current.get(id)!
        const result = await acknowledgeReply(id, messageId)
        if (pendingReads.current.get(id) !== messageId) continue
        pendingReads.current.delete(id)
        if (result.readReplyId !== messageId && positionsRef.current[id] === messageId) {
          commitPositions({ ...positionsRef.current, [id]: result.readReplyId }, true)
        }
      }
    } catch { /* retry with the next successful workspace refresh */ }
    finally { writingReads.current.delete(id) }
  }, [commitPositions])
  const reportRead = useCallback((id: string, messageId: string) => {
    readVersionsRef.current.set(id, (readVersionsRef.current.get(id) ?? 0) + 1)
    commitPositions({ ...positionsRef.current, [id]: messageId }, true)
    pendingReads.current.set(id, messageId)
    void flushRead(id)
  }, [commitPositions, flushRead])
  const ensurePositions = useCallback((items: DigitalEmployeeConversation[]) => {
    if (!positionsInitializedRef.current) return
    const current = positionsRef.current
    let next = ensureEmployeeReadPositions(current, items)
    for (const item of items) {
      const { id, readReplyId } = item
      if (pendingReads.current.has(id)) { void flushRead(id); continue }
      if (!readReplyId || current[id] === readReplyId) continue
      if (current[id] && current[id] === item.lastReplyId) continue
      if (next === current) next = { ...current }
      next[id] = readReplyId
      readVersionsRef.current.set(id, (readVersionsRef.current.get(id) ?? 0) + 1)
    }
    if (next !== current) commitPositions(next, true)
  }, [commitPositions, flushRead])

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
    const lastFailed = message.role === 'assistant' ? message.status === 'failed' : current.lastFailed
    if (preview === current.preview && lastReplyId === current.lastReplyId && lastFailed === current.lastFailed) return
    touchConversation(id)
    updateConversations(items => items.map(item => item.id === id ? {
      ...item, preview, lastReplyId, lastFailed,
      ...(message.role === 'assistant' && message.status === 'complete'
        ? { replyAt: message.createdAt + (message.elapsedMs ?? 0) / 1000, replyPreview: preview } : {}),
    } : item))
  }, [touchConversation, updateConversations])
  const [snapshotRevision, setSnapshotRevision] = useState(0)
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
    // 后台刷新和手动重载共用此入口，避免任一路径先取消轮询却漏掉末尾消息。
    const selectedId = selectionRef.current.conversationId
    if (selectedId && employeeConversationNeedsSnapshot(previousById.get(selectedId), next.find(item => item.id === selectedId))) {
      setSnapshotRevision(value => value + 1)
    }
    // 列表带回来的新活动也会推进版本：进行中的快照必须重取，且 ready=null 会阻止它竞争事件游标。
    for (const item of next) {
      const before = previousById.get(item.id)
      if (before && (before.updatedAt !== item.updatedAt || before.status !== item.status || before.lastReplyId !== item.lastReplyId || before.preview !== item.preview)) {
        touchConversation(item.id)
      }
    }
    return next
  }, [touchConversation, updateConversations])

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
      const nextAgents = setAgents(agentResult.agents)
      const enabledAgents = enabledEmployeeAgents(nextAgents)
      const nextConversations = applyConversationRefresh(conversationResult.conversations, baseline)
      if (!positionsInitializedRef.current) {
        let stored: string | null = null
        try { stored = window.localStorage.getItem(readStorageKey) } catch { /* 无法读取时从当前历史位置开始 */ }
        commitPositions(initialPositions(nextConversations, stored), true)
        positionsInitializedRef.current = true
      } else ensurePositions(nextConversations)

      const hadSelection = selectionInitializedRef.current
      let fromAddressBar = false
      // 首次进入按地址栏里的会话恢复（刷新、从别的页面返回）；地址栏没有指定时落在最近的一段会话上。
      updateSelection(current => {
        if (!hadSelection && initialAgent && !initialConversationId) {
          if (!enabledAgents.some(item => item.id === initialAgent)) return EMPTY_EMPLOYEE_SELECTION
          fromAddressBar = true
          return { agentId: initialAgent, conversationId: nextConversations.find(item => !item.archived && item.agentId === initialAgent)?.id ?? '' }
        }
        const preferredId = current.conversationId || (hadSelection ? '' : initialConversationId)
        const entry = resolveEmployeeEntry(preferredId, !hadSelection && explicitLink, nextConversations)
        if (entry.kind === 'unavailable') {
          toast.error('当前账号无法打开这段会话，请核对登录账号和会话链接')
          return EMPTY_EMPLOYEE_SELECTION
        }
        if (entry.kind === 'found') {
          const preferred = entry.conversation
          // 地址栏点名的会话：首次进入时窄屏直接打开这段对话，不停在名册上。之后的手动刷新不算，
          // 否则在名册上点「刷新」会把人带回已经退出的对话。
          fromAddressBar = !hadSelection && preferred.id === initialConversationId
          return { agentId: preferred.agentId, conversationId: preferred.id }
        }
        // 手动刷新不能把正在输入首条消息的“助手草稿”自动替换成已有会话。
        if (hadSelection && current.agentId && !current.conversationId && enabledAgents.some(item => item.id === current.agentId)) return current
        const agentId = enabledAgents.find(item => item.id === current.agentId)?.id
          ?? nextConversations.find(c => enabledAgents.some(a => a.id === c.agentId && employeeAgentBlock(a) === null))?.agentId
          ?? enabledAgents.find(item => employeeAgentBlock(item) === null)?.id ?? enabledAgents[0]?.id ?? ''
        return { agentId, conversationId: nextConversations.find(item => !item.archived && item.agentId === agentId)?.id ?? '' }
      })
      selectionInitializedRef.current = true
      setSelectionReady(true)
      if (fromAddressBar) setMobileChatOpen(true)
    }).catch((reason: unknown) => {
      if (cancelled || controller.signal.aborted) return
      setWorkspaceError(digitalEmployeeErrorMessage(reason, '数字员工工作区加载失败，请稍后重试'))
    }).finally(() => { if (!cancelled) setWorkspaceLoading(false) })
    return () => { cancelled = true; controller.abort() }
  }, [applyConversationRefresh, commitPositions, ensurePositions, readStorageKey, setAgents, updateSelection, workspaceReload])

  const selectedConversation = conversations.find(item => item.id === selection.conversationId) ?? null
  const selectedAgent = agents.find(item => item.id === selection.agentId && (selectedConversation || employeeAgentBlock(item) !== 'disabled')) ?? null
  const selectedConversationId = selectedConversation?.id ?? null

  // 当前会话写进地址栏（只替换当前这条历史记录）：刷新或从别的页面返回时回到同一段会话。
  // 首次加载完成前不动地址栏：那时还没有选中会话，提前同步会把带进来的 ?c= 抹掉。
  useEffect(() => {
    if (!selectionReady) return
    try {
      if (selectedConversationId) window.sessionStorage.setItem(selectionKey, selectedConversationId)
      else window.sessionStorage.removeItem(selectionKey)
    } catch { /* 禁用存储不影响深链 */ }
    const url = new URL(window.location.href)
    if (selectedConversationId || !selection.agentId) url.searchParams.delete('agent')
    else url.searchParams.set('agent', selection.agentId)
    const next = withEmployeeConversationParam(url, selectedConversationId ?? '')
    if (`${window.location.pathname}${window.location.search}${window.location.hash}` !== next) {
      window.history.replaceState(window.history.state, '', next)
    }
  }, [selectedConversationId, selectionReady, selection.agentId, selectionKey])

  // 已在本次时再次点侧栏入口（或从全局搜索回到本页）等于回到名册首页：壳层已去掉地址里的会话参数，这里清掉当前选择。
  useEffect(() => {
    const onAnchor = () => {
      updateSelection(EMPTY_EMPLOYEE_SELECTION)
      setMobileChatOpen(false)
      setFocusOnOpen(false)
    }
    window.addEventListener(PAGE_ANCHOR_EVENT, onAnchor)
    return () => window.removeEventListener(PAGE_ANCHOR_EVENT, onAnchor)
  }, [updateSelection])

  const reloadWorkspace = useCallback(() => setWorkspaceReload(value => value + 1), [])

  return {
    username,
    agents,
    agentsRef,
    setAgents,
    conversations,
    conversationsRef,
    updateConversations,
    selection,
    selectionRef,
    updateSelection,
    selectedConversation,
    selectedAgent,
    selectedConversationId,
    mobileChatOpen: mobileChatOpen && (!island || !!selectedAgent),
    setMobileChatOpen,
    focusOnOpen,
    setFocusOnOpen,
    workspaceLoading,
    workspaceError,
    refreshError,
    setRefreshError,
    reloadWorkspace,
    readStorageKey,
    positions,
    positionsRef,
    commitPositions,
    ensurePositions,
    readVersionsRef,
    reportRead,
    conversationVersionsRef,
    touchConversation,
    saveConversation,
    updateConversationStatus,
    updateConversationReply,
    applyConversationRefresh,
    snapshotRevision,
    openingSnapshot,
    snapshotKey,
  }
}

export type EmployeeWorkspace = ReturnType<typeof useEmployeeWorkspace>
