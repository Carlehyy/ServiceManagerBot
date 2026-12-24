import { describe, expect, it } from 'vitest'
import type { SharedApp, SharedAppField, SharedAppRecord } from './sharedAppsApi'
import {
  newFormField, formFieldOptions, parseOptions, displayedRecordValue, emptyRecordValues, formatSharedAppTime, isValidRecordInput, sharedAppHistoryState,
  sharedAppIdFromSearch, sharedAppKindLabel, sharedAppOpenLabel, sharedAppOwnerLabel, sharedAppSearch, sharedAppStatusLabel,
  showsRecordForm, sortSharedApps, visibleSharedApps, filterCatalog,
} from './sharedAppsFlow'

const field = (patch: Partial<SharedAppField> = {}): SharedAppField => ({
  id: 'field_1', label: '事项内容', type: 'text', required: true, ...patch,
})

const app = (patch: Partial<SharedApp> = {}): SharedApp => ({
  id: 'app-1', kind: 'form', name: '交接事项', description: '', fields: [field()], published: true,
  revision: 1, ownedByMe: false, owner: { displayName: '创建成员' }, hasMyRecord: false, createdAt: 1, updatedAt: 1, ...patch,
})

describe('历史表单开发', () => {
  it('删除中间字段再追加时，保留原字段标识且不复用已删除或刚添加的标识', () => {
    const original = [field(), field({ id: 'field_1_1' }), field({ id: 'field_3' })]
    const source = app({ fields: original })
    const remaining = [original[0]!, original[2]!]
    const first = newFormField(source, remaining)
    const second = newFormField(source, [...remaining, first])
    expect(remaining.map(item => item.id)).toEqual(['field_1', 'field_3'])
    expect(new Set([...original, first, second].map(item => item.id)).size).toBe(5)
  })

  it('未修改的历史选项保留原分隔，修改后仍需验证选项', () => {
    const options = ['北京、上海', '其他']
    expect(formFieldOptions(options, '北京、上海、其他').options).toEqual(options)
    expect(formFieldOptions(options, '北京、北京').error).toBeTruthy()
    expect(formFieldOptions(undefined, '北京,上海').options).toEqual(['北京', '上海'])
  })
})

describe('轻量应用地址状态', () => {
  it('从查询串读取应用 ID，去除空白；空值视为目录', () => {
    expect(sharedAppIdFromSearch('?app=abc&from=team')).toBe('abc')
    expect(sharedAppIdFromSearch('?app=%20abc%20')).toBe('abc')
    expect(sharedAppIdFromSearch('?app=')).toBeNull()
    expect(sharedAppIdFromSearch('?app=%20%20')).toBeNull()
    expect(sharedAppIdFromSearch('')).toBeNull()
  })

  it('写入和清除应用 ID 时保留其它查询参数', () => {
    expect(sharedAppSearch('?from=team&app=old', 'new id')).toBe('?from=team&app=new+id')
    expect(sharedAppSearch('?from=team&app=old', null)).toBe('?from=team')
    expect(sharedAppSearch('?app=old', null)).toBe('')
    expect(sharedAppSearch('', 'abc')).toBe('?app=abc')
  })

  it('进入详情时标记历史记录；返回目录时只清除自己的标记，不污染历史状态', () => {
    const original = { internal: 'keep' }
    const opened = sharedAppHistoryState(original, 'app-1', 'push')
    expect(opened).toEqual({ internal: 'keep', sharedAppDetail: true })
    expect(original).toEqual({ internal: 'keep' })

    expect(sharedAppHistoryState(opened, 'app-1', 'replace')).toBe(opened)

    const closed = sharedAppHistoryState(opened, null, 'replace')
    expect(closed).toEqual({ internal: 'keep' })
    expect(opened).toEqual({ internal: 'keep', sharedAppDetail: true })

    const plain = { internal: 'keep' }
    expect(sharedAppHistoryState(plain, null, 'replace')).toBe(plain)
    expect(sharedAppHistoryState(undefined, null, 'push')).toBeUndefined()
    expect(sharedAppHistoryState(undefined, 'app-1', 'push')).toEqual({ sharedAppDetail: true })
  })
})

