import { botApi } from '@/lib/botApi'

/**
 * 「会话记录」版块本地 API 封装：响应字段以 apps/smbot/src/admin/sessions.ts 的实际实现为准。
 * 复用 lib/api.ts 的 api()（经 botApi 转发，401 自动派发 smbot:unauthorized）。
 */

export type SessionKind = 'dm' | 'group'

/** 列表项（GET /api/admin/sessions） */
export interface SessionListItem {
  key: string
  kind: SessionKind
  groupId: string
  person: string
  legacy: boolean
  hasSession: boolean
  createdAt: number
  updatedAt: number
  lastActiveAt: number
  source: 'session_map' | 'idle' | 'records'
}

export interface SessionsListResp {
  ok: boolean
  total: number
  page: number
  pageSize: number
  recordsDir: string
  note: string
  sessions: SessionListItem[]
}

/** 详情消息（GET /api/admin/sessions/detail） */
export interface DetailMessage {
  ts: string
  role: 'user' | 'bot'
  sender: string
  text: string
  meta: Record<string, string | boolean>
}

/** 工具审计事件（logs/tool-audit.jsonl，按 conv_key 挂到会话） */
export interface ToolEvent {
  ts: string
  run_id: string
  tool: string
  data: string
  allowed: boolean
  detail: string
}

export interface SessionDetailResp {
  ok: boolean
  key: string
  kind: SessionKind
  groupId: string
  person: string
  legacy: boolean
  session: {
    key: string
    sessionId: string
    hasSession: boolean
    source: string
    createdAt: number
    updatedAt: number
    lastActiveAt: number
  } | null
  recordsDir: string
  messages: DetailMessage[]
  toolEvents: ToolEvent[]
  limitations: string[]
}

export function fetchSessions(params: { page: number; pageSize: number; kind: string; person: string }): Promise<SessionsListResp> {
  const q = new URLSearchParams()
  q.set('page', String(params.page))
  q.set('pageSize', String(params.pageSize))
  if (params.kind) q.set('kind', params.kind)
  const person = params.person.trim()
  if (person) q.set('person', person)
  return botApi<SessionsListResp>('GET', `/sessions?${q.toString()}`)
}

export function fetchSessionDetail(key: string): Promise<SessionDetailResp> {
  return botApi<SessionDetailResp>('GET', `/sessions/detail?key=${encodeURIComponent(key)}`)
}

/** epoch 毫秒 → 本地时间格式化（0 / 无效 → 占位符） */
export function fmtMs(ms: number): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return '—'
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return '—'
  return d.toLocaleString('zh-CN', { hour12: false })
}
