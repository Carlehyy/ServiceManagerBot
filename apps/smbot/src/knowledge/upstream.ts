import { validMetadata, projectTimeline, type Metadata, type QualityCommand, type Timeline } from "./quality.js"
/**
 * WeKnora 上游客户端：知识治理功能唯一的对外 HTTP 出口。
 *
 * 接口契约按 WeKnora v0.9.1 官方源码逐项核对（提交 71c32af），另支持文章、文件夹、分块、Wiki 和模型清单：
 * - POST   /api/v1/knowledge-bases                      建库（type=document，指定 embedding_model_id）
 * - GET    /api/v1/knowledge-bases/{kb}/knowledge        文档列表（page=1&page_size=51，上游单页上限 1000）
 * - POST   /api/v1/knowledge-bases/{kb}/knowledge/file   multipart 上传（字段 file；不传 fileName 时上游用 file 的文件名）
 * - POST   /api/v1/knowledge-search                      检索（knowledge_base_ids=[kb]，match_count=12，rerank 关闭）
 * - GET    /api/v1/knowledge/{doc}/download              原文件下载（二进制）
 * - DELETE /api/v1/knowledge/{doc}                       删除（上游异步入队，200 只表示任务已提交）
 * - GET    /api/v1/auth/me                               探测密钥所属的工作区
 *
 * 地址口径：
 * - 只连构造时固定的一个 origin，路径全部由本模块拼出，ID 拼进路径前先校验；不跟随跳转（3xx 一律按不可用
 *   处理），不重试，创建与写入最多发出一次。
 * - shared（现网）只接受 https；isolated（自测）另外接受回环地址的 http（127.0.0.0/8 与 [::1]）。
 *   https 显式要求校验证书与主机名（不继承进程环境里的 NODE_TLS_REJECT_UNAUTHORIZED=0），信任库用 Node 默认。
 * - 认证只用 X-API-Key 请求头，不带 Cookie、Authorization、X-Tenant-ID。新部署共用平台工作区，旧部署保留双工作区。
 * - 响应正文有字节上限（JSON 4 MiB，下载与上传 10 MiB），每次请求有总时限；超限即失败，不返回半截数据。
 * - 配置缺失或不合规时返回 null（没有通道），不抛错、不记日志，也不透露是哪一项不合规。
 *
 * 结局口径（调用方据此决定本地状态）：
 * - knowledge_unavailable：其余一切失败——超时、连接或证书失败、3xx、非预期状态码、正文不是预期结构。
 * - duplicate_file：仅上传。上游 409 且正文 code=duplicate_file（同一知识库里已有字节与扩展名都相同的文件）。
 *   上游对平台密钥也回 409（TENANT_REQUIRED），所以不能只看状态码。
 * - creation_rejected：仅建库。上游 401/403 出自鉴权中间件，先于建库处理执行，远端一定没有写入。
 * - 调用方传参不合法（空名称、非法 ID、超过大小上限）在发请求前抛 TypeError，不属于上游结局。
 *
 * 严格投影：成功响应只取用到的字段，其余丢弃；任何一项不符（缺字段、类型不对、文档或命中不属于请求的
 * 知识库、ID 重复、total 与 data 不一致、数量超过上限）都整次失败，不返回部分结果，也不悄悄截断。
 * 错误对象只带固定的 code 与文案，不含地址、密钥、上游正文和底层异常。
 */
import { runWiki, pageFolder, type WikiAction, type WikiResult } from "./wiki.js"
import { randomBytes } from "node:crypto"
import http, { type IncomingHttpHeaders, type IncomingMessage } from "node:http"
import https from "node:https"
import type { DataMode } from "../paths.js"

/** 两类知识库：按创建方式区分，个人库也能授权协作。 */
export type KnowledgeKind = "private" | "shared"

/**
 * 文档解析状态，即上游 parse_status。上传后先 pending/processing，可检索后到 completed；finalizing 表示主解析
 * 已完成、摘要等附加任务还在跑；deleting 与 cancelled 同为上游原值。上游出现这里没有的取值时记为 unknown。
 */
export type DocumentStatus =
  | "pending" | "processing" | "finalizing" | "completed" | "failed" | "deleting" | "cancelled" | "unknown"

export interface ArticleChunk { kind: "text" | "ocr" | "caption"; text: string }

export interface UpstreamDocument {
  issue?: "limit" | "file" | "timeout" | "summary" | "empty"
  tags?: UpstreamTag[]
  enabled: boolean
  id: string
  name: string
  size: number
  web?: boolean
  updated?: string
  meta?: Metadata
  invalidMeta?: boolean
  summaryBusy?: boolean
  summary?: string
  folder?: string
  manual?: boolean
  status: DocumentStatus
}

export interface UpstreamHit {
  documentId: string
  content: string
}

interface LibraryStats {
  wikiEnabled?: boolean
  count: number
  updated: string
  embeddingBound: boolean
  generationBound: boolean
}

export type UpstreamTag = { id: string; name: string; used?: boolean }
export type GalleryQuery = { page: number; keyword: string; document?: string; order: "asc" | "desc"; sort?: "page" | "created"; enabled?: boolean }
export interface WikiGraph {
  nodes: { slug: string; title: string; type: string; count: number }[]
  edges: { source: string; target: string }[]
  total: number
  truncated: boolean
}
export interface KnowledgeUpstream {
  tags?(kind: KnowledgeKind, kb: string): Promise<UpstreamTag[]>
  changeTag?(kind: KnowledgeKind, kb: string, id?: string, name?: string): Promise<UpstreamTag | void>
  assignTags?(kind: KnowledgeKind, updates: Record<string, string[]>): Promise<void>
  renameFolder?(kind: KnowledgeKind, kb: string, from: string, to: string): Promise<number>
  graph?(kind: KnowledgeKind, kb: string, center: string, depth: number): Promise<WikiGraph>
  gallery?(kind: KnowledgeKind, kb: string, query: GalleryQuery): Promise<{ total: number; images: {
    id: string; document: string; url: string; enabled: boolean; caption: string; ocr: string; page?: number
  }[] }>
  image?(kind: KnowledgeKind, kb: string, handle: string): Promise<{ body: Buffer; mime: string }>
  stats?(kind: KnowledgeKind): Promise<Map<string, LibraryStats>>
  move?(kind: KnowledgeKind, kb: string, id: string, folder: string): Promise<void>
  models?(): Promise<{ embedding: boolean; generation: boolean }>
  chunks?(kind: KnowledgeKind, kb: string, id: string, page: number, includeImages?: boolean): Promise<{ content: string; more: boolean; blocks?: ArticleChunk[] }>
  readonly unified?: boolean
  readonly missingModel?: boolean
  readonly missingSharedModel?: boolean
  article?(kind: KnowledgeKind, kb: string, id: string): Promise<{ content: string; revision: number }>
  publish?(kind: KnowledgeKind, kb: string, title: string, content: string, id?: string): Promise<string | void>
  imageModelAvailable?(kind: KnowledgeKind): boolean
  quality?(kind: KnowledgeKind, kb: string, id: string, command: QualityCommand): Promise<void>
  timeline?(kind: KnowledgeKind, kb: string, id: string, attempt?: number): Promise<Timeline>
  reparse?(kind: KnowledgeKind, kb: string, id: string, images?: boolean): Promise<void>
  importWeb?(kind: KnowledgeKind, kb: string, url: string): Promise<string>
  wikiAction?(kind: KnowledgeKind, kb: string, cmd: WikiAction, recheck: () => void): Promise<WikiResult>
  wiki?(kind: KnowledgeKind, kb: string, page: number, slug?: string): Promise<{ pages: { title: string; slug: string; content: string; sources: string[]; folder?: string; version?: number; type?: string; links?: string[] }[]; total: number }>

