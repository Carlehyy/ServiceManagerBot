/**
 * 优秀实践接口封装：帖子（列表 / 详情 / 新建 / 保存 / 发布 / 下线 / 删除）与媒体上传。
 * 路径与请求体形态和 apps/smbot/src/admin/community.ts 的契约一一对应；
 * 接口返回不合约定时直接抛错，不把残缺的数据交给界面。
 */
import { isCoverIndex, type Material } from '../../../../../../smbot/src/admin/community-materials'
export { coverNames, type Material, type MaterialSort, type MaterialFilter } from '../../../../../../smbot/src/admin/community-materials'
import { isMemberAvatarRef, type MemberAvatarRef } from '../../../../../../smbot/src/admin/profile-avatar-contract'
import { api, ApiError } from '@/lib/api'
import { mediaRefOfSrc, type MediaKind, type PostDoc } from './postDoc'

export const POSTS_PATH = '/api/community/posts'
export const MEDIA_PATH = '/api/community/media'

export function attachmentUrl(id: string, postId?: string) {
  return MEDIA_PATH + '/' + id.slice(0,2) + '/' + id + '.bin' + (postId ? '?post=' + encodeURIComponent(postId) : '')
}

export type PostStatus = 'draft' | 'published' | 'unpublished'

export const topics = ['效率工具', '事件响应', '知识管理', '客户沟通', '项目协作', '其他']
export const currentQuestion = async (signal: AbortSignal) =>
  (await api<{ question: string }>('GET', '/api/community/weekly', undefined, { signal })).question
export interface Attachment {
  id: string
  name: string
  size: number
}
export interface PostExtras {
  topic: string
  summary: string
  weekly: boolean
  cover: number | string | null
  attachments: Attachment[]
}
export const blankExtras = (weekly = false): PostExtras => ({ topic: '其他', summary: '', weekly, cover: null, attachments: [] })
export interface Social {
  liked: boolean
  saved: boolean
  likes: number
  comments: number
}
export interface Highlights {
  question: string
  participants: number
  files: Material[]
  authors: { name: string; count: number; avatarRef?: MemberAvatarRef }[]
}
export interface CommentPage {
  items: {
    id: number
    name: string
    avatarRef?: MemberAvatarRef
    body: string
    createdAt: number
    mine: boolean
    reply: null | { deleted: true } | { name: string; body: string }
  }[]
  total: number
  more: boolean
}
export interface PostMediaCounts {
  image: number
  audio: number
  video: number
}

/** 列表行：不带正文。 */
export interface PostView {
  savedMediaIds?: string[]
  downloads?: number
  extras?: PostExtras
  social?: Social
  id: string
  title: string
  status: PostStatus
  /** 已发布的帖子上作者还有没发布的修改；读者视角恒为 false。 */
  hasUnpublishedChanges: boolean
  author: { displayName: string; avatarRef?: MemberAvatarRef }
  summary: string
  mediaCounts: PostMediaCounts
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

export type SavedCounts = { cases: number; files: number }
export interface PostListResult {
  savedCounts?: SavedCounts
  highlights?: Highlights
  total: number
  page: number
  pageSize: number
  items: PostView[]
}

export interface MediaView {
  id: string
  kind: MediaKind
  mime: string
  size: number
  /** 正文里引用的地址。 */
  src: string
}

export interface PostListQuery {
  scope: 'all' | 'mine' | 'saved'
  status?: PostStatus
  sort?: string
  topic?: string
  weekly?: boolean
  highlights?: boolean
  keyword: string
  page: number
  pageSize: number
}

const CONTRACT_ERROR = '接口返回的内容不完整'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function extrasOf(value: unknown): { extras?: PostExtras } {
  if (value == null) return {}
  if (
    !isRecord(value) ||
    !Array.isArray(value.attachments) ||
    typeof value.summary !== 'string' ||
    typeof value.topic !== 'string' ||
    typeof value.weekly !== 'boolean' ||
    (value.cover !== null && !isCoverIndex(value.cover) && mediaRefOfSrc(value.cover)?.kind !== 'image') ||
    value.attachments.some((f) => !isRecord(f) || typeof f.name !== 'string' || typeof f.size !== 'number' || typeof f.id !== 'string')
  )
    throw new Error(CONTRACT_ERROR)
  return { extras: value as unknown as PostExtras }
}

function postViewOf(value: unknown): PostView {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.title !== 'string') throw new Error(CONTRACT_ERROR)
  const counts = isRecord(value.mediaCounts) ? value.mediaCounts : {}
  const publishedAt = typeof value.publishedAt === 'string' ? value.publishedAt : null
  return {
    id: value.id,
    ...extrasOf(value.extras),
    ...(Array.isArray(value.savedMediaIds) ? { savedMediaIds: value.savedMediaIds.filter((id) => typeof id === 'string') } : {}),
    ...(typeof value.downloads === 'number' ? { downloads: value.downloads } : {}),
    ...(isRecord(value.social) ? { social: value.social as unknown as Social } : {}),
    title: value.title,
    status: value.status as PostStatus,
    hasUnpublishedChanges: value.hasUnpublishedChanges === true,
    author: {
      displayName: isRecord(value.author) && typeof value.author.displayName === 'string' ? value.author.displayName : '',
      avatarRef: isRecord(value.author) && isMemberAvatarRef(value.author.avatarRef) ? value.author.avatarRef : undefined,
    },
    summary: typeof value.summary === 'string' ? value.summary : '',
    mediaCounts: {
      image: Number(counts.image ?? 0),
      audio: Number(counts.audio ?? 0),
      video: Number(counts.video ?? 0),
    },
    createdAt: typeof value.createdAt === 'string' ? value.createdAt : '',
    updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : '',
    publishedAt,
  }
}

