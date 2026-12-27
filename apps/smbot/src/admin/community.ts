/**
 * 优秀实践接口：帖子（新建 / 列表 / 详情 / 保存 / 发布 / 下线 / 删除）与媒体（上传 / 读取）。
 *
 * 契约（UI API）：
 * - POST   /api/community/posts                              { title, doc, extras? } => { ok:true, post }
 * - GET    /api/community/posts?scope=all|mine|saved&status&keyword&topic&sort&weekly&page&pageSize => { ok:true, total, page, pageSize, items }
 * - GET    /api/community/materials                        资料目录，按公开附件分页，支持 keyword、sort、filter
 * - GET / PUT /api/community/material-saves              本人收藏的附件，按收藏时间分页或设置 { postId, mediaId, active }
 * - GET / PUT /api/admin/community/materials              仅管理员会话，设置 { postId, mediaId, revision, featured, pinned }
 * - GET    /api/community/posts/:id                          => { ok:true, post }（作者额外得到工作副本 draft）
 * - PUT    /api/community/posts/:id                          { title, doc, extras?, revision } => { ok:true, post }
 * - POST   /api/community/posts/:id/publish                  { revision } => { ok:true, post }
 * - POST   /api/community/posts/:id/unpublish                { revision } => { ok:true, post }
 * - DELETE /api/community/posts/:id                          => { ok:true }
 * - PUT    /api/community/posts/:id/reaction                 { kind, active } => { ok:true, social }
 * - GET / POST /api/community/posts/:id/comments             ?before= 或 { body, requestId }
 * - POST   /api/community/media?kind=image|audio|video|attachment       （请求体是文件原始字节）=> { ok:true, media }
 * - GET    /api/community/media/<两位>/<uuid>.<ext>          => 媒体文件（支持 Range，不缓存）
 * - 错误统一 { ok:false, error, code }；限频另带 retryAfter（秒）。
 *
 * 安全口径：
 * - 只认 Cookie 会话里的平台用户账号（role=user）：未登录 401、仅全局 Bearer 403 session_required、
 *   待首次改密 403、管理员账号 403 platform_user_required（管理员工作区没有这个页面）。
 * - 归属隔离：保存、发布、下线、删除与读取工作副本只作用于本人帖子，他人帖子与不存在同形 404。
 *   读者只能读到有对外版本的帖子，拿到的也是对外版本。
 * - 并发：写入必须带读取时的 revision，对不上返回 409 revision_conflict，不静默覆盖。
 * - 上传在读取请求体之前先过路由级 preParsing 门禁：身份、同源、声明长度、并发名额与配额都在这里判定，
 *   被拒的请求不读请求体。请求体边读边写盘，超过声明长度即停止写盘；类型只按文件头识别，不信客户端声明。
 * - 媒体读取：上传者本人，或被至少一篇已发布帖子引用；其余与不存在同形 404。禁止浏览器嗅探，不允许缓存。
 * - 日志只记动作与稳定 code，不记标题、正文、文件名与请求体。
 */
import type { MemberAvatarRef } from "./profile-avatar-contract.js"
import type {
  FastifyInstance, FastifyReply, FastifyRequest,
  onRequestAbortHookHandler, onResponseHookHandler, preParsingHookHandler,
} from "fastify"
import { randomUUID } from "node:crypto"
import fs, { createWriteStream, mkdirSync, statSync } from "node:fs"
import path from "node:path"
import type { OutgoingHttpHeaders } from "node:http"
import { Transform } from "node:stream"
import { pipeline } from "node:stream/promises"
import { log } from "../logger.js"
import { communityMediaDir, runtimeDataPath, type DataMode } from "../paths.js"
import { AuthService, isAdminUser, isSameOriginRequest, platformUserAccess, type AuthUser } from "./auth.js"
import { denyAccess, type AccessDenialCode } from "./platform-users.js"
import { attachmentName, matchesAttachment, parseExtras, topics, type PostExtras } from "./community-extras.js"
import { checkPostTitle, POST_ID_RE, sanitizePostDoc, PostDocError, type PostDoc } from "./post-doc.js"
import {
  CommunityStore, CommunityStoreWriteError,
  MEDIA_FILE_RE, SNIFF_LENGTH, detectMedia, isMediaKind, mediaSrcOf, postHasUnpublishedChanges, postStatusOf,
  type UploadKind, type MediaMime, type PostStatus, type PostSummaryRow, type PostWriteDenial, type PostWriteResult,
} from "./community-store.js"

export const POSTS_PATH = "/api/community/posts"
export const POST_ITEM_PATH = `${POSTS_PATH}/:id`
export const POST_PUBLISH_PATH = `${POSTS_PATH}/:id/publish`
export const POST_UNPUBLISH_PATH = `${POSTS_PATH}/:id/unpublish`
export const MEDIA_PATH = "/api/community/media"
export const MEDIA_ITEM_PATH = `${MEDIA_PATH}/:shard/:file`

/** 帖子写入请求体上限：正文规范化后最多 512 KiB，留出标题与 JSON 结构的余量。 */
const POST_BODY_LIMIT_BYTES = 768 * 1024
const ACTION_BODY_LIMIT_BYTES = 1024
const DEFAULT_PAGE = 1
const DEFAULT_PAGE_SIZE = 20
const MAX_PAGE_SIZE = 50
const KEYWORD_MAX = 50
/** 媒体的私有缓存时间：同一台电脑上 1 小时内重复打开同一篇帖子不重新下载。 */
export const MEDIA_CACHE_CONTROL = "no-store"
const SESSION_REQUIRED_MESSAGE = "优秀实践需要登录会话（令牌方式不能使用）"
const PLATFORM_USER_REQUIRED_MESSAGE = "优秀实践只对平台用户开放"
const NOT_FOUND_MESSAGE = "帖子不存在或已被删除"
const MEDIA_NOT_FOUND_MESSAGE = "媒体不存在或已被删除"
const UNSUPPORTED_MESSAGE = "不支持这个文件格式：图片支持 PNG、JPEG、WebP、GIF，音频支持 MP3、M4A、WAV、OGG，视频支持 MP4 和 WebM"
/**
 * 超过声明长度后继续读取的余量：读满这段就断开连接。
 * 余量内的数据只丢弃不落盘，客户端能正常收到 413；超出余量说明对方根本没打算按声明长度发送。
 */
