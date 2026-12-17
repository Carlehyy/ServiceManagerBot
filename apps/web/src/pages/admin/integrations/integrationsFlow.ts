import { integrationErrorMessage, type XiaolubanTestOutcome, type XiaolubanTestResult } from './integrationsApi'

export const XIAOLUBAN_TOKEN_MAX = 4096
export const XIAOLUBAN_KEY_NAME_MAX = 40

export type IntegrationOperation = 'save' | 'disconnect' | 'test' | 'issue' | 'revoke' | null

export function normalizeXiaolubanToken(token: string): string {
  return token.trim()
}

export function xiaolubanTokenError(token: string): string {
  const normalized = normalizeXiaolubanToken(token)
  if (!normalized) return '请输入小鲁班发送 Token'
  if (normalized.length > XIAOLUBAN_TOKEN_MAX) return `Token 不能超过 ${XIAOLUBAN_TOKEN_MAX} 个字符`
  return ''
}

export function normalizeMcpKeyName(name: string): string {
  return name.trim()
}

export function mcpKeyNameError(name: string): string {
  const normalized = normalizeMcpKeyName(name)
  if (!normalized) return '请输入密钥名称'
  if (Array.from(normalized).length > XIAOLUBAN_KEY_NAME_MAX) return `密钥名称不能超过 ${XIAOLUBAN_KEY_NAME_MAX} 个字符`
  return ''
}

export const TEST_OUTCOME_LABELS: Record<XiaolubanTestOutcome, string> = {
  accepted: '已受理',
  rejected: '已拒绝',
  unknown: '结果未知',
}

/** 收件人为工号：默认本人、可改他人；格式与服务端校验一致（字母数字 3-32）。 */
export const XIAOLUBAN_RECIPIENT_PATTERN = /^[A-Za-z0-9]{3,32}$/

export function xiaolubanRecipientError(recipient: string): string {
  const value = recipient.trim()
  if (!value) return '请填写收件人工号。'
  if (!XIAOLUBAN_RECIPIENT_PATTERN.test(value)) return '工号只能含字母与数字，长度 3-32。'
  return ''
}

export function testOutcomeBadgeVariant(outcome: XiaolubanTestOutcome): 'success-light' | 'destructive-light' | 'warning-light' {
  if (outcome === 'accepted') return 'success-light'
  if (outcome === 'rejected') return 'destructive-light'
  return 'warning-light'
}

export interface IntegrationResultView {
  variant: 'success' | 'destructive' | 'warning'
  title: string
  detail: string
}

/** 已受理只表示服务接受请求，绝不能写成已送达；未知结果必须由人工查询或核实。 */
export function describeXiaolubanTestResult(result: XiaolubanTestResult): IntegrationResultView {
  const replay = result.replayed ? '本次返回的是该请求已记录的结果，没有再次提交。' : ''
  if (result.outcome === 'accepted') {
    return {
      variant: 'success',
      title: '测试请求已受理',
      detail: `小鲁班已受理本次测试请求，但这不代表消息已送达或收件人已读。${replay}`,
    }
  }
  if (result.outcome === 'rejected') {
    return {
      variant: 'destructive',
      title: '测试请求已拒绝',
      detail: `小鲁班拒绝了本次测试请求。请检查 Token 与上游配置，再决定是否重新测试。${replay}`,
    }
  }
  return {
    variant: 'warning',
    title: '测试结果未知',
    detail: `无法确认本次请求结果。请点击“查询结果”复用相同 request_id 查询；系统不会自动重试，也不要直接重新发送。${replay}`,
  }
}

export function describeUnknownTestError(message: string): IntegrationResultView {
  return {
    variant: 'warning',
    title: '测试请求结果未知',
    detail: `${message}。请先点击“查询结果”复用相同 request_id 查询；系统不会自动重试，也不要直接重新发送。`,
  }
}

export type TestRequestCycle =
  | { status: 'idle'; requestId: null }
  | { status: 'sending'; requestId: string }
  | { status: 'unknown'; requestId: string }

export const IDLE_TEST_REQUEST: TestRequestCycle = { status: 'idle', requestId: null }

/**
 * 一次人工测试从确认到明确结论共用同一个 request_id：
 * - sending 中重复开始不会生成新 ID，覆盖双击；
 * - unknown 后再次开始只是人工查询，沿用旧 ID；
 * - 只有 accepted / rejected 才结束周期，允许下一次测试生成新 ID。
 */
export function startTestRequest(
  current: TestRequestCycle,
  createId: () => string,
): { cycle: { status: 'sending'; requestId: string }; started: boolean } {
  if (current.status === 'sending') return { cycle: current, started: false }
  return {
    cycle: { status: 'sending', requestId: current.requestId ?? createId() },
    started: true,
  }
}

export function finishTestRequest(current: TestRequestCycle, outcome: XiaolubanTestOutcome): TestRequestCycle {
  if (current.status !== 'sending') return current
  if (outcome === 'unknown') return { status: 'unknown', requestId: current.requestId }
  return IDLE_TEST_REQUEST
}

/** 网络异常、超时或请求失败都不能证明服务端未处理，因此进入未知态而不是直接允许新测试。 */
export function failTestRequest(current: TestRequestCycle): TestRequestCycle {
  return current.status === 'sending' ? { status: 'unknown', requestId: current.requestId } : current
}

export interface TestRequestResolution {
  /** 离开页面或身份切换后，成功与失败都同样忽略，不写回新会话。 */
  ignored: boolean
  cycle: TestRequestCycle
  notice: IntegrationResultView | null
  /** null 表示网络/请求异常；unknown 则是服务端明确返回的未知结论。 */
  result: XiaolubanTestResult | null
}

/** 执行一次测试或人工查询，并统一结算成功、unknown、网络异常和陈旧响应。 */
export async function resolveTestRequest(
  current: { status: 'sending'; requestId: string },
  send: (requestId: string) => Promise<XiaolubanTestResult>,
  isCurrent: () => boolean,
): Promise<TestRequestResolution> {
  try {
    const result = await send(current.requestId)
    if (!isCurrent()) return { ignored: true, cycle: current, notice: null, result: null }
    return {
      ignored: false,
      cycle: finishTestRequest(current, result.outcome),
      notice: describeXiaolubanTestResult(result),
      result,
    }
  } catch (error) {
    if (!isCurrent()) return { ignored: true, cycle: current, notice: null, result: null }
    const message = integrationErrorMessage(error, '网络异常或超时，无法确认测试请求结果')
    return {
      ignored: false,
      cycle: failTestRequest(current),
      notice: describeUnknownTestError(message),
      result: null,
    }
  }
}

export function formatIntegrationTime(value: string | null): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleString('zh-CN', { hour12: false })
}
