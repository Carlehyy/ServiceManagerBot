import type { DigitalEmployeeAgent, DigitalEmployeeConversation, DigitalEmployeeMessage } from './digitalEmployeeApi'

export type ReadPositions = Record<string, string>

/** 第一次打开工作区时不把旧记录全部标成新消息。只保存位置，不存正文或草稿。 */
export function initialPositions(conversations: DigitalEmployeeConversation[], stored: string | null): ReadPositions {
  let previous: unknown
  try { previous = stored && JSON.parse(stored) } catch { /* 损坏的记录从当前列表重新开始 */ }
  const known = previous && typeof previous === 'object' && !Array.isArray(previous) ? previous as ReadPositions : null
  return Object.fromEntries(conversations.map(item => [item.id,
    known ? (typeof known[item.id] === 'string' ? known[item.id] : '') : item.lastReplyId ?? '',
  ]))
}

export function hasUnread(item: DigitalEmployeeConversation, positions: ReadPositions) {
  return Boolean(item.lastReplyId && item.lastReplyId !== positions[item.id])
}

/** 列表摘要只去掉明确的短 Markdown 标记；原文、普通星号、井号和裸网址保持不变。 */
export function contactPreviewText(text?: string) {
  return (text ?? '')
    .replace(/(^|\n)[ \t]{0,3}#{1,6}[ \t]+/g, '$1')
    .replace(/\[([^\]\n]+)\]\(((?:https?:\/\/|mailto:)[^)\s]+)\)/g, '$1')
    .replace(/\*\*([^*\n]+)\*\*/g, (token, content: string) => content && content.trim() === content ? content : token)
    .trim()
}

/** 标题与摘要同时检索原文和用户看到的简化文本，连词两侧的粗体标记不会截断可见关键词。 */
export function matchesEmployeeConversation(item: DigitalEmployeeConversation, query: string) {
  const term = query.trim().toLowerCase()
  if (!term) return true
  return [item.title, item.preview].some(text => {
    const original = text?.toLowerCase() ?? ''
    return original.includes(term) || contactPreviewText(text).toLowerCase().includes(term)
  })
}

export function firstUnread(messages: DigitalEmployeeMessage[], readId: string) {
  const after = messages.findIndex(message => message.id === readId)
  return messages.find((message, index) => index > after && message.role === 'assistant' && message.status !== 'running')?.id
}

/** 会话列表已按最近活动降序。同一联系人下优先定位待答、未读，最后才是最近会话。 */
export function employeeContacts(agents: DigitalEmployeeAgent[], conversations: DigitalEmployeeConversation[], positions: ReadPositions) {
  const byAgent = new Map<string, DigitalEmployeeConversation[]>()
  for (const item of conversations) {
    const list = byAgent.get(item.agentId)
    if (list) list.push(item)
    else byAgent.set(item.agentId, [item])
  }
  return agents.map(agent => {
    const history = byAgent.get(agent.id) ?? []
    const waiting = history.find(item => item.status === 'waiting_input')
    const unread = history.filter(item => hasUnread(item, positions))
    const running = history.some(item => item.status === 'running')
    return { agent, history, unread, waiting, running, recent: history[0] }
  }).sort((a, b) => (b.recent?.updatedAt ?? 0) - (a.recent?.updatedAt ?? 0))
}

export type EmployeeContact = ReturnType<typeof employeeContacts>[number]

/** 先匹配姓名；命中历史标题或摘要时，直接打开命中的那一段会话。 */
export function matchEmployeeContact(contact: EmployeeContact, query: string, unreadOnly: boolean) {
  const { agent, history, unread, waiting, recent } = contact
  if (unreadOnly && !unread.length) return null
  const term = query.trim().toLowerCase()
  if (!term || agent.name.toLowerCase().includes(term)) {
    return { target: unreadOnly ? unread[0] : waiting ?? unread[0] ?? recent, matched: false }
  }
  const target = (unreadOnly ? unread : history).find(item => matchesEmployeeConversation(item, term))
  return target ? { target, matched: true } : null
}

function day(date: Date) {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate())
}

export function contactTime(seconds: number, now = new Date(), withClock = false) {
  const date = new Date(seconds * 1000)
  if (!Number.isFinite(date.getTime()) || seconds <= 0) return ''
  const clock = date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  const days = (day(now) - day(date)) / 86_400_000
  if (days === 0) return clock
  const year = now.getFullYear() === date.getFullYear() ? '' : `${date.getFullYear()}年`
  const label = days === 1 ? '昨天' : `${year}${date.getMonth() + 1}月${date.getDate()}日`
  return withClock ? `${label} ${clock}` : label
}

export function startsTimeGroup(seconds: number, previous?: number) {
  return !previous || seconds - previous >= 300 || day(new Date(seconds * 1000)) !== day(new Date(previous * 1000))
}