const OVERFLOW_DRAIN_BYTES = 16 * 1024 * 1024

type Parsed<T> = { ok: true; value: T } | { ok: false; code: string; error: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function fail(reply: FastifyReply, status: number, code: string, error: string) {
  return reply.code(status).send({ ok: false, error, code })
}

/** 归属校验失败时的统一错误：不区分「不存在」和「无权访问」，避免借接口探测他人的帖子与媒体。 */
const notFound = (reply: FastifyReply) => fail(reply, 404, "not_found", NOT_FOUND_MESSAGE)
const mediaNotFound = (reply: FastifyReply) => fail(reply, 404, "not_found", MEDIA_NOT_FOUND_MESSAGE)

/** 存储故障的对外口径：固定文案与稳定 code，不回显底层异常或文件路径。 */
export function communityStoreFailure(cause: unknown): { status: number; code: string; message: string; scope: string } {
  return cause instanceof CommunityStoreWriteError
    ? { status: 500, code: "community_store_write_failed", message: "保存失败，请稍后重试", scope: "优秀实践存储写入失败" }
    : { status: 503, code: "community_store_unavailable", message: "优秀实践暂时不可用，请稍后重试", scope: "优秀实践存储不可用" }
}

function storeFailure(reply: FastifyReply, cause: unknown, note: string): FastifyReply {
  const failure = communityStoreFailure(cause)
  // 只记稳定 code，不记底层异常、路径或帖子内容。
  log("优秀实践", `${note}（${failure.code}）`)
  return fail(reply, failure.status, failure.code, failure.message)
}

/** 存储没起来（库打不开或版本高于当前服务）：全部接口按不可用应答，不影响平台其它功能。 */
const unavailable = (reply: FastifyReply) => fail(reply, 503, "community_store_unavailable", "优秀实践暂时不可用，请稍后重试")

// ───────────── 对外视图 ─────────────

export interface PostMediaCountsView { image: number; audio: number; video: number }

export interface PostView {
  downloads?: number
  extras: PostExtras | null
  social?: PostSummaryRow["social"]
  id: string
  title: string
  status: PostStatus
  /** 已发布的帖子上作者还有没发布的修改；读者视角恒为 false。 */
  hasUnpublishedChanges: boolean
  author: { displayName: string; avatarRef?: MemberAvatarRef }
  summary: string
  mediaCounts: PostMediaCountsView
  createdAt: string
  updatedAt: string
  publishedAt: string | null
}

export interface PostDetailView extends PostView {
  /** 读者看到的正文：有对外版本时是对外版本；作者看自己未发布的帖子时是工作副本。 */
  doc: PostDoc
  revision: number
  /** 作者的工作副本与版本号；读者没有。 */
  draft: { extras?: PostExtras; title: string; doc: PostDoc; revision: number } | null
}

export interface MediaView {
  id: string
  kind: UploadKind
  mime: MediaMime
  size: number
  /** 正文里引用的地址，也是 <img> / <video> / <audio> 的 src。 */
  src: string
}

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString())
const isoRequired = (ms: number): string => new Date(ms).toISOString()

function summaryView(row: PostSummaryRow, avatarRef?: MemberAvatarRef): PostView {
  return {
    id: row.id,
    ...(row.downloads === undefined ? {} : {downloads:row.downloads}),
    extras: row.extras,
    social: row.social,
    title: row.title,
    status: row.status,
    hasUnpublishedChanges: row.hasUnpublishedChanges,
    author: { displayName: row.authorName, avatarRef },
    summary: row.summary,
    mediaCounts: { image: row.imageCount, audio: row.audioCount, video: row.videoCount },
    createdAt: isoRequired(row.createdAt),
    updatedAt: isoRequired(row.updatedAt),
    publishedAt: iso(row.publishedAt),
  }
}

/** 详情视图需要的字段（存储层的完整记录满足它）。 */
type DetailSource = {
  id: string
  draftExtras: PostExtras | null
  publishedExtras: PostExtras | null
  draftTitle: string
  draftDoc: PostDoc
  publishedTitle: string | null
  publishedDoc: PostDoc | null
  ownerDisplayName: string
  summary: string
  imageCount: number
  audioCount: number
  videoCount: number
  revision: number
  createdAt: number
  updatedAt: number
  publishedAt: number | null
}

function detailView(post: DetailSource, avatarRef?: MemberAvatarRef): PostDetailView {
  const published = postStatusOf(post) === "published"
  return {
    id: post.id,
    extras: published ? post.publishedExtras : post.draftExtras,
    // 有对外版本时标题、摘要与正文都取对外版本；作者看自己未发布的帖子时取工作副本。
    title: published ? post.publishedTitle! : post.draftTitle,
    status: postStatusOf(post),
    hasUnpublishedChanges: published && postHasUnpublishedChanges(post),
    author: { displayName: post.ownerDisplayName, avatarRef },
    summary: published ? post.summary : "",
    mediaCounts: { image: post.imageCount, audio: post.audioCount, video: post.videoCount },
    createdAt: isoRequired(post.createdAt),
    updatedAt: isoRequired(post.updatedAt),
    publishedAt: iso(post.publishedAt),
    doc: published ? post.publishedDoc! : post.draftDoc,
    revision: post.revision,
    draft: { ...(post.draftExtras ? { extras: post.draftExtras } : {}), title: post.draftTitle, doc: post.draftDoc, revision: post.revision },
  }
}

export function mediaView(media: { id: string; kind: UploadKind; mime: MediaMime; size: number; file: string }): MediaView {
  return { id: media.id, kind: media.kind, mime: media.mime, size: media.size, src: mediaSrcOf(media) }
}

