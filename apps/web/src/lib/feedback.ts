/**
 * 意见反馈的纯逻辑：分类 / 状态文案、描述与图片校验、时间与分页格式化。
 *
 * 与后端 feedback-store.ts 同一口径：类型只认 image/png、image/jpeg、image/webp、image/gif（服务端仍按文件头复核），
 * 单张不超过 5 MB，最多 6 张；描述按 Unicode 码点计长，上限 2000，换行是唯一放行的控制字符。
 * 这里不碰 DOM 与网络，弹窗与管理员页都从这里取规则，测试直接跑函数。
 */

export const FEEDBACK_CATEGORIES = ['issue', 'suggestion', 'other'] as const
export type FeedbackCategory = (typeof FEEDBACK_CATEGORIES)[number]

export const FEEDBACK_STATUSES = ['pending', 'resolved'] as const
export type FeedbackStatus = (typeof FEEDBACK_STATUSES)[number]

/** 分类在界面上的名称；顺序即下拉与筛选的展示顺序。 */
export const CATEGORY_LABELS: Record<FeedbackCategory, string> = { issue: '问题', suggestion: '建议', other: '其他' }
export const STATUS_LABELS: Record<FeedbackStatus, string> = { pending: '待处理', resolved: '已处理' }

/** 反馈类型默认选中「问题」：这是最常提交的一类。 */
export const DEFAULT_FEEDBACK_CATEGORY: FeedbackCategory = 'issue'

export const MAX_FEEDBACK_IMAGES = 6
/** 单张图片的字节上限，与服务端一致。 */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024
export const MAX_IMAGE_MB = MAX_IMAGE_BYTES / 1024 / 1024
/** 截图只经粘贴与拖拽进入（弹窗没有文件选择框），类型以 validateImageFile 为准。 */
export const ACCEPTED_IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const

/** 描述按 Unicode 码点计长，与后端的 Array.from().length 同一口径。 */
export const DESCRIPTION_MAX = 2000

export const FEEDBACK_PAGE_SIZE = 20
/** 反馈被提交、删除或改状态后广播：壳层的待处理计数与管理员列表据此刷新。 */
export const FEEDBACK_CHANGED_EVENT = 'smbot:feedback-changed'

/** 分类 / 状态的取值判断：请求参数与接口返回值都要先过一遍，未知值不进界面。 */
export function isFeedbackCategory(value: unknown): value is FeedbackCategory {
  return typeof value === 'string' && (FEEDBACK_CATEGORIES as readonly string[]).includes(value)
}

export function isFeedbackStatus(value: unknown): value is FeedbackStatus {
  return typeof value === 'string' && (FEEDBACK_STATUSES as readonly string[]).includes(value)
}

/**
 * 列表逐行重复的状态徽章（DESIGN.md「业务状态映射」的“列表里逐行重复的状态”列）：
 * 待处理是少数需要被看见的行，用 warning-light；已处理在列表里成片重复，用中性 outline——
 * success-light 只用于“创建成功”这类单处结论，不进入逐行重复的列表列（DESIGN.md:141、148）。
 * 我的反馈历史与管理员列表的状态列都走这个映射。
 */
export function statusBadgeVariant(status: FeedbackStatus): 'warning-light' | 'outline' {
  return status === 'resolved' ? 'outline' : 'warning-light'
}

/**
 * 只在单处出现一次的状态结论（管理员详情弹窗）：按“单处的结果性提示”列，
 * 已处理用 success-light、待处理用 warning-light（DESIGN.md:141）。
 */
export function statusDetailBadgeVariant(status: FeedbackStatus): 'warning-light' | 'success-light' {
  return status === 'resolved' ? 'success-light' : 'warning-light'
}

/** 描述长度：按 Unicode 码点计（首尾空白不计），与后端的 Array.from().length 同一口径。 */
export function descriptionLength(text: string): number {
  return Array.from(text.trim()).length
}

/** 描述的客户端校验：返回空串表示通过；换行放行，其余控制字符与行/段分隔符一律拒绝。 */
export function descriptionProblem(text: string): string {
  const trimmed = text.trim()
  if (!trimmed) return '请描述问题或建议'
  if (descriptionLength(trimmed) > DESCRIPTION_MAX) return `最多 ${DESCRIPTION_MAX} 个字`
  if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(trimmed.replaceAll('\n', ''))) return '描述不能包含控制字符'
  return ''
}

/** 校验通过、不在提交中才允许提交；有截图时一并带上。 */
export function canSubmitFeedback(input: { description: string; busy: boolean }): boolean {
  return !input.busy && !descriptionProblem(input.description)
}

