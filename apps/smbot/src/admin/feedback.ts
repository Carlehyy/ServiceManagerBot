/**
 * 意见反馈接口：用户侧提交 / 查询 / 删除 / 取图，管理侧列表 / 标记状态 / 待处理数。
 *
 * 契约（UI API）：
 * - POST   /api/feedback                                      { category, description, images:[{data,mime}] } => { ok:true, feedback }
 * - GET    /api/feedback/mine?page&pageSize                   => { ok:true, total, page, pageSize, items }
 * - DELETE /api/feedback/:id                                  => { ok:true }
 * - GET    /api/feedback/:id/images/:index                    => 图片二进制（inline）
 * - GET    /api/admin/feedback?status&category&page&pageSize  => { ok:true, total, page, pageSize, items }（每条带 user）
 * - PATCH  /api/admin/feedback/:id/status                     { status } => { ok:true, feedback }
 * - GET    /api/admin/feedback/pending-count                  => { ok:true, count }
 * - 错误统一 { ok:false, error, code }；限频另带 retryAfter（秒）。
 *
 * 安全口径：
 * - 用户侧只认 Cookie 会话账号（req.authUser，由全局钩子实时重查）：仅全局 Bearer 没有账号身份，一律 403；
 *   no-store、同源与首次改密门禁继承全局 preHandler。
 * - 提交（请求体最大 48 MiB）在读取请求体之前先过路由级 preParsing 门禁：身份、长度、并发名额与限频都在这里判定，
 *   被拒的请求不读请求体；处理器内保留同一套身份与校验作为纵深防御，但不再重复消费限频额度。
 * - 管理侧由处理器强制管理员会话（角色只认服务端落盘的 role）：普通成员与仅 Bearer 一律 403 admin_required。
 * - 请求体严格白名单；图片只按文件头识别 PNG / JPEG / WebP / GIF，不信客户端 mime，文件名由服务端生成。
 * - 归属隔离：查询、删除只作用于本人反馈；他人 ID 与不存在同形 404，不泄露是否存在。
 * - 每账号提交限频 10 次/小时、全进程并发提交最多 2 个（都挂在存储实例上，多端口实例共用）；
 *   通过门禁的请求占用一个名额，响应结束或连接中断时归还。
 * - 状态变更写审计：操作人、动作、目标（反馈 ID）与固定文案，不含反馈正文、图片与请求体。
 */
import type {
  FastifyInstance, FastifyReply, FastifyRequest,
  onRequestAbortHookHandler, onResponseHookHandler, preParsingHookHandler,
} from "fastify"
import fs from "node:fs"
import { log } from "../logger.js"
import type { DataMode } from "../paths.js"
import { recordAdminAudit } from "./audit.js"
import type { MemberAvatarRef } from "./profile-avatar-contract.js"
import { AuthService, isAdminUser, isSameOriginRequest, platformUserAccess, type AuthUser } from "./auth.js"
import { denyAccess, type AccessDenialCode } from "./platform-users.js"
import {
  FEEDBACK_CATEGORIES,
  FEEDBACK_DESCRIPTION_MAX,
  FEEDBACK_IMAGE_MAX_BYTES,
  FEEDBACK_IMAGES_MAX,
  FEEDBACK_STATUSES,
  FeedbackStore,
  FeedbackStoreWriteError,
  createFeedbackStore,
  detectImageMime,
  isFeedbackCategory,
  isFeedbackStatus,
  UUID_RE,
  type FeedbackCategory,
  type FeedbackRecord,
  type FeedbackStatus,
  type ImageMime,
} from "./feedback-store.js"

