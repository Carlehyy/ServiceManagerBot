/**
 * 优秀实践帖子与媒体的持久化（smbot_community.db + community-media/<两位>/<uuid>.<ext>，均 gitignored）。
 *
 * 安全口径：
 * - SQLite（node:sqlite，同步 API，无原生依赖）。库文件带 user_version；版本高于当前服务时拒绝打开（fail closed），
 *   绝不用旧代码读写新结构的库。读写异常一律抛 CommunityStoreUnavailableError / CommunityStoreWriteError，不吞错。
 * - 多步写入共用一个写事务：帖子与它的媒体引用要么全部提交，要么全部回滚。
 * - 媒体文件：上传期间写 <uuid>.part，校验通过、入库成功后才改名为正式文件；任何一步失败都清理本次写入的文件。
 *   文件只按记录里的相对路径取用，路径越界直接报错。媒体地址里的分目录是 ID 的前两位。
 * - 归属：帖子的查询、修改、发布、删除只作用于本人记录，他人 ID 与不存在同样返回 null；
 *   媒体只有「上传者本人」或「被至少一篇已发布帖子引用」时可读。
 * - 引用：保存与发布时校验正文引用的媒体都存在、归本人所有、类型相符，否则整次写入拒绝；
 *   帖子保存后按正文重建引用关系；删除帖子连带删掉引用。
 * - 配额与准入（上传并发、限频、每人总量、平台总量、建帖限频）挂在存储实例上，多端口实例共用。
 * - 清理：没有任何帖子引用的媒体，上传超过 7 天（帖子被删时缩短为 1 小时）后连同文件一起删除；
 *   残留的 .part 与没有记录的文件超过 1 天删除。
 */
import { DatabaseSync } from "node:sqlite"
import { randomUUID } from "node:crypto"
import fs, { chmodSync, mkdirSync } from "node:fs"
import path from "node:path"
import { McpRateLimiter } from "../push-mcp/rate-limit.js"
import { assertInside } from "../paths.js"
import {
  COMMUNITY_MEDIA_PREFIX,
  POST_ID_RE,
  postDocHasContent,
  postDocHasPendingUploads,
  postDocMediaCounts,
  postDocMediaRefs,
  postDocSearchText,
  postDocSummary,
  sanitizePostDoc,
  type MediaKind,
  type PostDoc,
} from "./post-doc.js"

const MiB = 1024 * 1024
const GiB = 1024 * MiB
const HOUR = 3_600_000
const DAY = 24 * HOUR

/** 结构版本：改表结构时加一，并在构造里写升级步骤。 */
const SCHEMA_VERSION = 1

const SCHEMA = `
CREATE TABLE IF NOT EXISTS community_posts (
  id TEXT PRIMARY KEY,
  owner_id INTEGER NOT NULL,
  owner_username TEXT NOT NULL,
  owner_display_name TEXT NOT NULL,
  draft_title TEXT NOT NULL,
  draft_doc TEXT NOT NULL,
  published_title TEXT,
  published_doc TEXT,
  summary TEXT NOT NULL DEFAULT '',
  search_text TEXT NOT NULL DEFAULT '',
  image_count INTEGER NOT NULL DEFAULT 0,
  audio_count INTEGER NOT NULL DEFAULT 0,
  video_count INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  published_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_community_post_published ON community_posts(published_at DESC);
CREATE INDEX IF NOT EXISTS idx_community_post_owner ON community_posts(owner_id, updated_at DESC);
CREATE TABLE IF NOT EXISTS community_media (
  id TEXT PRIMARY KEY,
  owner_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  mime TEXT NOT NULL,
  ext TEXT NOT NULL,
  size INTEGER NOT NULL,
  file TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_community_media_owner ON community_media(owner_id);
CREATE TABLE IF NOT EXISTS community_post_media (
  post_id TEXT NOT NULL REFERENCES community_posts(id) ON DELETE CASCADE,
  media_id TEXT NOT NULL,
  PRIMARY KEY(post_id, media_id)
);
CREATE INDEX IF NOT EXISTS idx_community_post_media_media ON community_post_media(media_id);
`

