/**
 * 成员知识库接口（`/api/knowledge`）。只认当前登录会话（同源 Cookie），请求里不带任何管理凭据。
 *
 * 错误统一成 KnowledgeApiError：只保留服务端的 code 与 HTTP 状态。服务端随错误返回的说明文字
 * 一律不进入界面（界面只显示本地文案），所以这里也不把它挂到 Error 上。
 * 检索词只走请求体，不进地址栏；请求一律 `no-store`，私人库的响应不落浏览器缓存。
 */
import { isLibraryCategory, type LibraryCategory } from '../../../../../smbot/src/knowledge/category'

export const KNOWLEDGE_PATH = '/api/knowledge'

const PRIVATE_STATES = ['ready', 'unavailable'] as const

export type KnowledgeLibraryKind = 'private' | 'shared'

export interface KnowledgeLibrary {
  id: string
  name: string
  description?: string
  category?: LibraryCategory
  infoRevision?: string
  trashRevision?: string
  leaveRevision?: string
  expiresAt?: string
  remainingDays?: number
  kind: KnowledgeLibraryKind
  /** true：本人可以上传、删除（私人库，或被授予维护权限的共享库）；false：只读。 */
  count?: number
  updated?: string
  sharedCount?: number
  wikiEnabled?: boolean
  canManage: boolean
}

export type PrivateLibraryState = 'ready' | 'unavailable'

export interface PrivateLibraryView {
  state: PrivateLibraryState
  /** 暂不可用（建库结果待核对）时没有库；可用时一定有库。 */
  library?: KnowledgeLibrary
}

export interface CatalogPreferences {
  accountId: number
  revision: number
  query: string
  sort: string
  starred: string[]
}

export interface KnowledgeLibrariesResult {
  preferences?: CatalogPreferences | null
  private: PrivateLibraryView
  owned?: KnowledgeLibrary[]
  trash?: KnowledgeLibrary[]
  shared: KnowledgeLibrary[]
}

/** `unknown` 是上游返回了后端不认识的状态；界面上按「状态未知」处理。 */
export type KnowledgeDocumentStatus =
  | 'pending' | 'processing' | 'finalizing' | 'completed' | 'failed' | 'cancelled' | 'deleting' | 'unknown'

export type KnowledgeTag = { id: string; name: string; used?: boolean }

export interface KnowledgeDocument {
  qualityRevision?: string
  meta?: Record<string, string | number | boolean | null>
  invalidMeta?: boolean
  summaryBusy?: boolean
  wikiProgress?: 'pending' | 'running'
  rebuildRevision?: string
  issue?: 'file' | 'limit' | 'timeout' | 'summary' | 'empty'
  canAnalyzeImages?: boolean
  tags?: KnowledgeTag[]
  tagRevision?: string
  id: string
  name: string
  folder?: string
  searchable?: boolean
  manual?: boolean
  web?: boolean
  summary?: string
  updated?: string
  size?: number
  status: KnowledgeDocumentStatus
}

export interface KnowledgeSearchResult {
  documentId: string
  documentName: string
  part?: number
  excerpt: string
}

export interface KnowledgeDownload {
  blob: Blob
  filename: string
}

export class KnowledgeApiError extends Error {
  constructor(
    /** 服务端的机器可读错误码；没有或不是字符串时为空串。`bad_response` 表示响应无法识别。 */
    public readonly code: string,
    public readonly status: number,
  ) {
    super(code ? `knowledge:${code}` : `knowledge:http:${status}`)
    this.name = 'KnowledgeApiError'
  }
}

type SendOptions = {
  method: 'GET' | 'POST' | 'DELETE' | 'PUT'
  /** JSON 请求体；与 body 二选一。 */
  json?: unknown
  /** 原始请求体（上传文件的二进制）。 */
  body?: BodyInit
  headers?: Record<string, string>
  signal?: AbortSignal
  keepalive?: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 与 lib/api 一致：任何 401 都交给壳层回到登录页。 */
function notifyUnauthorized(): void {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new Event('smbot:unauthorized'))
  }
}

/**
 * 发请求并归一结果：HTTP 失败与 `{ok:false}` 两种错误形态都抛 KnowledgeApiError。
 * 断网时 fetch 的 TypeError 原样抛出，由调用方按「网络异常」处理；中止请求的异常也交给调用方按代次丢弃。
 */
async function send(path: string, options: SendOptions): Promise<unknown> {
  const headers: Record<string, string> = { accept: 'application/json', ...options.headers }
  let body = options.body
  if (options.json !== undefined) {
    headers['content-type'] = 'application/json'
    body = JSON.stringify(options.json)
  }
  const response = await fetch(path, {
    method: options.method,
    headers,
    body,
    credentials: 'same-origin',
    cache: 'no-store',
    signal: options.signal,
    keepalive: options.keepalive,
  })
  if (response.status === 401) notifyUnauthorized()
  const text = await response.text()
  let data: unknown = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = null
  }
  if (!response.ok || (isRecord(data) && data.ok === false)) {
    const code = isRecord(data) && typeof data.code === 'string' ? data.code : ''
    throw new KnowledgeApiError(code, response.status)
  }
  return data
}

