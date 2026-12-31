import { api, ApiError } from '@/lib/api'
import type { DecisionBrief } from '../../../../../smbot/src/smart-routing/decision'

/** 事件中枢接口：全部只使用当前登录会话，服务端按账号归属过滤；外部入站地址单独给出。 */
export const SMART_ROUTING_PATH = '/api/admin/smart-routing'
/** 待办数量变化后广播给壳层，侧栏徽标据此刷新。 */
export const SMART_ROUTING_CHANGED_EVENT = 'smbot:smart-routing-changed'
export const OPEN_ASSISTANT_BRIEFS_EVENT = 'smbot:open-assistant-briefs'

export type SmartRoutingAttentionPolicy = 'silent' | 'needed' | 'first' | 'urgent'
export type SmartRoutingRunStatus = 'accepted' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted' | 'ignored'
export type SmartRoutingAttentionStatus = 'handled' | 'ignored'

export interface SmartRoutingRule {
  startsAt?: number
  channelId?: string
  eventTypes?: string[]
  projectId?: string
  publicTitle?: string
  action?: 'direct' | 'assistant' | 'archive'
  goal?: 'draft' | 'follow'
  /** 新建规则不带 id，由服务端签发。 */
  id?: string
  name: string
  enabled: boolean
  source: string
  eventType: string
  keyword: string
  semantic?: string
  judgeId?: string
  instruction?: string
  completion?: string
  agentId: string
  notifyResult?: boolean
  useDefaultReminder?: boolean
  attention: SmartRoutingAttentionPolicy
}

export interface SmartRoutingAgent { id: string; name: string; online: boolean }
export interface SmartRoutingKey {
  separate?: boolean
  sample?: { thread_id?: string; source: string; type: string; title: string; summary?: string; body?: string }
  kinds?: { source: string; type: string }[]
  sources?: string[]
  received24h?: number
  revision?: number
  verifiedAt?: number | null
  expired?: boolean
  id: string
  name: string
  createdAt: number
  lastUsedAt: number | null
  active: boolean
}

export interface AssistantSettings {
  enabled: boolean
  agentId: string
  principles: string
  reminder?: SmartRoutingAttentionPolicy
  urgentKeywords?: string
  askWhen?:string
  delegates: { agentId: string; capability: string }[]
  revision: string
}

export type NoticePreference = { autoOpen: boolean; revision: number }
export const NOTICE_PREFERENCE_EVENT = 'smbot-notice-preference'

export interface SmartRoutingView {
  noticePreference?: NoticePreference
  memberId?: number
  projects?: { id: string; name: string }[]
  savedDraft?: { base: string; version: number; rules: SmartRoutingRule[] }
  previousAgentId?: string
  personal?: { name: string; ready: boolean }
  assistant: AssistantSettings
  legacyRules: SmartRoutingRule[]
  enabled: boolean
  revision: string
  rules: SmartRoutingRule[]
  agents: SmartRoutingAgent[]
  keys: SmartRoutingKey[]
  endpoint: string
  pendingCount: number
}

export interface SmartRoutingRun {
  itemStatus?: RoutingItem['status']
  merged?: boolean
  itemId?: string
  threadId?: string
  id: string
  source: string
  eventId: string
  eventType: string
  title: string
  summary: string | null
  /** 正文只在详情接口返回，列表里不带。 */
  body?: string
  url: string | null
  rule: SmartRoutingRule | null
  ruleName: string | null
  ruleRevision: string | null
  agentName: string | null
  status: SmartRoutingRunStatus
  reason: string | null
  result: string | null
  receivedAt: number
  startedAt: number | null
  finishedAt: number | null
}

export interface SmartRoutingAttention {
  excerpt?: string
  retry?: boolean
  reanalyze?: boolean
  origin?: string
  previous?: string
  conflict?: { task:string; from:string; title:string; to:string; publicTitle:string }
  id: string
  runId: string
  itemId?: string
  title: string
  summary: string
  options: string[]
  brief?: DecisionBrief
  createdAt: number
}

export interface SmartRoutingPage<T> { items: T[]; total: number; page: number; pageSize: number }

export function getSmartRouting(signal?: AbortSignal): Promise<SmartRoutingView> {
  return api<SmartRoutingView>('GET', SMART_ROUTING_PATH, undefined, { signal })
}

export function saveSmartRoutingEnabled(enabled: boolean, revision: string): Promise<SmartRoutingView> {
  return api<SmartRoutingView>('PUT', `${SMART_ROUTING_PATH}/settings`, { enabled, revision })
}

