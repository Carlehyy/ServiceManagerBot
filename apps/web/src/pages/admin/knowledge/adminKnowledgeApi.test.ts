import { beforeEach, describe, expect, it, vi } from 'vitest'
import { api, ApiError } from '@/lib/api'
import {
  classifyKnowledgeError,
  createSharedLibrary,
  KnowledgeDataError,
  knowledgeErrorText,
  listSharedLibraries,
  normalizeLibrary,
  normalizeMembers,
  saveLibraryGrants,
} from './adminKnowledgeApi'

vi.mock('@/lib/api', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, api: vi.fn() }
})

const mockedApi = vi.mocked(api)
const LIBRARIES = '/api/admin/knowledge/libraries'
const LIBRARY_ID = '6f1d4c38-5c0e-4a4f-9a48-2f0b1f7c9a10'

const library = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: LIBRARY_ID,
  name: '产品常见问题',
  description: '售前与售后的高频问题',
  kind: 'shared',
  revision: 3,
  state: 'ready',
  grants: [{ userId: 2, access: 'read' }, { userId: 3, access: 'manage' }],
  ...patch,
})

/** 列表接口的返回经 listSharedLibraries 整理；这里只关心整理结果。 */
const normalize = async (raw: unknown) => {
  mockedApi.mockResolvedValue(raw)
  return listSharedLibraries()
}

beforeEach(() => mockedApi.mockReset())