/** 写接口只返回 `{ok:true}`：没有它就不算成功，不凭 HTTP 200 放行。 */
function expectOk(data: unknown): Record<string, unknown> {
  if (!isRecord(data) || data.ok !== true) throw new KnowledgeApiError('bad_response', 200)
  return data
}

function readLibrary(value: unknown, position: 'private' | 'shared'): KnowledgeLibrary | undefined {
  if (!isRecord(value) || typeof value.id !== 'string' || !value.id || typeof value.name !== 'string') return undefined
  // 可见范围取两者里更宽的那个：只要有一处说是共享，上传前就按共享库提示，宁可多提示。
  const kind: KnowledgeLibraryKind = position === 'shared' || value.kind === 'shared' ? 'shared' : 'private'
  return {
    id: value.id,
    name: value.name,
    ...(kind === 'private' && typeof value.infoRevision === 'string' && /^[a-f0-9]{64}$/.test(value.infoRevision)
      ? { infoRevision: value.infoRevision } : {}),
    ...(position === 'shared' && typeof value.leaveRevision === 'string' && /^[a-f0-9]{64}$/.test(value.leaveRevision)
      ? { leaveRevision: value.leaveRevision } : {}),
    ...(kind === 'private' && typeof value.trashRevision === 'string' && /^[a-f0-9]{64}$/.test(value.trashRevision)
      ? { trashRevision: value.trashRevision } : {}),
    ...(isLibraryCategory(value.category) ? { category: value.category } : {}),
    description: typeof value.description === 'string' ? value.description : undefined,
    kind,
    // 缺省按只读处理：没有明确写 true 就不给上传、删除入口。
    ...(typeof value.count === "number" && typeof value.updated === "string" ? { count: value.count, updated: value.updated } : {}),
    ...(typeof value.wikiEnabled === "boolean" ? { wikiEnabled: value.wikiEnabled } : {}),
    ...(typeof value.sharedCount === "number" ? { sharedCount: value.sharedCount } : {}),
    canManage: value.canManage === true,
  }
}

function readPreferences(value: unknown): CatalogPreferences | null {
  if (!isRecord(value) || typeof value.accountId !== 'number' || !Number.isSafeInteger(value.accountId) || value.accountId <= 0
    || typeof value.revision !== 'number' || !Number.isSafeInteger(value.revision) || value.revision < 0
    || typeof value.query !== 'string' || value.query.length > 240
    || typeof value.sort !== 'string' || !['最近更新', '名称升序', '文档数量'].includes(value.sort)
    || !Array.isArray(value.starred) || !value.starred.every(id => typeof id === 'string')) return null
  return { accountId: value.accountId, revision: value.revision, sort: value.sort, query: value.query, starred: value.starred }
}

export async function saveCatalogPreferences(input: CatalogPreferences) {
  const data = expectOk(await send(KNOWLEDGE_PATH + '/catalog-preferences', {
    method: 'PUT', json: input, keepalive: true,
  }))
  const saved = readPreferences(data.preferences)
  if (!saved || saved.accountId !== input.accountId || saved.revision !== input.revision + 1) {
    throw new KnowledgeApiError('bad_response', 200)
  }
  return saved
}

/**
 * 归一知识库列表。畸形或无法识别的内容一律往「不可用」收：
 * 缺少私人库分区、状态不认识、可用却没有库，都按 unavailable 处理，不给使用入口。
 */
export function readKnowledgeLibraries(raw: unknown): KnowledgeLibrariesResult {
  const source = isRecord(raw) ? raw : {}
  const section = isRecord(source.private) ? source.private : {}
  const rawState = PRIVATE_STATES.find(state => state === section.state)
  const library = readLibrary(section.library, 'private')
  const state: PrivateLibraryState = rawState === undefined || (rawState === 'ready' && !library) ? 'unavailable' : rawState
  const shared = Array.isArray(source.shared)
    ? source.shared.map(item => readLibrary(item, 'shared')).filter((item): item is KnowledgeLibrary => item !== undefined)
    : []
  return {
    preferences: readPreferences(source.preferences),
    private: { state, ...(library ? { library } : {}) },
    ...(Array.isArray(source.trash) && { trash: source.trash.flatMap(item => {
      const row = readLibrary(item, 'private')
      if (!row?.trashRevision || row.kind !== 'private' || !isRecord(item) || typeof item.expiresAt !== 'string'
        || !Number.isFinite(Date.parse(item.expiresAt)) || typeof item.remainingDays !== 'number'
        || !Number.isInteger(item.remainingDays) || item.remainingDays < 1) return []
      return [{ ...row, canManage: false, expiresAt: item.expiresAt, remainingDays: item.remainingDays }]
    }) }),
    ...(Array.isArray(source.owned) ? { owned: source.owned.map(item => readLibrary(item, "private")).filter((item): item is KnowledgeLibrary => !!item) } : {}),
    shared,
  }
}

