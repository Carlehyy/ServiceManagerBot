/**
 * 事件中枢页面的纯逻辑：规则草稿校验、条件摘要、状态映射、时间、顺序调整与接入示例。
 * 这些函数决定用户看到什么、什么能被保存，改坏了页面与接口都会跟着错，所以单独守住。
 */
import { describe, expect, it } from 'vitest'
import type { SmartRoutingRule } from './smartRoutingApi'
import {
  coveringRule, isStrategyIntent, MAX_RULES, agentNameOf, attentionLabel, conditionParts, describeConditions, emptyRuleDraft, formatRoutingTime,
  ingestExample, ingestUrl, previewRule, moveRule, assistantError, legacyPrinciple, routingToggleIsCurrent, ruleDraftError, runStatusView, sameRules,
} from './smartRoutingFlow'

const rule = (patch: Partial<SmartRoutingRule> = {}): SmartRoutingRule => ({
  id: '11111111-1111-4111-8111-111111111111', name: '检查新工单', enabled: true, source: 'tickets', eventType: '', keyword: '',
  agentId: 'helper', attention: 'needed', ...patch,
})

it('只可确认对当前规则版本有效的开关变更', () => {
  const change = { enabled: true, revision: 'reviewed' }
  expect(routingToggleIsCurrent(change, { enabled: false, revision: 'reviewed' })).toBe(true)
  expect(routingToggleIsCurrent(change, { enabled: false, revision: 'updated' })).toBe(false)
  expect(routingToggleIsCurrent(change, { enabled: true, revision: 'reviewed' })).toBe(false)
  expect(routingToggleIsCurrent(change, null)).toBe(false)
})

describe('规则草稿校验', () => {
  it('名称、至少一个条件、目标助手缺一不可', () => {
    expect(ruleDraftError(emptyRuleDraft('helper'))).toBe('请填写规则名称')
    expect(ruleDraftError({ ...emptyRuleDraft('helper'), name: '规则' })).toBe('至少填写一个条件：来源、类型或关键词')
    expect(ruleDraftError({ ...emptyRuleDraft(''), name: '规则', source: 'tickets' })).toBe('请选择一个已启用的助手')
    expect(ruleDraftError({ ...emptyRuleDraft('helper'), name: '规则', source: 'tickets' })).toBeNull()
  })

  it('来源与类型只认标识符写法，关键词有长度上限', () => {
    const base = { ...emptyRuleDraft('helper'), name: '规则' }
    expect(ruleDraftError({ ...base, source: '工单 系统' })).toContain('来源只能包含')
    expect(ruleDraftError({ ...base, eventType: 'created now' })).toContain('类型只能包含')
    expect(ruleDraftError({ ...base, keyword: 'a'.repeat(101) })).toBe('关键词最多 100 个字符')
    expect(ruleDraftError({ ...base, name: 'a'.repeat(65), source: 'tickets' })).toBe('规则名称最多 64 个字符')
  })
})

describe('给用户看的说明', () => {
  it('条件摘要把空条件略过，全部为空时返回空串', () => {
    expect(describeConditions({ source: 'tickets', eventType: 'created', keyword: '无法登录' })).toBe('来源是 tickets，且 类型是 created，且 内容包含「无法登录」')
    expect(describeConditions({ source: '', eventType: '', keyword: '  ' })).toBe('')
  })

  it('条件拆成标签：空条件不出现，顺序固定为来源、类型、关键词', () => {
    expect(conditionParts({ source: 'tickets', eventType: 'created', keyword: '无法登录' })).toEqual(['来源 · tickets', '类型 · created', '关键词 · 无法登录'])
    expect(conditionParts({ source: ' ', eventType: '', keyword: '审核' })).toEqual(['关键词 · 审核'])
    expect(conditionParts({ source: '', eventType: '', keyword: '' })).toEqual([])
  })

  it('助手不在名册里时如实说明，不显示成空', () => {
    expect(agentNameOf([{ id: 'helper', name: '值班助手', online: true }], 'helper')).toBe('值班助手')
    expect(agentNameOf([], 'helper')).toBe('（助手已不可用）')
  })

  it('提醒策略用用户能懂的话', () => {
    expect(attentionLabel('needed')).toBe('五分钟后提醒')
    expect(attentionLabel('first')).toBe('首条立即，后续合并')
    expect(attentionLabel('silent')).toBe('只留记录，不提醒')
  })

  it('状态映射：只有失败与需要被看见的少数行用彩色徽章', () => {
    expect(runStatusView('completed')).toEqual({ label: '已完成', variant: 'outline' })
    expect(runStatusView('running')).toEqual({ label: '处理中', variant: 'outline' })
    expect(runStatusView('ignored')).toEqual({ label: '未执行', variant: 'outline' })
    expect(runStatusView('failed')).toEqual({ label: '失败', variant: 'destructive-light' })
    expect(runStatusView('cancelled')).toEqual({ label: '已取消', variant: 'warning-light' })
    expect(runStatusView('interrupted')).toEqual({ label: '已中断', variant: 'warning-light' })
  })

  it('时间缺失或无效时显示占位，不显示 Invalid Date', () => {
    expect(formatRoutingTime(null)).toBe('—')
    expect(formatRoutingTime(undefined)).toBe('—')
    expect(formatRoutingTime(Number.NaN)).toBe('—')
    expect(formatRoutingTime(Date.UTC(2026, 11, 20, 8, 30))).toMatch(/\d{4}/)
  })
})

