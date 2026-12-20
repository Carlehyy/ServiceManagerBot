import { ApiError, api } from '@/lib/api'

/**
 * 管理员「共享知识库」的接口封装（/admin/knowledge 专用，与成员侧知识库页无关）。
 * 管理员只看得到共享库：私有知识库由成员自己管理，这里没有入口，也不展示它们。
 *
 * 契约：
 * - GET  /api/admin/knowledge/libraries
 *       => { ok, libraries: [{ id, name, description, kind: 'shared', revision, state, grants }], members }
 * - POST /api/admin/knowledge/libraries                 { name, description, grants } => { ok: true }
 * - PUT  /api/admin/knowledge/libraries/:libraryId/grants   { revision, grants }      => { ok: true }
 *
 * 没有单独的详情接口：授权弹窗里的数据一律来自重新拉取的列表，保存时带上那份列表的 revision。
 */

export type KnowledgeAccess = 'read' | 'manage'

export interface KnowledgeGrant {
  userId: number
  access: KnowledgeAccess
}

/** 可以被授权的普通成员，名单由服务端给出。 */
export interface KnowledgeMember {
  id: number
  username: string
  name: string | null
}

/** ready：上游创建已确认；pending：还没有得到上游确认，授权要等核对之后才能改。 */
export type LibraryState = 'ready' | 'pending'

export interface SharedLibrary {
  id: string
  name: string
  description: string
  state: LibraryState
  /** 保存授权时要带的版本号；缺失或不合法时为 null，这种库不能保存授权。 */
  revision: number | null
  /** 列表里能识别的授权条目。 */
  grants: KnowledgeGrant[]
  /** 服务端返回的授权条数；grants 不是数组时为 null。 */
  grantCount: number | null
  /** 授权里有识别不了的条目（未知的权限级别、不合法的成员 ID、重复的成员）。 */
  grantIssue: boolean
}

export interface SharedLibraryList {
  libraries: SharedLibrary[]
  members: KnowledgeMember[]
  /** 共享库里数据不完整、没有显示出来的条数（缺 ID 或名称、ID 重复）。 */
  hidden: number
}

export interface CreateSharedLibraryInput {
  name: string
  description: string
  grants: KnowledgeGrant[]
}

export interface SaveLibraryGrantsInput {
  revision: number
  grants: KnowledgeGrant[]
}

/** 服务端错误码：上一个共享库还在等待上游确认，这时再提交会重复创建。 */
export const LIBRARY_PENDING_CODE = 'library_pending'
/** 服务端错误码：授权在编辑期间被改过，revision 已过期。 */
export const REVISION_CONFLICT_CODE = 'revision_conflict'

export const KNOWLEDGE_DATA_ERROR = '共享库列表数据无法识别，请联系维护人员'

/** 服务端的返回不合契约。读取时整份列表不显示，写入时按“没有生效”处理。 */
export class KnowledgeDataError extends Error {
  constructor(message: string = KNOWLEDGE_DATA_ERROR) {
    super(message)
    this.name = 'KnowledgeDataError'
  }
}

export interface KnowledgeFailure {
  /** pending：共享库还在等待上游确认；conflict：授权版本冲突；error：其它失败。 */
  kind: 'pending' | 'conflict' | 'error'
  message: string
  /**
   * 请求没有拿到明确的结果（断网、超时或服务端 5xx）：服务端可能已经执行，
   * 重试之前要先核对，不能当作“没有发生”直接再来一次。
   */
  uncertain: boolean
}

const LIBRARIES_PATH = '/api/admin/knowledge/libraries'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isPositiveInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0

const isAccess = (value: unknown): value is KnowledgeAccess => value === 'read' || value === 'manage'

/** 服务端的错误码只在结尾比对：带前缀的写法（如 knowledge_revision_conflict）按同一个错误处理。 */
const hasCode = (code: string | undefined, expected: string): boolean =>
  code === expected || (code !== undefined && code.endsWith(`_${expected}`))

/**
 * 把接口返回的一条共享库记录整理成界面用的形状。
 * 返回 null 表示这条共享库记录不该显示：缺少 ID 或名称。
 */
export function normalizeLibrary(raw: unknown): SharedLibrary | null {
  if (!isRecord(raw) || raw.kind !== 'shared') return null
  const id = typeof raw.id === 'string' ? raw.id.trim()
    : typeof raw.id === 'number' && Number.isFinite(raw.id) ? String(raw.id) : ''
  if (!id) return null
  const name = typeof raw.name === 'string' ? raw.name.trim() : ''
  if (!name) return null

  const grants: KnowledgeGrant[] = []
  let grantCount: number | null = null
  let grantIssue = false
  if (Array.isArray(raw.grants)) {
    grantCount = raw.grants.length
    const seen = new Set<number>()
    for (const entry of raw.grants) {
      // 识别不了的条目不进 grants：保存时是整体覆盖，把看不懂的授权原样丢掉等于替管理员收回权限。
      if (!isRecord(entry) || !isPositiveInteger(entry.userId) || !isAccess(entry.access) || seen.has(entry.userId)) {
        grantIssue = true
        continue
      }
      seen.add(entry.userId)
      grants.push({ userId: entry.userId, access: entry.access })
    }
  } else {
    grantIssue = true
  }

  return {
    id,
    name,
    description: typeof raw.description === 'string' ? raw.description : '',
    // 状态缺失或不认识时按“未确认”处理：宁可暂时不能改，也不把没核对过的库当成已就绪。
    state: raw.state === 'ready' ? 'ready' : 'pending',
    revision: typeof raw.revision === 'number' && Number.isSafeInteger(raw.revision) && raw.revision > 0 ? raw.revision : null,
    grants,
    grantCount,
    grantIssue,
  }
}

