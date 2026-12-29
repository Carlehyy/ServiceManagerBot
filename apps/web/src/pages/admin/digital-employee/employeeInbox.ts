import { chartPreview } from '../../../../../smbot/src/chart-preview'
import type { DigitalEmployeeConversation, DigitalEmployeeMessage } from './digitalEmployeeApi'

export type ReadPositions = Record<string, string>

/** 第一次打开工作区时不把旧记录全部标成新消息。只保存位置，不存正文或草稿。 */
export function initialPositions(conversations: DigitalEmployeeConversation[], stored: string | null): ReadPositions {
  let previous: unknown
  try { previous = stored && JSON.parse(stored) } catch { /* 损坏的记录从当前列表重新开始 */ }
  const known = previous && typeof previous === 'object' && !Array.isArray(previous) ? previous as ReadPositions : null
  return Object.fromEntries(conversations.map(item => [item.id,
    item.readReplyId ?? (known ? (typeof known[item.id] === 'string' ? known[item.id] : '') : item.lastReplyId ?? ''),
  ]))
}

export function hasUnread(item: DigitalEmployeeConversation, positions: ReadPositions) {
  return Boolean(item.manualUnread || (item.lastReplyId && item.lastReplyId !== positions[item.id]))
}

/** 摘要将图表显示为类型与标题，去掉明确的短 Markdown 标记，消息正文保持不变。 */
export function contactPreviewText(text?: string) {
  return chartPreview(text ?? '')
    .replace(/(^|\n)[ \t]{0,3}#{1,6}[ \t]+/g, '$1')
    .replace(/\[([^\]\n]+)\]\(((?:https?:\/\/|mailto:)[^)\s]+)\)/g, '$1')
    .replace(/\*\*([^*\n]+)\*\*/g, (token, content: string) => content && content.trim() === content ? content : token)
    .trim()
}

/** 标题与摘要同时检索原文和用户看到的简化文本，连词两侧的粗体标记不会截断可见关键词。 */
export function matchesEmployeeConversation(item: DigitalEmployeeConversation, query: string) {
  const term = query.trim().toLowerCase()
  if (!term) return true
  return [item.title, item.preview, item.replyPreview].some(text => {
    const original = text?.toLowerCase() ?? ''
    return original.includes(term) || contactPreviewText(text).toLowerCase().includes(term)
  })
}

export function firstUnread(messages: DigitalEmployeeMessage[], readId: string) {
  const after = messages.findIndex(message => message.id === readId)
  return messages.find((message, index) => index > after && message.role === 'assistant' && message.status !== 'running')?.id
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
