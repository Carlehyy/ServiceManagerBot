import { api, ApiError } from '@/lib/api'

/** 智能路由接口：全部只使用当前登录会话，服务端按账号归属过滤；外部入站地址单独给出。 */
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
  agentId: string
  attention: SmartRoutingAttentionPolicy
}

export interface SmartRoutingAgent { id: string; name: string; online: boolean }
export interface SmartRoutingKey { id: string; name: string; createdAt: number; lastUsedAt: number | null; active: boolean }

export interface SmartRoutingView {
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

export function getSmartRoutingRun(id: string, signal?: AbortSignal): Promise<{ run: SmartRoutingRun }> {
  return api<{ run: SmartRoutingRun }>('GET', `${SMART_ROUTING_PATH}/runs/${encodeURIComponent(id)}`, undefined, { signal })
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

/** 4xx 的可处理原因原样展示；网络与 5xx 不泄露实现细节。 */
export function smartRoutingErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    if (error.status === 409) return '规则已被更新，请刷新后重新保存'
    if (error.status === 503) return '智能路由暂时不可用，请稍后重试'
    if (error.status >= 500) return fallback
    if (error.message.trim()) return error.message
  }
  return fallback
}