// ───────────── 请求解析 ─────────────

function positiveInteger(raw: unknown, fallback: number): number | null {
  if (raw === undefined) return fallback
  if (typeof raw !== "string" || !/^[1-9]\d*$/.test(raw)) return null
  const value = Number(raw)
  return Number.isSafeInteger(value) ? value : null
}

interface Paging { page: number; pageSize: number }

function parsePagination(query: unknown): Parsed<Paging> {
  const q: Record<string, unknown> = isRecord(query) ? query : {}
  const page = positiveInteger(q.page, DEFAULT_PAGE)
  const pageSize = positiveInteger(q.pageSize, DEFAULT_PAGE_SIZE)
  if (page === null || pageSize === null || pageSize > MAX_PAGE_SIZE) {
    return { ok: false, code: "invalid_pagination", error: "分页参数无效" }
  }
  return { ok: true, value: { page, pageSize } }
}

/** 列表范围：all 是所有人的已发布帖子（缺省），mine 是本人的全部帖子，saved 是本人收藏的已发布帖子。 */
function parseScope(raw: unknown): "all" | "mine" | "saved" | null {
  if (raw === undefined || raw === "") return "all"
  return raw === "all" || raw === "mine" || raw === "saved" ? raw : null
}

function parseKeyword(raw: unknown): Parsed<string> {
  if (raw === undefined || raw === "") return { ok: true, value: "" }
  if (typeof raw !== "string") return { ok: false, code: "invalid_keyword", error: "关键字必须是字符串" }
  const value = raw.trim().replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, "")
  if (Array.from(value).length > KEYWORD_MAX) {
    return { ok: false, code: "invalid_keyword", error: `关键字最多 ${KEYWORD_MAX} 个字符` }
  }
  return { ok: true, value }
}

/** 路径里的帖子 ID：不是 UUID 的值不可能对应任何帖子，调用方按不存在处理。 */
function postIdOf(req: FastifyRequest): string | null {
  const raw = (req.params as Record<string, unknown>).id
  return typeof raw === "string" && POST_ID_RE.test(raw) ? raw : null
}

function parseRevision(body: unknown): Parsed<number> {
  if (!isRecord(body) || Object.keys(body).some(key => key !== "revision")) {
    return { ok: false, code: "invalid_request", error: "请求体必须是 { revision }" }
  }
  const value = body.revision
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? { ok: true, value }
    : { ok: false, code: "invalid_request", error: "revision 必须是非负整数" }
}

interface PostInput { extras?: PostExtras; title: string; doc: PostDoc; revision?: number }

/** 新建与保存共用的请求体：字段白名单、标题校验、正文规范化。 */
function parsePostBody(body: unknown, withRevision: boolean): Parsed<PostInput> {
  if (!isRecord(body)) return { ok: false, code: "invalid_request", error: "请求体格式不正确" }
  const allowed: ReadonlySet<string> = new Set(["title", "doc", "extras", ...(withRevision ? ["revision"] : [])])
  if (Object.keys(body).some(key => !allowed.has(key))) return { ok: false, code: "invalid_request", error: "请求体包含不允许的字段" }
  const title = checkPostTitle(body.title)
  if (!title.ok) return title
  let doc: PostDoc
  try {
    doc = sanitizePostDoc(body.doc)
  } catch (error) {
    if (error instanceof PostDocError) return { ok: false, code: error.code, error: error.message }
    throw error
  }
  const extras = body.extras === undefined ? undefined : parseExtras(body.extras)
  if (extras === null) return { ok: false, code: "invalid_extras", error: "请检查场景、摘要、封面或附件信息" }
  if (!withRevision) return { ok: true, value: { title: title.value, doc, extras } }
  const revision = parseRevision({ revision: body.revision })
  if (!revision.ok) return revision
  return { ok: true, value: { title: title.value, doc, extras, revision: revision.value } }
}

const DENIALS: Record<PostWriteDenial, { status: number; error: string }> = {
  not_found: { status: 404, error: NOT_FOUND_MESSAGE },
  revision_conflict: { status: 409, error: "这篇帖子在别处已被修改，请重新打开后再试" },
  media_unavailable: { status: 400, error: "封面、附件或正文媒体已不可用，请移除或重新上传" },
  outline_only: {status:400,error:"请写下具体做法，正文不能只有提纲"},
  empty_draft: { status: 400, error: "请填写标题和正文后再发布" },
  pending_uploads: { status: 400, error: "还有图片或音视频没上传完成，等上传结束或移除后再发布" },
  not_published: { status: 409, error: "这篇帖子还没有发布" },
  rate_limited: { status: 429, error: "操作过于频繁，请稍后再试" },
}

/** 把存储层的写入结论换成响应：成功返回详情（含工作副本），被拒按原因给出状态码与固定文案。 */
function writeResult(reply: FastifyReply, result: PostWriteResult): FastifyReply {
  if (result.ok) return reply.send({ ok: true, post: detailView(result.post, "self") })
  const denial = DENIALS[result.reason]
  if (result.retryAfter === undefined) return fail(reply, denial.status, result.reason, denial.error)
  return reply.code(denial.status).header("retry-after", String(result.retryAfter))
    .send({ ok: false, error: denial.error, code: result.reason, retryAfter: result.retryAfter })
}

// ───────────── 身份 ─────────────

/**
 * 用户侧身份：只认 Cookie 会话账号。仅全局 Bearer 没有账号身份，不能使用优秀实践。
 * Bearer 与会话同时携带时全局钩子会提前放行，这里补上与纯会话一致的首次改密门禁。
 */
function sessionUser(req: FastifyRequest, reply: FastifyReply): AuthUser | null {
  const user = req.authUser
  if (!user) {
    fail(reply, 403, "session_required", SESSION_REQUIRED_MESSAGE)
    return null
  }
  if (user.mustChangePassword) {
    denyAccess(reply, "password_change_required")
    return null
  }
  return user
}

