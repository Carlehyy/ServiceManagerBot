import { api, ApiError } from '@/lib/api'

/** 事件中枢接口：全部只使用当前登录会话，服务端按账号归属过滤；外部入站地址单独给出。 */
export const SMART_ROUTING_PATH = '/api/admin/smart-routing'
/** 待办数量变化后广播给壳层，侧栏徽标据此刷新。 */
export const SMART_ROUTING_CHANGED_EVENT = 'smbot:smart-routing-changed'

export type SmartRoutingAttentionPolicy = 'silent' | 'needed'
export type SmartRoutingRunStatus = 'accepted' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted' | 'ignored'
export type SmartRoutingAttentionStatus = 'handled' | 'ignored'

export interface SmartRoutingRule {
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
  attention: SmartRoutingAttentionPolicy
}

export interface SmartRoutingAgent { id: string; name: string; online: boolean }
export interface SmartRoutingKey { id: string; name: string; createdAt: number; lastUsedAt: number | null; active: boolean }

export interface AssistantSettings {
  enabled: boolean
  agentId: string
  principles: string
  delegates: { agentId: string; capability: string }[]
  revision: string
}

export interface SmartRoutingView {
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
  id: string
  runId: string
  itemId?: string
  title: string
  summary: string
  options: string[]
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

export function createSmartRoutingKey(name: string): Promise<{ key: SmartRoutingKey; token: string }> {
  return api<{ key: SmartRoutingKey; token: string }>('POST', `${SMART_ROUTING_PATH}/keys`, { name })
}

export function revokeSmartRoutingKey(id: string): Promise<{ ok: true }> {
  return api<{ ok: true }>('DELETE', `${SMART_ROUTING_PATH}/keys/${encodeURIComponent(id)}`)
}

export function listSmartRoutingRuns(page: number, signal?: AbortSignal): Promise<SmartRoutingPage<SmartRoutingRun>> {
  return api<SmartRoutingPage<SmartRoutingRun>>('GET', `${SMART_ROUTING_PATH}/runs?${new URLSearchParams({ page: String(page) })}`, undefined, { signal })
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
  item: RoutingItem
  history: { kind: 'event' | 'answer' | 'result' | 'system'; text: string; at: number }[]
}

export type ItemFilter = 'all' | 'following' | 'decision' | 'blocked' | 'completed' | 'closed'
export type ActivityCounts = Record<Exclude<ItemFilter, 'all'>, number>
export interface ItemOverview {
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

export function listRoutingItems({ page, filter, search }: { page: number; filter: ItemFilter; search: string }, signal: AbortSignal) {
  const query = new URLSearchParams({ page: String(page), filter })
  if (search) query.set('search', search)
  return api<SmartRoutingPage<RoutingItem> & { overview: ItemOverview }>('GET', `${SMART_ROUTING_PATH}/items?${query}`, undefined, { signal })
}

export function getRoutingItem(id: string, signal?: AbortSignal) {
  return api<RoutingDetail>('GET', `${SMART_ROUTING_PATH}/items/${encodeURIComponent(id)}`, undefined, { signal })
}

export function answerRoutingAttention(id: string, answer: string) {
  return api<{ ok: true }>('POST', `${SMART_ROUTING_PATH}/attention/${encodeURIComponent(id)}/answer`, { answer })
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
  action?: 'ignore' | 'handle' | 'delegate' | 'ask'
  agentName?: string
  options?: string[]
}

export function testRoutingSample(rules: readonly SmartRoutingRule[], sample: {
  source: string; type: string; title: string; body?: string
}, signal?: AbortSignal) {
  return api<RoutingPreview>('POST', `${SMART_ROUTING_PATH}/preview`, { rules, ...sample }, { signal })
}

export function saveAssistant(settings: AssistantSettings) {
  return api<SmartRoutingView>('PUT', `${SMART_ROUTING_PATH}/assistant`, settings)
}