/** 每类媒体允许的类型：键是按文件头识别出的 MIME，值是落盘用的扩展名。 */
export const MEDIA_MIME_EXTENSIONS = {
  image: { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" },
  audio: { "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/wav": "wav", "audio/ogg": "ogg" },
  video: { "video/mp4": "mp4", "video/webm": "webm" },
} as const
export type MediaMime =
  | "image/png" | "image/jpeg" | "image/webp" | "image/gif"
  | "audio/mpeg" | "audio/mp4" | "audio/wav" | "audio/ogg"
  | "video/mp4" | "video/webm"

/** 类型 → 扩展名；类型不属于这一类媒体时为 null。 */
export function extensionOf(kind: MediaKind, mime: unknown): string | null {
  if (typeof mime !== "string" || !Object.hasOwn(MEDIA_MIME_EXTENSIONS[kind], mime)) return null
  return MEDIA_MIME_EXTENSIONS[kind][mime as keyof (typeof MEDIA_MIME_EXTENSIONS)[typeof kind]]
}

export function isMediaKind(value: unknown): value is MediaKind {
  return value === "image" || value === "audio" || value === "video"
}

export interface CommunityLimits {
  imageMaxBytes: number
  audioMaxBytes: number
  videoMaxBytes: number
  /** 每个账号的媒体总量上限。 */
  userQuotaBytes: number
  /** 全平台媒体总量上限：没有它，配额只受账号数约束。 */
  totalQuotaBytes: number
}

export const COMMUNITY_DEFAULT_LIMITS: Readonly<CommunityLimits> = {
  imageMaxBytes: 10 * MiB,
  audioMaxBytes: 50 * MiB,
  videoMaxBytes: 200 * MiB,
  userQuotaBytes: 2 * GiB,
  totalQuotaBytes: 20 * GiB,
}

/** 每个账号每小时的上传次数与新建帖子数。 */
export const COMMUNITY_UPLOADS_PER_HOUR = 120
export const COMMUNITY_CREATES_PER_HOUR = 20
/** 同时进行的上传：每个账号最多 2 个，全进程最多 6 个。 */
export const COMMUNITY_UPLOADS_PER_USER = 2
export const COMMUNITY_UPLOADS_TOTAL = 6
/**
 * 上传名额的租约：归还依赖的钩子在客户端中断时不保证触发，到期后名额自动作废。
 * 合法上传远短于租约：200 MB 的视频在 1 MB/s 的慢网上也只需约 3.5 分钟。
 */
export const COMMUNITY_UPLOAD_LEASE_MS = 30 * 60_000
/** 没有帖子引用的媒体保留多久再清理：给「撤销、换一个标签页继续写」留余地。 */
export const COMMUNITY_ORPHAN_MEDIA_MS = 7 * DAY
/** 删除帖子后，只有它引用过的媒体多久后释放：刚上传的可能正开在别的编辑器里。 */
export const COMMUNITY_ORPHAN_AFTER_DELETE_MS = HOUR
/** 残留的半截文件与没有记录的文件保留多久。 */
export const COMMUNITY_STALE_FILE_MS = DAY
/** 一次清理最多处理多少个无引用媒体，避免一次请求里做太多文件操作。 */
const SWEEP_BATCH = 100

export function maxBytesFor(kind: MediaKind, limits: CommunityLimits = COMMUNITY_DEFAULT_LIMITS): number {
  if (kind === "image") return limits.imageMaxBytes
  return kind === "audio" ? limits.audioMaxBytes : limits.videoMaxBytes
}

const LIMIT_ENV: ReadonlyArray<readonly [keyof CommunityLimits, string]> = [
  ["imageMaxBytes", "SMBOT_COMMUNITY_MAX_IMAGE_MB"],
  ["audioMaxBytes", "SMBOT_COMMUNITY_MAX_AUDIO_MB"],
  ["videoMaxBytes", "SMBOT_COMMUNITY_MAX_VIDEO_MB"],
  ["userQuotaBytes", "SMBOT_COMMUNITY_USER_QUOTA_MB"],
  ["totalQuotaBytes", "SMBOT_COMMUNITY_TOTAL_QUOTA_MB"],
]

/**
 * 环境变量覆盖各项上限（单位 MB）。取值不是 1 到 1,000,000 之间的整数时忽略该项、沿用默认值，
 * 并把变量名放进 ignored 交给调用方记日志：可选的调优项写错不该让服务起不来，但也不能悄悄当没写。
 */
export function communityLimitsFromEnv(env: NodeJS.ProcessEnv): { limits: CommunityLimits; ignored: string[] } {
  const limits: CommunityLimits = { ...COMMUNITY_DEFAULT_LIMITS }
  const ignored: string[] = []
  for (const [key, name] of LIMIT_ENV) {
    const raw = env[name]?.trim()
    if (raw === undefined || raw === "") continue
    const value = Number(raw)
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1 || value > 1_000_000) ignored.push(name)
    else limits[key] = value * MiB
  }
  return { limits, ignored }
}

const SNIFF_BYTES = 64
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const latin = (head: Buffer, start: number, length: number): string => head.subarray(start, start + length).toString("latin1")
/** MP4（视频）的常见品牌。HEIF 图片与 QuickTime 的品牌不在其中：前者不是视频，后者浏览器不保证能播。 */
const MP4_VIDEO_BRANDS: ReadonlySet<string> = new Set([
  "isom", "iso2", "iso3", "iso4", "iso5", "iso6", "mp41", "mp42", "mp4v", "avc1", "dash", "MSNV", "M4V ", "NDAS", "da0a", "da1a", "da2a", "f4v ",
])
const M4A_AUDIO_BRANDS: ReadonlySet<string> = new Set(["M4A ", "M4B ", "M4P "])

/**
 * 按文件头识别媒体类型：只认浏览器能直接显示或播放、且不可能夹带脚本的第一段字节。
 * 识别不出一律当作不支持，调用方不得改信客户端声明的类型。
 */
