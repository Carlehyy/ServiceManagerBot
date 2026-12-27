import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  downloadFilename, downloadKnowledgeDocument, KnowledgeApiError,
  knowledgeDocumentDownloadUrl, listKnowledgeDocuments, listKnowledgeLibraries,
  readKnowledgeLibraries, removeKnowledgeDocument, searchKnowledgeLibrary, uploadKnowledgeDocument,
} from './memberApi'
import { knowledgeErrorMessage } from './memberFlow'

const LIBRARY = '3f1d9c6e-7a2b-4c3d-9e8f-1a2b3c4d5e6f'
const DOCUMENT = 'a'.repeat(64)
const DOCUMENTS_PATH = `/api/knowledge/libraries/${LIBRARY}/documents`

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } })
}

const lastCall = (fetchMock: ReturnType<typeof vi.fn>) => fetchMock.mock.calls.at(-1) as [string, RequestInit]
const headerOf = (init: RequestInit, name: string) => new Headers(init.headers).get(name)

const librariesPayload = {
  ok: true,
  private: { state: 'ready', library: { id: LIBRARY, name: '我的知识库', description: '', kind: 'private', canManage: true } },
  shared: [{ id: 'shared-1', name: '网点服务规范', description: '团队共用', kind: 'shared', canManage: false }],
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('成员知识库请求封装', () => {
  it('知识库列表：GET 固定路径，同源会话、不落缓存，AbortSignal 只作为请求选项', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(librariesPayload))
    vi.stubGlobal('fetch', fetchMock)
    const controller = new AbortController()
    const result = await listKnowledgeLibraries(controller.signal)
    const [url, init] = lastCall(fetchMock)
    expect(url).toBe('/api/knowledge/libraries')
    expect(init.method).toBe('GET')
    expect(init.body).toBeUndefined()
    expect(init.credentials).toBe('same-origin')
    expect(init.cache).toBe('no-store')
    expect(init.signal).toBe(controller.signal)
    expect(result.private.state).toBe('ready')
    expect(result.private.library?.id).toBe(LIBRARY)
    expect(result.shared).toHaveLength(1)
  })

  it('资料列表与删除：路径里的 ID 一律编码，不接受任意上游标识', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ ok: true, documents: [{ id: DOCUMENT, name: '排障手册.pdf', size: 2048, status: 'completed', canAnalyzeImages: true }] }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
    vi.stubGlobal('fetch', fetchMock)

    const documents = await listKnowledgeDocuments(LIBRARY)
    expect(lastCall(fetchMock)[0]).toBe(DOCUMENTS_PATH)
    expect(lastCall(fetchMock)[1].method).toBe('GET')
    expect(documents).toEqual([{ id: DOCUMENT, name: '排障手册.pdf', size: 2048, status: 'completed', canAnalyzeImages: true }])

    await removeKnowledgeDocument('lib/with space', 'doc?#raw')
    expect(lastCall(fetchMock)[0]).toBe(`/api/knowledge/libraries/${encodeURIComponent('lib/with space')}/documents/${encodeURIComponent('doc?#raw')}`)
    expect(lastCall(fetchMock)[1].method).toBe('DELETE')
  })

  it('上传：文件以原始二进制发送，文件名放请求头并编码，正文不包 multipart', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ ok: true }))
    vi.stubGlobal('fetch', fetchMock)
    const file = new File(['%PDF-1.4 synthetic'], '排障 手册.pdf', { type: 'application/pdf' })
    const controller = new AbortController()

    await uploadKnowledgeDocument(LIBRARY, file, controller.signal)
    const [url, init] = lastCall(fetchMock)
    expect(url).toBe(DOCUMENTS_PATH)
    expect(init.method).toBe('POST')
    expect(headerOf(init, 'content-type')).toBe('application/octet-stream')
    expect(headerOf(init, 'x-knowledge-filename')).toBe(encodeURIComponent('排障 手册.pdf'))
    expect(init.body).toBe(file)
    expect(init.signal).toBe(controller.signal)
  })

  it('检索：关键词只在请求体里，不进地址栏', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ ok: true, results: [
      { documentId: DOCUMENT, documentName: '排障手册.txt', excerpt: '第一步：确认现象' },
    ] }))
    vi.stubGlobal('fetch', fetchMock)

    const results = await searchKnowledgeLibrary(LIBRARY, '私有检索词')
    const [url, init] = lastCall(fetchMock)
    expect(url).toBe(`${DOCUMENTS_PATH.replace('/documents', '')}/search`)
    expect(url).not.toContain('私有检索词')
    expect(JSON.parse(init.body as string)).toEqual({ query: '私有检索词' })
    expect(results[0]?.excerpt).toBe('第一步：确认现象')
  })

  it('下载：取回文件与 Content-Disposition 里的文件名，优先 RFC 5987 的 filename*', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('synthetic-bytes', {
      status: 200,
      headers: {
        'content-type': 'application/octet-stream',
        'content-disposition': `attachment; filename="source"; filename*=UTF-8''${encodeURIComponent('排障手册.txt')}`,
      },
    }))
    vi.stubGlobal('fetch', fetchMock)
    const file = await downloadKnowledgeDocument(LIBRARY, DOCUMENT, '回退名.txt')
    expect(lastCall(fetchMock)[0]).toBe(`${DOCUMENTS_PATH}/${DOCUMENT}/download`)
    expect(await file.blob.text()).toBe('synthetic-bytes')
    expect(file.filename).toBe('排障手册.txt')
  })

  it('下载拿到 JSON 一律当失败：哪怕是 200 也不把错误正文存成文件', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ ok: false, code: 'not_found', error: '资料或知识库不存在' }, 200)))
    await expect(downloadKnowledgeDocument(LIBRARY, DOCUMENT, 'x.txt')).rejects.toMatchObject({ code: 'not_found', status: 200 })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('<html>bad gateway</html>', { status: 502, headers: { 'content-type': 'text/html' } })))
    await expect(downloadKnowledgeDocument(LIBRARY, DOCUMENT, 'x.txt')).rejects.toMatchObject({ code: '', status: 502 })
  })
})