describe('规则顺序与草稿比较', () => {
  it('上移下移只换相邻两条，越界时原样返回', () => {
    const rules = [rule({ name: '一' }), rule({ name: '二' }), rule({ name: '三' })]
    expect(moveRule(rules, 2, -1).map(item => item.name)).toEqual(['一', '三', '二'])
    expect(moveRule(rules, 0, 1).map(item => item.name)).toEqual(['二', '一', '三'])
    expect(moveRule(rules, 0, -1).map(item => item.name)).toEqual(['一', '二', '三'])
    expect(moveRule(rules, 2, 1).map(item => item.name)).toEqual(['一', '二', '三'])
    expect(rules.map(item => item.name)).toEqual(['一', '二', '三'])
  })

  it('草稿与已保存规则逐字段比较，顺序也算改动', () => {
    const saved = [rule({ name: '一' }), rule({ name: '二' })]
    expect(sameRules(saved, [...saved])).toBe(true)
    expect(sameRules(saved, [saved[1]!, saved[0]!])).toBe(false)
    expect(sameRules(saved, [rule({ name: '一' })])).toBe(false)
  })

  it('规则条数上限与页面提示一致', () => {
    expect(MAX_RULES).toBe(30)
  })
})

describe('Webhook 接入说明', () => {
  it('相对地址按当前站点补全成绝对地址', () => {
    expect(ingestUrl('/api/smart-routing/ingest', 'https://example.test')).toBe('https://example.test/api/smart-routing/ingest')
    expect(ingestUrl('/api/smart-routing/ingest', '')).toBe('/api/smart-routing/ingest')
  })

  it('示例请求用占位符，不含任何真实密钥', () => {
    const example = ingestExample('https://example.test/api/smart-routing/ingest')
    expect(example).toContain('https://example.test/api/smart-routing/ingest')
    expect(example).toContain('<你的 Webhook 密钥>')
    expect(example).not.toContain('smrt_')
    expect(example).toContain('"event_id"')
  })
})

describe('规则预览', () => {
  it('按草稿顺序跳过停用规则，来源和类型精确匹配、关键词忽略大小写', () => {
    const first = rule({ eventType: 'created', keyword: 'VPN', instruction: '准备回复草稿' })
    const fallback = rule({ name: '其它工单' })
    const rules = [rule({ enabled: false }), first, fallback]
    expect(previewRule(rules, 'tickets', 'created', 'vpn 连接失败')).toBe(first)
    expect(previewRule(rules, 'tickets', 'updated', 'VPN')).toBe(fallback)
    expect(previewRule(rules, 'tickets', 'created', '其它问题')).toBe(fallback)
    expect(previewRule(rules, 'Tickets', 'created', 'VPN')).toBeUndefined()
    expect(previewRule(moveRule(rules, 1, 1), 'tickets', 'created', 'VPN')).toBe(fallback)
  })
})

describe('超级助理与直接规则', () => {
  const settings = { enabled: true, agentId: 'boss', principles: '只跟进投诉', revision: 'v1', delegates: [] }
  it('启用要求本人指定助理，原则不能超长', () => {
    expect(assistantError(settings)).toBeNull()
    expect(assistantError({ ...settings, agentId: '' })).toContain('请选择')
    expect(assistantError({ ...settings, principles: 'a'.repeat(4001) })).toContain('4000')
  })
  it('委派名单禁止重复、自我委派和空能力', () => {
    const delegate = { agentId: 'vpn', capability: '网络分析' }
    expect(assistantError({ ...settings, delegates: [delegate] })).toBeNull()
    expect(assistantError({ ...settings, delegates: [delegate, delegate] })).toContain('重复')
    expect(assistantError({ ...settings, delegates: [{ ...delegate, agentId: 'boss' }] })).toContain('相同')
    expect(assistantError({ ...settings, delegates: [{ ...delegate, capability: ' ' }] })).toContain('擅长事项')
  })
  it('旧规则不会作为直接规则命中，本地预览仍按正文匹配，导入仅生成文字', () => {
    const old = rule({ semantic: '客户投诉', judgeId: 'old', instruction: '拟回复', completion: '有依据' })
    const direct = rule({ keyword: 'VPN' })
    expect(previewRule([old], 'tickets', 'created', '客户投诉')).toBeUndefined()
    expect(previewRule([old, direct], 'tickets', 'created', '客户投诉', 'vpn')).toBe(direct)
    const text = legacyPrinciple(old, [{ id: 'helper', name: '客服助手', online: true }])
    for (const part of ['tickets', '客户投诉', '客服助手', '拟回复', '有依据']) expect(text).toContain(part)
  })
})

it('只将明确的配置要求送入核对页，进度查询和决定仍留在普通对话', () => {
  for (const request of [
    '从明天开始，GitHub 所有新建的 Issue 都交给研发助手，有架构调整的必须问我',
    '帮我暂停路由规则',
    '配置事件中枢',
    '帮我创建 GitHub 事件通道',
  ])
    expect(isStrategyIntent(request)).toBe(true)
  for (const text of ['我同意', '先别调整规则', '事件中枢现在交给谁了？', '如何设置路由规则', '有哪些未匹配消息'])
    expect(isStrategyIntent(text)).toBe(false)
})

it('只提示完全被上游规则覆盖的条件，计入生效时间和跨通道范围', () => {
  const upper = rule({keyword:'Bug', eventTypes:['opened','updated']})
  const lower = rule({channelId:'a', keyword:'BUG123', eventType:'opened'})
  expect(coveringRule([upper,lower],1)).toBe(0)
  for (const patch of [{enabled:false},{channelId:'b'},{startsAt:20},{eventTypes:['closed']},{keyword:'error'}])
    expect(coveringRule([{...upper,...patch},lower],1,10)).toBe(-1)
  expect(coveringRule([upper,{...lower,eventType:'',eventTypes:['opened','closed']}],1)).toBe(-1)
  expect(coveringRule([{...upper,startsAt:20},{...lower,startsAt:25}],1,10)).toBe(0)
})