export function detectMedia(head: Buffer): { kind: MediaKind; mime: MediaMime } | null {
  if (head.length < 12) return null
  const b0 = head[0] ?? 0
  const b1 = head[1] ?? 0
  const b2 = head[2] ?? 0
  const b3 = head[3] ?? 0
  if (head.subarray(0, 8).equals(PNG_SIGNATURE)) return { kind: "image", mime: "image/png" }
  if (b0 === 0xff && b1 === 0xd8 && b2 === 0xff) return { kind: "image", mime: "image/jpeg" }
  const signature = latin(head, 0, 6)
  if (signature === "GIF87a" || signature === "GIF89a") return { kind: "image", mime: "image/gif" }
  const tag4 = latin(head, 0, 4)
  if (tag4 === "RIFF") {
    const sub = latin(head, 8, 4)
    if (sub === "WEBP") return { kind: "image", mime: "image/webp" }
    if (sub === "WAVE") return { kind: "audio", mime: "audio/wav" }
    return null
  }
  if (tag4 === "OggS") return { kind: "audio", mime: "audio/ogg" }
  // ID3 是 3 个字节，第 4 个字节是版本号：绝大多数 MP3 以它开头。
  if (latin(head, 0, 3) === "ID3") return { kind: "audio", mime: "audio/mpeg" }
  // MPEG 音频帧头：11 位同步字、版本与层都不是保留值、码率与采样率索引不是非法值。
  if (b0 === 0xff && (b1 & 0xe0) === 0xe0 && (b1 & 0x18) !== 0x08 && (b1 & 0x06) !== 0 && (b2 & 0xf0) !== 0xf0 && (b2 & 0x0c) !== 0x0c) {
    return { kind: "audio", mime: "audio/mpeg" }
  }
  // EBML：WebM 的文件类型在开头的 DocType 里写明；其它 Matroska 变体不收。
  if (b0 === 0x1a && b1 === 0x45 && b2 === 0xdf && b3 === 0xa3) {
    return latin(head, 0, head.length).includes("webm") ? { kind: "video", mime: "video/webm" } : null
  }
  if (latin(head, 4, 4) === "ftyp") {
    // 主品牌之后是兼容品牌列表：任一品牌在白名单里就按白名单归类。
    const boxSize = head.readUInt32BE(0)
    const brands: string[] = []
    for (let offset = 8; offset + 4 <= Math.min(boxSize, head.length); offset += 4) brands.push(latin(head, offset, 4))
    if (brands.some(brand => M4A_AUDIO_BRANDS.has(brand))) return { kind: "audio", mime: "audio/mp4" }
    if (brands.some(brand => MP4_VIDEO_BRANDS.has(brand))) return { kind: "video", mime: "video/mp4" }
    return null
  }
  return null
}

export const SNIFF_LENGTH = SNIFF_BYTES

/** 正式媒体文件的相对路径：两位分目录 + UUID + 扩展名，分目录必须是 UUID 的前两位。 */
export const MEDIA_FILE_RE = /^([0-9a-f]{2})\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(png|jpg|webp|gif|mp3|m4a|wav|ogg|mp4|webm)$/

/** 存储不可用（库打不开、读写报错、记录损坏）：对外 503 community_store_unavailable。 */
export class CommunityStoreUnavailableError extends Error {
  readonly code = "community_store_unavailable"
  constructor(cause?: unknown) {
    super("优秀实践存储不可用", { cause })
    this.name = "CommunityStoreUnavailableError"
  }
}

/** 存储写入失败（文件改名、入库、写前校验）：对外 500 community_store_write_failed。 */
export class CommunityStoreWriteError extends Error {
  readonly code = "community_store_write_failed"
  constructor(cause?: unknown) {
    super("优秀实践写入失败", { cause })
    this.name = "CommunityStoreWriteError"
  }
}

export interface PostOwner {
  id: number
  username: string
  displayName: string
}

export interface PostRecord {
  id: string
  ownerId: number
  /** 作者身份是发帖时的快照：账号之后改名不影响历史帖子的署名。 */
  ownerUsername: string
  ownerDisplayName: string
  /** 工作副本：作者正在编辑的内容，读者看不到。 */
  draftTitle: string
  draftDoc: PostDoc
  /** 对外版本：为 null 表示当前没有对外发布的内容。 */
  publishedTitle: string | null
  publishedDoc: PostDoc | null
  summary: string
  imageCount: number
  audioCount: number
  videoCount: number
  /** 乐观并发版本号：每次写入加一，调用方带着读到的版本号来写，对不上就拒绝。 */
  revision: number
  createdAt: number
  updatedAt: number
  /** 最近一次发布的时间；从未发布过为 null（下线后保留，用来显示「发布于」）。 */
  publishedAt: number | null
}

export type PostStatus = "draft" | "published" | "unpublished"

export function postStatusOf(post: Pick<PostRecord, "publishedDoc" | "publishedAt">): PostStatus {
  if (post.publishedDoc) return "published"
  return post.publishedAt === null ? "draft" : "unpublished"
}

/** 已发布的帖子上，工作副本是否与对外版本不一致（有修改还没发布）。 */
export function postHasUnpublishedChanges(post: Pick<PostRecord, "draftTitle" | "draftDoc" | "publishedTitle" | "publishedDoc">): boolean {
  return post.draftTitle !== post.publishedTitle || JSON.stringify(post.draftDoc) !== JSON.stringify(post.publishedDoc)
}

/** 列表行：不带正文。对外列表里 hasUnpublishedChanges 恒为 false（读者不关心作者的草稿）。 */
export interface PostSummaryRow {
  id: string
  title: string
  summary: string
  status: PostStatus
  hasUnpublishedChanges: boolean
  authorName: string
  imageCount: number
  audioCount: number
  videoCount: number
  createdAt: number
  updatedAt: number
  publishedAt: number | null
}