describe('成员知识库错误归一', () => {
  it('HTTP 失败与 2xx 里的 {ok:false} 都归一成带 code 的错误，且不携带服务端说明文字', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ ok: false, code: 'secure_transport_required', error: '服务端内部说明 <b>x</b>' }, 403)))
    const failed = listKnowledgeLibraries()
    await expect(failed).rejects.toBeInstanceOf(KnowledgeApiError)
    const error = await failed.catch((reason: unknown) => reason as KnowledgeApiError) as KnowledgeApiError
    expect(error.code).toBe('secure_transport_required')
    expect(error.status).toBe(403)
    expect(error.message).not.toContain('服务端内部说明')
    expect(knowledgeErrorMessage(error, '兜底')).toContain('平台访问地址')

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ ok: false, code: 'rate_limited', error: 'slow down' }, 200)))
    await expect(listKnowledgeLibraries()).rejects.toMatchObject({ code: 'rate_limited', status: 200 })
  })

  it('没有 code 时只留 HTTP 状态；断网的 TypeError 原样抛出', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('nope', { status: 500, headers: { 'content-type': 'text/plain' } })))
    await expect(listKnowledgeLibraries()).rejects.toMatchObject({ code: '', status: 500 })
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')))
    await expect(listKnowledgeLibraries()).rejects.toBeInstanceOf(TypeError)
  })

  it('任何 401 都通知壳层登录失效', async () => {
    const dispatchEvent = vi.fn()
    vi.stubGlobal('window', { dispatchEvent })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ ok: false, code: 'login_required', error: 'x' }, 401)))
    await expect(listKnowledgeLibraries()).rejects.toMatchObject({ code: 'login_required' })
    expect(dispatchEvent).toHaveBeenCalledTimes(1)
    expect(String((dispatchEvent.mock.calls[0] as unknown as [Event])[0]?.type)).toBe('smbot:unauthorized')
  })

  it('写接口没有明确的 ok:true 不算成功', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({})))
    await expect(removeKnowledgeDocument(LIBRARY, DOCUMENT)).rejects.toMatchObject({ code: 'bad_response' })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 204 })))
    await expect(removeKnowledgeDocument(LIBRARY, DOCUMENT)).rejects.toMatchObject({ code: 'bad_response' })
  })
})