describe('共享知识库列表接口', () => {
  it('使用固定的 GET 接口，并带上中止信号', async () => {
    const controller = new AbortController()
    mockedApi.mockResolvedValue({ ok: true, libraries: [library()], members: [] })
    const result = await listSharedLibraries(controller.signal)
    expect(mockedApi).toHaveBeenCalledWith('GET', LIBRARIES, undefined, { signal: controller.signal })
    expect(result.libraries.map(item => item.id)).toEqual([LIBRARY_ID])
    expect(result.hidden).toBe(0)
  })

  it('私有库与残缺记录不显示；私有库连条数都不透露，残缺的共享库记录才计入未显示', async () => {
    const result = await normalize({ libraries: [
      library(),
      library({ id: '11111111-1111-4111-8111-111111111111', name: '成员私有笔记', kind: 'private' }),
      library({ id: '44444444-4444-4444-8444-444444444444', name: '另一条私有记录', kind: 'private' }),
      library({ id: '55555555-5555-4555-8555-555555555555', name: '类型缺失的记录', kind: undefined }),
      library({ id: '22222222-2222-4222-8222-222222222222', kind: 'shared', name: '' }),
      library({ name: '没有 ID 的记录', kind: 'shared' }),
      'not-an-object',
      // 与第一条同一个 ID：只留先出现的那条，后面的不重复显示。
      library({ name: '重复 ID 的记录' }),
    ], members: [] })
    expect(result.libraries.map(item => item.name)).toEqual(['产品常见问题'])
    // 三条私有或类型不明的记录不计数；计数只来自三条残缺的共享库记录。
    expect(result.hidden).toBe(3)
    expect(JSON.stringify(result)).not.toContain('成员私有笔记')
    expect(JSON.stringify(result)).not.toContain('另一条私有记录')
    expect(JSON.stringify(result)).not.toContain('类型缺失的记录')
    expect(JSON.stringify(result)).not.toContain('没有 ID 的记录')
    expect(JSON.stringify(result)).not.toContain('重复 ID 的记录')
    // 只有私有库时，界面看到的是“没有共享库”，而不是“有 N 条没显示”。
    const onlyPrivate = await normalize({ libraries: [library({ id: '11111111-1111-4111-8111-111111111111', name: '成员私有笔记', kind: 'private' })], members: [] })
    expect(onlyPrivate).toEqual({ libraries: [], members: [], hidden: 0 })
  })

  it('数字 ID 转成字符串；状态缺失或不认识按待核对；revision 不合法时记为 null', () => {
    expect(normalizeLibrary(library({ id: 42 }))?.id).toBe('42')
    for (const state of [undefined, 'unknown', null]) {
      expect(normalizeLibrary(library({ state }))?.state).toBe('pending')
    }
    for (const revision of [undefined, -1, 0, 1.5, '3']) {
      expect(normalizeLibrary(library({ revision }))?.revision).toBeNull()
    }
    expect(normalizeLibrary(library())?.revision).toBe(3)
  })

  it('识别不了的授权不会让整条记录消失：标记异常，只保留能识别的条目', () => {
    const item = normalizeLibrary(library({ grants: [
      { userId: 2, access: 'read' },
      { userId: 3, access: 'write' },
      { userId: 0, access: 'read' },
      { userId: 2, access: 'manage' },
      'garbage',
    ] }))
    expect(item?.grantIssue).toBe(true)
    expect(item?.grants).toEqual([{ userId: 2, access: 'read' }])
    expect(item?.grantCount).toBe(5)
    const missing = normalizeLibrary(library({ grants: undefined }))
    expect(missing?.grantIssue).toBe(true)
    expect(missing?.grants).toEqual([])
    expect(missing?.grantCount).toBeNull()
    // 能完整识别的授权不带异常标记。
    expect(normalizeLibrary(library())?.grantIssue).toBe(false)
  })

  it('libraries 或 members 不是数组时拒绝整份数据，给出中文说明', async () => {
    for (const raw of [{ ok: true, libraries: {}, members: [] }, null, 'text', [], { libraries: [] }, { members: [] }]) {
      mockedApi.mockResolvedValue(raw)
      await expect(listSharedLibraries()).rejects.toBeInstanceOf(KnowledgeDataError)
    }
    mockedApi.mockResolvedValue({ ok: true })
    await expect(listSharedLibraries()).rejects.toThrow('共享库列表数据无法识别，请联系维护人员')
  })

  it('可授权成员：跳过残缺记录，同一个 ID 只留第一条，没有姓名时为 null', () => {
    expect(normalizeMembers([
      { id: 2, username: 'wx100001', name: '张三' },
      { id: 2, username: 'wx100009', name: '重复的人' },
      { id: 3, username: 'wx100002', name: null },
      { id: 0, username: 'wx100003', name: '坏 ID' },
      { id: 4, name: '没有工号' },
      { id: 5, username: '  ', name: '空工号' },
      null,
    ])).toEqual([
      { id: 2, username: 'wx100001', name: '张三' },
      { id: 3, username: 'wx100002', name: null },
    ])
    expect(normalizeMembers('not-a-list')).toEqual([])
  })
})

describe('共享知识库写接口', () => {
  it('创建只提交名称、描述与授权，不夹带其它字段', async () => {
    mockedApi.mockResolvedValue({ ok: true })
    const input = { name: '产品常见问题', description: '', grants: [{ userId: 2, access: 'read' as const }] }
    await createSharedLibrary(input)
    expect(mockedApi).toHaveBeenCalledWith('POST', LIBRARIES, input)
    expect(Object.keys(mockedApi.mock.calls[0][2] as object)).toEqual(['name', 'description', 'grants'])
  })

  it('保存授权：ID 做路径编码，请求体只有 revision 与 grants', async () => {
    mockedApi.mockResolvedValue({ ok: true })
    const grants = [{ userId: 3, access: 'manage' as const }]
    await saveLibraryGrants('a/b c', { revision: 7, grants })
    expect(mockedApi).toHaveBeenCalledWith('PUT', `${LIBRARIES}/a%2Fb%20c/grants`, { revision: 7, grants })
    expect(Object.keys(mockedApi.mock.calls[0][2] as object)).toEqual(['revision', 'grants'])
  })

  it('写接口没有明确回答 ok: true 时按没有生效处理，不算成功', async () => {
    for (const raw of [undefined, null, {}, { ok: false }, { ok: 'yes' }]) {
      mockedApi.mockResolvedValue(raw)
      await expect(createSharedLibrary({ name: '产品常见问题', description: '', grants: [] })).rejects.toThrow(KnowledgeDataError)
      await expect(saveLibraryGrants('abc', { revision: 1, grants: [] })).rejects.toThrow('授权保存没有生效')
    }
  })
})

