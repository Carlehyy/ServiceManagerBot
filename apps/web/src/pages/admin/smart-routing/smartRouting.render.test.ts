/**
 * 事件中枢页面的静态渲染与源码约定（node 环境，不发真实请求、不执行浏览器事件）。
 * 覆盖：首屏骨架、四视图标签与无障碍名称、规则空态与列表、密钥明文不写进列表、
 * 注意力空态、无助手提示指向助手管理、侧栏徽标接线。
 */
import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { AttentionPanel } from './AttentionPanel'
import { AssistantPanel } from './AssistantPanel'
import { IntakeSummary, Workbench } from './Workbench'
import { RulesPanel } from './RulesPanel'
import { RunsPanel } from './RunsPanel'
import { stepText } from './EventsPanel'
import { RoutingOverview, RoutingSetup } from './RoutingOverview'
import { SourceChart } from './RoutingActivity'
import { SmartRoutingPage } from './SmartRoutingPage'
import { WebhookPanel } from './WebhookPanel'
import type { SmartRoutingAgent, SmartRoutingKey, SmartRoutingRule, SmartRoutingView } from './smartRoutingApi'
import appSource from '@/App.tsx?raw'
import navSource from '@/lib/nav.ts?raw'
import routeChunksSource from '@/lib/route-chunks.tsx?raw'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))

// node 环境直通 Radix Portal，验证真实弹窗内容；不执行任何浏览器事件。
vi.mock('radix-ui', async importOriginal => {
  const actual = await importOriginal<typeof import('radix-ui')>()
  const React = await import('react')
  const Portal = ({ children }: { children?: ReactNode }) => React.createElement(React.Fragment, null, children)
  return {
    ...actual,
    Dialog: { ...actual.Dialog, Portal },
    AlertDialog: { ...actual.AlertDialog, Portal },
  }
})

const assistant = { revision: 'v1', agentId: '', enabled: false, principles: '', delegates: [] }
beforeAll(() => { vi.stubGlobal('HTMLElement', class HTMLElement {}) })
afterAll(() => { vi.unstubAllGlobals() })

const agent: SmartRoutingAgent = { id: 'helper', name: '值班助手', online: true }
const rule: SmartRoutingRule = {
  id: '11111111-1111-4111-8111-111111111111', name: '检查新工单', enabled: true, source: 'tickets', eventType: '',
  keyword: '', agentId: 'helper', attention: 'needed',
}

describe('事件中枢页面', () => {
  it('首屏先铺骨架并告知读屏软件，不闪出空态', () => {
    const html = renderToStaticMarkup(createElement(SmartRoutingPage))
    expect(html).toContain('事件中枢')
    expect(html).toContain('正在加载事件中枢')
    expect(html).toContain('role="status"')
  })

  it('源码接线：导航在助手管理之前，壳层按待办数量显示徽标', () => {
    expect(navSource).toContain("['/smart-routing', '/assistants', '/models', '/integrations']")
    // 路由分包表在 lib/route-chunks.tsx：/smart-routing 进入正式的事件中枢页。
    expect(routeChunksSource).toContain("'/smart-routing': chunk(() => import('@/pages/admin/smart-routing/SmartRoutingPage').then(m => ({ default: m.SmartRoutingPage })))")
    expect(appSource).toContain("'/smart-routing': pendingRouting")
    expect(appSource).toContain('SMART_ROUTING_CHANGED_EVENT')
    expect(appSource).toContain('getSmartRoutingAttentionCount')
  })
})

describe('页面概览', () => {
  const overview = {
    asOf: 1_700_000_000_000, hours: [], recent: [], messages: 35, all: 30, following: 6, nextWakeAt: 1_700_000_000_000,
    counts: { running: 3, waiting: 2, queued: 1, blocked: 0, decision: 3, completed: 20, closed: 1 },
    sources: [{ source: 'tickets', count: 15 }, { source: 'email', count: 6 }, { source: 'crm', count: 4 }, { source: 'app', count: 3 }],
  }
  it('跟进合并三个活动状态，已关闭不计入已完成，来源长尾计入其他', () => {
    const html = renderToStaticMarkup(createElement(RoutingOverview, { overview, select: vi.fn() }))
    expect(html).toContain('查看跟进中事项')
    expect(html).toContain('下次复查')
    expect(html).toContain('占比 20%')
    expect(html).toContain('另有 1 件已关闭')
    expect(html).toContain('67%')
    const chart = renderToStaticMarkup(createElement(SourceChart, { overview }))
    expect(chart).toContain('全部事项')
    expect(chart).toContain('tickets')
    expect(chart).toContain('其他来源')
    expect(chart).toContain('2 件事项')
  })

  it('配置区区分已授权但离线的超级助理和未接入的 Webhook', () => {
    const view: SmartRoutingView = { assistant: { ...assistant, enabled: true, agentId: agent.id }, legacyRules: [],
      enabled: true, revision: 'a'.repeat(64), endpoint: '/api/smart-routing/ingest', pendingCount: 2,
      rules: [rule, { ...rule, enabled: false }], agents: [{ ...agent, online: false }], keys: [],
    }
    const html = renderToStaticMarkup(createElement(RoutingSetup, { view, go: vi.fn() }))
    expect(html).toContain('电脑离线')
    expect(html).toContain('值班助手')
    expect(html).toContain('已启用 1 条')
    expect(html).toContain('签发密钥，接收外部消息')
  })

  it('区分近 24 小时收件与历史关联消息，受阻及待决策各自可进入筛选', () => {
    const current = { ...overview, counts: { ...overview.counts, blocked: 2 }, intake: { received: 8, sources: 2 } }
    const summary = renderToStaticMarkup(createElement(IntakeSummary, { overview: current, select: vi.fn() }))
    expect(summary).toMatch(/需介入.*>5<.*>3 待决策<.*>2 受阻</s)
    expect(summary).toMatch(/近 24 小时收件.*>8<.*来自 2 个来源/s)
    expect(summary).not.toContain('>35<')
    const historical = renderToStaticMarkup(createElement(IntakeSummary, { overview, select: vi.fn() }))
    expect(historical).toMatch(/事项关联消息.*>35</s)
    expect(historical).not.toContain('近 24 小时收件')
  })
})

