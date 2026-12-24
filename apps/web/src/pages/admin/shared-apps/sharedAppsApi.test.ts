import { beforeEach, describe, expect, it, vi } from 'vitest'
import { api, ApiError } from '@/lib/api'
import {
  createWebDraft, deleteSharedApp, changeAppTrash, listTrashedApps, createSharedApp, deleteSharedAppRecord, downloadWebPackage, saveAppBasics, listSharedAppRecords, listSharedApps,
  setSharedAppPublished, sharedAppsErrorMessage, submitSharedAppRecord, updateSharedApp,
  updateSharedAppRecord, type SharedApp,
} from './sharedAppsApi'

vi.mock('@/lib/api', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, api: vi.fn() }
})

const mockedApi = vi.mocked(api)
const app: SharedApp = {
  id: 'app/1', kind: 'form', name: '交接事项', description: '团队交接', fields: [
    { id: 'field_1', label: '事项内容', type: 'text', required: true },
  ], published: true, revision: 3, ownedByMe: true, owner: { displayName: '创建成员' }, hasMyRecord: false, createdAt: 1, updatedAt: 2,
}

beforeEach(() => mockedApi.mockReset())

describe('轻量应用 API 契约', () => {
  it('永久删除要求明确确认，旧应用沿用原修订号恢复', async () => {
    const deleted = { ...app, revision: 4, expiresAt: 2592000 }
    mockedApi.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ items: [deleted] })
    await deleteSharedApp(app)
    const [item] = await listTrashedApps()
    await changeAppTrash(item!, 'restore')
    await changeAppTrash(item!, 'purge')
    const url = '/api/admin/shared-apps/app%2F1/trash'
    expect(mockedApi.mock.calls).toEqual([
      ['DELETE', '/api/admin/shared-apps/app%2F1', { revision: 3, permanent: true }],
      ['GET', '/api/admin/shared-apps/trash'],
      ['POST', url, { action: 'restore', revision: 4 }],
      ['POST', url, { action: 'purge', revision: 4 }],
    ])
  })

  it('历史应用上传独立网页草稿，只调用新建接口，失败时不改写原应用', async () => {
    const pkg = { format: 'zip' as const, data: 'ZmlsZQ==' }
    const source = { ...app, category: 'ops' as const }
    const draft = { ...app, id: 'new-id', kind: 'web', published: false }
    mockedApi.mockResolvedValueOnce({ app: draft }).mockRejectedValueOnce(new Error('文件无效'))
    await expect(createWebDraft(source, pkg)).resolves.toEqual(draft)
    await expect(createWebDraft(source, pkg)).rejects.toThrow('文件无效')
    expect(mockedApi.mock.calls).toEqual(Array(2).fill(['POST', '/api/admin/shared-apps/web', { ...pkg, category: 'ops' }]))
    await expect(createWebDraft({ ...source, ownedByMe: false }, pkg)).rejects.toThrow()
    expect(mockedApi).toHaveBeenCalledTimes(2)
  })

  it('新建网页无需文件，修改信息需修订号，下载必须指定应用和版本', async () => {
    const basics = { name: '工单', category: 'ops' as const, description: '提醒' }
    const empty = { ...app, ...basics, kind: 'web' as const, fields: [], published: false, web: null }
    mockedApi.mockResolvedValue({ app: empty })
    await expect(saveAppBasics(null, basics)).resolves.toEqual(empty)
    expect(mockedApi).toHaveBeenLastCalledWith('POST', '/api/admin/shared-apps/web', basics)
    await saveAppBasics(empty, basics)
    expect(mockedApi).toHaveBeenLastCalledWith('PUT', '/api/admin/shared-apps/app%2F1', { ...basics, revision: 3 })
    await downloadWebPackage(app.id, 'v&1')
    expect(mockedApi).toHaveBeenLastCalledWith('GET', '/api/admin/shared-apps/app%2F1/download?versionId=v%261')
  })

  it('目录与创建使用固定根路径，创建只提交表单字段', async () => {
    mockedApi.mockResolvedValue({ apps: [app], canRestore: true })
    await expect(listSharedApps()).resolves.toEqual({ apps: [app], canRestore: true })
    expect(mockedApi).toHaveBeenLastCalledWith('GET', '/api/admin/shared-apps')

    mockedApi.mockResolvedValue({ app })
    const input = { kind: 'form' as const, name: '交接事项', description: '团队交接', fields: app.fields }
    await expect(createSharedApp(input)).resolves.toBe(app)
    expect(mockedApi).toHaveBeenLastCalledWith('POST', '/api/admin/shared-apps', input)

    const hotTopics = { ...app, kind: 'aihot' as const, fields: [] }
    mockedApi.mockResolvedValue({ app: hotTopics })
    await expect(createSharedApp({ kind: 'aihot', name: hotTopics.name, description: hotTopics.description, fields: [] }))
      .resolves.toEqual(hotTopics)
    expect(mockedApi).toHaveBeenLastCalledWith('POST', '/api/admin/shared-apps', {
      kind: 'aihot', name: hotTopics.name, description: hotTopics.description, fields: [],
    })
  })

  it('编辑只提交 name/description/fields，不发送创建后不可变的 kind', async () => {
    mockedApi.mockResolvedValue({ app })
    await updateSharedApp(app)
    expect(mockedApi).toHaveBeenLastCalledWith('PUT', '/api/admin/shared-apps/app%2F1', {
      revision: 3, name: '交接事项', description: '团队交接', fields: app.fields,
    })

    await setSharedAppPublished(app, false)
    expect(mockedApi).toHaveBeenLastCalledWith('POST', '/api/admin/shared-apps/app%2F1/publish', {
      revision: 3, published: false,
    })
  })

  it('记录列表带分页参数，提交带应用 revision，修改与删除编码应用和记录 ID', async () => {
    const record = {
      id: 'record/1', appId: app.id, mine: true, values: { field_1: '完成交接' }, fields: app.fields, createdAt: 3,
    }
    mockedApi.mockResolvedValue({ records: [record], total: 1 })
    await expect(listSharedAppRecords(app.id, 20, 50)).resolves.toEqual({ records: [record], total: 1 })
    expect(mockedApi).toHaveBeenLastCalledWith('GET', '/api/admin/shared-apps/app%2F1/records?offset=20&limit=50')

    mockedApi.mockResolvedValue({ record })
    await submitSharedAppRecord(app, record.values)
    expect(mockedApi).toHaveBeenLastCalledWith('POST', '/api/admin/shared-apps/app%2F1/records', {
      revision: 3, values: record.values,
    })

    await updateSharedAppRecord(app.id, record.id, record.values)
    expect(mockedApi).toHaveBeenLastCalledWith('PUT', '/api/admin/shared-apps/app%2F1/records/record%2F1', {
      values: record.values,
    })

    mockedApi.mockResolvedValue(undefined)
    await deleteSharedAppRecord(app.id, record.id)
    expect(mockedApi).toHaveBeenLastCalledWith('DELETE', '/api/admin/shared-apps/app%2F1/records/record%2F1')
  })

  it('错误文案保留服务端可处理提示，未知错误回退到调用方兜底', () => {
    expect(sharedAppsErrorMessage(new ApiError('应用已更新，请刷新后重试', 409, 'revision_conflict'), '保存失败'))
      .toBe('应用已更新，请刷新后重试')
    expect(sharedAppsErrorMessage(new TypeError('Failed to fetch'), '保存失败')).toBe('保存失败')
    expect(sharedAppsErrorMessage(null, '保存失败')).toBe('保存失败')
  })
})
