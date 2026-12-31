import { isConversationActive } from './digitalEmployeeFlow'
import { splitAttachments, splitQuote } from './employeeAttachments'
import type { DigitalEmployeeConversation, DigitalEmployeeMessage } from './digitalEmployeeApi'
import type { ReadPositions } from './employeeInbox'

/** 交付物随会话状态和最终回复刷新。换会话时屏蔽上一段消息，避免清空、填入快照各刷新一次。 */
export function employeeDeliveryRevision(conversation: DigitalEmployeeConversation | null, last: DigitalEmployeeMessage | undefined) {
  if (!conversation) return ''
  const reply = last?.conversationId === conversation.id && last.role === 'assistant' && last.status !== 'running'
    ? last.id : conversation.lastReplyId
  return [reply, conversation.status].join(':')
}

/** 浏览器里只按用户名保存会话读位置；消息正文始终只在内存里。 */
export function employeeReadPositionsKey(username: string): string {
  return `digital-employee:read-positions:${encodeURIComponent(username)}`
}

/**
 * 草稿与排队消息存在 sessionStorage（按标签页隔离，关闭标签页即清空），同样按用户名区分。
 * 这里只存用户自己敲的字；读不出来或格式不对时按没有草稿处理。
 */
export function employeeDraftsKey(username: string): string {
  return `digital-employee:drafts:${encodeURIComponent(username)}`
}

