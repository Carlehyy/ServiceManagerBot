/**
 * 意见反馈持久化（smbot_feedback.json + feedback-images/<反馈ID>/<uuid>.<ext>，均 gitignored）。
 *
 * 安全口径：
 * - 文件带 version 字段；解析失败、结构非法或记录不合约束一律进入「损坏」状态：读写一律报错（fail closed），
 *   绝不覆写原文件，待人工处理后再恢复。文件缺失视为空库（首次提交时创建）。
 * - 写入走 atomicWriteJson（先写 .tmp 再 rename），并把文件权限收紧到 0600（尽力而为）；图片文件同样收紧到 0600。
 * - 每次读写都重读磁盘；读-改-写在同步方法内完成，中间不让出事件循环（单进程范式）。
 * - 按提交账号隔离：给定 owner 时，查询与删除只作用于本人记录；他人 ID 与不存在同样返回「未找到」。
 * - 图片先落盘再写记录：任何一步失败都清理本次已写的图片，不留下没有记录引用的文件。
 *   写前自检：落盘记录必须能通过读取校验，否则拒绝写入，绝不写出读回即「损坏」的文件。
 * - 写前限长：序列化后超过读取上限的写入直接拒绝，避免异常大文件拖垮请求。
 * - 提交准入（限频窗口与并发名额）也挂在本类的实例上：存储在装配处只构造一次，
 *   3111 与 4182 两个管理路由实例共用，同一账号合计仍是每小时 10 次。
 */
import { randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { atomicWriteJson } from "../config/loader.js"
import { assertInside, feedbackImagesDir, runtimeDataPath, type DataMode } from "../paths.js"
import { McpRateLimiter } from "../push-mcp/rate-limit.js"
import { atomicWriteBuffer } from "../config/atomic-write.js"

export const FEEDBACK_CATEGORIES = ["issue", "suggestion", "other"] as const
export type FeedbackCategory = (typeof FEEDBACK_CATEGORIES)[number]

export const FEEDBACK_STATUSES = ["pending", "resolved"] as const
export type FeedbackStatus = (typeof FEEDBACK_STATUSES)[number]

/** 问题描述长度上限，按 Unicode 码点计（去首尾空白之后）。 */
export const FEEDBACK_DESCRIPTION_MAX = 2000
export const FEEDBACK_IMAGES_MAX = 6
/** 单张图片解码后的字节上限。 */
export const FEEDBACK_IMAGE_MAX_BYTES = 5 * 1024 * 1024
/** 每个账号的提交限频：滑动窗口内最多 10 次。 */
export const FEEDBACK_SUBMIT_PER_HOUR = 10
/**
 * 提交并发上限（进程内，多端口实例共用）：同时读取、解析与落盘的提交请求最多 2 个。
 * 审查实测单个满额提交（6 张 5 MiB 图片）的 RSS 增量约 191 MiB，2 个并发已接近 PM2 500M 阈值下的安全边界。
 */
export const FEEDBACK_SUBMIT_CONCURRENCY = 2
/**
 * 名额租约：归还依赖的钩子在客户端中断时不保证触发（Fastify 文档「客户端中断检测不完全可靠」），
 * 到期后自动归还，名额不会被长期占住。合法上传远短于租约：40 MB 的请求体在 1 MB/s 的慢网上也只需约 40 秒。
 */
export const FEEDBACK_SUBMIT_LEASE_MS = 120_000

/** 提交准入结果：放行时附带归还凭证（可重复调用，只有第一次生效）；拒绝时带原因。 */
export type SubmissionAdmission =
  | { ok: true; release: () => void }
  | { ok: false; reason: "busy" | "rate_limited"; retryAfter?: number }

/** 允许的图片类型（只按文件头识别，见 detectImageMime）；值为落盘使用的扩展名。 */
const IMAGE_EXTENSIONS = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
} as const
export type ImageMime = keyof typeof IMAGE_EXTENSIONS

/** 存储文件上限：读取时超出按损坏处理，写入时超出直接拒绝。单条记录最多约 8 KB，可容纳上千条反馈。 */
export const FEEDBACK_STORE_MAX_BYTES = 8 * 1024 * 1024
const IDENTITY_MAX = 100
/** 反馈 ID（记录 ID 与路径参数共用同一格式）。 */
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
/** 与 Date#toISOString 的输出一致（毫秒精度），因此按字符串比较即可比较先后。 */
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const IMAGE_FILE_RE = /^([0-9a-f-]{36})\/[0-9a-f-]{36}\.(png|jpg|webp|gif)$/

