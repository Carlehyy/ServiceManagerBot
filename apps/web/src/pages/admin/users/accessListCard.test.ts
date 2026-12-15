import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import {
  AccessControlCard,
  accessListKey,
  accessSavePayload,
  enabledGroups,
  mapStatus,
  mapToText,
  parseMemberMap,
} from './AccessListCard'
import type { Cfg } from '@/lib/botConfig'

// sonner 在模块加载时就会访问 document；这里只做静态渲染，用不到 Toast。
vi.mock('sonner', () => ({ toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), message: vi.fn(), info: vi.fn() } }))

/**
 * 群接入卡片的合成回归：获准口径是「全局人员白名单、黑名单和现有群接入限制归用户配置」，
 * 维护启用群列表不得隐式清空 group_blacklist / group_member_whitelist / group_member_blacklist。
 * 运行时口径（apps/smbot/src/acl/index.ts evaluateInbound）：启用群 = group_whitelist ∪ group_ids，
 * 群黑名单命中优先静默，成员名单只作用于已启用群；真实群在网关接入可信点名验证前保持静默。
 */

const WHITE_MAP = { '490481024': ['h00920001', 't00100002'] }
const BLACK_MAP = { '333333333': ['t00100003'] }

const ORIGINAL = {
  group_whitelist: ['490481024'],
  group_ids: ['111111111'],
  group_blacklist: ['999000000'],
  group_member_whitelist: WHITE_MAP,
  group_member_blacklist: BLACK_MAP,
}

function payloadInput(overrides: Partial<Parameters<typeof accessSavePayload>[0]> = {}) {
  return {
    groups: enabledGroups(ORIGINAL),
    blacklist: ORIGINAL.group_blacklist,
    memberWhiteText: mapToText(WHITE_MAP),
    memberBlackText: mapToText(BLACK_MAP),
    original: ORIGINAL,
    ...overrides,
  }
}

describe('enabledGroups：启用群 = group_whitelist ∪ 兼容 group_ids', () => {
  it('并入旧 group_ids 并按大小写不敏感去重', () => {
    expect(enabledGroups({ group_whitelist: ['490481024'], group_ids: ['111111111', '490481024 '] }))
      .toEqual(['490481024', '111111111'])
    expect(enabledGroups({ group_whitelist: [], group_ids: [] })).toEqual([])
  })
})

describe('parseMemberMap：JSON 表单的无效数据要能被捕捉', () => {
  it('合法结构原样通过', () => {
    expect(parseMemberMap('{}')).toEqual({ value: {} })
    expect(parseMemberMap('{"490481024": ["h00920001"]}'))
      .toEqual({ value: { '490481024': ['h00920001'] } })
  })
  it('坏 JSON / 非对象 / 名单非数组 / 非字符串工号 / 空键都报错，不做静默纠正', () => {
    expect(parseMemberMap('{').error).toContain('JSON')
    expect(parseMemberMap('[]').error).toContain('对象')
    expect(parseMemberMap('"x"').error).toContain('对象')
    // 运行时 normalizeMap 会把非数组值当单项容错，但表单必须显式写成数组才能保存
    expect(parseMemberMap('{"490481024": "h00920001"}').error).toContain('数组')
    expect(parseMemberMap('{"490481024": [123]}').error).toContain('非字符串')
    expect(parseMemberMap('{"": ["h00920001"]}').error).toContain('群 ID')
    expect(parseMemberMap('{"490481024": [""]}').error).toContain('非字符串')
  })
})

describe('mapToText / mapStatus：无效原值可见且不被覆盖', () => {
  it('缺省映射展示为 {}，对象按原样序列化', () => {
    expect(mapToText(undefined)).toBe('{}')
    expect(mapToText(WHITE_MAP)).toBe(JSON.stringify(WHITE_MAP, null, 2))
  })
  it('未改动的无效原值只是提示，改动后的无效文本是错误', () => {
    const text = mapToText({ '490481024': 'h00920001' })
    expect(mapStatus(text, text)?.level).toBe('note')
    expect(mapStatus(text, text)?.message).toContain('原值保留')
    expect(mapStatus('{', text)?.level).toBe('error')
    expect(mapStatus('{', text)?.message).toContain('修正前无法保存')
    expect(mapStatus(mapToText(WHITE_MAP), mapToText(WHITE_MAP))).toBeNull()
  })
})