/** 可授权成员：形状不对的条目直接跳过，同一个 ID 只留第一条。 */
export function normalizeMembers(raw: unknown): KnowledgeMember[] {
  if (!Array.isArray(raw)) return []
  const members: KnowledgeMember[] = []
  const seen = new Set<number>()
  for (const entry of raw) {
    if (!isRecord(entry) || !isPositiveInteger(entry.id) || typeof entry.username !== 'string' || !entry.username.trim()) continue
    if (seen.has(entry.id)) continue
    seen.add(entry.id)
    members.push({ id: entry.id, username: entry.username, name: typeof entry.name === 'string' ? entry.name : null })
  }
  return members
}

/**
 * 整理列表接口的返回。libraries / members 不是数组时抛 KnowledgeDataError：整份列表都不可信，
 * 界面按加载失败处理，不拿半份数据去保存授权。
 */
export function normalizeKnowledgeList(raw: unknown): SharedLibraryList {
  if (!isRecord(raw) || !Array.isArray(raw.libraries) || !Array.isArray(raw.members)) throw new KnowledgeDataError()
  const libraries: SharedLibrary[] = []
  const ids = new Set<string>()
  let hidden = 0
  for (const entry of raw.libraries) {
    // 不是共享库的记录直接忽略：不显示、不计数、不提示。私有库有没有、有多少个都不该出现在管理员界面。
    if (!isRecord(entry) || entry.kind !== 'shared') continue
    const library = normalizeLibrary(entry)
    if (!library || ids.has(library.id)) {
      hidden += 1
      continue
    }
    ids.add(library.id)
    libraries.push(library)
  }
  return { libraries, members: normalizeMembers(raw.members), hidden }
}

/** 写接口必须明确回答 ok: true；回答不合契约时不算成功。 */
function expectOk(raw: unknown, message: string): void {
  if (!isRecord(raw) || raw.ok !== true) throw new KnowledgeDataError(message)
}

export async function listSharedLibraries(signal?: AbortSignal): Promise<SharedLibraryList> {
  return normalizeKnowledgeList(await api<unknown>('GET', LIBRARIES_PATH, undefined, { signal }))
}

export async function createSharedLibrary(input: CreateSharedLibraryInput): Promise<void> {
  expectOk(await api<unknown>('POST', LIBRARIES_PATH, input), '新建共享库没有生效：服务端返回了无法识别的结果')
}

export async function saveLibraryGrants(libraryId: string, input: SaveLibraryGrantsInput): Promise<void> {
  const path = `${LIBRARIES_PATH}/${encodeURIComponent(libraryId)}/grants`
  expectOk(await api<unknown>('PUT', path, input), '授权保存没有生效：服务端返回了无法识别的结果')
}

/**
 * 把失败归类并换成给管理员看的中文说明。
 * 断网与没有错误码的 5xx 不展示浏览器或服务器的英文原文，用当前操作的兜底文案，并标记“结果未确认”；
 * 服务端带着错误码与说明的答复（含 5xx）和 4xx 保留服务端给出的中文提示。
 */
export function classifyKnowledgeError(error: unknown, fallback: string): KnowledgeFailure {
  if (error instanceof ApiError) {
    if (hasCode(error.code, LIBRARY_PENDING_CODE)) return { kind: 'pending', message: '共享库还在等待上游确认创建结果', uncertain: false }
    if (hasCode(error.code, REVISION_CONFLICT_CODE)) return { kind: 'conflict', message: '授权在编辑期间被其他人改过', uncertain: false }
    const text = error.message.trim()
    const message = text && !/^HTTP \d{3}$/i.test(text) ? text : ''
    if (error.status >= 500 || error.status === 408) {
      // 带错误码的 5xx 是服务端的明确答复（如“知识治理暂不可用”），操作没有执行；
      // 没有错误码的 5xx 与超时多半来自网关或断线，服务端可能已经执行。
      return error.code !== undefined && message
        ? { kind: 'error', message, uncertain: false }
        : { kind: 'error', message: fallback, uncertain: true }
    }
    return { kind: 'error', message: message || fallback, uncertain: false }
  }
  if (error instanceof KnowledgeDataError) return { kind: 'error', message: error.message, uncertain: false }
  if (error instanceof TypeError) return { kind: 'error', message: fallback, uncertain: true }
  const message = typeof error === 'object' && error !== null && 'message' in error
    ? String((error as { message: unknown }).message).trim()
    : ''
  return { kind: 'error', message: message || fallback, uncertain: false }
}

/** 列表加载失败时的说明文字。 */
export function knowledgeErrorText(error: unknown, fallback: string): string {
  return classifyKnowledgeError(error, fallback).message
}
