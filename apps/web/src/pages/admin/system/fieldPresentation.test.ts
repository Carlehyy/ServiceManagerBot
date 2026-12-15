import { describe, expect, it } from 'vitest'
import { layerBadge, splitFieldDescription } from './fieldPresentation'

describe('系统配置字段行展示', () => {
  it('层级徽标沿用字段 meta：L0 或不可热加载显示需重启，其余显示「层级 · 热加载」', () => {
    expect(layerBadge({ layer: 'L1', hotReload: true })).toEqual({ label: 'L1 · 热加载', variant: 'info' })
    expect(layerBadge({ layer: 'L0', hotReload: false })).toEqual({ label: 'L0 需重启', variant: 'warning' })
    // 层标 L1 但 x-hot-reload:false（如 enable_config_hot_reload）仍按需重启显示，不另造标记。
    expect(layerBadge({ layer: 'L1', hotReload: false })).toEqual({ label: 'L0 需重启', variant: 'warning' })
    // 未标 x-layer 的字段由后端兜底为 L1 热加载。
    expect(layerBadge({ layer: 'L1', hotReload: true }).variant).toBe('info')
  })

  it('说明为空时两级都为空（界面显示空态，不补示例文案）', () => {
    expect(splitFieldDescription('')).toEqual({ lead: '', rest: '' })
    expect(splitFieldDescription('   ')).toEqual({ lead: '', rest: '' })
    expect(splitFieldDescription(undefined)).toEqual({ lead: '', rest: '' })
    expect(splitFieldDescription(null)).toEqual({ lead: '', rest: '' })
  })

  it('没有分隔符的说明整体作为主句', () => {
    expect(splitFieldDescription('  单次回答超时（秒） ')).toEqual({ lead: '单次回答超时（秒）', rest: '' })
  })

  it('在括号外的第一个分号处切分，原文不增不减', () => {
    const desc = '机器人显示名（回复前缀共用）；留空由账号推导；可选'
    const r = splitFieldDescription(desc)
    expect(r.lead).toBe('机器人显示名（回复前缀共用）')
    expect(r.rest).toBe('留空由账号推导；可选')
    expect(`${r.lead}；${r.rest}`).toBe(desc)
  })

  it('括号内的分号不切分', () => {
    const desc = '可执行文件路径（可选；仅回退链使用，默认无需）启动时校验存在；留空跳过'
    expect(splitFieldDescription(desc)).toEqual({ lead: '可执行文件路径（可选；仅回退链使用，默认无需）启动时校验存在', rest: '留空跳过' })
    expect(splitFieldDescription('模式(a;b);c')).toEqual({ lead: '模式(a;b)', rest: 'c' })
  })

  it('没有分号时在括号外的第一个句号处切分', () => {
    expect(splitFieldDescription('已弃用：请改用新名单。运行时不再作为收消息名单。')).toEqual({
      lead: '已弃用：请改用新名单',
      rest: '运行时不再作为收消息名单。',
    })
  })

  it('括号不成对时保守处理：不切分、不丢字、不抛错，整句作为主句', () => {
    const unclosed = '说明（未闭合；仍完整显示'
    expect(splitFieldDescription(unclosed)).toEqual({ lead: unclosed, rest: '' })
    // 多出来的右括号不会把后面的括号外分隔符屏蔽掉。
    expect(splitFieldDescription('说明）；补充')).toEqual({ lead: '说明）', rest: '补充' })
  })
})
