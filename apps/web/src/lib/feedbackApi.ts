import type { MemberAvatarRef } from '../../../smbot/src/admin/profile-avatar-contract'
import { api, ApiError } from '@/lib/api'
import {
  DESCRIPTION_MAX,
  MAX_FEEDBACK_IMAGES,
  MAX_IMAGE_MB,
  type FeedbackCategory,
  type FeedbackStatus,
} from '@/lib/feedback'

/**
 * 意见反馈接口封装：用户侧提交 / 我的反馈 / 删除 / 取图，管理侧列表 / 标记状态 / 待处理数。
 * 契约（与 apps/smbot/src/admin/feedback.ts 一致）：
 * - POST   /api/feedback                     { category, description, images:[{ data, mime }] } => { ok, feedback }
 * - GET    /api/feedback/mine?page&pageSize   => { ok, total, page, pageSize, items }
 * - DELETE /api/feedback/:id                  => { ok }（他人与不存在同形 404）
 * - GET    /api/feedback/:id/images/:index    => 图片二进制（Cookie 鉴权，本人或管理员）
 * - GET    /api/admin/feedback?status&category&page&pageSize => { ok, total, page, pageSize, items }
 * - PATCH  /api/admin/feedback/:id/status     { status } => { ok, feedback }
 * - GET    /api/admin/feedback/pending-count  => { ok, count }
 * 每条记录里的用户字段只是提交时的快照，页面不据此再查账号。
 */

/** 记录里的一张截图：索引用于拼取图地址，类型与大小只作展示。 */
export interface FeedbackImageMeta {
  index: number
  mime: string
  size: number
}

export interface FeedbackView {
  id: string
  category: FeedbackCategory
  description: string
  status: FeedbackStatus
  /** ISO 时间戳（毫秒精度），界面统一转本地时间展示。 */
  createdAt: string
  updatedAt: string
  resolvedAt: string | null
  images: FeedbackImageMeta[]
}

/** 管理侧的记录比用户侧多提交人身份；displayName 是提交时的快照，可能为空。 */
export interface AdminFeedbackView extends FeedbackView {
  user: { username: string; displayName: string | null; avatarRef?: MemberAvatarRef }
}

export interface FeedbackPage<T> {
  ok: true
  total: number
  page: number
  pageSize: number
  items: T[]
}

export interface CreateFeedbackInput {
  category: FeedbackCategory
  description: string
  /** 标准 base64（不含 data URL 前缀）；服务端按文件头复核类型。 */
  images: Array<{ data: string; mime: string }>
}

export interface AdminFeedbackQuery {
  status?: FeedbackStatus | ''
  category?: FeedbackCategory | ''
  page: number
  pageSize: number
}

/** 查询串只带非空筛选项：空串等同于不筛选，但不必让服务端解析空值。 */
function adminQuery(query: AdminFeedbackQuery): string {
  const params = new URLSearchParams({ page: String(query.page), pageSize: String(query.pageSize) })
  if (query.status) params.set('status', query.status)
  if (query.category) params.set('category', query.category)
  return params.toString()
}

/** 提交后待处理数会变，弹窗据此广播刷新（见 FEEDBACK_CHANGED_EVENT）。 */
export function submitFeedback(input: CreateFeedbackInput): Promise<{ ok: true; feedback: FeedbackView }> {
  return api<{ ok: true; feedback: FeedbackView }>('POST', '/api/feedback', input)
}

export function listMyFeedback(page: number, pageSize: number, signal?: AbortSignal): Promise<FeedbackPage<FeedbackView>> {
  const params = new URLSearchParams({ page: String(page), pageSize: String(pageSize) })
  return api<FeedbackPage<FeedbackView>>('GET', `/api/feedback/mine?${params}`, undefined, { signal })
}

export function deleteFeedback(id: string): Promise<{ ok: true }> {
  return api<{ ok: true }>('DELETE', `/api/feedback/${encodeURIComponent(id)}`)
}