  /**
   * 上游的规范 origin（小写主机、省略默认端口、不带路径与末尾斜杠，如 `https://kb.example.internal`）。
   * 调用方把它与两把密钥探测出的工作区一起写入登记摘要：换了一台上游，即使工作区 ID 碰巧相同也不沿用旧映射。
   */
  readonly workspaceOrigin: string
  /** 建库，返回上游知识库 ID。 */
  deletePrivateLibrary(kbId: string, expectedName: string): Promise<void>
  createLibrary(kind: KnowledgeKind, name: string): Promise<string>
  /** 整个知识库的文档列表；超过 WEKNORA_MAX_DOCUMENTS 时失败而不是截断。 */
  listDocuments(kind: KnowledgeKind, kbId: string): Promise<UpstreamDocument[]>
  /** 上传一个文件。不重试。 */
  uploadDocument(kind: KnowledgeKind, kbId: string, filename: string, content: Buffer, folder?: string): Promise<void>
  /** 在一个知识库里检索，最多 WEKNORA_MAX_SEARCH_HITS 条；同一文档的多段可以重复出现。 */
  search(kind: KnowledgeKind, kbId: string, query: string): Promise<UpstreamHit[]>
  /** 下载原文件，最多 WEKNORA_MAX_DOWNLOAD_BYTES。接口按文档 ID 取文件，归属校验由调用方先经列表完成。 */
  downloadDocument(kind: KnowledgeKind, documentId: string): Promise<Buffer>
  /** 删除文档。上游异步入队，返回成功后文档仍可能在列表里停留一段时间。 */
  deleteDocument(kind: KnowledgeKind, documentId: string): Promise<void>
  /**
   * 返回这把密钥所属的工作区 ID（十进制字符串）。
   * 取自 GET /api/v1/auth/me 的 data.tenant.id，并与 data.user.tenant_id 核对一致。工作区密钥的这一个值由上游
   * 按密钥哈希查库得出，与我们发出的任何请求头无关（本模块也不发 X-Tenant-ID）。平台密钥没有该请求头时上游
   * 回 409，因此成功返回的一定是工作区密钥。两把密钥的返回值相同即说明两把密钥同属一个工作区。
   */
  probeWorkspace(kind: KnowledgeKind): Promise<string>
}

/** 每个知识库最多收录的文档数；列表多出第 51 份即整次失败。 */
export const WEKNORA_MAX_DOCUMENTS = 50
/** 单个文件的大小上限，上传与下载同值。 */
export const WEKNORA_MAX_DOWNLOAD_BYTES = 10 * 1024 * 1024
export const WEKNORA_MAX_UPLOAD_BYTES = WEKNORA_MAX_DOWNLOAD_BYTES
/** 单次检索返回的命中上限。 */
export const WEKNORA_MAX_SEARCH_HITS = 12

/** 配置项名称；管理界面与文档引用同一份。 */
export const WEKNORA_ENV_KEYS = {
  baseUrl: "SMBOT_WEKNORA_BASE_URL",
  privateApiKey: "SMBOT_WEKNORA_PRIVATE_API_KEY",
  sharedApiKey: "SMBOT_WEKNORA_SHARED_API_KEY",
  privateEmbeddingModelId: "SMBOT_WEKNORA_PRIVATE_EMBEDDING_MODEL_ID",
  sharedEmbeddingModelId: "SMBOT_WEKNORA_SHARED_EMBEDDING_MODEL_ID",
} as const

export type UpstreamErrorCode = "knowledge_unavailable" | "duplicate_file" | "creation_rejected" | "wiki_conflict"

const UPSTREAM_ERROR_MESSAGES: Readonly<Record<UpstreamErrorCode, string>> = {
  knowledge_unavailable: "知识库上游暂不可用",
  wiki_conflict: "Wiki 页面版本、名称或目录已变化",
  duplicate_file: "字节与扩展名都相同的文件已在该知识库中",
  creation_rejected: "上游拒绝了创建知识库",
}

/** 上游结局。文案固定，调用方只按 code 分支；不带 cause，也不带任何上游返回的内容。 */
export class UpstreamError extends Error {
  readonly code: UpstreamErrorCode

  constructor(code: UpstreamErrorCode) {
    super(UPSTREAM_ERROR_MESSAGES[code])
    this.name = "UpstreamError"
    this.code = code
  }
}

export interface WeKnoraUpstreamOptions {
  /** 发起到读完正文的时限；只有测试需要调整。 */
  requestTimeoutMs?: number
  /** 下载的时限；只有测试需要调整。 */
  downloadTimeoutMs?: number
}

const JSON_MAX_BYTES = 4 * 1024 * 1024
const REQUEST_TIMEOUT_MS = 20_000
const DOWNLOAD_TIMEOUT_MS = 60_000
const TIMEOUT_MAX_MS = 2 ** 31 - 1
const LIST_PAGE_SIZE = WEKNORA_MAX_DOCUMENTS + 1
const NAME_MAX_CHARS = 100
const FILENAME_MAX_CHARS = 255
const QUERY_MAX_CHARS = 500
const SECRET_MAX_CHARS = 512
const MODEL_ID_MAX_CHARS = 128

/** 可见 ASCII，不含空格与控制字符。 */
const VISIBLE_ASCII = /^[\x21-\x7e]+$/
const CONTROL_OR_SPACE = /[\s\x00-\x1f\x7f]/
const CONTROL_CHAR = /[\x00-\x1f\x7f]/
/** 上游 ID（知识库、文档）与路径片段：字母数字开头，只含字母、数字、下划线与连字符。 */
const ID_TOKEN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const LOOPBACK_IPV4 = /^127(?:\.\d{1,3}){3}$/
const DOCUMENT_STATUSES: ReadonlySet<string> = new Set([
  "pending", "processing", "finalizing", "completed", "failed", "deleting", "cancelled",
])

interface Origin {
  protocol: "http:" | "https:"
  hostname: string
  port: string
  /** 规范 origin，即对外暴露的 workspaceOrigin。 */
  canonical: string
}

interface Scope {
  apiKey: string
  embeddingModelId: string
  summaryModelId: string
}

interface TransportRequest {
  method: "GET" | "POST" | "PUT" | "DELETE"
  path: string
  headers: Record<string, string>
  body: Buffer | null
  maxBytes: number
  timeoutMs: number
}

interface TransportResponse {
  status: number
  mime: string
  body: Buffer
}

interface CallSpec {
  method: TransportRequest["method"]
  path: string
  /** JSON 请求体；给出时按 application/json 发送。 */
  json?: string
  /** multipart 请求体；给出时用它自己的 Content-Type。 */
  multipart?: { body: Buffer; contentType: string }
  accept?: string
  maxBytes?: number
  timeoutMs?: number
}

/** 传输失败的内部标记；对外一律换成 UpstreamError，不会原样抛出。 */
const TRANSPORT_FAILED = new Error("weknora transport failed")

const isSuccess = (status: number): boolean => status >= 200 && status < 300

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

function parseJsonBody(body: Buffer): unknown {
  let text: string
  // 严格 UTF-8：乱码不被当成合法字符串放行。
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(body)
  } catch {
    return undefined
  }
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

function mimeOf(headers: IncomingHttpHeaders): string {
  const raw = headers["content-type"]
  const value = Array.isArray(raw) ? raw.join(",") : raw
  return typeof value === "string" ? value.split(";")[0]!.trim().toLowerCase() : ""
}