export interface FeedbackImageRecord {
  /** 相对图片根目录的路径：<反馈ID>/<uuid>.<ext>。 */
  file: string
  mime: ImageMime
  size: number
}

/** 落盘记录：比对外视图多提交账号身份；用户名与展示名是提交时的快照，账号之后改名不影响历史反馈。 */
export interface FeedbackRecord {
  id: string
  userId: number
  username: string
  /** 提交时的有效展示名；没有时为 null。 */
  displayName: string | null
  category: FeedbackCategory
  description: string
  status: FeedbackStatus
  createdAt: string
  updatedAt: string
  /** 最近一次标记为 resolved 的时间；pending 时为 null。 */
  resolvedAt: string | null
  images: FeedbackImageRecord[]
}

/** 存储不可用（读不到或文件损坏）：对外 503 feedback_store_unavailable。 */
export class FeedbackStoreUnavailableError extends Error {
  readonly code = "feedback_store_unavailable"
  constructor() {
    super("意见反馈存储不可用")
    this.name = "FeedbackStoreUnavailableError"
  }
}

/** 存储写入失败（含写前自检与限长拒绝）：对外 500 feedback_store_write_failed。 */
export class FeedbackStoreWriteError extends Error {
  readonly code = "feedback_store_write_failed"
  constructor(cause?: unknown) {
    super("意见反馈写入失败", { cause })
    this.name = "FeedbackStoreWriteError"
  }
}

type Loaded = { kind: "ok"; items: FeedbackRecord[] } | { kind: "corrupt" }

export function isFeedbackCategory(value: unknown): value is FeedbackCategory {
  return FEEDBACK_CATEGORIES.includes(value as FeedbackCategory)
}

export function isFeedbackStatus(value: unknown): value is FeedbackStatus {
  return FEEDBACK_STATUSES.includes(value as FeedbackStatus)
}