/** 资料列表：整体不是数组才算坏响应；单条缺 id 或名称的跳过，状态不认识的按 unknown。 */
export function readKnowledgeDocuments(raw: unknown): KnowledgeDocument[] {
  const list = isRecord(raw) ? raw.documents : undefined
  if (!Array.isArray(list)) throw new KnowledgeApiError('bad_response', 200)
  return list.flatMap(item => {
    if (!isRecord(item) || typeof item.id !== 'string' || !item.id || typeof item.name !== 'string') return []
    return [{
      id: item.id,
      name: item.name,
      ...(typeof item.qualityRevision === 'string' && /^[a-f0-9]{64}$/.test(item.qualityRevision) ? { qualityRevision: item.qualityRevision } : {}),
      ...(isRecord(item.meta) && Object.values(item.meta).every(v => v === null || ['string', 'number', 'boolean'].includes(typeof v))
        ? { meta: item.meta as NonNullable<KnowledgeDocument['meta']> } : {}),
      ...(item.invalidMeta === true ? { invalidMeta: true } : {}),
      ...(item.wikiProgress === 'pending' || item.wikiProgress === 'running' ? { wikiProgress: item.wikiProgress } : {}),
      ...(item.summaryBusy === true ? { summaryBusy: true } : {}),
      ...(typeof item.rebuildRevision === 'string' && /^[a-f0-9]{64}$/.test(item.rebuildRevision) ? { rebuildRevision: item.rebuildRevision } : {}),
      ...(item.issue === 'empty' || item.issue === 'file' || item.issue === 'limit' || item.issue === 'timeout' || item.issue === 'summary' ? { issue: item.issue } : {}),
      ...(item.canAnalyzeImages === true ? { canAnalyzeImages: true } : {}),
      ...(typeof item.tagRevision === 'string' ? { tagRevision: item.tagRevision } : {}),
      ...(Array.isArray(item.tags) ? { tags: item.tags.flatMap(tag =>
        isRecord(tag) && typeof tag.id === 'string' && typeof tag.name === 'string' ? [{ id: tag.id, name: tag.name }] : []) } : {}),
      ...(typeof item.folder === "string" ? { folder: item.folder } : {}),
      ...(item.searchable === true ? { searchable: true } : {}),
      ...(typeof item.summary === "string" && item.summary ? { summary: item.summary } : {}),
      ...(item.web === true ? { web: true } : {}),
      ...(typeof item.updated === 'string' && Number.isFinite(Date.parse(item.updated)) ? { updated: item.updated } : {}),
      ...(item.manual === true ? { manual: true } : {}),
      size: typeof item.size === 'number' && Number.isFinite(item.size) && item.size >= 0 ? item.size : undefined,
      status: typeof item.status === 'string' ? item.status as KnowledgeDocumentStatus : 'unknown',
    }]
  })
}

export function readKnowledgeSearchResults(raw: unknown): KnowledgeSearchResult[] {
  const list = isRecord(raw) ? raw.results : undefined
  if (!Array.isArray(list)) throw new KnowledgeApiError('bad_response', 200)
  return list.flatMap(item => {
    if (!isRecord(item) || typeof item.documentId !== 'string' || !item.documentId) return []
    return [{
      documentId: item.documentId,
      documentName: typeof item.documentName === 'string' ? item.documentName : '',
      excerpt: typeof item.excerpt === 'string' ? item.excerpt : '',
    }]
  })
}

const libraryPath = (libraryId: string) => `${KNOWLEDGE_PATH}/libraries/${encodeURIComponent(libraryId)}`
/** 资料本身（删除的目标）。 */
const documentPath = (libraryId: string, documentId: string) => `${libraryPath(libraryId)}/documents/${encodeURIComponent(documentId)}`
/** 原文下载是另一个路由：比资料路径多一段 /download。 */
const downloadPath = (libraryId: string, documentId: string) => `${documentPath(libraryId, documentId)}/download`

/** 原文下载地址：平台接口，带当前会话鉴权；不提供也不接受上游直链。 */
export const knowledgeDocumentDownloadUrl = downloadPath

export async function listKnowledgeLibraries(signal?: AbortSignal): Promise<KnowledgeLibrariesResult> {
  return readKnowledgeLibraries(await send(`${KNOWLEDGE_PATH}/libraries`, { method: 'GET', signal }))
}