export interface MediaRecord {
  id: string
  ownerId: number
  kind: MediaKind
  mime: MediaMime
  ext: string
  size: number
  /** 相对媒体根目录的路径：<两位>/<uuid>.<ext>。 */
  file: string
  createdAt: number
}

export function mediaSrcOf(media: Pick<MediaRecord, "file">): string {
  return `${COMMUNITY_MEDIA_PREFIX}${media.file}`
}

export interface Paging { page: number; pageSize: number }

export type PostWriteDenial =
  | "not_found"
  | "revision_conflict"
  /** 正文引用了不存在、不归本人所有或类型不符的媒体。 */
  | "media_unavailable"
  /** 发布时标题或正文为空。 */
  | "empty_draft"
  /** 正文里还有上传中或上传失败的媒体。 */
  | "pending_uploads"
  /** 下线时帖子本来就没有对外版本。 */
  | "not_published"
  | "rate_limited"

export type PostWriteResult =
  | { ok: true; post: PostRecord }
  | { ok: false; reason: PostWriteDenial; retryAfter?: number }

export type UploadAdmission =
  | { ok: true; release: () => void }
  | { ok: false; reason: "busy" | "rate_limited" | "too_large" | "quota_exceeded" | "storage_full"; retryAfter?: number }

interface Admission { ownerId: number; bytes: number; at: number }

const POST_COLUMNS = "id, owner_id, owner_username, owner_display_name, draft_title, draft_doc, published_title, published_doc, summary, image_count, audio_count, video_count, revision, created_at, updated_at, published_at"
const MEDIA_COLUMNS = "id, owner_id, kind, mime, ext, size, file, created_at"
/** 列表用的列：不带正文。 */
const LIST_COLUMNS = "id, owner_display_name, draft_title, published_title, summary, image_count, audio_count, video_count, created_at, updated_at, published_at"

function parseDoc(raw: unknown): PostDoc {
  // 落库前已规范化；读出时再过一遍，库文件被手工改过也不会把未经校验的结构发出去。
  if (typeof raw !== "string") throw new CommunityStoreUnavailableError(new Error("正文不是字符串"))
  try {
    return sanitizePostDoc(JSON.parse(raw))
  } catch (error) {
    throw new CommunityStoreUnavailableError(error)
  }
}

const nullableNumber = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value))

function postRow(row: Record<string, unknown>): PostRecord {
  const published = row.published_doc !== null && row.published_doc !== undefined
  return {
    id: String(row.id),
    ownerId: Number(row.owner_id),
    ownerUsername: String(row.owner_username),
    ownerDisplayName: String(row.owner_display_name),
    draftTitle: String(row.draft_title),
    draftDoc: parseDoc(row.draft_doc),
    publishedTitle: published ? String(row.published_title) : null,
    publishedDoc: published ? parseDoc(row.published_doc) : null,
    summary: String(row.summary ?? ""),
    imageCount: Number(row.image_count ?? 0),
    audioCount: Number(row.audio_count ?? 0),
    videoCount: Number(row.video_count ?? 0),
    revision: Number(row.revision),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    publishedAt: nullableNumber(row.published_at),
  }
}

function mediaRow(row: Record<string, unknown>): MediaRecord {
  return {
    id: String(row.id),
    ownerId: Number(row.owner_id),
    kind: row.kind as MediaKind,
    mime: row.mime as MediaMime,
    ext: String(row.ext),
    size: Number(row.size),
    file: String(row.file),
    createdAt: Number(row.created_at),
  }
}

function summaryRow(row: Record<string, unknown>, title: string, status: PostStatus, dirty: boolean): PostSummaryRow {
  return {
    id: String(row.id),
    title,
    summary: String(row.summary ?? ""),
    status,
    hasUnpublishedChanges: dirty,
    authorName: String(row.owner_display_name ?? ""),
    imageCount: Number(row.image_count ?? 0),
    audioCount: Number(row.audio_count ?? 0),
    videoCount: Number(row.video_count ?? 0),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    publishedAt: nullableNumber(row.published_at),
  }
}

function likePattern(keyword: string): string {
  return `%${keyword.replace(/[\\%_]/g, "\\$&")}%`
}

export interface CommunityStoreOptions {
  limits?: CommunityLimits
  now?: () => number
}

export class CommunityStore {
  readonly db: DatabaseSync
  readonly mediaDir: string
  private closed = false
  private readonly limits: CommunityLimits
  private readonly now: () => number
  /** 进行中的上传名额；键是每次准入的唯一凭证。 */
  private readonly admissions = new Map<symbol, Admission>()
  /** 上传与建帖限频：与记录时间共用同一个时钟，测试里可以整体拨快。 */
  private readonly uploadLimiter: McpRateLimiter
  private readonly createLimiter: McpRateLimiter
  private lastSweepAt = 0