describe('失败归类', () => {
  const fallback = '操作失败，请稍后重试'

  it('library_pending 归为“等待上游确认”，带前缀的错误码同样识别', () => {
    for (const code of ['library_pending', 'knowledge_library_pending']) {
      expect(classifyKnowledgeError(new ApiError('still pending', 409, code), fallback)).toEqual({
        kind: 'pending', message: '共享库还在等待上游确认创建结果', uncertain: false,
      })
    }
  })

  it('revision_conflict 归为“授权版本冲突”，带前缀的错误码同样识别', () => {
    for (const code of ['revision_conflict', 'knowledge_revision_conflict']) {
      expect(classifyKnowledgeError(new ApiError('conflict', 409, code), fallback)).toEqual({
        kind: 'conflict', message: '授权在编辑期间被其他人改过', uncertain: false,
      })
    }
    // 同样是 409，没有这个错误码时按普通失败处理，不冒充版本冲突。
    expect(classifyKnowledgeError(new ApiError('名称重复', 409, 'duplicate_name'), fallback).kind).toBe('error')
  })

  it('断网、超时与没有错误码的 5xx：用中文兜底，不透传英文原文，并标记结果未确认', () => {
    for (const error of [new TypeError('Failed to fetch'), new ApiError('Internal Server Error', 500), new ApiError('timeout', 408), new ApiError('x', 503)]) {
      expect(classifyKnowledgeError(error, fallback)).toEqual({ kind: 'error', message: fallback, uncertain: true })
    }
  })

  it('服务端带着错误码与中文说明的 5xx 是明确答复：保留说明，不算结果未确认', () => {
    expect(classifyKnowledgeError(new ApiError('知识治理暂不可用，请稍后重试或联系平台维护人员', 503, 'knowledge_unavailable'), fallback)).toEqual({
      kind: 'error', message: '知识治理暂不可用，请稍后重试或联系平台维护人员', uncertain: false,
    })
    // 有错误码但没有说明正文时仍然只能说兜底，并按结果未确认处理。
    expect(classifyKnowledgeError(new ApiError('HTTP 503', 503, 'knowledge_unavailable'), fallback)).toEqual({
      kind: 'error', message: fallback, uncertain: true,
    })
  })

  it('4xx 保留服务端的中文提示，结果明确；没有提示正文时才用兜底', () => {
    expect(classifyKnowledgeError(new ApiError('共享库名称重复', 409, 'duplicate_name'), fallback)).toEqual({
      kind: 'error', message: '共享库名称重复', uncertain: false,
    })
    expect(classifyKnowledgeError(new ApiError('HTTP 409', 409), fallback).message).toBe(fallback)
    expect(classifyKnowledgeError(new ApiError('  ', 400), fallback).message).toBe(fallback)
  })

  it('数据不合契约与其它异常：有中文说明就用说明，否则用兜底', () => {
    expect(classifyKnowledgeError(new KnowledgeDataError('读取失败'), fallback).message).toBe('读取失败')
    expect(classifyKnowledgeError(new Error('名称不合法'), fallback).message).toBe('名称不合法')
    expect(classifyKnowledgeError({ message: '  ' }, fallback).message).toBe(fallback)
    expect(classifyKnowledgeError(undefined, fallback).message).toBe(fallback)
    expect(knowledgeErrorText(new TypeError('Failed to fetch'), '共享库列表加载失败，请稍后重试')).toBe('共享库列表加载失败，请稍后重试')
  })
})