/** 平台用户身份：管理员账号不使用优秀实践（管理员工作区没有这个页面）。 */
function platformUser(req: FastifyRequest, reply: FastifyReply): AuthUser | null {
  const user = sessionUser(req, reply)
  if (!user) return null
  if (isAdminUser(user)) {
    fail(reply, 403, "platform_user_required", PLATFORM_USER_REQUIRED_MESSAGE)
    return null
  }
  return user
}

// ───────────── Range ─────────────

export type RangeResult = { start: number; end: number } | "unsatisfiable" | null

/**
 * 解析单区间的字节范围（RFC 9110）：没有 Range、格式不对或多区间返回 null（按整文件应答）；
 * 语法对但落在文件之外返回 unsatisfiable（416）。
 */
export function parseRange(header: string | undefined, size: number): RangeResult {
  if (header === undefined) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match) return null
  const startText = match[1] ?? ""
  const endText = match[2] ?? ""
  if (startText === "" && endText === "") return null
  if (startText === "") {
    // 后缀范围：最后 N 个字节。
    const suffix = Number(endText)
    return suffix === 0 || size === 0 ? "unsatisfiable" : { start: Math.max(0, size - suffix), end: size - 1 }
  }
  const start = Number(startText)
  if (start >= size) return "unsatisfiable"
  if (endText === "") return { start, end: size - 1 }
  const end = Math.min(Number(endText), size - 1)
  return end < start ? null : { start, end }
}

// ───────────── 路由 ─────────────

export interface CommunityRouteDeps {
  baseDir: string
  dataMode: DataMode
  auth: AuthService
  /** 全局管理 Bearer 令牌：只用于识别“仅 Bearer”的请求，不因此授予访问权。 */
  token: string
  /** 帖子与媒体存储；多端口实例应共享同一个实例。缺省按数据模式落 data/ 下；null 表示存储起不来，全部接口 503。 */
  community?: CommunityStore | null
  /** 上传门禁被拒时的审计，与全局钩子拒绝时的记录保持一致。 */
  auditDenied?: (req: FastifyRequest, route: string, code: AccessDenialCode) => void
}

