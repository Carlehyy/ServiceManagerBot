import { ApiError } from '../../../lib/api'
import { normalizeAccessPolicyResp, type AccessPolicyResp } from './policyFlow'

const RETRYABLE_STATUS = new Set([408, 500, 502, 503, 504])
const RETRY_DELAY_MS = 400

export async function readPolicySnapshot(read: () => Promise<unknown>): Promise<AccessPolicyResp> {
  let raw: unknown
  try {
    raw = await read()
  } catch (error) {
    if (!(error instanceof TypeError || (error instanceof ApiError && RETRYABLE_STATUS.has(error.status)))) throw error
    // 仅重试一次只读 GET。鉴权错误仍由共用 API 层处理。
    await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS))
    raw = await read()
  }

  const envelope = raw as Partial<AccessPolicyResp> | null | undefined
  if (envelope?.ok !== true || typeof envelope.revision !== 'string' || !envelope.revision.trim()
    || !envelope.policy || typeof envelope.policy !== 'object' || Array.isArray(envelope.policy)) {
    throw new Error('权限策略接口返回了无法识别的响应。')
  }
  return normalizeAccessPolicyResp(raw)
}

export function policyReadErrorText(error: unknown): string {
  if (error instanceof ApiError) return `管理服务返回 HTTP ${error.status}。`
  if (error instanceof TypeError) return '连接管理服务失败。'
  return error instanceof Error ? error.message : '读取权限策略时出错。'
}