/**
 * 截图的取图地址：走 Cookie 鉴权，不能加跨域参数。
 * 直接作为 img / 背景图的 src 使用，不经 fetch（避免把 blob 读进内存）。
 */
export function feedbackImageUrl(id: string, index: number): string {
  return `/api/feedback/${encodeURIComponent(id)}/images/${encodeURIComponent(String(index))}`
}

export function listAdminFeedback(query: AdminFeedbackQuery, signal?: AbortSignal): Promise<FeedbackPage<AdminFeedbackView>> {
  return api<FeedbackPage<AdminFeedbackView>>('GET', `/api/admin/feedback?${adminQuery(query)}`, undefined, { signal })
}

export function setFeedbackStatus(id: string, status: FeedbackStatus): Promise<{ ok: true; feedback: AdminFeedbackView }> {
  return api<{ ok: true; feedback: AdminFeedbackView }>('PATCH', `/api/admin/feedback/${encodeURIComponent(id)}/status`, { status })
}

/** 侧栏计数只取数字，失败时由调用方忽略：没有计数比弹错误提示更合适。 */
export function fetchPendingFeedbackCount(signal?: AbortSignal): Promise<number> {
  return api<{ ok: true; count: number }>('GET', '/api/admin/feedback/pending-count', undefined, { signal })
    .then(result => (typeof result.count === 'number' && Number.isFinite(result.count) ? Math.max(0, Math.trunc(result.count)) : 0))
}

/** 请求体超过 Fastify 的 bodyLimit：错误体不是 JSON，用户只需要知道怎么减小体积。 */
export const BODY_TOO_LARGE_MESSAGE = '提交内容过大，请减少截图数量或换更小的图片'

/** 稳定 code 的统一文案：提示说清“发生了什么、接下来做什么”，不回显服务端英文或文件路径。 */
const CODE_MESSAGES: Record<string, string> = {
  // Fastify 在解析请求体之前就拒绝，响应体是纯文本，只有 code 与 413 状态码可用。
  FST_ERR_CTP_BODY_TOO_LARGE: BODY_TOO_LARGE_MESSAGE,
  invalid_category: '请选择反馈类型',
  invalid_description: `描述不合法：最多 ${DESCRIPTION_MAX} 个字，且不能为空`,
  too_many_images: `最多添加 ${MAX_FEEDBACK_IMAGES} 张截图`,
  invalid_image: '截图格式不受支持，请换一张图片',
  image_too_large: `单张截图不能超过 ${MAX_IMAGE_MB} MB`,
  rate_limited: '提交过于频繁，请稍后再试',
  invalid_status: '处理状态取值无效，请刷新后重试',
  invalid_pagination: '分页参数无效，请刷新后重试',
  invalid_request: '请求格式不正确，请刷新后重试',
  not_found: '这条反馈不存在或已被删除',
  feedback_store_unavailable: '意见反馈暂时不可用，请稍后再试',
  feedback_store_write_failed: '意见反馈保存失败，请稍后再试',
  admin_required: '需要管理员权限才能查看用户反馈',
}

/**
 * 错误文案归一：已知 code 用固定文案；4xx 可用服务端提示；5xx 与服务中断网一律用调用方给的兜底文案。
 * 与 platformUsersApi 的 platformUserErrorMessage 同一套口径。
 */
export function feedbackErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    // 413 的错误体通常不是 JSON，没有 code 可查；状态码本身就是结论。
    if (error.status === 413) return BODY_TOO_LARGE_MESSAGE
    const mapped = error.code ? CODE_MESSAGES[error.code] : undefined
    if (mapped) return mapped
    if (error.status >= 500) return fallback
    const message = error.message?.trim()
    return message || fallback
  }
  if (error instanceof Error && !(error instanceof TypeError)) {
    const message = error.message.trim()
    return message || fallback
  }
  return fallback
}
