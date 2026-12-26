import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/lib/api'
import {
  createPost, deletePost, fetchPost, fetchPosts, publishPost, savePost, unpublishPost, type PostDetailView,
} from './postsApi'
import type { PostDoc } from './postDoc'

const ID = '3f6c1b2a-9c4e-4f5a-8b7d-2e1c0a9b8d7e'
const DOC: PostDoc = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '正文' }] }] }

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

const detail = (overrides: Partial<PostDetailView> = {}): PostDetailView => ({
  id: ID, title: '标题', status: 'published', hasUnpublishedChanges: false, author: { displayName: '测试用户' }, summary: '摘要',
  mediaCounts: { image: 1, audio: 0, video: 0 }, createdAt: '2026-12-20T01:00:00.000Z', updatedAt: '2026-12-20T01:00:00.000Z',
  publishedAt: '2026-12-20T01:00:00.000Z', doc: DOC, revision: 3, draft: { title: '标题', doc: DOC, revision: 3 }, ...overrides,
})

afterEach(() => vi.unstubAllGlobals())

describe('优秀实践接口封装', () => {
  it('保留作者头像引用，忽略外部地址及含路径的版本号', async () => {
    for (const avatarRef of ['panda', 'self', 'photo:' + ID, 'photo:../admin', 'https://example.org/avatar.png']) {
      const post = { ...detail(), author: { displayName: '同名成员', avatarRef } }
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ ok: true, post })))
      const result = await fetchPost(ID)
      expect(result.author.avatarRef).toBe(['panda', 'self', 'photo:' + ID].includes(avatarRef) ? avatarRef : undefined)
    }
  })

  it('列表：范围、页码、每页条数进 query，关键词去首尾空白、为空不带；AbortSignal 透传', async () => {
    // 每次请求给一个新的 Response（同一个 Response 只能读一次）。
    const fetchMock = vi.fn().mockImplementation(async () => jsonResponse({ ok: true, total: 41, page: 2, pageSize: 20, items: [] }))
    vi.stubGlobal('fetch', fetchMock)
    const controller = new AbortController()
    await fetchPosts({ scope: 'mine', keyword: '  客户 维护  ', page: 2, pageSize: 20 }, controller.signal)
    const [url, options] = fetchMock.mock.calls[0] as [string, RequestInit]
    // URLSearchParams 把空格写成加号。
    expect(url).toBe(`/api/community/posts?scope=mine&page=2&pageSize=20&keyword=${encodeURIComponent('客户 维护').replaceAll('%20', '+')}`)
    expect(options.signal).toBe(controller.signal)

    fetchMock.mockClear()
    await fetchPosts({ scope: 'mine', status: 'unpublished', keyword: '', page: 1, pageSize: 10 })
    expect((fetchMock.mock.calls[0] as [string])[0]).toBe('/api/community/posts?scope=mine&page=1&pageSize=10&status=unpublished')

    fetchMock.mockClear()
    await fetchPosts({ scope: 'all', keyword: '   ', page: 1, pageSize: 10 })
    expect((fetchMock.mock.calls[0] as [string])[0]).toBe('/api/community/posts?scope=all&page=1&pageSize=10')
  })

  it('列表行做防御性归一：缺的计数补 0、发布时间缺省为 null、没有未发布修改', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ ok: true, total: 1, items: [
      { id: ID, title: '标题', status: 'published', author: { displayName: '测试用户' }, mediaCounts: { image: 2 }, publishedAt: '2026-12-20T01:00:00.000Z' },
    ] })))
    const result = await fetchPosts({ scope: 'all', keyword: '', page: 1, pageSize: 20 })
    expect(result.items[0]).toMatchObject({
      id: ID, status: 'published', hasUnpublishedChanges: false, summary: '', mediaCounts: { image: 2, audio: 0, video: 0 }, publishedAt: '2026-12-20T01:00:00.000Z',
    })
  })

  it('详情、新建、保存、发布、下线、删除：方法、地址与请求体', async () => {
    const fetchMock = vi.fn().mockImplementation(async (_url: string, options: RequestInit) => {
      if (options.method === 'DELETE') return jsonResponse({ ok: true })
      return jsonResponse({ ok: true, post: detail() })
    })
    vi.stubGlobal('fetch', fetchMock)
    const calls = () => fetchMock.mock.calls.map(([url, options]) => [options.method, url, options.body ? JSON.parse(options.body as string) : undefined])

    expect(await fetchPost(ID)).toEqual(detail())
    expect(await createPost({ title: '标题', doc: DOC })).toEqual(detail())
    expect(await savePost(ID, { title: '标题', doc: DOC, revision: 3 })).toEqual(detail())
    expect(await publishPost(ID, 3)).toEqual(detail())
    expect(await unpublishPost(ID, 3)).toEqual(detail())
    expect(await deletePost(ID)).toBeUndefined()
    expect(calls()).toEqual([
      ['GET', `/api/community/posts/${ID}`, undefined],
      ['POST', '/api/community/posts', { title: '标题', doc: DOC }],
      ['PUT', `/api/community/posts/${ID}`, { title: '标题', doc: DOC, revision: 3 }],
      ['POST', `/api/community/posts/${ID}/publish`, { revision: 3 }],
      ['POST', `/api/community/posts/${ID}/unpublish`, { revision: 3 }],
      ['DELETE', `/api/community/posts/${ID}`, undefined],
    ])
  })

  it('帖子 ID 进地址前先编码，地址里塞不进路径分隔符', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ ok: true, post: detail() }))
    vi.stubGlobal('fetch', fetchMock)
    await fetchPost('../mine')
    expect((fetchMock.mock.calls[0] as [string])[0]).toBe('/api/community/posts/..%2Fmine')
  })

  it('接口返回不合约定时直接抛错，不把残缺的数据交给界面', async () => {
    for (const body of [
      { total: 1, items: [] }, { ok: true, total: 'x', items: [] }, { ok: true, total: 1 }, { ok: true, total: 1, items: [null, 7] },
    ]) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(body)))
      await expect(fetchPosts({ scope: 'all', keyword: '', page: 1, pageSize: 20 })).rejects.toThrow('接口返回的内容不完整')
    }
    for (const body of [{ ok: false }, { ok: true }, { ok: true, post: { id: ID } }, { ok: true, post: { id: ID, doc: DOC } }]) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(body)))
      await expect(fetchPost(ID)).rejects.toThrow('接口返回的内容不完整')
    }
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('not json', { status: 200 })))
    await expect(deletePost(ID)).rejects.toThrow('接口返回的内容不完整')
  })

  it('服务端的失败原样带出来：状态码与业务 code 都在，界面按 code 分流', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ ok: false, code: 'revision_conflict', error: '这篇帖子在别处已被修改，请重新打开后再试' }, 409)))
    const failure = await savePost(ID, { title: '标题', doc: DOC, revision: 2 }).catch((reason: unknown) => reason)
    expect(failure).toBeInstanceOf(ApiError)
    expect(failure).toMatchObject({ status: 409, code: 'revision_conflict', message: '这篇帖子在别处已被修改，请重新打开后再试' })
  })
})