  constructor(file: string | null, mediaDir: string, options: CommunityStoreOptions = {}) {
    this.limits = { ...COMMUNITY_DEFAULT_LIMITS, ...options.limits }
    this.now = options.now ?? (() => Date.now())
    this.uploadLimiter = new McpRateLimiter(COMMUNITY_UPLOADS_PER_HOUR, HOUR, this.now)
    this.createLimiter = new McpRateLimiter(COMMUNITY_CREATES_PER_HOUR, HOUR, this.now)
    if (file && file !== ":memory:") {
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
      this.db = new DatabaseSync(file)
      try { chmodSync(file, 0o600) } catch { /* Windows ACL 由运行账号控制 */ }
    } else this.db = new DatabaseSync(":memory:")
    this.mediaDir = mediaDir
    try {
      this.db.exec("PRAGMA foreign_keys=ON")
      this.db.exec("PRAGMA busy_timeout=5000")
      this.db.exec("PRAGMA journal_mode=WAL")
      const version = Number((this.db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined)?.user_version ?? 0)
      if (version > SCHEMA_VERSION) throw new Error("优秀实践数据库版本高于当前服务支持版本")
      this.transaction(() => {
        this.db.exec(SCHEMA)
        this.db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`)
      })
    } catch (error) {
      // 初始化失败：放掉数据库句柄，再把最初的错误抛给调用方。
      try { this.close() } catch { /* 收尾失败不覆盖最初的初始化错误 */ }
      throw error
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.db.close()
  }

  /** 多步写入共用一个写事务：要么全部提交，要么全部回滚。构造初始化有自己的事务，不经过这里。 */
  private transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE")
    try {
      const result = work()
      this.db.exec("COMMIT")
      return result
    } catch (error) {
      try { this.db.exec("ROLLBACK") } catch { /* 连接已失效时回滚也会失败：仍抛出最初的写入错误 */ }
      throw error
    }
  }

  private read<T>(work: () => T): T {
    try {
      return work()
    } catch (error) {
      throw error instanceof CommunityStoreUnavailableError ? error : new CommunityStoreUnavailableError(error)
    }
  }

  /** 写入：数据库与文件步骤在同一处收口，失败时统一包装成写入错误；领域结论（未找到、版本冲突等）原样返回。 */
  private write<T>(work: () => T): T {
    try {
      return work()
    } catch (error) {
      throw error instanceof CommunityStoreWriteError ? error : new CommunityStoreWriteError(error)
    }
  }

  // ───────────── 帖子 ─────────────

  /** 新建草稿。每账号每小时最多新建 COMMUNITY_CREATES_PER_HOUR 篇。 */
  createPost(owner: PostOwner, input: { title: string; doc: PostDoc }): PostWriteResult {
    const retryAfter = this.createLimiter.hit(`create:${owner.id}`)
    if (retryAfter > 0) return { ok: false, reason: "rate_limited", retryAfter }
    return this.write(() => this.transaction(() => {
      if (!this.mediaOwned(input.doc, owner.id)) return { ok: false as const, reason: "media_unavailable" as const }
      const id = randomUUID()
      const now = this.now()
      this.db.prepare(`INSERT INTO community_posts(${POST_COLUMNS}) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id, owner.id, owner.username, owner.displayName, input.title, JSON.stringify(input.doc), null, null, "", 0, 0, 0, 1, now, now, null)
      this.replaceRefs(id, [input.doc])
      return { ok: true as const, post: this.requirePost(id, owner.id) }
    }))
  }

  /** 保存工作副本。读者看到的对外版本不受影响。 */
  updatePost(id: string, ownerId: number, input: { title: string; doc: PostDoc; revision: number }): PostWriteResult {
    return this.write(() => this.transaction(() => {
      const row = this.db.prepare("SELECT revision, published_doc FROM community_posts WHERE id=? AND owner_id=?").get(id, ownerId) as Record<string, unknown> | undefined
      if (!row) return { ok: false as const, reason: "not_found" as const }
      if (Number(row.revision) !== input.revision) return { ok: false as const, reason: "revision_conflict" as const }
      if (!this.mediaOwned(input.doc, ownerId)) return { ok: false as const, reason: "media_unavailable" as const }
      this.db.prepare("UPDATE community_posts SET draft_title=?, draft_doc=?, updated_at=?, revision=revision+1 WHERE id=?")
        .run(input.title, JSON.stringify(input.doc), this.now(), id)
      // 对外版本还引用着作者已经从工作副本里删掉的媒体：读者仍要能看，引用按两份正文的并集重建。
      const publishedDoc = row.published_doc === null ? null : parseDoc(row.published_doc)
      this.replaceRefs(id, [input.doc, ...(publishedDoc ? [publishedDoc] : [])])
      return { ok: true as const, post: this.requirePost(id, ownerId) }
    }))
  }

  /** 把工作副本发布为对外版本：标题与正文非空、没有未完成的媒体上传。 */
  publishPost(id: string, ownerId: number, revision: number): PostWriteResult {
    return this.write(() => this.transaction(() => {
      const found = this.db.prepare("SELECT 1 FROM community_posts WHERE id=? AND owner_id=?").get(id, ownerId)
      if (!found) return { ok: false as const, reason: "not_found" as const }
      const post = this.requirePost(id, ownerId)
      if (post.revision !== revision) return { ok: false as const, reason: "revision_conflict" as const }
      if (!post.draftTitle.trim() || !postDocHasContent(post.draftDoc)) return { ok: false as const, reason: "empty_draft" as const }
      if (postDocHasPendingUploads(post.draftDoc)) return { ok: false as const, reason: "pending_uploads" as const }
      const now = this.now()
      const counts = postDocMediaCounts(post.draftDoc)
      this.db.prepare(`UPDATE community_posts SET published_title=?, published_doc=?, summary=?, search_text=?, image_count=?, audio_count=?, video_count=?,
        published_at=?, updated_at=?, revision=revision+1 WHERE id=?`)
        .run(post.draftTitle, JSON.stringify(post.draftDoc), postDocSummary(post.draftDoc), postDocSearchText(post.draftDoc), counts.image, counts.audio, counts.video, now, now, id)
      // 对外版本换成了工作副本：旧对外版本里独有的媒体不再被引用。
      this.replaceRefs(id, [post.draftDoc])
      return { ok: true as const, post: this.requirePost(id, ownerId) }
    }))
  }

  /** 下线：撤掉对外版本，工作副本原样保留，可以改完再发布。 */
  unpublishPost(id: string, ownerId: number, revision: number): PostWriteResult {
    return this.write(() => this.transaction(() => {
      const row = this.db.prepare("SELECT revision, published_doc, draft_doc FROM community_posts WHERE id=? AND owner_id=?").get(id, ownerId) as Record<string, unknown> | undefined
      if (!row) return { ok: false as const, reason: "not_found" as const }
      if (Number(row.revision) !== revision) return { ok: false as const, reason: "revision_conflict" as const }
      if (row.published_doc === null) return { ok: false as const, reason: "not_published" as const }
      this.db.prepare(`UPDATE community_posts SET published_title=NULL, published_doc=NULL, summary='', search_text='',
        image_count=0, audio_count=0, video_count=0, updated_at=?, revision=revision+1 WHERE id=?`).run(this.now(), id)
      // 对外版本撤掉后只剩工作副本的引用。
      this.replaceRefs(id, [parseDoc(row.draft_doc)])
      return { ok: true as const, post: this.requirePost(id, ownerId) }
    }))
  }

  /**
   * 删除本人的帖子（连同引用）。随后释放「只有它引用过」的媒体：刚上传不久的先留着，
   * 可能正开在别的编辑器里，交给定期清理。
   */
  deletePost(id: string, ownerId: number): { ok: true } | { ok: false; reason: "not_found" } {
    return this.write(() => this.transaction(() => {
      const result = this.db.prepare("DELETE FROM community_posts WHERE id=? AND owner_id=?").run(id, ownerId)
      if (Number(result.changes) === 0) return { ok: false as const, reason: "not_found" as const }
      this.releaseOrphanMedia(this.now() - COMMUNITY_ORPHAN_AFTER_DELETE_MS)
      return { ok: true as const }
    }))
  }

  /** 本人的完整帖子记录（含工作副本）；他人与不存在同样返回 null。 */
  postById(id: string, ownerId: number): PostRecord | null {
    return this.read(() => {
      const row = this.db.prepare(`SELECT ${POST_COLUMNS} FROM community_posts WHERE id=? AND owner_id=?`).get(id, ownerId) as Record<string, unknown> | undefined
      return row ? postRow(row) : null
    })
  }

  /**
   * 当前有对外版本的帖子：所有平台成员可读。返回的记录里工作副本字段填的是对外版本，
   * 读者拿不到作者还没发布的修改。
   */
  publishedPostById(id: string): PostRecord | null {
    return this.read(() => {
      const row = this.db.prepare(`SELECT ${POST_COLUMNS} FROM community_posts WHERE id=? AND published_doc IS NOT NULL`).get(id) as Record<string, unknown> | undefined
      if (!row) return null
      const post = postRow(row)
      post.draftTitle = post.publishedTitle!
      post.draftDoc = post.publishedDoc!
      return post
    })
  }

  /** 对外列表：最新发布在前，可按标题与正文关键字筛选。 */
  listPublished(paging: Paging, keyword = ""): { total: number; items: PostSummaryRow[] } {
    return this.read(() => {
      const where = "published_doc IS NOT NULL"
      const order = "ORDER BY published_at DESC, rowid DESC LIMIT ? OFFSET ?"
      const offset = (paging.page - 1) * paging.pageSize
      let total: number
      let rows: Array<Record<string, unknown>>
      if (keyword === "") {
        total = Number((this.db.prepare(`SELECT COUNT(*) AS n FROM community_posts WHERE ${where}`).get() as { n: number }).n)
        rows = this.db.prepare(`SELECT ${LIST_COLUMNS} FROM community_posts WHERE ${where} ${order}`).all(paging.pageSize, offset) as Array<Record<string, unknown>>
      } else {
        const pattern = likePattern(keyword)
        const filter = `${where} AND (published_title LIKE ? ESCAPE '\\' OR search_text LIKE ? ESCAPE '\\')`
        total = Number((this.db.prepare(`SELECT COUNT(*) AS n FROM community_posts WHERE ${filter}`).get(pattern, pattern) as { n: number }).n)
        rows = this.db.prepare(`SELECT ${LIST_COLUMNS} FROM community_posts WHERE ${filter} ${order}`).all(pattern, pattern, paging.pageSize, offset) as Array<Record<string, unknown>>
      }
      return { total, items: rows.map(row => summaryRow(row, String(row.published_title), "published", false)) }
    })
  }

  /** 本人全部帖子（草稿、已发布、已下线），最近编辑在前。是否「有修改未发布」在库里比较，不把正文读出来。 */
  listMine(ownerId: number, paging: Paging): { total: number; items: PostSummaryRow[] } {
    return this.read(() => {
      const total = Number((this.db.prepare("SELECT COUNT(*) AS n FROM community_posts WHERE owner_id=?").get(ownerId) as { n: number }).n)
      const rows = this.db.prepare(`SELECT ${LIST_COLUMNS}, published_doc IS NOT NULL AS is_published,
        (draft_title IS NOT published_title OR draft_doc IS NOT published_doc) AS dirty
        FROM community_posts WHERE owner_id=? ORDER BY updated_at DESC, rowid DESC LIMIT ? OFFSET ?`)
        .all(ownerId, paging.pageSize, (paging.page - 1) * paging.pageSize) as Array<Record<string, unknown>>
      return {
        total,
        items: rows.map(row => {
          const publishedAt = nullableNumber(row.published_at)
          const isPublished = row.is_published === 1
          return summaryRow(row, String(isPublished ? row.published_title : row.draft_title), isPublished ? "published" : publishedAt === null ? "draft" : "unpublished",
            isPublished && row.dirty === 1)
        }),
      }
    })
  }

  /** 刚写入或已确认归属的帖子：取不到说明库状态与事务不一致，按存储不可用处理。 */
  private requirePost(id: string, ownerId: number): PostRecord {
    const row = this.db.prepare(`SELECT ${POST_COLUMNS} FROM community_posts WHERE id=? AND owner_id=?`).get(id, ownerId) as Record<string, unknown> | undefined
    if (!row) throw new CommunityStoreUnavailableError(new Error("帖子记录缺失"))
    return postRow(row)
  }

  /** 正文引用的媒体必须都存在、归本人所有、类型相符：否则保存与发布整次拒绝。 */
  private mediaOwned(doc: PostDoc, ownerId: number): boolean {
    const lookup = this.db.prepare("SELECT owner_id, kind FROM community_media WHERE id=?")
    for (const ref of postDocMediaRefs(doc)) {
      const row = lookup.get(ref.id) as Record<string, unknown> | undefined
      if (!row || Number(row.owner_id) !== ownerId || row.kind !== ref.kind) return false
    }
    return true
  }

  /** 按给定的几份正文（工作副本、对外版本）的并集重建帖子的媒体引用（调用方已在事务里）。 */
  private replaceRefs(postId: string, docs: readonly PostDoc[]): void {
    this.db.prepare("DELETE FROM community_post_media WHERE post_id=?").run(postId)
    const insert = this.db.prepare("INSERT OR IGNORE INTO community_post_media(post_id, media_id) VALUES(?,?)")
    const seen = new Set<string>()
    for (const doc of docs) {
      for (const ref of postDocMediaRefs(doc)) {
        if (seen.has(ref.id)) continue
        seen.add(ref.id)
        insert.run(postId, ref.id)
      }
    }
  }

  /**
   * 没有任何帖子引用、且早于 threshold 的媒体，连同文件一起删除；返回处理个数。调用方必须在事务里。
   * 文件删不掉不影响记录：残留文件由 sweep 收走。
   */
  private releaseOrphanMedia(threshold: number): number {
    const rows = this.db.prepare(`SELECT id, file FROM community_media m WHERE created_at < ?
      AND NOT EXISTS (SELECT 1 FROM community_post_media r WHERE r.media_id = m.id) LIMIT ${SWEEP_BATCH}`).all(threshold) as Array<Record<string, unknown>>
    const remove = this.db.prepare("DELETE FROM community_media WHERE id=?")
    for (const row of rows) {
      try { fs.rmSync(this.mediaPath({ file: String(row.file) }), { force: true }) } catch { /* 见上 */ }
      remove.run(String(row.id))
    }
    return rows.length
  }

  /**
   * 定期清理：过期的无引用媒体、残留的半截文件、没有记录的文件。上传成功后调用，至多每小时真正执行一次。
   */
  sweep(now = this.now()): { media: number; files: number } {
    if (now - this.lastSweepAt < HOUR) return { media: 0, files: 0 }
    this.lastSweepAt = now
    return this.read(() => {
      const media = this.transaction(() => this.releaseOrphanMedia(now - COMMUNITY_ORPHAN_MEDIA_MS))
      let files = 0
      const known = this.db.prepare("SELECT 1 FROM community_media WHERE id=?")
      for (const shard of listDirs(this.mediaDir)) {
        for (const name of fs.readdirSync(path.join(this.mediaDir, shard))) {
          const full = path.join(this.mediaDir, shard, name)
          const stat = fs.statSync(full)
          if (!stat.isFile() || now - stat.mtimeMs <= COMMUNITY_STALE_FILE_MS) continue
          const match = MEDIA_FILE_RE.exec(`${shard}/${name}`)
          if (!match || name.endsWith(".part") || known.get(match[2] ?? "") === undefined) {
            fs.rmSync(full, { force: true })
            files += 1
          }
        }
      }
      return { media, files }
    })
  }

  // ───────────── 媒体 ─────────────

  /** 进行中的上传个数（诊断与测试用）。 */
  get inFlightUploads(): number {
    return this.admissions.size
  }

  /** 某类媒体当前的单文件上限（环境变量可覆盖）。 */
  maxBytesOf(kind: MediaKind): number {
    return maxBytesFor(kind, this.limits)
  }

  /** 上传准入：在读取请求体之前依次判定大小、并发名额、配额与限频。被拒不占用名额，也不占用配额。 */
  admitUpload(ownerId: number, kind: MediaKind, declaredBytes: number): UploadAdmission {
    if (!Number.isSafeInteger(declaredBytes) || declaredBytes <= 0 || declaredBytes > maxBytesFor(kind, this.limits)) return { ok: false, reason: "too_large" }
    // 过期名额先作废：归还依赖的钩子在客户端中断时不保证触发。
    const now = this.now()
    for (const [key, admission] of this.admissions) if (now - admission.at > COMMUNITY_UPLOAD_LEASE_MS) this.admissions.delete(key)
    const active = [...this.admissions.values()]
    if (active.filter(item => item.ownerId === ownerId).length >= COMMUNITY_UPLOADS_PER_USER || active.length >= COMMUNITY_UPLOADS_TOTAL) {
      return { ok: false, reason: "busy" }
    }
    const reserved = active.filter(item => item.ownerId === ownerId).reduce((sum, item) => sum + item.bytes, 0)
    const reservedTotal = active.reduce((sum, item) => sum + item.bytes, 0)
    if (this.usedBytes(ownerId) + reserved + declaredBytes > this.limits.userQuotaBytes) return { ok: false, reason: "quota_exceeded" }
    if (this.totalBytes() + reservedTotal + declaredBytes > this.limits.totalQuotaBytes) return { ok: false, reason: "storage_full" }
    const retryAfter = this.uploadLimiter.hit(`upload:${ownerId}`)
    if (retryAfter > 0) return { ok: false, reason: "rate_limited", retryAfter }
    const key = Symbol("upload")
    this.admissions.set(key, { ownerId, bytes: declaredBytes, at: now })
    let released = false
    return {
      ok: true,
      release: () => {
        if (released) return
        released = true
        this.admissions.delete(key)
      },
    }
  }

  /** 每个账号已落盘的媒体总量。 */
  usedBytes(ownerId: number): number {
    return this.read(() => Number((this.db.prepare("SELECT COALESCE(SUM(size),0) AS n FROM community_media WHERE owner_id=?").get(ownerId) as { n: number }).n))
  }

  totalBytes(): number {
    return this.read(() => Number((this.db.prepare("SELECT COALESCE(SUM(size),0) AS n FROM community_media").get() as { n: number }).n))
  }

  /** 上传中的半截文件路径。 */
  tempPath(id: string): string {
    return this.filePath(id, `${id}.part`)
  }

  /** 正式文件路径：校验通过、入库时才改名到这里。 */
  finalPath(id: string, ext: string): string {
    return this.filePath(id, `${id}.${ext}`)
  }

  private filePath(id: string, name: string): string {
    if (!POST_ID_RE.test(id)) throw new Error("媒体 ID 无效")
    return path.join(this.mediaDir, id.slice(0, 2), name)
  }

  /** 记录里的相对路径对应的绝对路径；越界即报错。 */
  mediaPath(media: Pick<MediaRecord, "file">): string {
    const target = path.join(this.mediaDir, media.file)
    assertInside(this.mediaDir, target)
    return target
  }

  mediaById(id: string): MediaRecord | null {
    return this.read(() => {
      const row = this.db.prepare(`SELECT ${MEDIA_COLUMNS} FROM community_media WHERE id=?`).get(id) as Record<string, unknown> | undefined
      return row ? mediaRow(row) : null
    })
  }

  /** 媒体可读条件：上传者本人，或被至少一篇当前已发布的帖子引用。草稿里的媒体别人拿不到链接也看不了。 */
  canViewMedia(media: Pick<MediaRecord, "id" | "ownerId">, viewerId: number): boolean {
    if (media.ownerId === viewerId) return true
    return this.read(() => this.db.prepare(`SELECT 1 FROM community_post_media r JOIN community_posts p ON p.id=r.post_id
      WHERE r.media_id=? AND p.published_doc IS NOT NULL LIMIT 1`).get(media.id) !== undefined)
  }

  /**
   * 上传收尾：半截文件改名为正式文件并入库。入库失败时删除已改名的文件，不留下没有记录的文件。
   * 调用方保证 kind 与 mime 属于同一类媒体。
   */
  finishUpload(input: { id: string; ownerId: number; kind: MediaKind; mime: MediaMime; size: number }): MediaRecord {
    return this.write(() => {
      const temp = this.tempPath(input.id)
      const ext = extensionOf(input.kind, input.mime)
      if (ext === null) {
        // 类型与种类不符是调用方的错：清掉半截文件，不让它占着配额以外的磁盘。
        fs.rmSync(temp, { force: true })
        throw new CommunityStoreWriteError(new Error("媒体类型与种类不符"))
      }
      const final = this.finalPath(input.id, ext)
      const file = `${input.id.slice(0, 2)}/${input.id}.${ext}`
      try {
        fs.renameSync(temp, final)
      } catch (error) {
        fs.rmSync(temp, { force: true })
        throw error
      }
      try {
        return this.transaction(() => {
          this.db.prepare("INSERT INTO community_media(id, owner_id, kind, mime, ext, size, file, created_at) VALUES(?,?,?,?,?,?,?,?)")
            .run(input.id, input.ownerId, input.kind, input.mime, ext, input.size, file, this.now())
          return mediaRow(this.db.prepare(`SELECT ${MEDIA_COLUMNS} FROM community_media WHERE id=?`).get(input.id) as Record<string, unknown>)
        })
      } catch (error) {
        fs.rmSync(final, { force: true })
        throw error
      }
    })
  }
}

function listDirs(root: string): string[] {
  if (!fs.existsSync(root)) return []
  return fs.readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name)
}
