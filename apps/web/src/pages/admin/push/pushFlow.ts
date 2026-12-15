/**
 * 发送与密钥流程的纯逻辑（无 React、无 fetch，node 下单测）。
 *
 * 文案口径：模拟（outbox）/ 已提交给网关（gateway submitted）/ 部分（partial）/
 * 未提交（not_submitted）四态必须可区分。网关提交为「发往网关连接」的客户端动作
 * （无受理回执），只能说界面完成了提交，不能声称网关已处理、实际送达或已读；
 * 发送异常与超时不自动重发，重发必须重新预览并手动确认。
 */
import { pushDocHasText, type PushDoc } from './pushDoc'
import type { PushEmployee, PushKeyScope, PushPreview, PushResponseMode, PushSendResult } from './pushApi'

/** 选中收件人且文档有实际文本，才允许生成预览。 */
export function canPreview(recipient: PushEmployee | null, doc: PushDoc): boolean {
  return Boolean(recipient && pushDocHasText(doc))
}

export interface PreviewLease {
  docKey: string
  account: string
}

/**
 * 预览凭据与当前草稿是否仍匹配：文档或收件人任一变化即作废，需重新生成预览。
 * （confirmation 一次性且带过期，前端不得复用旧凭据发送新内容。）
 */
export function previewMatches(lease: PreviewLease | null, docKey: string, account: string): boolean {
  return lease !== null && lease.docKey === docKey && lease.account === account
}

export function isPreviewExpired(now: number, expiresAt: number): boolean {
  return !(now < expiresAt)
}

/** 剩余有效期 → m:ss；已过期返回 0:00。 */
export function expiryText(now: number, expiresAt: number): string {
  const remain = Math.max(0, Math.ceil((expiresAt - now) / 1000))
  return `${Math.floor(remain / 60)}:${String(remain % 60).padStart(2, '0')}`
}

/** 与后端 sendWeb 一致的一次性凭据形态：24 字节 base64url（32 个字符）。 */
const CONFIRMATION_PATTERN = /^[A-Za-z0-9_-]{32}$/

/**
 * 服务端预览载荷完整性校验：凭据格式、有效期、收件人三要素（姓名/工号/WeLink 账号）、
 * 正文、发送模式、分片计数与逐分片原文必须全部自洽，且收件人与当前选择一致。
 * 部门只是展示信息（人员调动会变），不参与一致性比对。
 * 单分片时 parts[0] 必须与正文完全一致；多分片时逐片必须带 "(i/n)\n" 前缀且数量与计数一致。
 * 任一不满足即视为载荷损坏 / 被篡改 / 与选择不匹配——操作人核对的就是服务端原文，
 * 此时无从核对，必须禁止发送并要求重新预览。
 */
export function previewIntegrityError(preview: PushPreview, expectedRecipient: PushEmployee | null): string | null {
  if (!CONFIRMATION_PATTERN.test(preview.confirmation)) return '预览凭据缺失或格式异常'
  if (!Number.isFinite(preview.expiresAt) || preview.expiresAt <= 0) return '预览缺少有效的有效期'
  const { recipient } = preview
  if (!recipient.name || !recipient.employeeNo || !recipient.account) {
    return '预览收件人信息不完整（需姓名、员工号与 WeLink 账号）'
  }
  if (!expectedRecipient || recipient.name !== expectedRecipient.name
    || recipient.employeeNo !== expectedRecipient.employeeNo || recipient.account !== expectedRecipient.account) {
    return '预览确认的收件人与当前选择不一致，请重新选择并生成预览'
  }
  if (!preview.text) return '预览正文为空'
  if (preview.mode === 'unknown') return '预览未返回可识别的发送模式'
  if (!Number.isInteger(preview.totalChunks) || preview.totalChunks < 1) return '预览分片计数无效'
  if (preview.parts.length === 0) return '预览缺少分片原文'
  if (preview.parts.length !== preview.totalChunks) {
    return `预览分片原文数量（${preview.parts.length}）与分片计数（${preview.totalChunks}）不一致`
  }
  if (preview.totalChunks === 1 && preview.parts[0] !== preview.text) return '单分片预览原文与正文不一致'
  if (preview.totalChunks > 1) {
    for (let i = 0; i < preview.parts.length; i++) {
      if (!preview.parts[i].startsWith(`(${i + 1}/${preview.totalChunks})\n`)) {
        return `第 ${i + 1} 个分片缺少正确的 (序号/总数) 前缀`
      }
    }
  }
  return null
}

export function canConfirmSend(input: {
  preview: PushPreview | null
  lease: PreviewLease | null
  docKey: string
  recipient: PushEmployee | null
  confirmed: boolean
  now: number
  busy: boolean
}): boolean {
  if (!input.preview || !input.confirmed || input.busy) return false
  if (!previewMatches(input.lease, input.docKey, input.recipient?.account ?? '')) return false
  if (previewIntegrityError(input.preview, input.recipient) !== null) return false
  return !isPreviewExpired(input.now, input.preview.expiresAt)
}

/* --------------------------------- 文案口径 --------------------------------- */

export type SendTone = 'ok' | 'warning' | 'error'

export interface SendOutcomeView { tone: SendTone; title: string; detail: string }

/**
 * 四态文案（区分模拟 / 已提交给网关 / 部分 / 未提交）：
 * - outbox + submitted → 模拟：只写模拟收件箱，未提交网关，不外发。
 * - gateway + submitted → 已提交给网关：只声明「已发往网关连接」的提交动作
 *   （网关无受理回执），不声称网关已处理、实际送达或已读。
 * - partial → 部分提交：明确成功提交的分片计数，提示先核对、不自动重发。
 * - not_submitted → 未提交：带错误码时展示，要求重新预览后手动确认。
 */