export async function listKnowledgeDocuments(libraryId: string, signal?: AbortSignal): Promise<KnowledgeDocument[]> {
  return readKnowledgeDocuments(await send(`${libraryPath(libraryId)}/documents`, { method: 'GET', signal }))
}

/** 单个文件的原始二进制上传：文件名放在请求头，正文就是文件本身。 */
export async function uploadKnowledgeDocument(libraryId: string, file: File, signal?: AbortSignal, folder = ''): Promise<{ ok: true }> {
  return expectOk(await send(`${libraryPath(libraryId)}/documents`, {
    method: 'POST',
    headers: {
      'content-type': 'application/octet-stream',
      'X-Knowledge-Filename': encodeURIComponent(file.name),
      ...(folder ? { 'X-Knowledge-Folder': encodeURIComponent(folder) } : {}),
    },
    body: file,
    signal,
  })) as { ok: true }
}

export async function removeKnowledgeDocument(libraryId: string, documentId: string): Promise<{ ok: true }> {
  return expectOk(await send(documentPath(libraryId, documentId), { method: 'DELETE' })) as { ok: true }
}

export async function searchKnowledgeLibrary(libraryId: string, query: string, signal?: AbortSignal): Promise<KnowledgeSearchResult[]> {
  const data = expectOk(await send(`${libraryPath(libraryId)}/search`, { method: 'POST', json: { query }, signal }))
  return readKnowledgeSearchResults(data)
}

/**
 * 经平台接口取回原文。路由错误是 JSON：即使状态码不对或正文是 JSON，也不能当成文件存到本机。
 * 文件名优先取响应的 Content-Disposition，取不到时用列表里的资料名。
 */
export async function downloadKnowledgeDocument(
  libraryId: string,
  documentId: string,
  fallbackName: string,
  signal?: AbortSignal,
): Promise<KnowledgeDownload> {
  const response = await fetch(downloadPath(libraryId, documentId), {
    method: 'GET',
    headers: { accept: 'application/octet-stream, */*' },
    credentials: 'same-origin',
    cache: 'no-store',
    signal,
  })
  if (response.status === 401) notifyUnauthorized()
  const contentType = response.headers.get('content-type') ?? ''
  const isJson = /\bjson\b/i.test(contentType)
  if (!response.ok || isJson) {
    let code = ''
    if (isJson) {
      try {
        const data: unknown = await response.json()
        code = isRecord(data) && typeof data.code === 'string' ? data.code : ''
      } catch {
        code = ''
      }
    }
    throw new KnowledgeApiError(code, response.status)
  }
  return {
    blob: await response.blob(),
    filename: downloadFilename(response.headers.get('content-disposition'), fallbackName),
  }
}

/**
 * 从 Content-Disposition 取文件名：先认 RFC 5987 的 `filename*`，再认普通 `filename`。
 * 只保留最后一段路径并去掉控制字符，响应头里的内容不能决定文件落在哪个目录。
 */
export function downloadFilename(disposition: string | null | undefined, fallback: string): string {
  if (!disposition) return fallback
  const clean = (value: string) => {
    const base = value.split(/[\\/]/).pop() ?? ''
    return base.replace(/[\u0000-\u001f\u007f]/g, '').trim()
  }
  const encoded = /filename\*\s*=\s*(?:[^'"]*)'[^']*'([^;]+)/i.exec(disposition)
  if (encoded?.[1]) {
    try {
      const decoded = clean(decodeURIComponent(encoded[1].trim()))
      if (decoded) return decoded
    } catch {
      // 编码损坏：退到普通 filename。
    }
  }
  const plain = /(?:^|;)\s*filename\s*=\s*"([^"]*)"/i.exec(disposition)
    ?? /(?:^|;)\s*filename\s*=\s*([^;]+)/i.exec(disposition)
  if (plain?.[1]) {
    const decoded = clean(plain[1].trim())
    if (decoded) return decoded
  }
  return fallback
}

export async function knowledgeRequest<T>(path: string, method: SendOptions['method'] = 'GET', json?: unknown, signal?: AbortSignal): Promise<T> {
  return expectOk(await send(path, { method, json, signal })) as T
}

export async function galleryImage(path: string, query: object, signal: AbortSignal) {
  const response = await fetch(path, { method: 'POST', credentials: 'same-origin', cache: 'no-store', signal,
    headers: { 'Content-Type': 'application/json', Accept: 'image/*' }, body: JSON.stringify(query) })
  if (response.status === 401) notifyUnauthorized()
  if (!response.ok) {
    const error = await response.json().catch(() => null)
    throw new KnowledgeApiError(error?.code ?? 'bad_response', response.status)
  }
  const blob = await response.blob()
  if (!/^image\/(png|jpeg|webp|gif)$/.test(blob.type)) throw new KnowledgeApiError('bad_response', response.status)
  return blob
}