const SUBMIT_PATH = "/api/feedback"
/** 提交请求体上限：6 张图各 5 MiB，base64 膨胀 4/3 后约 40 MiB，留出 JSON 结构的余量。 */
const SUBMIT_BODY_LIMIT_BYTES = 48 * 1024 * 1024
/** 与 Fastify 默认的请求体超限错误体一致：路由门禁提前拒绝与解析中途超限返回同一形状，前端只需按状态码 413 处理。 */
const PAYLOAD_TOO_LARGE_BODY = {
  statusCode: 413, code: "FST_ERR_CTP_BODY_TOO_LARGE", error: "Payload Too Large", message: "Request body is too large",
}
const SESSION_REQUIRED_MESSAGE = "意见反馈需要登录会话（令牌方式不能使用）"
const DEFAULT_PAGE = 1
const DEFAULT_PAGE_SIZE = 20
const MAX_PAGE_SIZE = 100
const STATUS_BODY_LIMIT_BYTES = 1024
/** base64 正文（不含末尾填充）。 */
const BASE64_BODY_RE = /^[A-Za-z0-9+/]+$/
/** 单张图片的 base64 编码长度上限：先按长度粗判，避免为明显超限的数据做解码。 */
const MAX_BASE64_LENGTH = Math.ceil(FEEDBACK_IMAGE_MAX_BYTES / 3) * 4
/** 请求体的顶层字段与单个图片条目的字段：多出的键一律拒绝。 */
const SUBMISSION_KEYS: ReadonlySet<string> = new Set(["category", "description", "images"])
const IMAGE_KEYS: ReadonlySet<string> = new Set(["data", "mime"])
/** 与 checkDisplayName 同一套规则（去首尾空白、按 Unicode 码点计长、拒控制字符与行/段分隔符），但保留换行符。 */
const DESCRIPTION_FORBIDDEN = /[\p{Cc}\p{Zl}\p{Zp}]/u
const AUDIT_CATEGORY = "名单与策略"
const ACTION_STATUS_UPDATE = "feedback-status-update"
type AdminDenialCode = Exclude<AccessDenialCode, "login_required" | "session_required" | "origin_rejected">
/** 管理侧写请求被拒时进入审计的固定文案。 */
const ADMIN_DENIED_SCOPES: Record<AdminDenialCode, string> = {
  password_change_required: "尚未完成首次改密，拒绝修改意见反馈状态",
  admin_required: "非管理员，拒绝修改意见反馈状态",
}

export interface FeedbackImageView {
  index: number
  mime: ImageMime
  size: number
}

export interface FeedbackView {
  id: string
  category: FeedbackCategory
  description: string
  status: FeedbackStatus
  createdAt: string
  updatedAt: string
  resolvedAt: string | null
  images: FeedbackImageView[]
}

export interface AdminFeedbackView extends FeedbackView {
  user: { username: string; displayName: string | null; avatarRef?: MemberAvatarRef }
}

export interface FeedbackRouteDeps {
  baseDir: string
  dataMode: DataMode
  auth: AuthService
  /** 全局管理 Bearer 令牌：只用于识别“仅 Bearer”的请求，不因此授予访问权。 */
  token: string
  /** 存储与提交准入（限频窗口、并发名额）；多端口实例应共享同一个实例。缺省按数据模式落 data/ 下的文件。 */
  feedback?: FeedbackStore
  /**
   * 全局钩子的拒绝审计。提交门禁先于全局钩子执行，带身份的写请求在门禁被拒时沿用同一份审计，
   * 与被全局钩子拒绝时的记录保持一致。
   */
  auditDenied?: (req: FastifyRequest, route: string, code: AccessDenialCode) => void
}