export function saveSmartRoutingRules(rules: SmartRoutingRule[], revision: string): Promise<SmartRoutingView> {
  return api<SmartRoutingView>('PUT', `${SMART_ROUTING_PATH}/rules`, { rules, revision })
}

export function createSmartRoutingKey(name: string, separate = false): Promise<{ key: SmartRoutingKey; token: string }> {
  return api<{ key: SmartRoutingKey; token: string }>('POST', `${SMART_ROUTING_PATH}/keys`, separate ? { name, separate } : { name })
}

export function setChannelActive(key: SmartRoutingKey, active: boolean) {
  return api<{ ok: true }>('PATCH', `${SMART_ROUTING_PATH}/keys/${encodeURIComponent(key.id)}`, { active, revision: key.revision })
}

export async function verifyChannel(id: string, token: string) {
  // Same-origin Webhook only. Never forward a pasted secret to a configured URL or a redirect.
  const response = await fetch('/api/smart-routing/ingest', {
    method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify({ probe: id }),
  })
  if (response.status === 429) return '验证过于频繁，请稍后再试'
  if (response.status === 403) return '通道已暂停，请先恢复接收'
  if (response.status === 400 || response.status === 401) return '密钥无效或与此通道不匹配，请检查后重试'
  return response.ok && (await response.json()).verified === true ? '' : '无法验证通道，请稍后重试'
}

export function revokeSmartRoutingKey(id: string): Promise<{ ok: true }> {
  return api<{ ok: true }>('DELETE', `${SMART_ROUTING_PATH}/keys/${encodeURIComponent(id)}`)
}

export function listSmartRoutingRuns(page: number, signal?: AbortSignal, search = '', status = ''): Promise<SmartRoutingPage<SmartRoutingRun> & { pendingCount: number }> {
  const params = new URLSearchParams({ page: String(page) })
  if (search) params.set('search', search)
  if (status) params.set('status', status)
  return api<SmartRoutingPage<SmartRoutingRun> & { pendingCount: number }>('GET', `${SMART_ROUTING_PATH}/runs?${params}`, undefined, { signal })
}

export async function getSmartRoutingRun(id: string, signal?: AbortSignal): Promise<{ run: SmartRoutingRun } | null> {
  try {
    const result = await api<{ run: SmartRoutingRun }>('GET', `${SMART_ROUTING_PATH}/runs/${encodeURIComponent(id)}`, undefined, { signal })
    return signal?.aborted ? null : result
  } catch (error) {
    if (signal?.aborted) return null
    throw error
  }
}

export function listSmartRoutingAttention(page: number, signal?: AbortSignal): Promise<SmartRoutingPage<SmartRoutingAttention>> {
  return api<SmartRoutingPage<SmartRoutingAttention>>('GET', `${SMART_ROUTING_PATH}/attention?${new URLSearchParams({ page: String(page) })}`, undefined, { signal })
}

export function getSmartRoutingAttentionCount(signal?: AbortSignal): Promise<{ pendingCount: number }> {
  return api<{ pendingCount: number }>('GET', `${SMART_ROUTING_PATH}/attention/count`, undefined, { signal })
}

export function updateSmartRoutingAttention(id: string, status: SmartRoutingAttentionStatus): Promise<{ ok: true }> {
  return api<{ ok: true }>('PATCH', `${SMART_ROUTING_PATH}/attention/${encodeURIComponent(id)}`, { status })
}

// 兼容仍使用原名称的服务端状态文案，保留用户编写的规则、事件和助手答复。
export function routingMessage(message: string): string {
  return message.replace('智能路由', '事件中枢')
}

/** 4xx 的可处理原因原样展示；网络与 5xx 不泄露实现细节。 */
export function smartRoutingErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    if (error.status === 409 && error.code?.includes('revision')) return '规则已被更新，请刷新后重新保存'
    if (error.status === 503) return '事件中枢暂时不可用，请稍后重试'
    if (error.status >= 500) return fallback
    if (error.message.trim()) return routingMessage(error.message)
  }
  return fallback
}

export interface RoutingItem {
  hasAttention?: boolean
  task?: { awaiting?:boolean;submitted?:boolean;resultVersion?:number;projectId:string;taskId:string;project:string;title: string; progress: number; cancelled: boolean; blocked: boolean }
  id: string
  title: string
  source: string
  threadId: string | null
  agentName: string | null
  ruleName: string
  status: 'queued' | 'running' | 'decision' | 'waiting' | 'completed' | 'blocked' | 'closed'
  updatedAt: number
  wakeAt: number | null
  summary: string | null
  eventCount: number
}