function timeoutFrom(requested: number | undefined, fallback: number): number {
  return typeof requested === "number" && Number.isInteger(requested) && requested > 0 && requested <= TIMEOUT_MAX_MS
    ? requested
    : fallback
}

/** 只接受一个 origin：https；isolated 下另外接受回环地址的 http。带路径、查询串、片段、用户信息的一律不要。 */
function parseOrigin(raw: unknown, dataMode: DataMode): Origin | null {
  if (typeof raw !== "string") return null
  const value = raw.trim()
  if (value === "" || CONTROL_OR_SPACE.test(value)) return null
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") return null
  if (url.pathname !== "/" && url.pathname !== "") return null
  if (url.port === "0") return null
  const loopback = url.hostname === "[::1]" || LOOPBACK_IPV4.test(url.hostname)
  // 模式不是明确的 isolated 时按 shared 处理：只有 isolated 才允许明文回环。
  if (url.protocol === "http:" && (dataMode !== "isolated" || !loopback)) return null
  // Node 不接受带方括号的主机名；去掉方括号后它会自己生成正确的 Host 头。
  return {
    protocol: url.protocol,
    hostname: url.hostname.replace(/^\[|\]$/g, ""),
    port: url.port,
    canonical: url.origin,
  }
}

function parseSecret(raw: unknown): string {
  return typeof raw === "string" && raw.length <= SECRET_MAX_CHARS && VISIBLE_ASCII.test(raw) ? raw : ""
}

function parseModelId(raw: unknown): string {
  return typeof raw === "string" && raw.length <= MODEL_ID_MAX_CHARS && VISIBLE_ASCII.test(raw) ? raw : ""
}

function requireKind(kind: KnowledgeKind): void {
  if (kind !== "private" && kind !== "shared") throw new TypeError("knowledge kind must be \"private\" or \"shared\"")
}

function requireId(value: string): string {
  if (typeof value !== "string" || !ID_TOKEN.test(value)) throw new TypeError("knowledge id must be a short URL-safe token")
  return value
}

function requireTitle(value: string): string {
  const title = typeof value === "string" ? value.trim() : ""
  if (title === "" || Array.from(title).length > NAME_MAX_CHARS || CONTROL_CHAR.test(title)) {
    throw new TypeError("library name must be a short single-line text")
  }
  return title
}

