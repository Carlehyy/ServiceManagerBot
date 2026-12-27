import { afterEach, describe, expect, it, vi } from 'vitest'
import { CatalogSession } from './catalogSession'
import { initialCatalog } from './catalogFlow'
import type { CatalogPreferences, KnowledgeLibrariesResult } from './memberApi'

const defaults: CatalogPreferences = { accountId: 7, revision: 0, sort: '最近更新', query: '', starred: [] }
const libraries = (preferences: CatalogPreferences): KnowledgeLibrariesResult => ({
  private: { state: 'unavailable' }, preferences,
  shared: ['a', 'b'].map(id => ({ id, name: id, kind: 'shared', canManage: false })),
})
const response = (data: object, status = 200) => new Response(JSON.stringify({ ok: status === 200, ...data }), { status })

function setup() {
  vi.useFakeTimers()
  let view = initialCatalog
  const issue = vi.fn()
  const reload = vi.fn()
  const session = new CatalogSession(next => { view = next }, issue, reload)
  session.restore(libraries(defaults))
  const writes: CatalogPreferences[] = []
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    const input = JSON.parse(String(init.body))
    writes.push(input)
    return response({ preferences: { ...input, revision: input.revision + 1 } })
  })
  vi.stubGlobal('fetch', fetch)
  return { session, issue, reload, fetch, writes, read: () => view, edit: (patch: Partial<typeof view>) => session.update({ ...view, ...patch }) }
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

describe('知识库偏好', () => {
  it('只保存最后的筛选词，清空立即生效，分类不写入账号', async () => {
    const { edit, fetch, writes } = setup()
    edit({ access: '我创建的', category: '操作流程' })
    edit({ query: '交' })
    edit({ query: '交付' })
    await vi.advanceTimersByTimeAsync(300)
    expect(fetch).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(60)
    expect(writes).toEqual([{ ...defaults, query: '交付' }])
    expect(fetch.mock.calls[0]?.[0]).toBe('/api/knowledge/catalog-preferences')
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({ keepalive: true, method: 'PUT', credentials: 'same-origin' })
    edit({ query: '' })
    expect(writes[1]).toEqual({ ...defaults, revision: 1 })
  })
  it('重新同步偏好时保留当前类型和权限，离开后恢复默认筛选', () => {
    const { session, read, edit, fetch } = setup()
    const filters = { access: '共享给我 · 仅查看', category: '专业知识' }
    edit(filters)
    session.restore(libraries({ ...defaults, revision: 1, starred: ['a'] }))
    expect(read()).toMatchObject({ ...filters, starred: ['a'] })
    expect(fetch).not.toHaveBeenCalled()
    session.reset()
    session.restore(libraries(defaults))
    expect(read()).toEqual(initialCatalog)
  })
  it('写入期间快速切换星标和排序，只按最新意图接续提交，不被迟到的列表重置', async () => {
    const { edit, session, read, fetch, writes } = setup()
    let finish!: (reply: Response) => void
    fetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    edit({ starred: ['a'] })
    edit({ starred: ['b'] })
    edit({ sort: '名称升序' })
    session.restore(libraries(defaults))
    expect(fetch).toHaveBeenCalledTimes(1)
    finish(response({ preferences: { ...defaults, revision: 1, starred: ['a'] } }))
    await vi.advanceTimersByTimeAsync(5)
    expect(writes).toEqual([{ ...defaults, revision: 1, starred: ['b'], sort: '名称升序' }])
    session.restore(libraries(defaults))
    expect(read()).toMatchObject({ starred: ['b'], sort: '名称升序' })
  })
  it('版本冲突后重读并合并另一个窗口的星标与搜索词', async () => {
    const { edit, fetch, writes, read, session, reload } = setup()
    fetch.mockResolvedValueOnce(response({ code: 'revision_conflict' }, 409))
    edit({ starred: ['b'] })
    await vi.advanceTimersByTimeAsync(20)
    expect(reload).toHaveBeenCalledOnce()
    session.restore(libraries({ ...defaults, revision: 1, query: '新值', starred: ['a'] }))
    await vi.advanceTimersByTimeAsync(20)
    expect(writes).toEqual([{ ...defaults, revision: 1, query: '新值', starred: ['a', 'b'] }])
    expect(read().starred).toEqual(['a', 'b'])
  })
  it('旧页面给刚撤权的库加星时同步整个目录，并丢弃无效星标', async () => {
    const { edit, fetch, read, session, reload } = setup()
    fetch.mockResolvedValueOnce(response({ code: 'not_found' }, 404))
    edit({ starred: ['b'] })
    await vi.advanceTimersByTimeAsync(10)
    expect(reload).toHaveBeenCalledOnce()
    session.restore({ ...libraries(defaults), shared: [] })
    expect(read().starred).toEqual([])
    expect(fetch).toHaveBeenCalledTimes(1)
  })
  it('退出后忽略旧会话尚未返回的结果', async () => {
    const { edit, fetch, read, session, issue } = setup()
    let finish!: (reply: Response) => void
    fetch.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    edit({ starred: ['a'] })
    session.reset()
    session.restore(libraries({ ...defaults, accountId: 9 }))
    finish(response({ code: 'knowledge_unavailable' }, 503))
    await vi.advanceTimersByTimeAsync(20)
    expect(issue).toHaveBeenLastCalledWith('')
    expect(read()).toEqual(initialCatalog)
  })
  it('保存失败后可重试，注销时作废计时器和迟到的写入结果', async () => {
    const { edit, fetch, session, issue, read } = setup()
    fetch.mockRejectedValueOnce(new TypeError())
    edit({ sort: '文档数量' })
    await vi.advanceTimersByTimeAsync(10)
    expect(issue).toHaveBeenLastCalledWith(expect.stringContaining('未保存'))
    await session.flush()
    expect(issue).toHaveBeenLastCalledWith('')
    edit({ query: '待清空' })
    session.reset()
    session.restore(libraries({ ...defaults, accountId: 9 }))
    await vi.advanceTimersByTimeAsync(500)
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(read()).toEqual(initialCatalog)
  })
})
