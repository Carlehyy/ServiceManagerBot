import { api, ApiError } from '@/lib/api'

/** 小鲁班外部集成的统一接口前缀。所有请求只使用当前登录会话，不把表单值当作管理凭据。 */
export const XIAOLUBAN_INTEGRATIONS_PATH = '/api/admin/integrations/xiaoluban'

export type XiaolubanTestOutcome = 'accepted' | 'rejected' | 'unknown'

export interface XiaolubanLastResult {
  outcome: XiaolubanTestOutcome
  at: string
}

export interface XiaolubanConnection {
  configured: boolean
  savedAt: string | null
  lastResult: XiaolubanLastResult | null
}

export interface XiaolubanMcpKey {
  id: string
  name: string
  createdAt: string
}

export interface XiaolubanIntegrationState {
  connection: XiaolubanConnection
  keys: XiaolubanMcpKey[]
  upstreamReady: boolean
  recipient: string
  testMessage: string
  mcpUrl: string | null
  /** true 表示服务端已配置可供其它机器访问的地址；false 时本机地址不能当作异机地址使用。 */
  remoteMcp: boolean
}

export interface XiaolubanTestResult {
  outcome: XiaolubanTestOutcome
  replayed: boolean
}

export interface XiaolubanIssuedKey {
  key: XiaolubanMcpKey
  /** 明文只存在于当前页面内存与一次性弹窗中，不写日志或持久化存储。 */
  token: string
}

export function getXiaolubanIntegration(signal?: AbortSignal): Promise<XiaolubanIntegrationState> {
  return api<XiaolubanIntegrationState>('GET', XIAOLUBAN_INTEGRATIONS_PATH, undefined, { signal })
}

export function saveXiaolubanToken(token: string): Promise<XiaolubanIntegrationState> {
  return api<XiaolubanIntegrationState>('PUT', XIAOLUBAN_INTEGRATIONS_PATH, { token })
}

export function disconnectXiaoluban(): Promise<XiaolubanIntegrationState> {
  return api<XiaolubanIntegrationState>('DELETE', XIAOLUBAN_INTEGRATIONS_PATH)
}

/** request_id 由调用方在一次测试周期内持有；未知结果的人工查询必须复用同一 ID。recipient 为收件人工号（默认本人）。 */
export function sendXiaolubanTest(requestId: string, recipient: string): Promise<XiaolubanTestResult> {
  return api<XiaolubanTestResult>('POST', `${XIAOLUBAN_INTEGRATIONS_PATH}/test`, {
    confirm: true,
    request_id: requestId,
    recipient,
  })
}

export function issueXiaolubanMcpKey(name: string): Promise<XiaolubanIssuedKey> {
  return api<XiaolubanIssuedKey>('POST', `${XIAOLUBAN_INTEGRATIONS_PATH}/keys`, { name })
}

export function revokeXiaolubanMcpKey(id: string): Promise<{ ok: true }> {
  return api<{ ok: true }>('DELETE', `${XIAOLUBAN_INTEGRATIONS_PATH}/keys/${encodeURIComponent(id)}`)
}

/** 断网与 5xx 使用当前操作的中文兜底；4xx 保留服务端给出的可处理提示。 */
export function integrationErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof TypeError || (error instanceof ApiError && error.status >= 500)) return fallback
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const message = (error as { message?: unknown }).message
    if (typeof message === 'string' && message.trim()) return message
  }
  return fallback
}