describe('规则列表', () => {
  const props = (extra: Partial<Parameters<typeof RulesPanel>[0]> = {}) => ({
    rules: [] as SmartRoutingRule[], agents: [agent], dirty: false, pending: false,
    onChange: () => {}, onSave: () => {}, onReset: () => {}, ...extra,
  })

  it('从通道进入时保留全来源规则、真实顺序和多通道归属', () => {
    const channels = ['服务台', '交付系统'].map(name => ({ id: name, name, createdAt: 1, lastUsedAt: 2, active: true, sources: ['tickets'] }))
    const rules = [{ ...rule, name:'仅告警',channelId:'交付系统',source:'noc' }, { ...rule, name: '通用投诉', source: '', keyword: '投诉' }, {...rule,channelId:'服务台'}]
    const html = renderToStaticMarkup(createElement(RulesPanel, props({ rules, channels, initialSource:'服务台' })))
    expect(html).not.toContain('仅告警')
    expect(html).toContain('通用投诉')
    expect(html).toContain('第 3 条')
    expect(html).toContain('服务台')
    expect(html).toContain('全部通道')
  })

  it('筛选为零条时仍遵守全局规则数量上限', () => {
    const rules = Array.from({ length: 30 }, (_, index) => ({ ...rule,channelId:'tickets',id:String(index) }))
    const html = renderToStaticMarkup(createElement(RulesPanel, props({ rules, initialSource: 'noc' })))
    expect(html).toContain('规则已达上限')
    expect(html).not.toContain('新建第一条规则')
  })

  it('没有规则时说明价值，并给出新建入口', () => {
    const html = renderToStaticMarkup(createElement(RulesPanel, props({channels:[{id:'a',name:'服务台',active:true,createdAt:0,lastUsedAt:null}]})))
    expect(html).toContain('还没有规则')
    expect(html).toContain('新建第一条规则')
    expect(html).toContain('可交给助手、请超级助理判断或仅归档')
  })

  it('已有通道但没有电脑助手时仍能手动建归档规则', () => {
    const html = renderToStaticMarkup(createElement(RulesPanel, props({
      agents: [], channels: [{id: 'a', name: '服务台', active: true, createdAt: 0, lastUsedAt: null}],
    })))
    expect(html).toContain('新建第一条规则')
    expect(html).toContain('仅归档')
    expect(html).not.toContain('先到助手管理')
  })

  it('没有可用助手时不提供新建，提示先去助手管理', () => {
    const html = renderToStaticMarkup(createElement(RulesPanel, props({ agents: [] })))
    expect(html).toContain('先到助手管理启用一个助手')
    expect(html).not.toContain('新建第一条规则')
  })

  it('有规则时列出条件摘要、助手与提醒策略，行操作带无障碍名称', () => {
    const html = renderToStaticMarkup(createElement(RulesPanel, props({ rules: [rule] })))
    expect(html).toContain('检查新工单')
    expect(html).toContain('来源是 tickets')
    expect(html).toContain('信息来源')
    expect(html).toContain('来源 · tickets')
    expect(html).toContain('值班助手')
    expect(html).toContain('五分钟后提醒')
    expect(html).toContain('aria-label="编辑规则：检查新工单"')
    expect(html).toContain('aria-label="删除规则：检查新工单"')
    expect(html).toContain('aria-label="上移规则：检查新工单"')
    expect(html).toContain('aria-label="下移规则：检查新工单"')
    // 首条不能再上移，末条不能再下移。
    expect(html).toMatch(/aria-label="上移规则：检查新工单" disabled/)
    expect(html).toMatch(/aria-label="下移规则：检查新工单" disabled/)
  })

  it('有未保存改动时才出现保存与撤销按钮', () => {
    const clean = renderToStaticMarkup(createElement(RulesPanel, props({ rules: [rule] })))
    expect(clean).not.toContain('保存规则</button>')
    expect(clean).not.toContain('撤销改动</button>')
    const dirty = renderToStaticMarkup(createElement(RulesPanel, props({ rules: [rule], dirty: true })))
    expect(dirty).toContain('保存规则</button>')
    expect(dirty).toContain('撤销改动</button>')
  })
})

