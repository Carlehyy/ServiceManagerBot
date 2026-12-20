/**
 * 优秀实践接口封装：帖子（列表 / 详情 / 新建 / 保存 / 发布 / 下线 / 删除）与媒体上传。
 * 路径与请求体形态和 apps/smbot/src/admin/community.ts 的契约一一对应；
 * 接口返回不合约定时直接抛错，不把残缺的数据交给界面。
 */
import { api, ApiError } from '@/lib/api'
import type { MediaKind, PostDoc } from './postDoc'

export const POSTS_PATH = '/api/community/posts'
export const MEDIA_PATH = '/api/community/media'

export type PostStatus = 'draft' | 'published' | 'unpublished'

export interface PostMediaCounts { image: number, audio: number, video: number }

/** 列表行：不带正文。 */
export interface PostView {
  id: string
  title: string
  status: PostStatus
  /** 已发布的帖子上作者还有没发布的修改；读者视角恒为 false。 */
  hasUnpublishedChanges: boolean
  author: { displayName: string }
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
  draft: { title: string, doc: PostDoc, revision: number } | null
}

export interface PostListResult {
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
  scope: 'all' | 'mine'
  keyword: string
  page: number
  pageSize: number
}

const CONTRACT_ERROR = '接口返回的内容不完整'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function postViewOf(value: unknown): PostView {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.title !== 'string') throw new Error(CONTRACT_ERROR)
  const counts = isRecord(value.mediaCounts) ? value.mediaCounts : {}
  const publishedAt = typeof value.publishedAt === 'string' ? value.publishedAt : null
  return {
    id: value.id,
    title: value.title,
    status: value.status as PostStatus,
    hasUnpublishedChanges: value.hasUnpublishedChanges === true,
    author: { displayName: isRecord(value.author) && typeof value.author.displayName === 'string' ? value.author.displayName : '' },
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
  const draft = isRecord(value.draft) && isRecord(value.draft.doc) && typeof value.revision === 'number'
    ? { title: String(value.draft.title ?? ''), doc: value.draft.doc as unknown as PostDoc, revision: Number(value.draft.revision) }
    : null
  return { ...postViewOf(value), doc: value.doc as unknown as PostDoc, revision: value.revision, draft }
}

function listQuery(query: PostListQuery): string {
  const params = new URLSearchParams({ scope: query.scope, page: String(query.page), pageSize: String(query.pageSize) })
  if (query.keyword.trim()) params.set('keyword', query.keyword.trim())
  const text = params.toString()
  return text ? `${POSTS_PATH}?${text}` : POSTS_PATH
}

/** 帖子列表：scope=all 是所有人的已发布帖子，scope=mine 是本人的全部帖子。 */
export async function fetchPosts(query: PostListQuery, signal?: AbortSignal): Promise<PostListResult> {
  const data = await api<unknown>('GET', listQuery(query), undefined, signal ? { signal } : {})
  if (!isRecord(data) || data.ok !== true || typeof data.total !== 'number' || !Array.isArray(data.items)) throw new Error(CONTRACT_ERROR)
  return { total: data.total, page: Number(data.page ?? query.page), pageSize: Number(data.pageSize ?? query.pageSize), items: data.items.map(postViewOf) }
}

/** 帖子详情。 */
export async function fetchPost(id: string, signal?: AbortSignal): Promise<PostDetailView> {
  const data = await api<unknown>('GET', `${POSTS_PATH}/${encodeURIComponent(id)}`, undefined, signal ? { signal } : {})
  if (!isRecord(data) || data.ok !== true) throw new Error(CONTRACT_ERROR)
  return detailOf(data.post)
}

/** 新建草稿。 */
export async function createPost(input: { title: string, doc: PostDoc }): Promise<PostDetailView> {
  const data = await api<unknown>('POST', POSTS_PATH, input)
  if (!isRecord(data) || data.ok !== true) throw new Error(CONTRACT_ERROR)
  return detailOf(data.post)
}

/** 保存工作副本；revision 是读取时的版本号，对不上时抛 409 revision_conflict。 */
export async function savePost(id: string, input: { title: string, doc: PostDoc, revision: number }): Promise<PostDetailView> {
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