function detailOf(value: unknown): PostDetailView {
  if (!isRecord(value) || !isRecord(value.doc) || typeof value.revision !== 'number') throw new Error(CONTRACT_ERROR)
  const draft =
    isRecord(value.draft) && isRecord(value.draft.doc) && typeof value.revision === 'number'
      ? {
          ...extrasOf(value.draft.extras),
          title: String(value.draft.title ?? ''),
          doc: value.draft.doc as unknown as PostDoc,
          revision: Number(value.draft.revision),
        }
      : null
  return { ...postViewOf(value), doc: value.doc as unknown as PostDoc, revision: value.revision, draft }
}

function listQuery(query: PostListQuery): string {
  const params = new URLSearchParams({ scope: query.scope, page: String(query.page), pageSize: String(query.pageSize) })
  if (query.keyword.trim()) params.set('keyword', query.keyword.trim())
  if (query.scope === 'mine' && query.status) params.set('status', query.status)
  if (query.sort) params.set('sort', query.sort)
  if (query.topic) params.set('topic', query.topic)
  if (query.weekly) params.set('weekly', '1')
  if (query.highlights) params.set('highlights', '1')
  const text = params.toString()
  return text ? `${POSTS_PATH}?${text}` : POSTS_PATH
}

/** 帖子列表：scope=all 是所有人的已发布帖子，scope=mine 是本人的全部帖子。 */
export async function fetchPosts(query: PostListQuery, signal?: AbortSignal): Promise<PostListResult> {
  const data = await api<unknown>('GET', listQuery(query), undefined, signal ? { signal } : {})
  if (!isRecord(data) || data.ok !== true || typeof data.total !== 'number' || !Array.isArray(data.items)) throw new Error(CONTRACT_ERROR)
  return {
    savedCounts: data.savedCounts as SavedCounts | undefined,
    highlights: data.highlights as Highlights | undefined,
    total: data.total,
    page: Number(data.page ?? query.page),
    pageSize: Number(data.pageSize ?? query.pageSize),
    items: data.items.map(postViewOf),
  }
}

/** 帖子详情。 */
export async function fetchPost(id: string, signal?: AbortSignal): Promise<PostDetailView> {
  const data = await api<unknown>('GET', `${POSTS_PATH}/${encodeURIComponent(id)}`, undefined, signal ? { signal } : {})
  if (!isRecord(data) || data.ok !== true) throw new Error(CONTRACT_ERROR)
  return detailOf(data.post)
}

/** 新建草稿。 */
export async function createPost(input: { extras?: PostExtras; title: string; doc: PostDoc }): Promise<PostDetailView> {
  const data = await api<unknown>('POST', POSTS_PATH, input)
  if (!isRecord(data) || data.ok !== true) throw new Error(CONTRACT_ERROR)
  return detailOf(data.post)
}

/** 保存工作副本；revision 是读取时的版本号，对不上时抛 409 revision_conflict。 */
export async function savePost(
  id: string,
  input: { extras?: PostExtras; title: string; doc: PostDoc; revision: number },
): Promise<PostDetailView> {
  const data = await api<unknown>('PUT', `${POSTS_PATH}/${encodeURIComponent(id)}`, input)
  if (!isRecord(data) || data.ok !== true) throw new Error(CONTRACT_ERROR)
  return detailOf(data.post)
}

/** 把工作副本发布为对外版本。 */
export async function publishPost(id: string, revision: number): Promise<PostDetailView> {
  const data = await api<unknown>('POST', `${POSTS_PATH}/${encodeURIComponent(id)}/publish`, { revision })
  if (!isRecord(data) || data.ok !== true) throw new Error(CONTRACT_ERROR)
  return detailOf(data.post)
}

/** 下线：撤掉对外版本，工作副本保留。 */
export async function unpublishPost(id: string, revision: number): Promise<PostDetailView> {
  const data = await api<unknown>('POST', `${POSTS_PATH}/${encodeURIComponent(id)}/unpublish`, { revision })
  if (!isRecord(data) || data.ok !== true) throw new Error(CONTRACT_ERROR)
  return detailOf(data.post)
}

/** 删除本人的帖子。 */
export async function deletePost(id: string): Promise<void> {
  const data = await api<unknown>('DELETE', `${POSTS_PATH}/${encodeURIComponent(id)}`)
  if (!isRecord(data) || data.ok !== true) throw new Error(CONTRACT_ERROR)
}

export { ApiError }

export async function reactToPost(id: string, kind: 'like' | 'save', active: boolean) {
  const result = await api<{ social: Social }>('PUT', POSTS_PATH + '/' + encodeURIComponent(id) + '/reaction', { kind, active })
  if (!result.social) throw new Error(CONTRACT_ERROR)
  return result.social
}

export async function comments(
  id: string,
  options: { before?: number; add?: { body: string; requestId: string; replyTo?: number }; signal?: AbortSignal },
) {
  const path = POSTS_PATH + '/' + encodeURIComponent(id) + '/comments'
  const page = await api<CommentPage>(
    options.add ? 'POST' : 'GET',
    options.before ? path + '?before=' + options.before : path,
    options.add,
    { signal: options.signal },
  )
  if (!Array.isArray(page.items)) throw new Error(CONTRACT_ERROR)
  return page
}

export async function deleteComment(id: string, commentId: number) {
  await api('DELETE', POSTS_PATH + '/' + encodeURIComponent(id) + '/comments/' + commentId)
}