export function isImageMime(value: unknown): value is ImageMime {
  return typeof value === "string" && Object.hasOwn(IMAGE_EXTENSIONS, value)
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** 只按文件头识别图片类型（PNG / JPEG / GIF / WebP）；不信任客户端声明的 mime 或扩展名。 */
export function detectImageMime(data: Buffer): ImageMime | null {
  if (data.length >= 8 && data.subarray(0, 8).equals(PNG_SIGNATURE)) return "image/png"
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg"
  if (data.length >= 12 && data.toString("latin1", 0, 4) === "RIFF" && data.toString("latin1", 8, 12) === "WEBP") return "image/webp"
  if (data.length >= 6) {
    const header = data.toString("latin1", 0, 6)
    if (header === "GIF87a" || header === "GIF89a") return "image/gif"
  }
  return null
}

export function imageExtOf(mime: ImageMime): string {
  return IMAGE_EXTENSIONS[mime]
}

/** 按数据模式定位存储文件与图片目录；装配处据此构造一次存储，多端口实例共用。 */
export function createFeedbackStore(baseDir: string, mode: DataMode): FeedbackStore {
  return new FeedbackStore({
    file: runtimeDataPath(baseDir, "feedback", mode),
    imagesDir: feedbackImagesDir(baseDir, mode),
  })
}

function validImage(row: unknown, id: string): row is FeedbackImageRecord {
  if (row === null || typeof row !== "object") return false
  const r = row as Record<string, unknown>
  if (typeof r.file !== "string" || !isImageMime(r.mime)) return false
  if (typeof r.size !== "number" || !Number.isSafeInteger(r.size) || r.size < 1 || r.size > FEEDBACK_IMAGE_MAX_BYTES) return false
  // 文件必须落在以本条反馈 ID 命名的子目录里，扩展名与 mime 对应：读取时才能安全地按记录拼出路径。
  const match = IMAGE_FILE_RE.exec(r.file)
  return match !== null && match[1] === id && match[2] === IMAGE_EXTENSIONS[r.mime]
}

function validRecord(row: unknown): row is FeedbackRecord {
  if (row === null || typeof row !== "object") return false
  const r = row as Record<string, unknown>
  const { id, userId, username, displayName, description, createdAt, updatedAt, resolvedAt, images } = r
  if (typeof id !== "string" || !UUID_RE.test(id)) return false
  if (typeof userId !== "number" || !Number.isSafeInteger(userId) || userId < 1) return false
  if (typeof username !== "string" || username.length < 1 || username.length > IDENTITY_MAX) return false
  if (displayName !== null && (typeof displayName !== "string" || displayName.length > IDENTITY_MAX)) return false
  if (!isFeedbackCategory(r.category) || !isFeedbackStatus(r.status)) return false
  if (typeof description !== "string" || description.length < 1 || Array.from(description).length > FEEDBACK_DESCRIPTION_MAX) return false
  if (typeof createdAt !== "string" || !ISO_RE.test(createdAt) || typeof updatedAt !== "string" || !ISO_RE.test(updatedAt)) return false
  // 状态与解决时间必须一致：resolved 带时间，pending 为 null。
  if (r.status === "resolved" ? typeof resolvedAt !== "string" || !ISO_RE.test(resolvedAt) : resolvedAt !== null) return false
  return Array.isArray(images) && images.length <= FEEDBACK_IMAGES_MAX && images.every((image) => validImage(image, id))
}

/** 新的在前。createdAt 是毫秒精度：同一毫秒内的多条按写入先后倒序（数组保持写入顺序，翻转后做稳定排序）。 */
function newestFirst(items: FeedbackRecord[]): FeedbackRecord[] {
  return [...items].reverse().sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
}

export class FeedbackStore {
  private readonly file: string
  private readonly imagesDir: string
  /** 提交限频窗口：随存储实例存在，多端口实例共用。 */
  private readonly limiter = new McpRateLimiter(FEEDBACK_SUBMIT_PER_HOUR, 60 * 60_000)
  /** 已通过提交门禁、尚未归还名额的请求数。 */
  private inFlight = 0

  constructor(opts: { file: string; imagesDir: string }) {
    this.file = opts.file
    this.imagesDir = opts.imagesDir
  }

  /** 正在处理的提交数（已占名额、尚未归还）。 */
  get inFlightSubmissions(): number {
    return this.inFlight
  }

  /**
   * 提交准入（同步，须在读取请求体之前调用）：先判并发名额，再消费限频额度。
   * 名额已满时不占用限频额度：因服务繁忙被拒不应让账号损失提交次数。
   * 放行时占一个名额并返回归还凭证；凭证幂等，多个归还触发点重复调用也只扣减一次。
   */
  admitSubmission(userId: number): SubmissionAdmission {
    if (this.inFlight >= FEEDBACK_SUBMIT_CONCURRENCY) return { ok: false, reason: "busy" }
    const retryAfter = this.limiter.hit(String(userId))
    if (retryAfter > 0) return { ok: false, reason: "rate_limited", retryAfter }
    this.inFlight++
    let released = false
    let lease: NodeJS.Timeout | undefined
    const release = (): void => {
      if (released) return
      released = true
      clearTimeout(lease)
      this.inFlight--
    }
    lease = setTimeout(release, FEEDBACK_SUBMIT_LEASE_MS)
    // 租约只是兜底，不应阻止进程退出。
    lease.unref()
    return { ok: true, release }
  }

  /** 每次重读磁盘；文件缺失视为空库（首次提交时创建）。 */
  private load(): Loaded {
    try {
      if (!fs.existsSync(this.file)) return { kind: "ok", items: [] }
      const stat = fs.statSync(this.file)
      if (!stat.isFile() || stat.size < 2 || stat.size > FEEDBACK_STORE_MAX_BYTES) return { kind: "corrupt" }
      const text = fs.readFileSync(this.file, "utf8")
      const raw: unknown = JSON.parse(text)
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { kind: "corrupt" }
      const obj = raw as Record<string, unknown>
      if (obj.version !== 1 || !Array.isArray(obj.items)) return { kind: "corrupt" }
      const items = obj.items as unknown[]
      if (!items.every(validRecord)) return { kind: "corrupt" }
      if (new Set(items.map((item) => (item as FeedbackRecord).id)).size !== items.length) return { kind: "corrupt" }
      return { kind: "ok", items: items as FeedbackRecord[] }
    } catch {
      return { kind: "corrupt" }
    }
  }

  /** 损坏状态下拒绝所有操作，也不覆写文件。 */
  private require(): FeedbackRecord[] {
    const loaded = this.load()
    if (loaded.kind === "corrupt") throw new FeedbackStoreUnavailableError()
    return loaded.items
  }

  private save(items: FeedbackRecord[]): void {
    try {
      // 写前自检：落盘记录必须能通过读取校验，否则读回即「损坏」且无法经管理面修复。
      if (!items.every(validRecord) || new Set(items.map((item) => item.id)).size !== items.length) {
        throw new Error("记录未通过写入自检")
      }
      const document = { version: 1, items }
      // 写前限长：超过读取上限的文件读回即「损坏」，直接拒绝以保持现状。
      if (Buffer.byteLength(JSON.stringify(document, null, 2) + "\n", "utf8") > FEEDBACK_STORE_MAX_BYTES) throw new Error("超过存储上限")
      atomicWriteJson(this.file, document, FEEDBACK_STORE_MAX_BYTES)
      try {
        fs.chmodSync(this.file, 0o600)
      } catch {
        // Windows 平台 chmod 仅影响只读位；失败不阻断。
      }
    } catch (cause) {
      throw new FeedbackStoreWriteError(cause)
    }
  }

  /** 删除某条反馈的图片目录（尽力而为；路径先校验不越出图片根目录）。 */
  private discardImages(id: string): void {
    try {
      const dir = path.join(this.imagesDir, id)
      assertInside(this.imagesDir, dir)
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // 清理失败只会留下没有记录引用的文件，不影响接口结果。
    }
  }

  /** 图片的绝对路径；file 来自已通过读取校验的记录，仍校验不越出图片根目录。 */
  imagePath(image: FeedbackImageRecord): string {
    const target = path.resolve(this.imagesDir, image.file)
    assertInside(this.imagesDir, target)
    return target
  }

  /** 全量或按条件筛选，新的在前。 */
  list(filter: { userId?: number; status?: FeedbackStatus; category?: FeedbackCategory } = {}): FeedbackRecord[] {
    return newestFirst(this.require().filter((item) =>
      (filter.userId === undefined || item.userId === filter.userId)
      && (filter.status === undefined || item.status === filter.status)
      && (filter.category === undefined || item.category === filter.category)))
  }

  countPending(): number {
    return this.require().filter((item) => item.status === "pending").length
  }

  /** 按 ID 查找；给定 owner 时仅命中该账号自己的反馈（他人的与不存在同形）。 */
  findById(id: unknown, owner?: number): FeedbackRecord | null {
    if (typeof id !== "string" || !UUID_RE.test(id)) return null
    return this.require().find((item) => item.id === id && (owner === undefined || item.userId === owner)) ?? null
  }

  /** 新反馈：图片先落盘，再写记录；中途任何一步失败都清理本次已写的图片。 */
  create(
    input: { userId: number; username: string; displayName: string | null; category: FeedbackCategory; description: string },
    images: readonly { mime: ImageMime; data: Buffer }[],
    now = () => new Date(),
  ): FeedbackRecord {
    const items = this.require()
    const ts = now().toISOString()
    const id = randomUUID()
    const dir = path.join(this.imagesDir, id)
    try {
      const stored: FeedbackImageRecord[] = []
      if (images.length > 0) fs.mkdirSync(dir, { recursive: true })
      for (const image of images) {
        const name = `${randomUUID()}.${imageExtOf(image.mime)}`
        const file = path.join(dir, name)
        atomicWriteBuffer(file, image.data)
        // 截图可能含敏感信息：与记录文件一样收紧到 0600（尽力而为；Windows 平台 chmod 仅影响只读位）。
        try {
          fs.chmodSync(file, 0o600)
        } catch {
          // 权限收紧失败不阻断提交。
        }
        stored.push({ file: `${id}/${name}`, mime: image.mime, size: image.data.length })
      }
      const record: FeedbackRecord = {
        id,
        userId: input.userId,
        username: input.username,
        displayName: input.displayName,
        category: input.category,
        description: input.description,
        status: "pending",
        createdAt: ts,
        updatedAt: ts,
        resolvedAt: null,
        images: stored,
      }
      this.save([...items, record])
      return record
    } catch (cause) {
      this.discardImages(id)
      throw cause instanceof FeedbackStoreWriteError ? cause : new FeedbackStoreWriteError(cause)
    }
  }

  /** 删除只作用于本人的反馈；他人 ID 与不存在一律返回 false。 */
  remove(id: string, owner: number): boolean {
    const items = this.require()
    const target = items.find((item) => item.id === id && item.userId === owner)
    if (!target) return false
    this.save(items.filter((item) => item.id !== id))
    // 记录是事实来源：记录删除成功后再清理图片目录；清理失败只留下无主文件，不影响接口结果。
    if (target.images.length > 0) this.discardImages(id)
    return true
  }

  /** 修改处理状态：resolved 记录解决时间，改回 pending 时清空。不存在返回 null；状态未变化时不写入。 */
  setStatus(id: string, status: FeedbackStatus, now = () => new Date()): { record: FeedbackRecord; changed: boolean } | null {
    const items = this.require()
    const index = items.findIndex((item) => item.id === id)
    if (index < 0) return null
    const current = items[index]!
    if (current.status === status) return { record: current, changed: false }
    const ts = now().toISOString()
    const next: FeedbackRecord = { ...current, status, updatedAt: ts, resolvedAt: status === "resolved" ? ts : null }
    items[index] = next
    this.save(items)
    return { record: next, changed: true }
  }
}