export function describeSendResult(result: PushSendResult): SendOutcomeView {
  const countsValid = Number.isInteger(result.sentChunks) && Number.isInteger(result.totalChunks)
    && result.sentChunks >= 0 && result.totalChunks > 0 && result.sentChunks <= result.totalChunks
  const statusValid = result.status === 'submitted'
    ? countsValid && result.sentChunks === result.totalChunks
    : result.status === 'partial'
      ? countsValid && result.sentChunks > 0 && result.sentChunks < result.totalChunks
      : result.status === 'not_submitted'
        ? countsValid && result.sentChunks === 0
        : false
  if (!statusValid || result.mode === 'unknown') {
    return {
      tone: 'warning',
      title: '发送结果无法核验',
      detail: '服务端返回的模式、状态或分片计数未知/不一致。请先核实发送状态，不要直接重发；系统不会自动重发。',
    }
  }
  if (result.status === 'partial') {
    return {
      tone: 'warning',
      title: result.mode === 'outbox' ? '模拟发送部分完成' : '部分提交',
      detail: result.mode === 'outbox'
        ? `仅 ${result.sentChunks}/${result.totalChunks} 分片写入模拟收件箱。请核对后再决定是否重发；系统不会自动重发。`
        : `仅 ${result.sentChunks}/${result.totalChunks} 个分片成功提交至网关连接，其余分片未确认提交。请核对发送结果后再决定是否重新发送；系统不会自动重发。`,
    }
  }
  if (result.status === 'not_submitted') {
    return {
      tone: 'error',
      title: '未提交',
      detail: `${result.code ? `错误码 ${result.code}。` : ''}发送层未确认任何分片提交成功（0/${result.totalChunks}）。结果不明时请先核实，再重新生成预览并手动确认发送；系统不会自动重发。`,
    }
  }
  return result.mode === 'outbox'
    ? {
      tone: 'ok',
      title: '模拟发送完成',
      detail: `已写入模拟收件箱（${result.sentChunks}/${result.totalChunks} 分片）；未提交 WeLink 网关，不会外发给收件人。`,
    }
    : {
      tone: 'ok',
      title: '已提交给网关',
      detail: `已成功向 WeLink 网关连接提交 ${result.sentChunks}/${result.totalChunks} 个分片。这只表示客户端已把分片发往网关连接，无法确认网关已处理、实际送达或对方已读。`,
    }
}

/** 发送异常（网络 / 超时 / HTTP 错误）的展示文案：不自动重发，重试必须手动。 */
export function describeSendError(error: unknown): SendOutcomeView {
  const message = error instanceof Error && error.message ? error.message : '网络异常或超时'
  return {
    tone: 'error',
    title: '发送未完成',
    detail: `${message}。结果未知时不要直接重发：请先在会话记录或网关侧核实，再重新生成预览并手动确认；系统不会自动重发。`,
  }
}

export interface PreviewModeView { badge: 'secondary' | 'default' | 'destructive'; label: string; detail: string }

/**
 * 预览模式说明：
 * - outbox：预览本身不写任何收件箱（预览只生成核对文本），仅确认发送后写入模拟收件箱。
 * - gateway：确认后分片发往网关连接；网关无受理回执，界面不能确认处理/送达/已读。
 * - unknown：服务端未返回可识别模式，载荷异常 → 禁止发送。
 */
export function describePreviewMode(mode: PushResponseMode): PreviewModeView {
  if (mode === 'outbox') {
    return { badge: 'secondary', label: '模拟收件箱', detail: '当前实例未接通网关：预览仅用于核对、不写入任何收件箱；确认发送后才写入模拟收件箱，不会外发给收件人。' }
  }
  if (mode === 'gateway') {
    return { badge: 'default', label: '提交网关', detail: '确认发送后，各分片将提交给 WeLink 网关连接发送。界面只能确认提交动作已完成，无法确认网关处理、实际送达或已读。' }
  }
  return { badge: 'destructive', label: '模式未知', detail: '服务端未返回可识别的发送模式，已禁止发送；请重新生成预览。' }
}

/* --------------------------------- 密钥草稿 --------------------------------- */

/** 密钥草稿（界面态）：白名单收件人以员工目录员工对象保存，提交时只取 account。 */
export interface PushKeyDraftView { name: string; scope: PushKeyScope; recipients: PushEmployee[]; confirmAll: boolean }

/**
 * 密钥草稿校验：名称必填（≤64 字符，与后端一致）；全员范围在每次保存（签发或调整）时
 * 都必须显式勾选确认——与后端 PATCH/POST 契约一致（scope=all 恒要求 confirmAll）；
 * 白名单至少一位收件人。名称仅在签发时可填，调整契约不支持改名。
 */
export const PUSH_KEY_NAME_MAX = 64

export function pushKeyDraftError(draft: PushKeyDraftView): string | null {
  if (!draft.name.trim()) return '请填写密钥名称'
  if (draft.name.trim().length > PUSH_KEY_NAME_MAX) return `密钥名称不能超过 ${PUSH_KEY_NAME_MAX} 个字符`
  if (draft.scope === 'all' && !draft.confirmAll) return '允许选择任意已核验员工，请先勾选确认'
  if (draft.scope === 'whitelist' && draft.recipients.length === 0) return '白名单至少选择一位收件人'
  return null
}