/** 还能再加几张截图（不会小于 0）。 */
export function remainingImageSlots(currentCount: number): number {
  return Math.max(0, MAX_FEEDBACK_IMAGES - Math.max(0, currentCount))
}

export function canAddImages(currentCount: number, adding = 1): boolean {
  return adding > 0 && currentCount + adding <= MAX_FEEDBACK_IMAGES
}

/** 单张图片被拒的原因：与后端错误码同名，便于把提示文案放在一处。 */
export type ImageProblem = 'too_many_images' | 'unsupported_type' | 'image_too_large'

/**
 * 单张图片校验：顺序先看数量、再看类型、最后看体积，因此满 6 张时任何文件都只报“最多 6 张”。
 * 文件只读 type 与 size，不读内容——真正的类型由服务端按文件头复核。
 */
export function validateImageFile(file: { type: string; size: number }, currentCount: number): ImageProblem | null {
  if (currentCount >= MAX_FEEDBACK_IMAGES) return 'too_many_images'
  if (!(ACCEPTED_IMAGE_MIMES as readonly string[]).includes(file.type)) return 'unsupported_type'
  if (file.size > MAX_IMAGE_BYTES) return 'image_too_large'
  return null
}

/** 一次粘贴或拖拽可能要处理多个文件：按顺序接收，放不下的与被拒的一起记下原因。 */
export function acceptImageFiles<T extends { type: string; size: number }>(
  files: readonly T[],
  currentCount: number,
): { accepted: T[]; rejected: ImageProblem[] } {
  const accepted: T[] = []
  const rejected: ImageProblem[] = []
  for (const file of files) {
    const problem = validateImageFile(file, currentCount + accepted.length)
    if (problem) rejected.push(problem)
    else accepted.push(file)
  }
  return { accepted, rejected }
}

export function imageProblemMessage(problem: ImageProblem): string {
  switch (problem) {
    case 'too_many_images':
      return `最多添加 ${MAX_FEEDBACK_IMAGES} 张截图`
    case 'image_too_large':
      return `单张截图不能超过 ${MAX_IMAGE_MB} MB`
    default:
      return '只支持 PNG、JPEG、WebP、GIF 截图'
  }
}

/** 被拒原因拼成一句提示；同类原因只说一次，避免连贴多张时刷屏。 */
export function rejectionMessage(rejected: readonly ImageProblem[]): string {
  return [...new Set(rejected)].map(imageProblemMessage).join('；')
}

/** 本地时间（YYYY-MM-DD HH:mm）；时间戳无效时原样返回，界面上不会凭空出现 Invalid Date。 */
export function formatFeedbackTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 提交人在界面上的名称：优先显示名，没有时用工号。 */
export function feedbackAuthorName(user: { username: string; displayName?: string | null }): string {
  return user.displayName?.trim() || user.username
}

/** 总页数：空列表也算 1 页，分页控件不会出现「第 1 / 0 页」。 */
export function feedbackPageCount(total: number, pageSize: number): number {
  return Math.max(1, Math.ceil(Math.max(0, total) / Math.max(1, pageSize)))
}

/** 删除或筛选后当前页可能已不存在：调用方据此收敛到最后一页，而不是停在空页上。 */
export function clampFeedbackPage(page: number, total: number, pageSize: number): number {
  return Math.min(Math.max(1, page), feedbackPageCount(total, pageSize))
}

/**
 * File 转标准 base64（不含 data URL 前缀），与接口约定的 images[].data 一致。
 * 分块拼接二进制串，避免大图一次展开成几十万个参数。
 */
export async function fileToBase64(file: Blob): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  let binary = ''
  const chunkSize = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize))
  }
  return btoa(binary)
}

/** 预览来源：已提交反馈的历史截图，或写反馈里尚未提交的草稿截图。 */
export type FeedbackPreviewKind = 'history' | 'draft'

/** 预览返回去的视图：历史截图回我的反馈，草稿截图回写反馈。 */
export function previewBackView(kind: FeedbackPreviewKind): 'history' | 'compose' {
  return kind === 'history' ? 'history' : 'compose'
}

/** 预览返回后找回来源缩略图的键：历史用 `${feedbackId}:${index}`，草稿用 `draft:${index}`。 */
export function previewThumbnailKey(kind: FeedbackPreviewKind, feedbackId: string | null, index: number): string {
  return kind === 'history' ? `${feedbackId}:${index}` : `draft:${index}`
}

/** 预览视图的说明文案，告知「返回」会回到哪里。 */
export function previewHelpText(kind: FeedbackPreviewKind): string {
  return kind === 'history' ? '点「返回」回到我的反馈。' : '点「返回」回到写反馈。'
}