describe('Webhook 接入', () => {
  const keys: SmartRoutingKey[] = [{ id: 'key-1', name: '工单系统', createdAt: 1_700_000_000_000, lastUsedAt: null, active: true }]
  const render = (extra: { keys?: SmartRoutingKey[] } = {}) =>
    renderToStaticMarkup(createElement(WebhookPanel, { endpoint: '/api/smart-routing/ingest', keys: extra.keys ?? [], onChanged: () => {} }))

  it('默认只显示管理入口，地址和代码示例按需打开', () => {
    const html = render()
    expect(html).toContain('接入说明')
    expect(html).not.toContain('/api/smart-routing/ingest')
    expect(html).not.toContain('curl -X POST')
  })

  it('接收中仅计入已收件、未暂停、未失效的通道，待验证数与列表一致', () => {
    const html = render({ keys: [
      keys[0],
      { ...keys[0], id: 'verified', verifiedAt: 1 },
      { ...keys[0], id: 'paused', active: false, lastUsedAt: 2 },
      { ...keys[0], id: 'expired', expired: true, lastUsedAt: 3 },
      { ...keys[0], id: 'live', lastUsedAt: 4 },
    ] })
    expect(html).toContain('共 5 个通道 · 1 个接收中 · 1 个待验证')
    expect(html).toContain('已验证，待收件')
    expect(html).toContain('密钥失效')
    expect(html).toContain('已暂停')
  })

  it('未收件通道可验证、暂停和管理，不显示明文', () => {
    const html = render({ keys })
    expect(html).toContain('工单系统')
    expect(html).toContain('待验证')
    expect(html).toContain('暂停接收')
    expect(html).toContain('验证接入')
    expect(html).toContain('aria-label="管理通道：工单系统"')
    expect(html).not.toContain('smrt_')
  })

  it('还没有密钥时给出空说明', () => {
    expect(render()).toContain('还没有通道')
  })
})

describe('执行记录与待办', () => {
  it('执行记录首屏是加载骨架而不是空白', () => {
    const html = renderToStaticMarkup(createElement(RunsPanel))
    expect(html).toContain('执行记录')
    expect(html).toContain('正在加载执行记录')
  })

  it('事件总览从指标直接进入跟进与结果', () => {
    const html = renderToStaticMarkup(createElement(Workbench, {
      view: { assistant, legacyRules: [], rules: [rule], agents: [agent], revision: 'v1', enabled: true, keys: [], endpoint: '', pendingCount: 1 },
      go: vi.fn(), onCount: vi.fn(),
    }))
    expect(html).toContain('正在加载事项概览')
    expect(html).toContain('跟进与结果')
    expect(html.indexOf('正在加载事项概览')).toBeLessThan(html.indexOf('跟进与结果'))
    expect(html).not.toContain('需要你处理')
  })

  it('待办首屏说明只显示需要本人处理的事项', () => {
    const html = renderToStaticMarkup(createElement(AttentionPanel, { onChanged: () => {} }))
    expect(html).toContain('需要你处理')
    expect(html).not.toContain('暂时没有需要你处理的事项')
    expect(html).toContain('正在加载待办')
  })
})

it('没有直接规则时仍可预览超级助理，旧语义规则仅供人工导入', () => {
  const settings = { ...assistant, enabled: true, agentId: agent.id }
  const html = renderToStaticMarkup(createElement(AssistantPanel, {
    view: { assistant: settings, legacyRules: [{ ...rule, semantic: '确属投诉' }], rules: [], agents: [agent],
      revision: 'v2', enabled: true, keys: [], endpoint: '', pendingCount: 0 },
    draft: settings, rules: [], pending: false, saving: false, onChange: vi.fn(), onSave: vi.fn(), onAppend: vi.fn(),
  }))
  expect(html).toContain('模拟测试')
  expect(html).toContain('开始模拟')
  expect(html).toContain('AI 优化')
  expect(html).toContain('日常值守')
  expect(html).toContain('费用减免')
  expect(html).toContain('旧规则 · 已停用')
  expect(html).toContain('确属投诉')
  expect(html).toContain('加入原则')
  expect(html).toContain('尚未授权协作助手')
  expect(html).not.toContain('判断助手')
})

it('执行详情仅翻译本轮结束原因，保留成员的原话和助手名称', () => {
  expect(stepText('本轮结束', 'agent_host_offline')).toContain('电脑当前未连接')
  expect(stepText('本轮结束', 'fallback_busy')).toContain('备用模型')
  expect(stepText('本轮结束', 'completed')).toBe('本轮已处理')
  expect(stepText('本人已答复', 'completed')).toBe('completed')
  expect(stepText('开始办理', 'agent_busy')).toBe('agent_busy')
  expect(stepText('本轮结束', 'constructor')).toBe('请查看本轮处理结果')
  expect(stepText('本人已答复', 'constructor')).toBe('constructor')
})