/** 存下来的草稿只认「值为字符串的对象」：损坏、被改成别的形状的记录整体丢弃，不回显原始内容。 */
export function parseEmployeeDrafts(raw: string | null): Record<string, string> {
  if (!raw) return {}
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch { return {} }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
  return Object.fromEntries(Object.entries(parsed as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
}

/** 空白草稿不保存；一件都不剩时返回 null，调用方据此删掉存储项。 */
export function serializeEmployeeDrafts(drafts: Record<string, string>): string | null {
  const kept = Object.entries(drafts).filter(([, value]) => value.trim())
  return kept.length ? JSON.stringify(Object.fromEntries(kept)) : null
}

/** 没有会话时，草稿属于助手；创建或复用会话后再迁到会话名下。 */
export function employeeDraftKey(agentId: string, conversationId: string): string {
  return conversationId ? `conversation:${conversationId}` : `agent:${agentId}`
}

/** 排队消息与输入框草稿存在同一份里，只是键不同：刷新后还在，关闭标签页即清空。 */
export function employeeQueueKey(conversationId: string): string {
  return `queued:${conversationId}`
}

export function employeeQueueText(drafts: Record<string, string>, conversationId: string): string {
  return drafts[employeeQueueKey(conversationId)] ?? ''
}

/** 排队只留一条：后放的覆盖先放的。 */
export function setEmployeeQueue(drafts: Record<string, string>, conversationId: string, text: string): Record<string, string> {
  const key = employeeQueueKey(conversationId)
  if (!text.trim()) return clearEmployeeDrafts(drafts, [key])
  return { ...drafts, [key]: text }
}

export function clearEmployeeDrafts(drafts: Record<string, string>, keys: readonly string[]): Record<string, string> {
  if (!keys.some(key => drafts[key] !== undefined)) return drafts
  const next = { ...drafts }
  for (const key of keys) delete next[key]
  return next
}

/** 地址栏里用来恢复当前会话的查询参数名。 */
export const EMPLOYEE_CONVERSATION_PARAM = 'c'

/** 从地址栏的查询串里取出会话深链；没有或为空时返回空串。 */
export function employeeConversationFromSearch(search: string, remembered = ''): string {
  const params = new URLSearchParams(search)
  return params.get(EMPLOYEE_CONVERSATION_PARAM) ?? (params.has('agent') ? '' : remembered)
}

/** 明确指定的链接不能静默跳到其他会话，只有过期的本地记忆可以回退。 */
export function resolveEmployeeEntry(id: string, explicit: boolean, conversations: DigitalEmployeeConversation[]) {
  const conversation = conversations.find(item => item.id === id)
  if (conversation) return { kind: 'found', conversation } as const
  return id && explicit ? { kind: 'unavailable' } as const : { kind: 'fallback' } as const
}

/** 把会话 ID 写进地址（或去掉）：路径、其余查询参数与锚点原样保留，只改这一项。 */
export function withEmployeeConversationParam(location: { pathname: string; search: string; hash: string }, conversationId: string): string {
  const params = new URLSearchParams(location.search)
  if (conversationId) params.set(EMPLOYEE_CONVERSATION_PARAM, conversationId)
  else params.delete(EMPLOYEE_CONVERSATION_PARAM)
  const search = params.toString()
  return `${location.pathname}${search ? `?${search}` : ''}${location.hash}`
}

/** 目标已有另一份草稿时两份都保留，避免并发切换覆盖用户输入。 */
export function moveEmployeeDraft(drafts: Record<string, string>, from: string, to: string): Record<string, string> {
  if (from === to || drafts[from] === undefined || drafts[to] !== undefined) return drafts
  const next = { ...drafts, [to]: drafts[from]! }
  delete next[from]
  return next
}

/** 只清掉实际已发送的文字；发送期间继续输入的新草稿必须保留。 */
export function clearSentEmployeeDraft(drafts: Record<string, string>, keys: readonly string[], sentText: string): Record<string, string> {
  const removable = keys.filter(key => drafts[key]?.trim() === sentText)
  if (removable.length === 0) return drafts
  const next = { ...drafts }
  for (const key of removable) delete next[key]
  return next
}

/** 与服务端列表一致：先左裁剪并截取 100 个 Unicode 码点，再折叠空白；全空白不清掉已知摘要。 */
export function employeeMessagePreview(text: string, previous?: string): string | undefined {
  const parts = splitAttachments(text)
  const summary = splitQuote(parts.text).body.trimStart() || parts.paths.map(path => '[附件] ' + path.split('/').at(-1)).join(' · ')
  const truncated = Array.from(summary).slice(0, 100).join('')
  return truncated.replace(/\s+/g, ' ').trim() || previous
}

/** 新出现的会话没有已读位置；已有位置绝不因列表刷新而回退或重置。 */
export function ensureEmployeeReadPositions(positions: ReadPositions, conversations: DigitalEmployeeConversation[]): ReadPositions {
  const missing = conversations.filter(item => positions[item.id] === undefined)
  if (missing.length === 0) return positions
  const next = { ...positions }
  for (const item of missing) next[item.id] = ''
  return next
}

/**
 * 只接受当前消息序列里向后移动的读位置。完整快照可以恢复已经不在历史里的旧位置；
 * 不完整或尚未通过新鲜度检查的列表没有这个能力，避免迟到回执让确认位置倒退。
 */
/** 只在完整快照里恢复缺失的视图读基线；不清空实际存储，等待真实可见回执再推进。 */
export function normalizeEmployeeReadPosition(messages: DigitalEmployeeMessage[], currentId: string, completeHistory: boolean): string {
  return completeHistory && currentId && !messages.some(message => message.id === currentId) ? '' : currentId
}

export function advanceEmployeeReadPosition(
  messages: DigitalEmployeeMessage[],
  currentId: string,
  candidateId: string,
  completeHistory = false,
): string {
  if (!candidateId || currentId === candidateId) return currentId
  const candidate = messages.find(message => message.id === candidateId)
  if (!candidate || candidate.role !== 'assistant' || candidate.status === 'running') return currentId
  if (!currentId) return candidateId
  const currentIndex = messages.findIndex(message => message.id === currentId)
  const candidateIndex = messages.findIndex(message => message.id === candidateId)
  if (currentIndex >= 0) return candidateIndex > currentIndex ? candidateId : currentId
  return completeHistory ? candidateId : currentId
}

/** 只有当前会话从未完成完整快照时才阻断消息树；真实的空历史也属于已完成。 */
export function employeeSnapshotIsBlocking(completeHistory: boolean, displayedConversationId: string | null, selectedConversationId: string): boolean {
  return !completeHistory || displayedConversationId !== selectedConversationId
}

/** 列表只在这些会改变详情内容的字段变化时触发静默补拉，避免每轮无变化都请求。 */
export function employeeConversationNeedsSnapshot(
  current: DigitalEmployeeConversation | undefined,
  incoming: DigitalEmployeeConversation | undefined,
): boolean {
  if (!current || !incoming || current.id !== incoming.id) return false
  // 仅当轮询会继续运行时才交给事件流；列表先返回终态会取消在途轮询，必须补拉最后一条回复。
  if (isConversationActive(current.status) && isConversationActive(incoming.status)) return false
  return current.queueStamp !== incoming.queueStamp || current.status !== incoming.status || current.lastReplyId !== incoming.lastReplyId || current.preview !== incoming.preview
}

/**
 * 快照请求期间发生发送、事件或列表状态变化时必须重取；已知最后回复缺失或仍在运行，
 * 也说明这是旧/不完整响应。只有返回原快照才允许调用方一并应用消息、ASK、状态和事件游标。
 */
export function acceptEmployeeSnapshot<T extends { messages: DigitalEmployeeMessage[] }>(
  snapshot: T,
  baselineVersion: number,
  currentVersion: number,
  knownLastReplyId?: string,
): T | null {
  if (baselineVersion !== currentVersion) return null
  if (knownLastReplyId && !snapshot.messages.some(message => message.id === knownLastReplyId && message.status !== 'running')) return null
  return snapshot
}

/** 串行重取到可安全提交的快照；取消或中止由调用方已有的 AbortController 管理。 */
export async function loadFreshEmployeeSnapshot<T extends { messages: DigitalEmployeeMessage[] }>({
  load,
  version,
  knownLastReplyId,
  cancelled,
  commit,
}: {
  load: () => Promise<T>
  version: () => number
  knownLastReplyId: () => string | undefined
  cancelled: () => boolean
  commit: (snapshot: T) => void
}): Promise<T | null> {
  while (!cancelled()) {
    const baselineVersion = version()
    const expectedReplyId = knownLastReplyId()
    const snapshot = await load()
    if (cancelled()) return null
    const accepted = acceptEmployeeSnapshot(snapshot, baselineVersion, version(), expectedReplyId)
    if (accepted) {
      // 最终检查与整份提交同步执行，不给发送完成等微任务留下再次变旧的间隙。
      commit(accepted)
      return accepted
    }
  }
  return null
}

export function mergeEmployeeConversation(current: DigitalEmployeeConversation, incoming: DigitalEmployeeConversation): DigitalEmployeeConversation {
  const next = { ...current, ...incoming }
  if (!incoming.pinned) delete next.pinned
  if (incoming.lastReplyId && !incoming.lastFailed) delete next.lastFailed
  if (!incoming.archived) delete next.archived
  if (!incoming.model) delete next.model
  if (!incoming.manualUnread) delete next.manualUnread
  if (!incoming.thought) delete next.thought
  if (!incoming.usage) delete next.usage
  if ((incoming.settingsAt ?? 0) < (current.settingsAt ?? 0)) {
    next.settingsAt = current.settingsAt
    next.model = current.model
    next.thought = current.thought
    next.usage = current.usage
  }
  // 创建、发送等响应允许省略列表专用摘要；显式 undefined 也不能清掉已知值。
  if (incoming.preview === undefined) next.preview = current.preview
  if (incoming.lastReplyId === undefined) next.lastReplyId = current.lastReplyId
  return next
}

/**
 * 串行列表刷新与本地事件共存的归并：请求期间发生过本地变化的会话跳过本次覆盖，
 * 等下一轮再与服务端对齐；其它会话更新状态、摘要和最近回复，并按最近活动排序。
 * 响应里没有且期间未变化的项由服务端决定移除；期间新建的本地项保留，避免慢响应误删。
 */
export function reconcileEmployeeConversations(
  current: DigitalEmployeeConversation[],
  incoming: DigitalEmployeeConversation[],
  changedDuringRequest: ReadonlySet<string>,
): DigitalEmployeeConversation[] {
  const currentById = new Map(current.map(item => [item.id, item]))
  const merged = incoming.map(item => {
    const existing = currentById.get(item.id)
    currentById.delete(item.id)
    if (!existing) return item
    if (changedDuringRequest.has(item.id) || item.updatedAt < existing.updatedAt) return existing
    const mergedItem = mergeEmployeeConversation(existing, item)
    if (!item.queueStamp) delete mergedItem.queueStamp
    if (!item.parentId) { delete mergedItem.parentId; delete mergedItem.forkId }
    return mergedItem
  })
  for (const item of currentById.values()) {
    if (changedDuringRequest.has(item.id)) merged.push(item)
  }
  return merged.sort((left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id))
}