type Parsed<T> = { ok: true; value: T } | { ok: false; code: string; error: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function fail(reply: FastifyReply, status: number, code: string, error: string) {
  return reply.code(status).send({ ok: false, error, code })
}

/** 归属校验失败时的统一错误：不区分「不存在」和「无权访问」，避免借接口探测他人的反馈。 */
const notFound = (reply: FastifyReply) => fail(reply, 404, "not_found", "意见反馈不存在或已被删除")

/** 存储故障的对外口径：固定文案与稳定 code，不回显底层异常或文件路径。 */
export function feedbackStoreFailure(cause: unknown): { status: number; code: string; message: string; scope: string } {
  return cause instanceof FeedbackStoreWriteError
    ? { status: 500, code: "feedback_store_write_failed", message: "意见反馈保存失败，请稍后重试", scope: "意见反馈存储写入失败" }
    : { status: 503, code: "feedback_store_unavailable", message: "意见反馈存储暂时不可用，请稍后重试", scope: "意见反馈存储不可用" }
}

function storeFailure(reply: FastifyReply, cause: unknown, note: string): FastifyReply {
  const failure = feedbackStoreFailure(cause)
  // 只记稳定 code，不记底层异常、路径或反馈内容。
  log("意见反馈", `${note}（${failure.code}）`)
  return fail(reply, failure.status, failure.code, failure.message)
}

export function feedbackViewOf(record: FeedbackRecord): FeedbackView {
  return {
    id: record.id,
    category: record.category,
    description: record.description,
    status: record.status,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    resolvedAt: record.resolvedAt,
    images: record.images.map((image, index) => ({ index, mime: image.mime, size: image.size })),
  }
}

function adminViewOf(record: FeedbackRecord, avatars: ReadonlyMap<number, MemberAvatarRef>): AdminFeedbackView {
  return { ...feedbackViewOf(record), user: { username: record.username, displayName: record.displayName, avatarRef: avatars.get(record.userId) } }
}

function parseDescription(raw: unknown): Parsed<string> {
  if (typeof raw !== "string") return { ok: false, code: "invalid_description", error: "问题描述必须是字符串" }
  const value = raw.trim()
  if (!value) return { ok: false, code: "invalid_description", error: "问题描述不能为空" }
  if (Array.from(value).length > FEEDBACK_DESCRIPTION_MAX) {
    return { ok: false, code: "invalid_description", error: `问题描述最多 ${FEEDBACK_DESCRIPTION_MAX} 个字符` }
  }
  // 换行符是唯一放行的控制字符：多行文本原样保存。
  if (DESCRIPTION_FORBIDDEN.test(value.replaceAll("\n", ""))) {
    return { ok: false, code: "invalid_description", error: "问题描述不能包含控制字符" }
  }
  return { ok: true, value }
}

/** 标准 base64：长度是 4 的倍数，填充只能是末尾的 = 或 ==，正文里不得再出现 =。 */
function isStandardBase64(value: string): boolean {
  if (value.length === 0 || value.length % 4 !== 0) return false
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0
  return BASE64_BODY_RE.test(value.slice(0, value.length - padding))
}

const IMAGE_TOO_LARGE_MESSAGE = `单张图片不能超过 ${FEEDBACK_IMAGE_MAX_BYTES / 1024 / 1024} MB`

function parseImage(raw: unknown): Parsed<{ mime: ImageMime; data: Buffer }> {
  const invalid = (error: string): Parsed<{ mime: ImageMime; data: Buffer }> => ({ ok: false, code: "invalid_image", error })
  if (!isRecord(raw) || Object.keys(raw).some((key) => !IMAGE_KEYS.has(key))) return invalid("图片条目只能是 { data, mime }")
  if (typeof raw.data !== "string") return invalid("图片数据必须是 base64 字符串")
  // 先按编码长度粗判：明显超限的数据不再做 base64 字符扫描与解码。
  if (raw.data.length > MAX_BASE64_LENGTH) return { ok: false, code: "image_too_large", error: IMAGE_TOO_LARGE_MESSAGE }
  if (!isStandardBase64(raw.data)) return invalid("图片数据必须是 base64 字符串")
  if (typeof raw.mime !== "string") return invalid("图片缺少 mime")
  const data = Buffer.from(raw.data, "base64")
  if (data.length > FEEDBACK_IMAGE_MAX_BYTES) return { ok: false, code: "image_too_large", error: IMAGE_TOO_LARGE_MESSAGE }
  // 类型只认文件头：客户端声明的 mime 仅作结构校验，不参与判定，也不落盘。
  const mime = detectImageMime(data)
  if (!mime) return invalid("只支持 PNG、JPEG、WebP、GIF 图片")
  return { ok: true, value: { mime, data } }
}

interface SubmissionInput {
  category: FeedbackCategory
  description: string
  images: { mime: ImageMime; data: Buffer }[]
}

function parseSubmission(body: unknown): Parsed<SubmissionInput> {
  if (!isRecord(body)) return { ok: false, code: "invalid_request", error: "请求体格式不正确" }
  if (Object.keys(body).some((key) => !SUBMISSION_KEYS.has(key))) return { ok: false, code: "invalid_request", error: "请求体包含不允许的字段" }
  if (!isFeedbackCategory(body.category)) {
    return { ok: false, code: "invalid_category", error: `category 只能是 ${FEEDBACK_CATEGORIES.join("、")}` }
  }
  const description = parseDescription(body.description)
  if (!description.ok) return description
  const rawImages = body.images === undefined ? [] : body.images
  if (!Array.isArray(rawImages)) return { ok: false, code: "invalid_request", error: "images 必须是数组" }
  if (rawImages.length > FEEDBACK_IMAGES_MAX) return { ok: false, code: "too_many_images", error: `最多上传 ${FEEDBACK_IMAGES_MAX} 张图片` }
  const images: SubmissionInput["images"] = []
  for (const raw of rawImages) {
    const image = parseImage(raw)
    if (!image.ok) return image
    images.push(image.value)
  }
  return { ok: true, value: { category: body.category, description: description.value, images } }
}

/** 与热点话题接口同一口径：只认十进制正整数，缺省取 fallback；其余（空串、小数、负数、数组）一律非法。 */
function positiveInteger(raw: unknown, fallback: number): number | null {
  if (raw === undefined) return fallback
  if (typeof raw !== "string" || !/^[1-9]\d*$/.test(raw)) return null
  const value = Number(raw)
  return Number.isSafeInteger(value) ? value : null
}

interface Paging {
  page: number
  pageSize: number
}

function parsePagination(query: unknown): Parsed<Paging> {
  const q: Record<string, unknown> = isRecord(query) ? query : {}
  const page = positiveInteger(q.page, DEFAULT_PAGE)
  const pageSize = positiveInteger(q.pageSize, DEFAULT_PAGE_SIZE)
  if (page === null || pageSize === null || pageSize > MAX_PAGE_SIZE) {
    return { ok: false, code: "invalid_pagination", error: "分页参数无效" }
  }
  return { ok: true, value: { page, pageSize } }
}

/** 管理侧筛选：空串视为不筛选；其余取值必须在枚举内。 */
function parseFilters(query: unknown): Parsed<{ status?: FeedbackStatus; category?: FeedbackCategory }> {
  const q: Record<string, unknown> = isRecord(query) ? query : {}
  const { status, category } = q
  if (status !== undefined && status !== "" && !isFeedbackStatus(status)) {
    return { ok: false, code: "invalid_status", error: `status 只能是 ${FEEDBACK_STATUSES.join("、")}` }
  }
  if (category !== undefined && category !== "" && !isFeedbackCategory(category)) {
    return { ok: false, code: "invalid_category", error: `category 只能是 ${FEEDBACK_CATEGORIES.join("、")}` }
  }
  return {
    ok: true,
    value: {
      ...(isFeedbackStatus(status) ? { status } : {}),
      ...(isFeedbackCategory(category) ? { category } : {}),
    },
  }
}

function paged<T>(items: T[], paging: Paging): { ok: true; total: number; page: number; pageSize: number; items: T[] } {
  const start = (paging.page - 1) * paging.pageSize
  return { ok: true, total: items.length, page: paging.page, pageSize: paging.pageSize, items: items.slice(start, start + paging.pageSize) }
}

/** 路径里的反馈 ID：不是 UUID 的值不可能对应任何反馈，调用方按不存在处理。 */
function idOf(req: FastifyRequest): string | null {
  const raw = (req.params as Record<string, unknown>).id
  return typeof raw === "string" && UUID_RE.test(raw) ? raw : null
}

/** 图片下标：只认非负整数的十进制写法；是否在范围内由调用方按记录判断。 */
function indexOf(req: FastifyRequest): number | null {
  const raw = (req.params as Record<string, unknown>).index
  if (typeof raw !== "string" || !/^(0|[1-9]\d{0,2})$/.test(raw)) return null
  return Number(raw)
}

/**
 * 用户侧身份：只认 Cookie 会话账号。仅全局 Bearer 没有账号身份，不能提交或查看意见反馈。
 * Bearer 与会话同时携带时全局钩子会提前放行，这里补上与纯会话一致的首次改密门禁。
 */
function sessionUser(req: FastifyRequest, reply: FastifyReply): AuthUser | null {
  const user = req.authUser
  if (!user) {
    reply.code(403).send({ ok: false, error: SESSION_REQUIRED_MESSAGE, code: "session_required" })
    return null
  }
  if (user.mustChangePassword) {
    denyAccess(reply, "password_change_required")
    return null
  }
  return user
}

/** 管理侧身份：必须是已完成首次改密的管理员会话；普通成员与仅 Bearer 都按 admin_required 拒绝。 */
function adminAccess(req: FastifyRequest): { user: AuthUser } | { denial: AdminDenialCode } {
  const user = req.authUser
  if (user?.mustChangePassword) return { denial: "password_change_required" }
  return user !== null && isAdminUser(user) ? { user } : { denial: "admin_required" }
}

export function registerFeedbackRoutes(app: FastifyInstance, deps: FeedbackRouteDeps): void {
  const store = deps.feedback ?? createFeedbackStore(deps.baseDir, deps.dataMode)
  // 请求体解析阶段的错误（超限 413、JSON 语法错误）早于全局钩子，这里保证这些响应同样 no-store。
  const noStore = async (_req: FastifyRequest, reply: FastifyReply) => {
    reply.header("cache-control", "no-store")
  }
  const audit = (operator: string, target: string, scope: string, allowed: boolean) =>
    recordAdminAudit({ baseDir: deps.baseDir, operator, category: AUDIT_CATEGORY, action: ACTION_STATUS_UPDATE, target, scope, allowed })

  /** 已占用提交名额的请求及其归还凭证；键是请求对象，请求结束后随对象一起回收。 */
  const admissions = new WeakMap<FastifyRequest, () => void>()
  /** 归还提交名额：没有凭证（被门禁拒绝或尚未放行的请求）时什么也不做；凭证本身幂等。 */
  const release = (req: FastifyRequest): void => {
    const giveBack = admissions.get(req)
    if (giveBack) admissions.delete(req)
    giveBack?.()
  }

  /**
   * 提交门禁：在读取请求体之前依次完成身份、长度、并发名额与限频判定。
   * 被拒的请求在这里直接应答并停止后续流程（不再调用 done），请求体不会被读入内存。
   * 并发名额有意排在限频之前：名额已满时不占用账号的提交次数。
   */
  const admissionGate: preParsingHookHandler = (req, reply, payload, done) => {
    try {
      // 与全局 preHandler 同一套会话解析：按 Cookie 实时重查会话，并把结果回填到请求上下文。
      const access = platformUserAccess(req, { auth: deps.auth, token: deps.token })
      const user = access.user
      if (!user) {
        return access.bearer
          ? reply.code(403).send({ ok: false, error: SESSION_REQUIRED_MESSAGE, code: "session_required" })
          : denyAccess(reply, "login_required")
      }
      // 以下两条与全局 preHandler 对写请求的判定一致；提前到这里只为不读请求体，被拒时同样进入审计。
      const denial: AccessDenialCode | null = user.mustChangePassword
        ? "password_change_required"
        : !access.bearer && !isSameOriginRequest(req) ? "origin_rejected" : null
      if (denial) {
        deps.auditDenied?.(req, SUBMIT_PATH, denial)
        return denyAccess(reply, denial)
      }
      // 只按客户端声明的长度提前拒绝；没有或伪造 content-length 的请求仍由解析阶段的字节上限兜住。
      const declared = req.headers["content-length"]
      if (typeof declared === "string" && Number(declared) > SUBMIT_BODY_LIMIT_BYTES) {
        return reply.code(413).send(PAYLOAD_TOO_LARGE_BODY)
      }
      const admission = store.admitSubmission(user.id)
      if (!admission.ok) {
        return admission.reason === "busy"
          ? fail(reply, 503, "feedback_busy", "反馈提交繁忙，请稍后再试")
          : reply.code(429).header("retry-after", String(admission.retryAfter))
            .send({ ok: false, error: `提交过于频繁，请 ${admission.retryAfter} 秒后再试`, code: "rate_limited", retryAfter: admission.retryAfter })
      }
      admissions.set(req, admission.release)
      // 兜底归还：请求体收完后、响应结束前连接断开时，请求不算 aborted（onRequestAbort 不触发），
      // 响应也不会 finish（onResponse 不触发）；res 的 close 在响应完成或连接中断时都会发出。
      reply.raw.once("close", () => release(req))
      return done(null, payload)
    } catch (error) {
      release(req)
      return done(error as Error)
    }
  }

  // 名额归还：响应结束（成功、校验失败、解析失败都走这里）与客户端中断各触发一次，凭证保证只扣减一次。
  const releaseOnResponse: onResponseHookHandler = (req, _reply, done) => {
    release(req)
    done()
  }
  const releaseOnAbort: onRequestAbortHookHandler = (req, done) => {
    release(req)
    done()
  }

  app.post(SUBMIT_PATH, {
    bodyLimit: SUBMIT_BODY_LIMIT_BYTES,
    onRequest: noStore,
    preParsing: admissionGate,
    onResponse: releaseOnResponse,
    onRequestAbort: releaseOnAbort,
  }, async (req, reply) => {
    const user = sessionUser(req, reply)
    if (!user) return reply
    // 身份与限频已在读取请求体之前判定（见 admissionGate）；这里保留身份复核作为纵深防御。
    const submission = parseSubmission(req.body)
    if (!submission.ok) return fail(reply, 400, submission.code, submission.error)
    try {
      const record = store.create({
        userId: user.id,
        username: user.username,
        displayName: user.displayName.trim() || null,
        category: submission.value.category,
        description: submission.value.description,
      }, submission.value.images)
      return { ok: true, feedback: feedbackViewOf(record) }
    } catch (cause) {
      return storeFailure(reply, cause, `提交未完成；操作人 ${user.username}`)
    }
  })

  app.get("/api/feedback/mine", { onRequest: noStore }, async (req, reply) => {
    const user = sessionUser(req, reply)
    if (!user) return reply
    const paging = parsePagination(req.query)
    if (!paging.ok) return fail(reply, 400, paging.code, paging.error)
    try {
      return paged(store.list({ userId: user.id }).map(feedbackViewOf), paging.value)
    } catch (cause) {
      return storeFailure(reply, cause, "查询本人的意见反馈未完成")
    }
  })

  app.delete("/api/feedback/:id", { onRequest: noStore }, async (req, reply) => {
    const user = sessionUser(req, reply)
    if (!user) return reply
    const id = idOf(req)
    if (id === null) return notFound(reply)
    try {
      // 只作用于本人的反馈；他人 ID 与不存在同形 404。
      return store.remove(id, user.id) ? { ok: true } : notFound(reply)
    } catch (cause) {
      return storeFailure(reply, cause, "删除意见反馈未完成")
    }
  })

  app.get("/api/feedback/:id/images/:index", { onRequest: noStore }, async (req, reply) => {
    const user = sessionUser(req, reply)
    if (!user) return reply
    const id = idOf(req)
    const index = indexOf(req)
    if (id === null || index === null) return notFound(reply)
    try {
      // 本人或管理员可取；其他身份与不存在同形 404，不泄露反馈是否存在。
      const record = store.findById(id)
      if (!record || (record.userId !== user.id && !isAdminUser(user))) return notFound(reply)
      const image = record.images[index]
      if (!image) return notFound(reply)
      const file = store.imagePath(image)
      let data: Buffer
      try {
        const stat = fs.statSync(file)
        // 完整性只比对文件大小与落盘时记录的是否一致：能发现截断或被换成不同大小的文件；
        // 不做内容哈希，同尺寸的篡改发现不了。
        if (!stat.isFile() || stat.size !== image.size) return notFound(reply)
        data = fs.readFileSync(file)
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code === "ENOENT") return notFound(reply)
        throw cause
      }
      // 类型只用落盘时按文件头判定的结果；禁止浏览器嗅探，也不允许缓存。
      return reply
        .header("content-type", image.mime)
        .header("content-disposition", "inline")
        .header("x-content-type-options", "nosniff")
        .send(data)
    } catch (cause) {
      return storeFailure(reply, cause, "读取意见反馈图片未完成")
    }
  })

  app.get("/api/admin/feedback", { onRequest: noStore }, async (req, reply) => {
    const access = adminAccess(req)
    if ("denial" in access) return denyAccess(reply, access.denial)
    const filters = parseFilters(req.query)
    if (!filters.ok) return fail(reply, 400, filters.code, filters.error)
    const paging = parsePagination(req.query)
    if (!paging.ok) return fail(reply, 400, paging.code, paging.error)
    try {
      const avatars = deps.auth.memberAvatarRefs(access.user.id)
      return paged(store.list(filters.value).map(record => adminViewOf(record, avatars)), paging.value)
    } catch (cause) {
      return storeFailure(reply, cause, "查询意见反馈列表未完成")
    }
  })

  app.patch("/api/admin/feedback/:id/status", { bodyLimit: STATUS_BODY_LIMIT_BYTES, onRequest: noStore }, async (req, reply) => {
    const access = adminAccess(req)
    if ("denial" in access) {
      // 只审计带身份的写请求被拒：匿名请求不落审计，避免未认证流量无成本地放大审计文件。
      const operator = req.authUser?.username ?? (req.adminBearer ? "bearer-token" : "")
      if (operator) audit(operator, "-", ADMIN_DENIED_SCOPES[access.denial], false)
      return denyAccess(reply, access.denial)
    }
    const operator = access.user.username
    const raw = idOf(req)
    if (raw === null) {
      // 审计目标只取格式正确的 ID；其它输入不进入审计。
      audit(operator, "-", "反馈 ID 无效，拒绝修改处理状态", false)
      return notFound(reply)
    }
    const target = raw
    const status = isRecord(req.body) && Object.keys(req.body).every((key) => key === "status") ? req.body.status : undefined
    if (status === undefined) {
      audit(operator, target, "请求体格式不正确，拒绝修改处理状态", false)
      return fail(reply, 400, "invalid_request", "请求体必须是 { status }")
    }
    if (!isFeedbackStatus(status)) {
      audit(operator, target, "处理状态取值无效，拒绝修改", false)
      return fail(reply, 400, "invalid_status", `status 只能是 ${FEEDBACK_STATUSES.join("、")}`)
    }
    try {
      const result = store.setStatus(raw, status)
      if (!result) {
        audit(operator, target, "意见反馈不存在，未修改处理状态", false)
        return notFound(reply)
      }
      audit(operator, target, result.changed ? `标记意见反馈处理状态：${status}` : "处理状态未变化，未写入", true)
      return { ok: true, feedback: adminViewOf(result.record, deps.auth.memberAvatarRefs(access.user.id)) }
    } catch (cause) {
      const failure = feedbackStoreFailure(cause)
      audit(operator, target, `${failure.scope}，未修改处理状态`, false)
      return storeFailure(reply, cause, `修改处理状态未完成；操作人 ${operator}`)
    }
  })

  app.get("/api/admin/feedback/pending-count", { onRequest: noStore }, async (req, reply) => {
    const access = adminAccess(req)
    if ("denial" in access) return denyAccess(reply, access.denial)
    try {
      return { ok: true, count: store.countPending() }
    } catch (cause) {
      return storeFailure(reply, cause, "统计待处理意见反馈未完成")
    }
  })
}