function requireFilename(value: string): string {
  // 文件名原样发送（不裁剪）：引号与反斜杠会破坏 multipart 头，路径分隔符会被上游当成目录，纯点号没有意义。
  const valid = typeof value === "string" && value.trim() !== "" && Array.from(value).length <= FILENAME_MAX_CHARS
    && !CONTROL_CHAR.test(value) && !/[/\\"]/.test(value) && !/^\.+$/.test(value)
  if (!valid) throw new TypeError("filename must be a short plain file name")
  return value
}

function requireQuery(value: string): string {
  const query = typeof value === "string" ? value.trim() : ""
  if (query === "" || Array.from(query).length > QUERY_MAX_CHARS) throw new TypeError("query must be a short non-empty text")
  return query
}

function documentStatus(value: string): DocumentStatus {
  return DOCUMENT_STATUSES.has(value) ? (value as DocumentStatus) : "unknown"
}

/** 单个文档：必须属于请求的知识库。file_name 为空时（非文件类条目）退回 title。 */
function malformed(): never { throw new UpstreamError("knowledge_unavailable") }

export function validWikiSlug(value: unknown): value is string {
  return typeof value === "string" && !!value && value.length <= 255 && !CONTROL_CHAR.test(value)
    && value.split("/").every(part => !!part && part !== "." && part !== ".." && !/[\\%]/.test(part))
}

function projectTag(row: unknown, kb: string): UpstreamTag {
  if (!isRecord(row) || row.knowledge_base_id !== kb || typeof row.id !== "string" || !ID_TOKEN.test(row.id)
    || typeof row.name !== "string" || !row.name.trim() || row.name.length > 256 || CONTROL_CHAR.test(row.name)) return malformed()
  return { id: row.id, name: row.name }
}

function projectDocument(value: unknown, kbId: string): UpstreamDocument | null {
  if (!isRecord(value)) return null
  const { id, file_name: fileName, title, file_size: size, parse_status: parseStatus, knowledge_base_id: owner } = value
  if (typeof id !== "string" || !ID_TOKEN.test(id) || owner !== kbId) return null
  if (typeof fileName !== "string" || typeof title !== "string") return null
  const web = value.type === "url" || value.type === "file_url"
  const site = web && typeof value.source === "string" && URL.canParse(value.source) ? new URL(value.source).hostname : ""
  const summaryBusy = value.summary_status === "pending" || value.summary_status === "processing"
  const summary = (summaryBusy || value.summary_status === "completed" || value.summary_status === "failed")
    && typeof value.description === "string" ? value.description.trim().replace(/resource:\/\/[\w-]+/g, "[图片]") : ""
  const meta = value.custom_metadata ?? {}
  const name = web ? title || fileName || site || "网页" : value.type === "manual" && title ? title : fileName || title
  if (name === "" || name.length > 1024 || CONTROL_CHAR.test(name)) return null
  if (!isCount(size) || typeof parseStatus !== "string") return null
  const folder = value.folder_path
  if (folder !== undefined && (typeof folder !== "string" || folder.length > 1024 || CONTROL_CHAR.test(folder))) return null
  const updated = typeof value.updated_at === "string" ? Date.parse(value.updated_at) : NaN
  const tags = value.tags ?? []
  if (!Array.isArray(tags) || tags.length > 500) return null
  // Never forward provider diagnostics: they can contain credentials and local paths.
  const reason = typeof value.error_message === "string" ? value.error_message.slice(0, 2000) : ""
  const issue = parseStatus === "completed" && value.summary_status === "failed" ? "summary"
    : parseStatus !== "failed" ? undefined
    // DocReader returns this prefix plus the source name on an empty parse.
    // Match it before looking for transient errors inside the diagnostic.
    : /^Failed to parse:|^Knowledge has no parseable content/i.test(reason.trim()) ? "empty"
    : /rate.?limit|quota|\b429\b|限流|额度/i.test(reason) ? "limit"
    : /timeout|timed out|deadline exceeded|超时/i.test(reason) ? "timeout"
    : /corrupt|password|encrypted|unsupported format|加密|损坏/i.test(reason) ? "file" : undefined
  return { id, name, size, ...(summaryBusy ? { summaryBusy } : {}),
    ...(!validMetadata(meta) ? { invalidMeta: true } : Object.keys(meta).length ? { meta } : {}),
    ...(issue ? { issue } : {}), ...(tags.length ? { tags: tags.map(tag => projectTag(tag, kbId)) } : {}), ...(Number.isFinite(updated) ? { updated: new Date(updated).toISOString() } : {}),
    ...(web ? { web } : {}), ...(summary ? { summary } : {}), enabled: value.enable_status === "enabled", ...(folder ? { folder } : {}), ...(value.type === "manual" ? { manual: true } : {}), status: documentStatus(parseStatus) }
}

function projectDocumentList(value: unknown, kbId: string): UpstreamDocument[] | null {
  // 空库的上游回包是 data: []（仓储层经 GORM 扫描得到非 nil 的空切片）；data 为 null 不是这个接口的合法形态。
  if (!isRecord(value) || value.success !== true || !Array.isArray(value.data)) return null
  const { data, total, page, page_size: pageSize } = value
  if (!isCount(total) || page !== 1 || !isCount(pageSize) || pageSize === 0) return null
  // 请求的是第 1 到 51 份：多出第 51 份或 total 超过上限说明库已超出约定容量，整次失败而不是悄悄截断；
  // total 与 data 不一致说明没看全（分页被改或上游并发写入），同样失败。
  if (data.length > WEKNORA_MAX_DOCUMENTS || total > WEKNORA_MAX_DOCUMENTS || total !== data.length) return null
  const seen = new Set<string>()
  const docs: UpstreamDocument[] = []
  for (const item of data) {
    const doc = projectDocument(item, kbId)
    if (doc === null || seen.has(doc.id)) return null
    seen.add(doc.id)
    docs.push(doc)
  }
  return docs
}

function projectCreatedLibrary(value: unknown, scope: Scope): string | null {
  if (!isRecord(value) || value.success !== true || !isRecord(value.data)) return null
  const { id, type, embedding_model_id: model } = value.data
  // 只确认已按请求绑定当前工作区模型的文档库。
  if (typeof id !== "string" || !ID_TOKEN.test(id) || type !== "document" || model !== scope.embeddingModelId) return null
  if (scope.summaryModelId && value.data.summary_model_id !== scope.summaryModelId) return null
  return id
}

function projectCreatedDocument(value: unknown, kbId: string): boolean {
  if (!isRecord(value) || value.success !== true || !isRecord(value.data)) return false
  const { id, knowledge_base_id: owner } = value.data
  return typeof id === "string" && ID_TOKEN.test(id) && owner === kbId
}

/**
 * 检索结果。空结果有两种合法形态：data 为 []（召回为空）或 data 为 null（rerank 或合并阶段淘汰了全部候选），
 * 两者都带 meta.rerank.result_count=0。null 只认这一种已知形态；meta 里给出的 result_count 必须与条数一致。
 */
function projectHits(value: unknown, kbId: string): UpstreamHit[] | null {
  if (!isRecord(value) || value.success !== true) return null
  // 上游在这个接口总会给出 rerank 诊断，其中的 result_count 是它自己报告的条数。
  const meta = value.meta
  const reported = isRecord(meta) && isRecord(meta.rerank) ? meta.rerank.result_count : undefined
  if (reported !== undefined && !isCount(reported)) return null
  const { data } = value
  if (data === null) return reported === 0 ? [] : null
  if (!Array.isArray(data) || data.length > WEKNORA_MAX_SEARCH_HITS) return null
  if (reported !== undefined && reported !== data.length) return null
  const hits: UpstreamHit[] = []
  for (const item of data) {
    // 上游的 knowledge_base_id 是可省略字段：缺失即无法证明归属，按不属于本库处理。
    if (!isRecord(item) || item.knowledge_base_id !== kbId) return null
    const { knowledge_id: documentId, content } = item
    if (typeof documentId !== "string" || !ID_TOKEN.test(documentId) || typeof content !== "string") return null
    hits.push({ documentId, content })
  }
  return hits
}

function isAccepted(value: unknown): boolean {
  return isRecord(value) && value.success === true
}

function isDuplicateRejection(value: unknown): boolean {
  return isRecord(value) && value.success === false && value.code === "duplicate_file"
}

/** 工作区探测：只认 data.tenant.id，并要求它与 data.user.tenant_id 相同、tenant_required 为 false。 */
function projectWorkspace(value: unknown): string | null {
  if (!isRecord(value) || value.success !== true || !isRecord(value.data)) return null
  const { data } = value
  if (data.tenant_required !== false || !isRecord(data.tenant) || !isRecord(data.user)) return null
  const tenantId = data.tenant.id
  if (!isCount(tenantId) || tenantId === 0 || data.user.tenant_id !== tenantId) return null
  return String(tenantId)
}

/** 启用视觉模型后继承各库的解析设置，避免把禁用图片解析的覆盖值写入文件。 */
function buildMultipart(filename: string, content: Buffer, folder: string | undefined, inheritVision: boolean): { body: Buffer; contentType: string } {
  if (folder && (Array.from(folder).length > 240 || /[\\:*?"<>|\p{Cc}\p{Cf}]/u.test(folder)
    || folder.split("/").some(part => !part || part.trim() !== part || part === "." || part === ".."))) {
    throw new TypeError("invalid upload folder")
  }
  const boundary = `smbot-weknora-${randomBytes(16).toString("hex")}`
  const head = `--${boundary}\r\n`
    + `content-disposition: form-data; name="file"; filename="${filename}"\r\n`
    + `content-type: application/octet-stream\r\n\r\n`
  const relative = folder ? `\r\n--${boundary}\r\ncontent-disposition: form-data; name="fileName"\r\n\r\n${folder}/${filename}` : ""
  const vision = inheritVision ? "" : `\r\n--${boundary}\r\ncontent-disposition: form-data; name="enable_multimodel"\r\n\r\nfalse`
  const tail = relative + vision + `\r\n--${boundary}--\r\n`
  return {
    body: Buffer.concat([Buffer.from(head, "utf8"), content, Buffer.from(tail, "utf8")]),
    contentType: `multipart/form-data; boundary=${boundary}`,
  }
}

/**
 * 发出一次请求并把正文读完。任何失败（超时、连接或证书错误、正文被截断、超过字节上限）都以同一个内部标记
 * 拒绝；状态码不在这里判断，由调用方按各接口的口径分类。
 */
function perform(origin: Origin, req: TransportRequest): Promise<TransportResponse> {
  return new Promise((resolve, reject) => {
    let settled = false
    const fail = () => {
      if (!settled) {
        settled = true
        reject(TRANSPORT_FAILED)
      }
    }
    const succeed = (value: TransportResponse) => {
      if (!settled) {
        settled = true
        resolve(value)
      }
    }
    const onResponse = (response: IncomingMessage) => {
      if (settled) {
        response.destroy()
        return
      }
      const status = response.statusCode ?? 0
      const declared = Number(response.headers["content-length"])
      const overLimit = () => size > req.maxBytes || (Number.isFinite(declared) && declared > req.maxBytes)
      const chunks: Buffer[] = []
      let size = 0
      response.on("data", (chunk: Buffer) => {
        if (settled) return
        size += chunk.length
        if (overLimit()) {
          response.destroy()
          request.destroy()
          fail()
        } else {
          chunks.push(chunk)
        }
      })
      response.on("end", () => succeed({ status, mime: mimeOf(response.headers), body: Buffer.concat(chunks, size) }))
      // 超时与半路断开都会体现在响应流上（aborted、error，或没读完就 close）；各处都监听，只结算一次。
      response.on("aborted", fail)
      response.on("error", fail)
      response.on("close", () => {
        if (!response.complete) fail()
      })
      if (overLimit()) {
        response.destroy()
        request.destroy()
        fail()
      }
    }
    const options = {
      protocol: origin.protocol,
      hostname: origin.hostname,
      port: origin.port,
      path: req.path,
      method: req.method,
      headers: req.headers,
      // 每次请求独立连接，用完即关；不复用连接池，本模块也不配置代理（只有进程以 NODE_USE_ENV_PROXY 启动时
      // Node 24.5 起才会读代理环境变量，那是进程级开关，这里关不掉）。
      agent: false,
      // 总时限覆盖连接、响应头与正文的读取。
      signal: AbortSignal.timeout(req.timeoutMs),
    }
    const request = origin.protocol === "https:"
      // 显式要求校验证书与主机名：默认值会被 NODE_TLS_REJECT_UNAUTHORIZED=0 改掉，这里覆盖不了。
      ? https.request({ ...options, rejectUnauthorized: true, minVersion: "TLSv1.2" }, onResponse)
      : http.request(options, onResponse)
    request.on("error", fail)
    if (req.body === null) request.end()
    else request.end(req.body)
  })
}

class WeKnoraClient implements KnowledgeUpstream {
  readonly workspaceOrigin: string
  private readonly origin: Origin
  private readonly scopes: Record<KnowledgeKind, Scope>
  private readonly timeouts: { requestMs: number; downloadMs: number }

  constructor(readonly unified: boolean, private readonly vision: string, private readonly questions: boolean, private readonly granularity: string, origin: Origin, scopes: Record<KnowledgeKind, Scope>, timeouts: { requestMs: number; downloadMs: number }) {
    this.origin = origin
    this.workspaceOrigin = origin.canonical
    this.scopes = scopes
    this.timeouts = timeouts
  }

  private scope(kind: KnowledgeKind): Scope {
    requireKind(kind)
    return this.scopes[kind]
  }

  /** 发请求；传输层的任何失败都换成 knowledge_unavailable。状态码与正文的判断留给调用方。 */
  private async transmit(apiKey: string, spec: CallSpec): Promise<TransportResponse> {
    const headers: Record<string, string> = { "x-api-key": apiKey, accept: spec.accept ?? "application/json" }
    let body: Buffer | null = null
    if (spec.json !== undefined) {
      body = Buffer.from(spec.json, "utf8")
      headers["content-type"] = "application/json"
    } else if (spec.multipart !== undefined) {
      body = spec.multipart.body
      headers["content-type"] = spec.multipart.contentType
    }
    if (body !== null) headers["content-length"] = String(body.length)
    try {
      return await perform(this.origin, {
        method: spec.method,
        path: spec.path,
        headers,
        body,
        maxBytes: spec.maxBytes ?? JSON_MAX_BYTES,
        timeoutMs: spec.timeoutMs ?? this.timeouts.requestMs,
      })
    } catch {
      throw new UpstreamError("knowledge_unavailable")
    }
  }

  get missingModel() { return !this.scopes.private.summaryModelId }
  get missingSharedModel() { return !this.scopes.shared.summaryModelId }

  private async request(kind: KnowledgeKind, spec: CallSpec) {
    const response = await this.transmit(this.scope(kind).apiKey, spec)
    const result = parseJsonBody(response.body)
    if (!isSuccess(response.status) || !isRecord(result)) throw new UpstreamError("knowledge_unavailable")
    return result
  }

  async stats(kind: KnowledgeKind) {
    const { success, data } = await this.request(kind, { method: "GET", path: "/api/v1/knowledge-bases" })
    if (success !== true || !Array.isArray(data)) throw new UpstreamError("knowledge_unavailable")
    const scope = this.scope(kind)
    const stats = new Map<string, LibraryStats>()
    for (const item of data) {
      if (!isRecord(item) || typeof item.id !== "string" || !isCount(item.knowledge_count)
        || typeof item.updated_at !== "string" || !Number.isFinite(Date.parse(item.updated_at))) continue
      stats.set(item.id, {
        ...(isRecord(item.indexing_strategy) && typeof item.indexing_strategy.wiki_enabled === "boolean"
          ? { wikiEnabled: item.indexing_strategy.wiki_enabled } : {}),
        count: item.knowledge_count, updated: new Date(item.updated_at).toISOString(),
        embeddingBound: item.embedding_model_id === scope.embeddingModelId,
        generationBound: !!scope.summaryModelId && item.summary_model_id === scope.summaryModelId,
      })
    }
    return stats
  }

  async move(kind: KnowledgeKind, kb: string, id: string, folder: string) {
    const { success, data } = await this.request(kind, { method: "POST", path: "/api/v1/knowledge/folder",
      json: JSON.stringify({ kb_id: requireId(kb), knowledge_ids: [requireId(id)], folder_path: folder }) })
    if (success !== true || !isRecord(data) || data.moved_count !== 1) throw new UpstreamError("knowledge_unavailable")
  }

  async models() {
    const { success, data } = await this.request("private", { method: "GET", path: "/api/v1/models" })
    if (success !== true || !Array.isArray(data)) throw new UpstreamError("knowledge_unavailable")
    const has = (id: string, type: string) => !!id && data.some(m => isRecord(m) && m.id === id && m.type === type)
    return { embedding: has(this.scopes.private.embeddingModelId, "Embedding"), generation: has(this.scopes.private.summaryModelId, "KnowledgeQA") }
  }

  async chunks(kind: KnowledgeKind, kb: string, id: string, page: number, includeImages = false) {
    const size = includeImages ? 100 : 20
    const types = includeImages ? "&chunk_type=text&chunk_type=image_ocr&chunk_type=image_caption" : ""
    const result = await this.request(kind, { method: "GET",
      path: "/api/v1/chunks/" + requireId(id) + "?page_size=" + size + "&page=" + page + types })
    if (result.success !== true || !Array.isArray(result.data) || !isCount(result.total) || result.page !== page)
      throw new UpstreamError("knowledge_unavailable")
    const blocks = result.data.flatMap<ArticleChunk>(chunk => {
      if (!isRecord(chunk) || chunk.knowledge_id !== id || chunk.knowledge_base_id !== kb || typeof chunk.content !== "string")
        throw new UpstreamError("knowledge_unavailable")
      if (chunk.is_enabled === false) return []
      if (!chunk.chunk_type || chunk.chunk_type === "text") return [{ kind: "text", text: chunk.content }]
      if (!includeImages || chunk.is_enabled !== true) return []
      if (chunk.chunk_type === "image_ocr") return [{ kind: "ocr", text: chunk.content }]
      if (chunk.chunk_type === "image_caption") return [{ kind: "caption", text: chunk.content }]
      return []
    })
    const content = blocks.map(b => b.text).join("\n\n")
    return { content, more: result.total > page * size, ...(includeImages ? { blocks } : {}) }
  }

  async article(kind: KnowledgeKind, kb: string, id: string) {
    const { success, data } = await this.request(kind, { method: "GET", path: "/api/v1/knowledge/" + requireId(id) })
    if (success !== true || !isRecord(data) || data.id !== id || data.knowledge_base_id !== kb || data.type !== "manual"
      || !isRecord(data.metadata) || typeof data.metadata.content !== "string" || !isCount(data.metadata.version)
      || !data.metadata.version) throw new UpstreamError("knowledge_unavailable")
    return { content: data.metadata.content, revision: data.metadata.version }
  }

  async publish(kind: KnowledgeKind, kb: string, title: string, content: string, id?: string) {
    const result = await this.request(kind, {
      method: id ? "PUT" : "POST",
      path: id ? "/api/v1/knowledge/manual/" + requireId(id) : "/api/v1/knowledge-bases/" + requireId(kb) + "/knowledge/manual",
      json: JSON.stringify({ title, content, status: "publish" }),
    })
    if (!isAccepted(result)) throw new UpstreamError("knowledge_unavailable")
    if (!id && projectCreatedDocument(result, kb)) return (result.data as { id: string }).id
  }

  // Only an explicit per-file request may try the workspace generation model.
  // Legacy shared libraries only opt into summaries, not image analysis.
  imageModelAvailable(kind: KnowledgeKind) {
    return (this.unified || kind === "private") && !!(this.vision || this.scope(kind).summaryModelId)
  }

  async quality(kind: KnowledgeKind, kb: string, id: string, command: QualityCommand) {
    const suffix = command.action === "regenerate" ? "/regenerate-summary" : command.action === "cancel" ? "/cancel-parse" : ""
    const json = JSON.stringify(command.action === "metadata" ? { custom_metadata: command.value }
      : command.action === "summary" ? { description: command.value } : {})
    const result = await this.request(kind, { method: suffix ? "POST" : "PUT", path: "/api/v1/knowledge/" + requireId(id) + suffix, json })
    if (!projectCreatedDocument(result, kb) || (result.data as { id: string }).id !== id) throw new UpstreamError("knowledge_unavailable")
  }

  async timeline(kind: KnowledgeKind, _kb: string, id: string, attempt?: number) {
    const result = await this.request(kind, { method: "GET",
      path: "/api/v1/knowledge/" + requireId(id) + "/spans" + (attempt ? "?attempt=" + attempt : "") })
    const trace = result.success === true && projectTimeline(result.data, id, attempt)
    if (!trace) throw new UpstreamError("knowledge_unavailable")
    return trace
  }

  async reparse(kind: KnowledgeKind, kb: string, id: string, images = false) {
    if (images && !this.imageModelAvailable(kind)) throw new UpstreamError("knowledge_unavailable")
    const json = images ? JSON.stringify({ process_config: {
      enable_multimodel: true,
      vlm_config: { enabled: true, model_id: this.vision || this.scope(kind).summaryModelId, description_language: "zh-CN" },
      image_pipeline: "default",
      image_pipeline_params: { "default.caption_enabled": true, "default.ocr_enabled": true },
    } }) : "{}"
    const result = await this.request(kind, { method: "POST", path: "/api/v1/knowledge/" + requireId(id) + "/reparse", json })
    if (!projectCreatedDocument(result, kb) || (result.data as { id: string }).id !== id) throw new UpstreamError("knowledge_unavailable")
  }

  async importWeb(kind: KnowledgeKind, kb: string, url: string) {
    const response = await this.transmit(this.scope(kind).apiKey, {
      method: "POST", path: "/api/v1/knowledge-bases/" + requireId(kb) + "/knowledge/url",
      json: JSON.stringify({ url, enable_multimodel: false }),
    })
    if (response.status === 409) throw new UpstreamError("duplicate_file")
    const result = parseJsonBody(response.body)
    if (!isSuccess(response.status) || !projectCreatedDocument(result, kb)) throw new UpstreamError("knowledge_unavailable")
    return (result as { data: { id: string } }).data.id
  }

  async tags(kind: KnowledgeKind, kb: string) {
    const tags: UpstreamTag[] = []
    const seen = new Set<string>()
    for (let page = 1; page <= 10; page++) {
      const { success, data } = await this.request(kind, { method: "GET",
        path: "/api/v1/knowledge-bases/" + requireId(kb) + "/tags?page_size=50&page=" + page })
      if (success !== true || !isRecord(data) || !isCount(data.total) || data.total > 500) return malformed()
      const rows = data.total === 0 && data.data === null ? [] : data.data
      if (!Array.isArray(rows) || rows.length > 50) return malformed()
      for (const row of rows) {
        const tag = projectTag(row, kb)
        if (seen.has(tag.id) || !isCount(row.knowledge_count) || !isCount(row.chunk_count)) return malformed()
        seen.add(tag.id)
        tags.push({ ...tag, used: row.knowledge_count > 0 || row.chunk_count > 0 })
      }
      if (tags.length === data.total) return tags
      if (!rows.length || tags.length > data.total) return malformed()
    }
    return malformed()
  }

  async changeTag(kind: KnowledgeKind, kb: string, id: string | undefined, name: string | undefined) {
    // Never use force=true: on a document KB that also deletes associated knowledge.
    const { success, data } = await this.request(kind, {
      method: !id ? "POST" : name ? "PUT" : "DELETE",
      path: "/api/v1/knowledge-bases/" + requireId(kb) + "/tags" + (id ? "/" + requireId(id) : ""),
      json: name ? JSON.stringify({ name }) : undefined,
    })
    if (success !== true) return malformed()
    if (!name) return
    const tag = projectTag(data, kb)
    if (id && tag.id !== id) return malformed()
    return tag
  }

  async assignTags(kind: KnowledgeKind, updates: Record<string, string[]>) {
    const result = await this.request(kind, { method: "PUT", path: "/api/v1/knowledge/tags", json: JSON.stringify({ updates }) })
    if (result.success !== true) return malformed()
  }

  async renameFolder(kind: KnowledgeKind, kb: string, from: string, to: string) {
    const { success, data } = await this.request(kind, { method: "PUT",
      path: "/api/v1/knowledge-bases/" + requireId(kb) + "/knowledge/folders", json: JSON.stringify({ from, to }) })
    if (success !== true || !isRecord(data) || !isCount(data.moved_count)) return malformed()
    return data.moved_count
  }

  async graph(kind: KnowledgeKind, kb: string, center: string, depth: number) {
    const params = new URLSearchParams({ mode: center ? "ego" : "overview", limit: "500" })
    if (center) { params.set("center", center); params.set("depth", String(depth)) }
    const result = await this.request(kind, { method: "GET",
      path: "/api/v1/knowledgebase/" + requireId(kb) + "/wiki/graph?" + params })
    const graph = isRecord(result.data) ? result.data : result
    const rows = graph.nodes === null ? [] : graph.nodes
    const links = graph.edges === null ? [] : graph.edges
    if (!Array.isArray(rows) || rows.length > 500 || !Array.isArray(links) || !isRecord(graph.meta)
      || !isCount(graph.meta.total) || result.success === false) return malformed()
    const slugs = new Set<string>()
    const nodes = rows.map(row => {
      if (!isRecord(row) || !validWikiSlug(row.slug) || slugs.has(row.slug) || typeof row.title !== "string"
        || typeof row.page_type !== "string" || !isCount(row.link_count)) return malformed()
      slugs.add(row.slug)
      return { slug: row.slug, title: row.title, type: row.page_type, count: row.link_count }
    })
    const edges = links.map(edge => {
      if (!isRecord(edge) || typeof edge.source !== "string" || typeof edge.target !== "string"
        || !slugs.has(edge.source) || !slugs.has(edge.target)) return malformed()
      return { source: edge.source, target: edge.target }
    })
    // v0.9.1 computes the graph over all non-archived pages, including drafts.
    // Keep the platform's published-only reader boundary for titles and links.
    const drafts = new Set<string>()
    if (nodes.length) {
      for (let page = 1; ; page++) {
        const list = await this.request(kind, { method: "GET",
          path: "/api/v1/knowledgebase/" + requireId(kb) + "/wiki/pages?status=draft&page_size=50&page=" + page })
        if (!isCount(list.total) || list.total > 500 || !(Array.isArray(list.pages) || (!list.total && list.pages === null))) return malformed()
        if (!list.pages) break
        for (const item of list.pages ?? []) {
          if (!isRecord(item) || item.knowledge_base_id !== kb || item.status !== "draft" || !validWikiSlug(item.slug)) return malformed()
          drafts.add(item.slug)
        }
        if (drafts.size === list.total) break
        if (page >= 10 || !list.pages.length || drafts.size > list.total) return malformed()
      }
    }
    if (drafts.size) {
      const visible = nodes.filter(n => !drafts.has(n.slug))
      const relations = edges.filter(e => !drafts.has(e.source) && !drafts.has(e.target))
      const adjacent = new Map(visible.map(n => [n.slug, new Set<string>()]))
      for (const e of relations) {
        adjacent.get(e.source)!.add(e.target)
        adjacent.get(e.target)!.add(e.source)
      }
      return { nodes: visible.map(n => ({ ...n, count: adjacent.get(n.slug)!.size })), edges: relations,
        total: Math.max(visible.length, graph.meta.total - drafts.size), truncated: graph.meta.truncated === true }
    }
    return { nodes, edges, total: graph.meta.total, truncated: graph.meta.truncated === true }
  }

  async gallery(kind: KnowledgeKind, kb: string, query: GalleryQuery) {
    const { success, data, total } = await this.request(kind, { method: "POST",
      path: "/api/v1/knowledge-bases/" + requireId(kb) + "/images",
      json: JSON.stringify({ page: query.page, page_size: 24, keyword: query.keyword,
        knowledge_ids: query.document ? [requireId(query.document)] : undefined,
        sort_by: query.sort === "page" ? "builtin:page" : "builtin:created_at",
        sort_order: query.order, is_enabled: query.enabled }) })
    const rows = total === 0 && data === null ? [] : data
    if (success !== true || !Array.isArray(rows) || rows.length > 24 || !isCount(total)) return malformed()
    const images = rows.map(row => {
      if (!isRecord(row) || typeof row.id !== "string" || !row.id || typeof row.knowledge_id !== "string"
        || !ID_TOKEN.test(row.knowledge_id) || typeof row.url !== "string" || typeof row.is_enabled !== "boolean"
        || (query.document && row.knowledge_id !== query.document)) return malformed()
      return { id: row.id, document: row.knowledge_id, url: row.url, enabled: row.is_enabled,
        caption: typeof row.caption === "string" ? row.caption.slice(0, 4000) : "",
        ocr: typeof row.ocr_text === "string" ? row.ocr_text.slice(0, 12000) : "",
        page: isRecord(row.attrs) && isCount(row.attrs["source.page"]) ? row.attrs["source.page"] : undefined }
    })
    return { images, total }
  }

  async image(kind: KnowledgeKind, kb: string, handle: string) {
    if (handle.length > 4096 || !/^(?:storage:\/\/[\w-]+\/)?(?:resource|local|minio|cos|tos|s3|oss|ks3|obs):\/\/\S+$/i.test(handle)) return malformed()
    const response = await this.transmit(this.scope(kind).apiKey, { method: "GET",
      path: "/api/v1/knowledge-bases/" + requireId(kb) + "/files?" + new URLSearchParams({ file_path: handle }),
      maxBytes: WEKNORA_MAX_DOWNLOAD_BYTES, timeoutMs: this.timeouts.downloadMs, accept: "image/*" })
    const { body } = response
    if (response.status !== 200 || body.length < 12) return malformed()
    const mime = body.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" ? "image/png"
      : body.subarray(0, 3).toString("hex") === "ffd8ff" ? "image/jpeg"
      : body.toString("latin1", 0, 4) === "RIFF" && body.toString("latin1", 8, 12) === "WEBP" ? "image/webp"
      : /^GIF8[79]a/.test(body.toString("latin1", 0, 6)) ? "image/gif" : ""
    if (!mime) return malformed()
    return { body, mime }
  }

  async wikiAction(kind: KnowledgeKind, kb: string, cmd: WikiAction, recheck: () => void) {
    const root = "/api/v1/knowledgebase/" + requireId(kb) + "/wiki/"
    const conflict = (): never => { throw new UpstreamError("wiki_conflict") }
    return runWiki(kb, cmd, async (method, path, payload) => {
      recheck()
      const response = await this.transmit(this.scope(kind).apiKey, { method, path: root + path, json: JSON.stringify(payload) })
      recheck()
      if (response.status === 409 || response.status === 404) return conflict()
      if (method === "DELETE" && response.status === 204) return {}
      const result = parseJsonBody(response.body)
      if (!isSuccess(response.status) || !isRecord(result)) return malformed()
      return result
    }, malformed, conflict)
  }

  async wiki(kind: KnowledgeKind, kb: string, page: number, slug?: string) {
    const path = "/api/v1/knowledgebase/" + requireId(kb) + "/wiki/pages"
    const result = await this.request(kind, { method: "GET", path: path + (slug
      ? "/" + slug.split("/").map(encodeURIComponent).join("/")
      : "?status=published&page_size=30&page=" + page) })
    const items = slug ? [result] : result.pages
    const total = slug ? 1 : result.total
    if (!Array.isArray(items) || !isCount(total) || items.length > 30) throw new UpstreamError("knowledge_unavailable")
    const pages = items.map(item => {
      if (!isRecord(item) || item.knowledge_base_id !== kb || item.status !== "published"
        || typeof item.title !== "string" || !validWikiSlug(item.slug)
        || (slug && (item.slug !== slug || typeof item.content !== "string"))) throw new UpstreamError("knowledge_unavailable")
      const sources = slug && Array.isArray(item.source_refs)
        ? item.source_refs.flatMap(ref => typeof ref === "string" ? [ref.split("|")[0]!.trim()] : []) : []
      const links = slug && Array.isArray(item.in_links)
        ? item.in_links.filter((s): s is string => typeof s === "string" && s.length <= 255) : []
      const type = typeof item.page_type === "string" ? item.page_type : "page"
      return { slug: item.slug, title: item.title, type, links, folder: pageFolder(item), version: isCount(item.version) ? item.version : 0, content: slug ? String(item.content) : "", sources }
    })
    return { pages, total }
  }

  async deletePrivateLibrary(kbId: string, expectedName: string) {
    const path = "/api/v1/knowledge-bases/" + requireId(kbId)
    // Never purge a reassigned upstream ID. The marker is assigned at creation and never user-editable.
    const response = await this.transmit(this.scope("private").apiKey, { method: "GET", path })
    const result = parseJsonBody(response.body)
    if (!isRecord(result)) return malformed()
    // A previous DELETE may have committed before its response or the registry write was lost.
    if (response.status === 404 && result.success === false && isRecord(result.error)
      && (result.error.code === "NOT_FOUND" || result.error.code === "NotFound")) return
    if (response.status !== 200 || result.success !== true || !isRecord(result.data)
      || result.data.id !== kbId || result.data.name !== expectedName) return malformed()
    const deleted = await this.request("private", { method: "DELETE", path })
    if (deleted.success !== true) return malformed()
  }

  async createLibrary(kind: KnowledgeKind, name: string): Promise<string> {
    const scope = this.scope(kind)
    const title = requireTitle(name)
    if (kind === "shared" && !scope.summaryModelId) throw new UpstreamError("creation_rejected")
    const response = await this.transmit(scope.apiKey, {
      method: "POST",
      path: "/api/v1/knowledge-bases",
      json: JSON.stringify({ name: title, type: "document", embedding_model_id: scope.embeddingModelId,
        ...(this.vision ? { vlm_config: { enabled: true, model_id: this.vision } } : {}),
        ...(scope.summaryModelId ? { summary_model_id: scope.summaryModelId } : {}),
        ...(scope.summaryModelId && (kind === "private" || this.unified) ? {
          indexing_strategy: { vector_enabled: true, keyword_enabled: true, wiki_enabled: true, graph_enabled: false },
          ...(this.questions ? { question_generation_config: { enabled: true, question_count: 1 } } : {}),
          wiki_config: { auto_generate: true, extraction_granularity: this.granularity, synthesis_model_id: scope.summaryModelId },
        } : {}),
      }),
    })
    // 401/403 出自鉴权中间件与密钥能力闸门，先于建库处理执行：远端一定没有写入，是明确的拒绝。
    if (response.status === 401 || response.status === 403) throw new UpstreamError("creation_rejected")
    const kbId = isSuccess(response.status) ? projectCreatedLibrary(parseJsonBody(response.body), scope) : null
    // 其余状态（含 3xx、400、409、5xx）与结构不符都说不清远端是否已建库：保持未确认，由调用方保留预留。
    if (kbId === null) throw new UpstreamError("knowledge_unavailable")
    return kbId
  }

  async listDocuments(kind: KnowledgeKind, kbId: string): Promise<UpstreamDocument[]> {
    const scope = this.scope(kind)
    const kb = requireId(kbId)
    const response = await this.transmit(scope.apiKey, {
      method: "GET",
      path: `/api/v1/knowledge-bases/${kb}/knowledge?page=1&page_size=${LIST_PAGE_SIZE}`,
    })
    const docs = isSuccess(response.status) ? projectDocumentList(parseJsonBody(response.body), kb) : null
    if (docs === null) throw new UpstreamError("knowledge_unavailable")
    return docs
  }

  async uploadDocument(kind: KnowledgeKind, kbId: string, filename: string, content: Buffer, folder = ""): Promise<void> {
    const scope = this.scope(kind)
    const kb = requireId(kbId)
    const name = requireFilename(filename)
    if (!Buffer.isBuffer(content)) throw new TypeError("content must be a Buffer")
    if (content.length > WEKNORA_MAX_UPLOAD_BYTES) throw new TypeError("content exceeds the upload size limit")
    const response = await this.transmit(scope.apiKey, {
      method: "POST",
      path: `/api/v1/knowledge-bases/${kb}/knowledge/file`,
      multipart: buildMultipart(name, content, folder, !!this.vision),
    })
    if (response.status === 409) {
      if (isDuplicateRejection(parseJsonBody(response.body))) throw new UpstreamError("duplicate_file")
      throw new UpstreamError("knowledge_unavailable")
    }
    if (!isSuccess(response.status) || !projectCreatedDocument(parseJsonBody(response.body), kb)) {
      throw new UpstreamError("knowledge_unavailable")
    }
  }

  async search(kind: KnowledgeKind, kbId: string, query: string): Promise<UpstreamHit[]> {
    const scope = this.scope(kind)
    const kb = requireId(kbId)
    const text = requireQuery(query)
    const response = await this.transmit(scope.apiKey, {
      method: "POST",
      path: "/api/v1/knowledge-search",
      json: JSON.stringify({
        query: text,
        knowledge_base_ids: [kb],
        match_count: WEKNORA_MAX_SEARCH_HITS,
        rerank: { enabled: false },
      }),
    })
    const hits = isSuccess(response.status) ? projectHits(parseJsonBody(response.body), kb) : null
    if (hits === null) throw new UpstreamError("knowledge_unavailable")
    return hits
  }

  async downloadDocument(kind: KnowledgeKind, documentId: string): Promise<Buffer> {
    const scope = this.scope(kind)
    const doc = requireId(documentId)
    const response = await this.transmit(scope.apiKey, {
      method: "GET",
      path: `/api/v1/knowledge/${doc}/download`,
      accept: "application/octet-stream",
      maxBytes: WEKNORA_MAX_DOWNLOAD_BYTES,
      timeoutMs: this.timeouts.downloadMs,
    })
    // 上游下载固定回 application/octet-stream：JSON 或 HTML 的 200 是错误包装或登录页，别的类型同样不是这里要的文件内容。
    if (!isSuccess(response.status) || response.mime !== "application/octet-stream") throw new UpstreamError("knowledge_unavailable")
    return response.body
  }

  async deleteDocument(kind: KnowledgeKind, documentId: string): Promise<void> {
    const scope = this.scope(kind)
    const doc = requireId(documentId)
    const response = await this.transmit(scope.apiKey, { method: "DELETE", path: `/api/v1/knowledge/${doc}` })
    if (!isSuccess(response.status) || !isAccepted(parseJsonBody(response.body))) throw new UpstreamError("knowledge_unavailable")
  }

  async probeWorkspace(kind: KnowledgeKind): Promise<string> {
    const scope = this.scope(kind)
    const response = await this.transmit(scope.apiKey, { method: "GET", path: "/api/v1/auth/me" })
    const tenantId = isSuccess(response.status) ? projectWorkspace(parseJsonBody(response.body)) : null
    // 探测失败没有专门的结局：调用方只需知道这次没有得到可用的证明。
    if (tenantId === null) throw new UpstreamError("knowledge_unavailable")
    return tenantId
  }
}

/**
 * 按环境变量装配 WeKnora 客户端。地址、两把密钥、两个向量模型 ID 缺一项或不合规都返回 null。
 * 不合规的地址不会部分生效：shared 下只认 https，isolated 下才放宽到回环 http。
 */
export function createWeKnoraUpstream(
  env: NodeJS.ProcessEnv,
  dataMode: DataMode,
  options: WeKnoraUpstreamOptions = {},
): KnowledgeUpstream | null {
  const source: NodeJS.ProcessEnv = typeof env === "object" && env !== null ? env : {}
  const settings: WeKnoraUpstreamOptions = typeof options === "object" && options !== null ? options : {}
  const origin = parseOrigin(source[WEKNORA_ENV_KEYS.baseUrl], dataMode)
  if (origin === null) return null
  const unified = source.SMBOT_WEKNORA_API_KEY !== undefined
  const summary = parseModelId(source.SMBOT_WEKNORA_SUMMARY_MODEL_ID)
  const sharedSummary = parseModelId(source.SMBOT_WEKNORA_SHARED_SUMMARY_MODEL_ID)
  const scopes: Record<KnowledgeKind, Scope> = {
    private: {
      summaryModelId: summary,
      apiKey: parseSecret(unified ? source.SMBOT_WEKNORA_API_KEY : source[WEKNORA_ENV_KEYS.privateApiKey]),
      embeddingModelId: parseModelId(unified ? source.SMBOT_WEKNORA_EMBEDDING_MODEL_ID : source[WEKNORA_ENV_KEYS.privateEmbeddingModelId]),
    },
    shared: {
      summaryModelId: sharedSummary === summary ? "" : sharedSummary,
      apiKey: parseSecret(source[WEKNORA_ENV_KEYS.sharedApiKey]),
      embeddingModelId: parseModelId(source[WEKNORA_ENV_KEYS.sharedEmbeddingModelId]),
    },
  }
  // 两把密钥指向的必须是两个工作区；相同或任一缺失都视为没有通道。
  const { private: personal, shared } = scopes
  if (unified) scopes.shared = personal
  if (!unified && (personal.apiKey === "" || shared.apiKey === "" || personal.apiKey === shared.apiKey)) return null
  if (!personal.apiKey || !personal.embeddingModelId || !scopes.shared.embeddingModelId) return null
  const vision = unified ? parseModelId(source.SMBOT_WEKNORA_VLM_MODEL_ID) : ""
  const level = source.SMBOT_WEKNORA_WIKI_GRANULARITY
  const granularity = level === "exhaustive" || level === "focused" ? level : "standard"
  return new WeKnoraClient(unified, vision, source.SMBOT_WEKNORA_GENERATE_QUESTIONS === "1", granularity, origin, scopes, {
    requestMs: timeoutFrom(settings.requestTimeoutMs, REQUEST_TIMEOUT_MS),
    downloadMs: timeoutFrom(settings.downloadTimeoutMs, DOWNLOAD_TIMEOUT_MS),
  })
}