describe('轻量应用记录表单与目录', () => {
  it('空表单覆盖全部字段，记录值缺失时显示破折号', () => {
    const fields = [field(), field({ id: 'field_2', label: '负责人', required: false })]
    expect(emptyRecordValues(fields)).toEqual({ field_1: '', field_2: '' })

    const record: SharedAppRecord = {
      id: 'record-1', appId: 'app-1', mine: true, values: { field_1: '完成交接' }, fields, createdAt: 1,
    }
    expect(displayedRecordValue(record, 'field_1')).toBe('完成交接')
    expect(displayedRecordValue(record, 'field_2')).toBe('—')
  })

  it('只有必填字段为空时阻止提交', () => {
    const fields = [field(), field({ id: 'field_2', label: '负责人', required: false })]
    expect(isValidRecordInput(fields, { field_1: '完成交接', field_2: '' })).toBe(true)
    expect(isValidRecordInput(fields, { field_1: '  ', field_2: '张三' })).toBe(false)
    expect(isValidRecordInput(fields, {})).toBe(false)
  })

  it('已共享应用所有成员、私人应用创建者可新增，关闭共享后历史贡献者仅在修改本人记录时展开表单', () => {
    expect(showsRecordForm(true, false, false)).toBe(true)
    expect(showsRecordForm(true, true, false)).toBe(true)
    expect(showsRecordForm(false, true, false)).toBe(true)
    expect(showsRecordForm(false, false, false)).toBe(false)
    expect(showsRecordForm(false, false, true)).toBe(true)
  })

  it('共享人标签区分已共享和个人应用，展示名缺失时回退', () => {
    expect(sharedAppOwnerLabel(app({ published: true, owner: { displayName: '张三' } }))).toBe('共享人：张三')
    expect(sharedAppOwnerLabel(app({ published: false, owner: { displayName: '张三' } }))).toBe('创建者：张三')
    expect(sharedAppOwnerLabel(app({ published: true, owner: { displayName: '  ' } }))).toBe('共享人：平台成员')
  })

  it('应用类型标签区分表单和 AI Hot 热点资讯，所有卡片入口统一为进入应用', () => {
    expect(sharedAppKindLabel('form')).toBe('表单 / 清单')
    expect(sharedAppKindLabel('aihot')).toBe('AI Hot 热点资讯')
    expect(sharedAppOpenLabel()).toBe('进入应用')
  })

  it('状态标签区分已共享、私人和关闭共享，更新时间可格式化', () => {
    expect(sharedAppStatusLabel(app({ published: true }))).toBe('已共享')
    expect(sharedAppStatusLabel(app({ published: false, ownedByMe: true }))).toBe('私人')
    expect(sharedAppStatusLabel(app({ published: false, ownedByMe: false }))).toBe('已关闭共享')
    expect(formatSharedAppTime(0)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
    expect(formatSharedAppTime(Number.NaN)).toBe('—')
  })

  it('已共享筛选只看已共享，我的应用只看自己创建；排序按更新时间倒序', () => {
    const published = app({ id: 'published', published: true, updatedAt: 10 })
    const draft = app({ id: 'draft', published: false, ownedByMe: true, updatedAt: 30 })
    const archived = app({ id: 'archived', published: false, hasMyRecord: true, updatedAt: 20 })
    const apps = [published, draft, archived]

    expect(visibleSharedApps(apps, false).map(item => item.id)).toEqual(['published'])
    expect(visibleSharedApps(apps, true).map(item => item.id)).toEqual(['draft'])
    expect(sortSharedApps(apps).map(item => item.id)).toEqual(['draft', 'archived', 'published'])
  })
})

describe('单选字段', () => {
  it('统一处理分隔符、空白和末尾分隔符', () => {
    expect(parseOptions(' 甲、乙, 丙，')).toEqual({ options: ['甲', '乙', '丙'], error: '' })
  })
  it('指出重复、数量和单项长度问题', () => {
    expect(parseOptions('甲、 甲').error).toContain('重复')
    expect(parseOptions('甲，').error).toContain('20')
    const choices = Array.from({ length: 20 }, (_, i) => String(i)).join(',')
    expect(parseOptions(choices).error).toBe('')
    expect(parseOptions(choices + ',21').error).toContain('20')
    expect(parseOptions('甲,' + '乙'.repeat(61)).error).toContain('60')
  })
})

it('应用归属、用途分类和关键字独立筛选，旧网页和 AI Hot 有默认分类', () => {
  const list = [
    app({ id: 'mine', ownedByMe: true, kind: 'web', name: '2FA' }),
    app({ id: 'draft', ownedByMe: true, published: false, category: 'ops' }),
    app({ id: 'hot', kind: 'aihot' }),
    app({ id: 'archived', published: false, hasMyRecord: true }),
  ]
  const mine = visibleSharedApps(list, true)
  const market = visibleSharedApps(list, false)
  expect(mine.map(item => item.id)).toEqual(['mine', 'draft'])
  expect(market.map(item => item.id)).toEqual(['mine', 'hot'])
  expect(filterCatalog(mine, '运维', 'ops')).toEqual([list[1]])
  expect(filterCatalog(market, ' 2fa ', 'tools')).toEqual([list[0]])
  expect(filterCatalog(market, 'AI Hot', 'news')).toEqual([list[2]])
  expect(filterCatalog(market, '', 'ops')).toEqual([])
})