describe('成员知识库响应收口', () => {
  it('私人库分区缺失、状态不认识、可用却没有库，都按暂不可用处理', () => {
    expect(readKnowledgeLibraries(null).private.state).toBe('unavailable')
    expect(readKnowledgeLibraries({ ok: true, private: { state: 'someday' }, shared: [] }).private.state).toBe('unavailable')
    expect(readKnowledgeLibraries({ ok: true, private: { state: 'ready' }, shared: [] }).private).toEqual({ state: 'unavailable' })
    expect(readKnowledgeLibraries({ ok: true, private: { state: 'unavailable' }, shared: [] }).private).toEqual({ state: 'unavailable' })
    expect(readKnowledgeLibraries({ ok: true, private: { state: 'unavailable' }, shared: 'not-a-list' }).shared).toEqual([])
  })

  it('保留合法的知识库类型，忽略未知类型，不改变共享权限', () => {
    const result = readKnowledgeLibraries({
      owned: [{ id: 'x', name: '手册', category: '操作流程', sharedCount: 2 }],
      shared: [{ id: 'y', name: '案例', category: '实践案例' }, { id: 'z', name: '旧库', category: '未知' }],
    })
    expect(result.owned?.[0]).toMatchObject({ category: '操作流程', sharedCount: 2 })
    expect(result.shared[0]).toMatchObject({ category: '实践案例', canManage: false })
    expect(result.shared[1].category).toBeUndefined()
  })

  it('只接受有清理期限和版本的自建回收站记录，不能取得编辑文档权限', () => {
    const row = { id: 'old', kind: 'private', name: '交接', canManage: true, trashRevision: 'b'.repeat(64),
      expiresAt: '2027-01-01T00:00:00Z', remainingDays: 10 }
    const result = readKnowledgeLibraries({ shared: [{ ...row, kind: 'shared' }],
      trash: [row, { ...row, kind: 'shared' }, { ...row, trashRevision: null }, { ...row, remainingDays: 0 }] })
    expect(result.shared[0].trashRevision).toBeUndefined()
    expect(result.trash).toMatchObject([{ ...row, canManage: false }])
  })

  it('仅个人库接受有效的基本信息版本，忽略共享库或畸形版本', () => {
    const infoRevision = '1'.repeat(64)
    const item = { id: 'a', name: '手册', infoRevision, leaveRevision: '2'.repeat(64) }
    const result = readKnowledgeLibraries({
      owned: [item, { ...item, id: 'b', infoRevision: '无效' }],
      shared: [{ ...item, id: 'c', canManage: true }, { ...item, id: 'd', leaveRevision: 'bad' }],
    })
    expect(result.owned?.map(l => l.infoRevision)).toEqual([infoRevision, undefined])
    expect(result.shared[0].infoRevision).toBeUndefined()
    expect(result.owned?.[0].leaveRevision).toBeUndefined()
    expect(result.shared.map(l => l.leaveRevision)).toEqual([item.leaveRevision, undefined])
  })

  it('库的权限缺省按只读；有一处说共享就按共享提示；畸形条目跳过', () => {
    const result = readKnowledgeLibraries({ ok: true, private: { state: 'unavailable' }, shared: [
      { id: 'a', name: '缺权限字段' },
      { id: 'b', name: '维护库', canManage: true },
      { id: 'c', name: '私人标记出现在共享名单', kind: 'private', canManage: true },
      { name: '缺 id' },
    ] })
    expect(result.shared.map(library => [library.canManage, library.kind])).toEqual([[false, 'shared'], [true, 'shared'], [true, 'shared']])
    expect(readKnowledgeLibraries({ private: { state: 'ready', library: { id: 'p', name: 'x', kind: 'shared' } } }).private.library?.kind).toBe('shared')
  })

  it('资料与检索结果整体不是数组算坏响应；单条资料状态不认识按 unknown', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(jsonResponse({ ok: true, documents: 'nope' }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, documents: [{ id: 'd1', name: 'a.txt', size: -1, status: 'brand-new' }, { id: '', name: 'bad' }] }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, results: null }))
      .mockResolvedValueOnce(jsonResponse({ ok: true, results: [{ documentId: 'd1' }, { documentId: 5 }] })))
    await expect(listKnowledgeDocuments(LIBRARY)).rejects.toMatchObject({ code: 'bad_response' })
    expect(await listKnowledgeDocuments(LIBRARY)).toEqual([{ id: 'd1', name: 'a.txt', size: undefined, status: 'brand-new' }])
    await expect(searchKnowledgeLibrary(LIBRARY, 'q')).rejects.toMatchObject({ code: 'bad_response' })
    expect(await searchKnowledgeLibrary(LIBRARY, 'q')).toEqual([{ documentId: 'd1', documentName: '', excerpt: '' }])
  })

  it('下载文件名：先认 filename*，再认普通 filename，取不到用列表里的名称，并去掉路径与控制字符', () => {
    expect(downloadFilename(`attachment; filename="source"; filename*=UTF-8''${encodeURIComponent('值班 交接.md')}`, '回退.txt')).toBe('值班 交接.md')
    expect(downloadFilename('attachment; filename="plain name.pdf"', '回退.txt')).toBe('plain name.pdf')
    expect(downloadFilename('attachment; filename=unquoted.txt', '回退.txt')).toBe('unquoted.txt')
    expect(downloadFilename(`attachment; filename*=UTF-8''%E0%A4%A`, '回退.txt')).toBe('回退.txt')
    expect(downloadFilename('attachment; filename="..\\..\\evil.txt"', '回退.txt')).toBe('evil.txt')
    expect(downloadFilename('attachment; filename="\u0001bad\u0002.txt"', '回退.txt')).toBe('bad.txt')
    expect(downloadFilename(null, '回退.txt')).toBe('回退.txt')
    expect(knowledgeDocumentDownloadUrl('a/b', 'c d')).toBe('/api/knowledge/libraries/a%2Fb/documents/c%20d/download')
  })
})