export function registerCommunityRoutes(app: FastifyInstance, deps: CommunityRouteDeps): void {
  const store = deps.community === undefined
    ? new CommunityStore(runtimeDataPath(deps.baseDir, "community", deps.dataMode), communityMediaDir(deps.baseDir, deps.dataMode))
    : deps.community
  // 由调用方注入的连接可能仍在服务另一个端口，由创建方统一关闭。
  if (deps.community === undefined && store) app.addHook("onClose", async () => store.close())
  // 请求体解析阶段的错误（超限 413、JSON 语法错误）早于全局钩子，这里保证这些响应同样 no-store。
  const noStore = async (_req: FastifyRequest, reply: FastifyReply) => {
    reply.header("cache-control", "no-store")
  }

  app.route({
    method:["GET","PUT"], url:"/api/admin/community/weekly", onRequest:noStore,bodyLimit:16384,
    handler:async(req,reply)=>{
      const user=sessionUser(req,reply)
      if(!user)return reply
      if(!isAdminUser(user))return fail(reply,403,"admin_required","仅管理员可配置周话题")
      if(!store)return unavailable(reply)
      try{
        if(req.method==="GET")return {ok:true,...store.weekly()}
        const input=req.body
        if(!isRecord(input)||typeof input.revision!=="number"||!Number.isSafeInteger(input.revision)||input.revision<0||
          !Array.isArray(input.questions)||input.questions.length<1||input.questions.length>12||
          input.questions.some(q=>typeof q!=="string"||!q.trim()||q.length>100||/[\r\n]/.test(q)))
          return fail(reply,400,"invalid_question","请设置 1 到 12 个话题，每个最多 100 字")
        const saved=store.saveWeekly(input.questions.map(q=>q.trim()),input.revision)
        return saved?{ok:true,...saved}:fail(reply,409,"revision_conflict","话题已被修改，请重新加载")
      }catch(cause){return storeFailure(reply,cause,"周话题配置失败")}
    }
  })
  for (const admin of [false, true]) {
    const path = admin ? "/api/admin/community/materials" : "/api/community/materials"
    app.get(path, { onRequest: noStore }, async (req, reply) => {
      const user = admin ? sessionUser(req, reply) : platformUser(req, reply)
      if (!user) return reply
      if (admin && !isAdminUser(user)) return fail(reply, 403, "admin_required", "仅管理员可管理资料")
      if (!store) return unavailable(reply)
      const q = isRecord(req.query) ? req.query : {}
      const paging = parsePagination(q)
      const keyword = parseKeyword(q.keyword)
      if (!paging.ok) return fail(reply, 400, paging.code, paging.error)
      if (!keyword.ok) return fail(reply, 400, keyword.code, keyword.error)
      const { sort = "recommended", filter = "all" } = q
      if ((sort !== "recommended" && sort !== "downloads" && sort !== "latest") ||
          (filter !== "all" && filter !== "featured" && filter !== "pinned") ||
          !Number.isSafeInteger(paging.value.page * paging.value.pageSize))
        return fail(reply, 400, "invalid_filter", "资料筛选条件无效")
      try {
        return { ok: true, ...paging.value, ...store.materials(paging.value, keyword.value, sort, filter, admin ? undefined : user.id) }
      } catch (cause) { return storeFailure(reply, cause, "读取资料失败") }
    })
  }

  const savesPath = "/api/community/material-saves"
  app.get(savesPath, { onRequest: noStore }, async (req, reply) => {
    const user = platformUser(req, reply)
    if (!user) return reply
    if (!store) return unavailable(reply)
    const q = isRecord(req.query) ? req.query : {}
    const paging = parsePagination(q)
    const keyword = parseKeyword(q.keyword)
    if (!paging.ok) return fail(reply, 400, paging.code, paging.error)
    if (!keyword.ok) return fail(reply, 400, keyword.code, keyword.error)
    if (!Number.isSafeInteger(paging.value.page * paging.value.pageSize))
      return fail(reply, 400, "invalid_page", "页码无效")
    try {
      return { ok: true, ...paging.value, ...store.savedMaterials(user.id, paging.value, keyword.value), savedCounts: store.savedCounts(user.id) }
    } catch (cause) { return storeFailure(reply, cause, "读取收藏资料失败") }
  })

  app.put(savesPath, { onRequest: noStore, bodyLimit: 2048 }, async (req, reply) => {
    const user = platformUser(req, reply)
    if (!user) return reply
    if (!isSameOriginRequest(req)) return denyAccess(reply, "origin_rejected")
    if (!store) return unavailable(reply)
    const data = isRecord(req.body) ? req.body : {}
    const { postId, mediaId, active } = data
    if (typeof postId !== "string" || !POST_ID_RE.test(postId) || typeof mediaId !== "string" || !POST_ID_RE.test(mediaId) ||
        typeof active !== "boolean" || Object.keys(data).length !== 3)
      return fail(reply, 400, "invalid_request", "收藏操作无效")
    try {
      if (!store.saveMaterial(user.id, postId, mediaId, active)) return fail(reply, 404, "not_found", "该资料已不在发布列表中")
      return { ok: true }
    } catch (cause) { return storeFailure(reply, cause, "更新收藏资料失败") }
  })

  app.put("/api/admin/community/materials", { onRequest: noStore, bodyLimit: 2048 }, async (req, reply) => {
    const user = sessionUser(req, reply)
    if (!user) return reply
    if (!isAdminUser(user)) return fail(reply, 403, "admin_required", "仅管理员可管理资料")
    if (!isSameOriginRequest(req)) return denyAccess(reply, "origin_rejected")
    if (!store) return unavailable(reply)
    const data = isRecord(req.body) ? req.body : {}
    const { postId, mediaId, revision, featured, pinned } = data
    if (typeof postId !== "string" || !POST_ID_RE.test(postId) || typeof mediaId !== "string" || !POST_ID_RE.test(mediaId) ||
        typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0 ||
        typeof featured !== "boolean" || typeof pinned !== "boolean" || Object.keys(data).length !== 5)
      return fail(reply, 400, "invalid_request", "资料或操作无效")
    try {
      const result = store.curateMaterial(postId, mediaId, revision, featured, pinned)
      if (result === "missing") return fail(reply, 404, "not_found", "该资料已不在发布列表中")
      if (result === "conflict") return fail(reply, 409, "revision_conflict", "资料设置已更新，请刷新后重试")
      return { ok: true }
    } catch (cause) { return storeFailure(reply, cause, "资料设置未保存") }
  })

  app.get("/api/community/weekly",{onRequest:noStore},async(req,reply)=>{
    if(!platformUser(req,reply))return reply
    if(!store)return unavailable(reply)
    try{return {ok:true,question:store.weekly().question}}catch(cause){return storeFailure(reply,cause,"读取周话题失败")}
  })

  app.post(POSTS_PATH, { bodyLimit: POST_BODY_LIMIT_BYTES, onRequest: noStore }, async (req, reply) => {
    const user = platformUser(req, reply)
    if (!user) return reply
    if (!store) return unavailable(reply)
    const input = parsePostBody(req.body, false)
    if (!input.ok) return fail(reply, 400, input.code, input.error)
    try {
      return writeResult(reply, store.createPost({ id: user.id, username: user.username, displayName: user.displayName }, input.value))
    } catch (cause) {
      return storeFailure(reply, cause, `新建帖子未完成；操作人 ${user.username}`)
    }
  })

  app.get(POSTS_PATH, { onRequest: noStore }, async (req, reply) => {
    const user = platformUser(req, reply)
    if (!user) return reply
    if (!store) return unavailable(reply)
    const query: Record<string, unknown> = isRecord(req.query) ? req.query : {}
    const scope = parseScope(query.scope)
    const keyword = parseKeyword(query.keyword)
    const paging = parsePagination(req.query)
    if (scope === null) return fail(reply, 400, "invalid_scope", "scope 只能是 all、mine 或 saved")
    if (!keyword.ok) return fail(reply, 400, keyword.code, keyword.error)
    if (!paging.ok) return fail(reply, 400, paging.code, paging.error)
    try {
      const { status, topic = "", sort = "latest", weekly = "0" } = query
      if (status !== undefined && (scope !== "mine" || (status !== "draft" && status !== "published" && status !== "unpublished")))
        return fail(reply, 400, "invalid_filter", "创作状态无效")
      if (typeof topic !== "string" || (topic && !topics.includes(topic)) ||
          typeof sort !== "string" || !["recommended","hot","latest"].includes(sort) || (weekly !== "1" && weekly !== "0"))
        return fail(reply, 400, "invalid_filter", "筛选条件无效")
      const page = store.feed(user.id, scope, paging.value, keyword.value, topic, sort, weekly === "1", status)
      const avatars = deps.auth.memberAvatarRefs(user.id)
      const media = scope === "saved" ? store.savedMediaIds(user.id, page.items.map(row => row.id)) : undefined
      const highlights = query.highlights === "1" ? store.highlights(user.id) : undefined
      return {
        ok: true, total: page.total, page: paging.value.page, pageSize: paging.value.pageSize,
        savedCounts: scope === "saved" ? store.savedCounts(user.id) : undefined,
        items: page.items.map(row => ({
          ...summaryView(row, avatars.get(row.ownerId)),
          savedMediaIds: media ? media.get(row.id) ?? [] : undefined,
        })),
        highlights: highlights && {
          ...highlights,
          authors: highlights.authors.map(({ ownerId, name, count }) => ({ name, count, avatarRef: avatars.get(Number(ownerId)) })),
        },
      }
    } catch (cause) {
      return storeFailure(reply, cause, "查询帖子列表未完成")
    }
  })

  app.get(POST_ITEM_PATH, { onRequest: noStore }, async (req, reply) => {
    const user = platformUser(req, reply)
    if (!user) return reply
    if (!store) return unavailable(reply)
    const id = postIdOf(req)
    if (id === null) return notFound(reply)
    try {
      // 本人取完整记录（带工作副本）；其他人只取有对外版本的记录，且不返回草稿。
      const own = store.postById(id, user.id)
      const post = own ?? store.publishedPostById(id)
      if (!post) return notFound(reply)
      const view = detailView(post, own ? "self" : deps.auth.memberAvatarRefs(user.id).get(post.ownerId))
      if (!own) view.draft = null
      const savedMediaIds = view.status === "published" && view.extras?.attachments.length
        ? store.savedMediaIds(user.id, [id]).get(id) ?? [] : undefined
      return { ok: true, post: { ...view, savedMediaIds, social: store.social(id, user.id) } }
    } catch (cause) {
      return storeFailure(reply, cause, "读取帖子未完成")
    }
  })

  app.put(`${POST_ITEM_PATH}/reaction`, { onRequest: noStore, bodyLimit: ACTION_BODY_LIMIT_BYTES }, async (req, reply) => {
    const user = platformUser(req, reply)
    if (!user) return reply
    if (!store) return unavailable(reply)
    const id = postIdOf(req)
    if (!id) return notFound(reply)
    const input = req.body
    if (!isRecord(input) || (input.kind !== "like" && input.kind !== "save") ||
        typeof input.active !== "boolean" || Object.keys(input).length !== 2)
      return fail(reply, 400, "invalid_request", "请选择点赞或收藏")
    try {
      const social = store.react(id, user.id, input.kind, input.active)
      return social ? { ok: true, social } : notFound(reply)
    } catch (cause) { return storeFailure(reply, cause, "更新互动未完成") }
  })

  app.route({
    method: ["GET", "POST"], url: `${POST_ITEM_PATH}/comments`, onRequest: noStore, bodyLimit: 8192,
    handler: async (req, reply) => {
      const user = platformUser(req, reply)
      if (!user) return reply
      if (!store) return unavailable(reply)
      const id = postIdOf(req)
      if (!id) return notFound(reply)
      const before = positiveInteger(isRecord(req.query) ? req.query.before : undefined, Number.MAX_SAFE_INTEGER)
      if (!before) return fail(reply, 400, "invalid_request", "评论位置无效")
      let add
      if (req.method === "POST") {
        const input = req.body
        if (!isRecord(input) || typeof input.body !== "string" || !input.body.trim() || input.body.length > 800 ||
            typeof input.requestId !== "string" || !POST_ID_RE.test(input.requestId) || Object.keys(input).some(key=>!["body","requestId","replyTo"].includes(key)) ||
            (input.replyTo !== undefined && (typeof input.replyTo !== "number" || !Number.isSafeInteger(input.replyTo) || input.replyTo<=0)))
          return fail(reply, 400, "invalid_comment", "请填写 1 到 800 字的评论")
        add = { user, body: input.body.trim(), requestId: input.requestId,replyTo:input.replyTo }
      }
      try {
        const page = store.comments(id, user.id,before, add)
        if (!page) return notFound(reply)
        const avatars = deps.auth.memberAvatarRefs(user.id)
        const items = page.items.map(({ userId, ...item }) => ({ ...item, avatarRef: avatars.get(Number(userId)) }))
        return { ok: true, ...page, items }
      } catch (cause) { return storeFailure(reply, cause, "处理评论未完成") }
    },
  })

  app.delete(`${POST_ITEM_PATH}/comments/:commentId`,{onRequest:noStore},async(req,reply)=>{
    const user=platformUser(req,reply)
    if(!user)return reply
    if(!store)return unavailable(reply)
    const id=postIdOf(req)
    const commentId=positiveInteger(isRecord(req.params)?req.params.commentId:undefined,0)
    if(!id||!commentId)return notFound(reply)
    try{return store.deleteComment(id,user.id,commentId)?{ok:true}:notFound(reply)}
    catch(cause){return storeFailure(reply,cause,"删除评论未完成")}
  })

  app.put(POST_ITEM_PATH, { bodyLimit: POST_BODY_LIMIT_BYTES, onRequest: noStore }, async (req, reply) => {
    const user = platformUser(req, reply)
    if (!user) return reply
    if (!store) return unavailable(reply)
    const id = postIdOf(req)
    if (id === null) return notFound(reply)
    const input = parsePostBody(req.body, true)
    if (!input.ok) return fail(reply, 400, input.code, input.error)
    const revision = input.value.revision ?? 0
    try {
      return writeResult(reply, store.updatePost(id, user.id, { ...input.value, revision }))
    } catch (cause) {
      return storeFailure(reply, cause, `保存帖子未完成；帖子 ${id}；操作人 ${user.username}`)
    }
  })

  /** 发布与下线共用的动作处理：请求体只有 revision，按存储结论应答。 */
  const postAction = async (req: FastifyRequest, reply: FastifyReply, run: (store: CommunityStore, id: string, ownerId: number, revision: number) => PostWriteResult, note: string) => {
    const user = platformUser(req, reply)
    if (!user) return reply
    if (!store) return unavailable(reply)
    const id = postIdOf(req)
    if (id === null) return notFound(reply)
    const revision = parseRevision(req.body)
    if (!revision.ok) return fail(reply, 400, revision.code, revision.error)
    try {
      return writeResult(reply, run(store, id, user.id, revision.value))
    } catch (cause) {
      return storeFailure(reply, cause, `${note}；帖子 ${id}；操作人 ${user.username}`)
    }
  }

  app.post(POST_PUBLISH_PATH, { bodyLimit: ACTION_BODY_LIMIT_BYTES, onRequest: noStore }, async (req, reply) =>
    postAction(req, reply, (store, id, ownerId, revision) => store.publishPost(id, ownerId, revision), "发布帖子未完成"))

  app.post(POST_UNPUBLISH_PATH, { bodyLimit: ACTION_BODY_LIMIT_BYTES, onRequest: noStore }, async (req, reply) =>
    postAction(req, reply, (store, id, ownerId, revision) => store.unpublishPost(id, ownerId, revision), "下线帖子未完成"))

  app.delete(POST_ITEM_PATH, { onRequest: noStore }, async (req, reply) => {
    const user = platformUser(req, reply)
    if (!user) return reply
    if (!store) return unavailable(reply)
    const id = postIdOf(req)
    if (id === null) return notFound(reply)
    try {
      return store.deletePost(id, user.id).ok ? { ok: true } : notFound(reply)
    } catch (cause) {
      return storeFailure(reply, cause, `删除帖子未完成；帖子 ${id}；操作人 ${user.username}`)
    }
  })

  // ───────────── 媒体上传 ─────────────

  /** 已占用上传名额的请求及其归还凭证；键是请求对象，请求结束后随对象一起回收。 */
  const admissions = new WeakMap<FastifyRequest, () => void>()
  /** 归还上传名额：没有凭证（被门禁拒绝或尚未放行的请求）时什么也不做；凭证本身幂等。 */
  const release = (req: FastifyRequest): void => {
    const giveBack = admissions.get(req)
    if (giveBack) admissions.delete(req)
    giveBack?.()
  }

  /** 读取请求体之前的门禁：身份、同源、参数、声明长度与存储准入。放行后把请求体流式写入磁盘并直接应答。 */
  const receiveUpload = async (req: FastifyRequest, reply: FastifyReply, payload: NodeJS.ReadableStream): Promise<void> => {
    // 与全局 preHandler 同一套会话解析：按 Cookie 实时重查会话，并把结果回填到请求上下文。
    const access = platformUserAccess(req, { auth: deps.auth, token: deps.token })
    const user = access.user
    if (!user) {
      return access.bearer
        ? void fail(reply, 403, "session_required", SESSION_REQUIRED_MESSAGE)
        : void denyAccess(reply, "login_required")
    }
    // 以下两条与全局 preHandler 对写请求的判定一致；提前到这里只为不读请求体，被拒时同样进入审计。
    const denial: AccessDenialCode | null = user.mustChangePassword
      ? "password_change_required"
      : !access.bearer && !isSameOriginRequest(req) ? "origin_rejected" : null
    if (denial) {
      deps.auditDenied?.(req, MEDIA_PATH, denial)
      return void denyAccess(reply, denial)
    }
    if (isAdminUser(user)) return void fail(reply, 403, "platform_user_required", PLATFORM_USER_REQUIRED_MESSAGE)
    if (!store) return void unavailable(reply)
    const kind: unknown = isRecord(req.query) ? req.query.kind : undefined
    if (!isMediaKind(kind) && kind !== "attachment") return void fail(reply, 400, "invalid_kind", "kind 只能是 image、audio、video 或 attachment")
    let name: string | undefined
    if (kind === "attachment") {
      const encoded = req.headers["x-file-name"]
      try { if (typeof encoded === "string") name = decodeURIComponent(encoded) } catch { /* 按无效名称处理 */ }
      if (!attachmentName(name)) return void fail(reply, 400, "invalid_name", "请检查附件名称和格式")
    }
    // 只按客户端声明的长度做准入；之后实际读取的字节数还会逐块核对。
    const declaredText = req.headers["content-length"]
    const declared = typeof declaredText === "string" && /^\d{1,16}$/.test(declaredText) ? Number(declaredText) : NaN
    if (!Number.isSafeInteger(declared)) return void fail(reply, 411, "length_required", "上传需要声明文件长度")
    if (declared === 0) return void fail(reply, 400, "empty_upload", "文件是空的")
    const limit = store.maxBytesOf(kind)
    const admission = store.admitUpload(user.id, kind, declared)
    if (!admission.ok) {
      if (admission.reason === "too_large") return void fail(reply, 413, "media_too_large", `文件超过上限，${KIND_LABEL[kind]}最多 ${Math.round(limit / (1024 * 1024))} MB`)
      if (admission.reason === "quota_exceeded") return void fail(reply, 413, "quota_exceeded", "你的存储空间已满，删除不用的帖子或音视频后再试")
      if (admission.reason === "storage_full") return void fail(reply, 413, "storage_full", "平台存储空间已满，请联系管理员")
      if (admission.reason === "busy") return void fail(reply, 503, "community_busy", "正在上传的文件较多，请稍后再试")
      return void reply.code(429).header("retry-after", String(admission.retryAfter))
        .send({ ok: false, error: "上传过于频繁，请稍后再试", code: "rate_limited", retryAfter: admission.retryAfter })
    }
    admissions.set(req, admission.release)
    // 兜底归还：连接在响应完成前断开时 onResponse 不触发；res 的 close 在响应完成或连接中断时都会发出。
    reply.raw.once("close", () => release(req))

    const id = randomUUID()
    const temp = store.tempPath(id)
    const head = Buffer.alloc(SNIFF_LENGTH)
    let headLength = 0
    let received = 0
    let overflow = 0
    const drainedError = new Error("上传超过声明长度")
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        received += chunk.length
        if (received > declared) {
          // 超过声明长度：不再写盘。余量内继续读完，好让客户端收到 413；超出余量就断开。
          overflow += chunk.length
          if (overflow > OVERFLOW_DRAIN_BYTES) return callback(drainedError)
          return callback(null)
        }
        if (headLength < SNIFF_LENGTH) {
          const take = chunk.subarray(0, SNIFF_LENGTH - headLength)
          take.copy(head, headLength)
          headLength += take.length
        }
        callback(null, chunk)
      },
    })
    mkdirSync(path.dirname(temp), { recursive: true })
    try {
      await pipeline(payload, counter, createWriteStream(temp, { flags: "wx", mode: 0o600 }))
    } catch (error) {
      fs.rmSync(temp, { force: true })
      // 连接已经不在：应答发不出去，也不需要发。
      if (reply.raw.destroyed) return
      if (error === drainedError) {
        return void reply.code(413).header("connection", "close")
          .send({ ok: false, error: `文件超过上限，${KIND_LABEL[kind]}最多 ${Math.round(limit / (1024 * 1024))} MB`, code: "media_too_large" })
      }
      return void fail(reply, 400, "upload_incomplete", "文件没有上传完整，请重试")
    }
    if (received === 0 || received !== declared || overflow > 0) {
      fs.rmSync(temp, { force: true })
      if (overflow > 0) return void fail(reply, 413, "media_too_large", `文件超过上限，${KIND_LABEL[kind]}最多 ${Math.round(limit / (1024 * 1024))} MB`)
      return void fail(reply, 400, "upload_incomplete", received === 0 ? "文件是空的" : "文件没有上传完整，请重试")
    }
    const prefix = head.subarray(0, headLength)
    const mediaType = detectMedia(prefix)
    const detected = name ? (matchesAttachment(name, prefix, mediaType?.mime)
      ? { kind: "attachment", mime: "application/octet-stream" } as const : null) : mediaType
    if (!detected || detected.kind !== kind) {
      fs.rmSync(temp, { force: true })
      return void fail(reply, 415, "unsupported_media_type", name ? "附件内容与扩展名不匹配" : UNSUPPORTED_MESSAGE)
    }
    try {
      const media = store.finishUpload({ name, id, ownerId: user.id, kind, mime: detected.mime, size: received })
      // 清理失败不影响这次上传。
      try { store.sweep() } catch (cause) { const failure = communityStoreFailure(cause); log("优秀实践", `清理未完成（${failure.code}）`) }
      return void reply.send({ ok: true, media: mediaView(media) })
    } catch (cause) {
      fs.rmSync(temp, { force: true })
      return void storeFailure(reply, cause, `上传媒体未完成；操作人 ${user.username}`)
    }
  }

  /** 上传门禁钩子：应答全部由 receiveUpload 完成，这里不调用 done——请求体不进入 Fastify 的解析阶段（那里会整体读进内存）。 */
  const uploadGate: preParsingHookHandler = (req, reply, payload, _done) => {
    receiveUpload(req, reply, payload).catch((error: unknown) => {
      release(req)
      if (reply.raw.destroyed) return
      storeFailure(reply, error, "上传媒体未完成")
    })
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

  app.post(MEDIA_PATH, {
    onRequest: noStore,
    preParsing: uploadGate,
    onResponse: releaseOnResponse,
    onRequestAbort: releaseOnAbort,
  }, async (_req, reply) => unavailable(reply))

  // ───────────── 媒体读取 ─────────────

  app.get(MEDIA_ITEM_PATH, async (req, reply) => {
    const user = platformUser(req, reply)
    if (!user) return reply
    if (!store) return unavailable(reply)
    const params = req.params as Record<string, unknown>
    const name = `${String(params.shard ?? "")}/${String(params.file ?? "")}`
    const match = MEDIA_FILE_RE.exec(name)
    if (!match) return mediaNotFound(reply)
    try {
      const media = store.mediaById(match[2] ?? "")
      // 上传者本人，或被至少一篇已发布的帖子引用；其余与不存在同形 404。
      if (!media || media.file !== name || !store.canViewMedia(media, user.id)) return mediaNotFound(reply)
      const file = store.mediaPath(media)
      let size: number
      try {
        const stat = statSync(file)
        if (!stat.isFile()) return mediaNotFound(reply)
        size = stat.size
      } catch {
        return mediaNotFound(reply)
      }
      const rangeHeader = req.headers.range
      const range = parseRange(typeof rangeHeader === "string" ? rangeHeader : undefined, size)
      // 类型只用落盘时按文件头判定的结果；禁止浏览器嗅探，不允许缓存。
      if (media.kind === "attachment" && !attachmentName(media.name)) return mediaNotFound(reply)
      const download = media.kind === "attachment"
      reply.header("content-type", download ? "application/octet-stream" : media.mime)
        .header("content-disposition", download ? `attachment; filename*=UTF-8''${encodeURIComponent(media.name!).replace(/['()*]/g, c => "%" + c.charCodeAt(0).toString(16))}` : "inline")
        .header("x-content-type-options", "nosniff")
        .header("accept-ranges", "bytes")
        .header("cache-control", MEDIA_CACHE_CONTROL)
      if (range === "unsatisfiable") return reply.code(416).header("content-range", `bytes */${size}`).send()
      if (range === null) reply.header("content-length", String(size))
      else {
        reply.code(206)
          .header("content-range", `bytes ${range.start}-${range.end}/${size}`)
          .header("content-length", String(range.end - range.start + 1))
      }
      // HEAD 由 Fastify 自动挂到 GET 路由上：只回应头、不传文件。直接写响应头，
      // 否则框架会把空响应体的 Content-Length 改成 0，探测文件长度的客户端会以为文件是空的。
      if (req.method === "HEAD") {
        reply.hijack()
        reply.raw.writeHead(reply.statusCode, reply.getHeaders() as OutgoingHttpHeaders)
        reply.raw.end()
        return reply
      }
      const source = isRecord(req.query) ? req.query.post : undefined
      if(download && (!range || range.start===0) && typeof source==="string" && POST_ID_RE.test(source)){
        reply.raw.once("finish",()=>{
          if(reply.statusCode!==200 && reply.statusCode!==206)return
          try{store.recordDownload(source,media.id)}catch{ /* 统计失败不影响已完成的下载 */ }
        })
      }
      return reply.send(fs.createReadStream(file, range === null ? {} : { start: range.start, end: range.end }))
    } catch (cause) {
      return storeFailure(reply, cause, "读取媒体未完成")
    }
  })
}

const KIND_LABEL: Record<UploadKind, string> = { attachment: "附件", image: "图片", audio: "音频", video: "视频" }