export interface RoutingDetail {
  decision?: SmartRoutingAttention
  canLink?: boolean
  projectUnavailable?: boolean
  projectTask?: {
    projectId: string; taskId: string; project: string; title: string; assignee: string
    due: string; progress: number; blocked: boolean; cancelled: boolean; latest: string
  } | null
  item: RoutingItem
  history: { kind: 'event' | 'answer' | 'result' | 'system'; text: string; at: number }[]
}

export type ItemFilter = 'all' | 'following' | 'decision' | 'blocked' | 'completed' | 'closed'
export type ActivityCounts = Record<Exclude<ItemFilter, 'all'>, number>
export interface ItemOverview {
  decisions?: { id: string; title: string; source: string; agentName?: string; createdAt: number; urgent: boolean
    question?: string; recommendation?: string; summary: string }[]
  analysis?: {
    tier: number; total: number; firstPass: number; backup: number; escalated: number; failed: number
    reported: number; meanReasoning: number | null; p50: number; p95: number
  }[]
  intake?: { received: number; sources: number }
  asOf: number
  messages: number
  hours: (ActivityCounts & { age: number })[]
  recent: Pick<RoutingItem, 'id' | 'title' | 'source' | 'status' | 'updatedAt'>[]
  all: number
  following: number
  counts: Record<RoutingItem['status'], number>
  nextWakeAt: number | null
  sources: { source: string; count: number }[]
}

export function listRoutingItems({ page, filter, search, tasks }: { tasks?: boolean; page: number; filter: ItemFilter; search: string }, signal: AbortSignal) {
  const query = new URLSearchParams({ page: String(page), filter })
  if (search) query.set('search', search)
  if (tasks) query.set('tasks', '1')
  return api<SmartRoutingPage<RoutingItem> & { overview: ItemOverview }>('GET', `${SMART_ROUTING_PATH}/items?${query}`, undefined, { signal })
}

export function getRoutingItem(id: string, signal?: AbortSignal) {
  return api<RoutingDetail>('GET', `${SMART_ROUTING_PATH}/items/${encodeURIComponent(id)}`, undefined, { signal })
}

export function answerRoutingAttention(id: string, answer: string | number | { choice:'reuse'|'split'|'retry'|'reanalyze' }) {
  return api<{ ok: true }>('POST', `${SMART_ROUTING_PATH}/attention/${encodeURIComponent(id)}/answer`,
    typeof answer === 'object' ? answer : typeof answer === 'number' ? { option: answer } : { answer })
}

export function linkRoutingItem({ id, updatedAt, eventCount }: RoutingItem, target: object) {
  return api<{ ok: true }>('POST', `${SMART_ROUTING_PATH}/items/${encodeURIComponent(id)}/task`, { updatedAt, eventCount, target })
}

export function closeRoutingItem(id: string, updatedAt: number) {
  return api<{ ok: true }>('POST', `${SMART_ROUTING_PATH}/items/${encodeURIComponent(id)}/close`, { updatedAt })
}

export function generateRoutingDraft(agentId: string, description: string, signal?: AbortSignal) {
  return api<{ rule: SmartRoutingRule; note: string } | { principle: string; note: string }>('POST', `${SMART_ROUTING_PATH}/draft`, { agentId, description }, { signal })
}

export interface RoutingPreview {
  index: number | null
  reason: string
  mode: 'direct' | 'assistant' | 'none'
  instruction?: string
  action?: 'ignore' | 'handle' | 'delegate' | 'ask'
  agentName?: string
  options?: string[]
}

export function testRoutingSample(rules: readonly SmartRoutingRule[], sample: {
  channelId?:string; summary?:string;source: string; type: string; title: string; body?: string
}, signal?: AbortSignal, assistant?: AssistantSettings) {
  return api<RoutingPreview>('POST', `${SMART_ROUTING_PATH}/preview`, { rules, ...sample, ...(assistant && { assistant }) }, { signal })
}

export function optimizeStrategy(draft: AssistantSettings, signal: AbortSignal) {
  return api<{ principles: string }>('POST', `${SMART_ROUTING_PATH}/optimize`, draft, { signal })
}

const assistantListeners = new Set<(view: SmartRoutingView) => void>()

export function onAssistantSaved(listener: (view: SmartRoutingView) => void) {
  assistantListeners.add(listener)
  return () => { assistantListeners.delete(listener) }
}

export async function saveAssistant(settings: AssistantSettings) {
  const view = await api<SmartRoutingView>('PUT', `${SMART_ROUTING_PATH}/assistant`, settings)
  for (const listener of assistantListeners) listener(view)
  return view
}