describe('accessSavePayload：保存不得隐式清空既有群接入限制', () => {
  it('新增启用群只写入群白名单，保留旧群 ID 和其他群限制', () => {
    const { values, errors } = accessSavePayload(payloadInput({ groups: [...enabledGroups(ORIGINAL), 'NEWGROUP1'] }))
    expect(errors).toEqual([])
    expect(values).toEqual({ group_whitelist: ['490481024', 'NEWGROUP1'] })
  })

  it('移除启用群时也从旧 group_ids 去掉被移除的群', () => {
    const { values } = accessSavePayload(payloadInput({ groups: ['490481024'] }))
    expect(values).toEqual({ group_whitelist: ['490481024'], group_ids: [] })
  })

  it('编辑群黑名单时省略未改动的成员映射，保留非标准结构的旧值', () => {
    const rawWhite = { '490481024': 'h00920001' }
    const { values, errors } = accessSavePayload(payloadInput({
      blacklist: ['900000009'],
      memberWhiteText: mapToText(rawWhite),
      original: { ...ORIGINAL, group_member_whitelist: rawWhite },
    }))
    expect(errors).toEqual([])
    expect(values).toEqual({ group_blacklist: ['900000009'] })
  })

  it('名单映射改动后必须合法：坏 JSON 阻止保存，合法 JSON 按解析值保存', () => {
    const bad = accessSavePayload(payloadInput({ memberWhiteText: '{' }))
    expect(bad.values).toBeNull()
    expect(bad.errors[0]).toContain('群内成员白名单')
    const good = accessSavePayload(payloadInput({
      memberWhiteText: '{"490481024": ["t00100009"]}',
    }))
    expect(good.errors).toEqual([])
    expect(good.values!.group_member_whitelist).toEqual({ '490481024': ['t00100009'] })
  })

  it('同一群不能既启用又拉黑（含并入的 group_ids 来源，与后端保存校验同向）', () => {
    const r = accessSavePayload(payloadInput({ blacklist: ['490481024'] }))
    expect(r.values).toBeNull()
    expect(r.errors[0]).toContain('群名单同时包含 490481024')
  })

  it('同一群同一工号不能同时出现在成员黑白名单，兼容旧白名单单值', () => {
    const rawWhite = { '490481024': 'h00920001' }
    const r = accessSavePayload(payloadInput({
      original: { ...ORIGINAL, group_member_whitelist: rawWhite },
      memberWhiteText: mapToText(rawWhite),
      memberBlackText: '{"490481024": ["H00920001"]}',
    }))
    expect(r.values).toBeNull()
    expect(r.errors[0]).toContain('群内人员名单同时包含 490481024/h00920001')
  })

  it('启用群与黑名单都会去空白、过滤空串', () => {
    const { values } = accessSavePayload(payloadInput({
      groups: [' 490481024 ', '111111111', '', 'NEWGROUP1'],
      blacklist: [' 900000009 ', ''],
    }))
    expect(values).toEqual({ group_whitelist: ['490481024', 'NEWGROUP1'], group_blacklist: ['900000009'] })
  })
})

describe('accessListKey：五个名单值都参与重建键', () => {
  it('群黑名单或成员名单变化都会改变 key（外部保存后卡片会重建）', () => {
    const base = { group_whitelist: ['490481024'], group_blacklist: [], group_ids: [], group_member_whitelist: {}, group_member_blacklist: {} }
    expect(accessListKey({ ...base, group_blacklist: ['999000000'] })).not.toBe(accessListKey(base))
    expect(accessListKey({ ...base, group_member_whitelist: WHITE_MAP })).not.toBe(accessListKey(base))
    expect(accessListKey({ ...base, group_member_blacklist: BLACK_MAP })).not.toBe(accessListKey(base))
  })
})

describe('AccessControlCard 渲染：既有限制可见、提示保留', () => {
  const cfgOf = (values: Record<string, any>): Cfg => ({ note: '', fields: {}, values })
  const renderCard = (cfg: Cfg): string =>
    renderToStaticMarkup(createElement(AccessControlCard, { cfg, onSaved: async () => {} }))

  it('群黑名单与群内成员名单原样展示，启用群并入旧 group_ids', () => {
    const html = renderCard(cfgOf({
      group_whitelist: ['490481024'],
      group_ids: ['111111111'],
      group_blacklist: ['999000000'],
      group_member_whitelist: WHITE_MAP,
      group_member_blacklist: BLACK_MAP,
    }))
    expect(html).toContain('value="490481024"')
    expect(html).toContain('value="111111111"')
    expect(html).toContain('value="999000000"')
    expect(html).toContain('h00920001')
    expect(html).toContain('t00100003')
    expect(html).toContain('群黑名单')
    expect(html).toContain('群内人员名单')
  })

  it('保留真实群未接入可信 @ 验证的提示，不再声称旧名单「不再生效」', () => {
    const html = renderCard(cfgOf({ group_whitelist: [], group_blacklist: [], group_ids: [] }))
    expect(html).toContain('当前网关尚未接入可信点名验证，真实群消息仍保持静默')
    expect(html).not.toContain('不再生效')
    // 黑名单优先的口径说明也要在
    expect(html).toContain('黑名单优先')
  })

  it('非标准结构的名单映射原值可见，并提示未改动保存时按原值保留', () => {
    const html = renderCard(cfgOf({
      group_whitelist: ['490481024'],
      group_member_whitelist: { '490481024': 'h00920001' },
    }))
    expect(html).toContain('h00920001')
    expect(html).toContain('当前配置值非标准结构')
    expect(html).toContain('按原值保留，不会覆盖')
  })
})
