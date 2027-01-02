import { branchRows } from './EmployeeBranches'
import { printBlocks } from './employeePdfBlocks'
import { AIContent } from '@/components/ai-content/AIContent'
import { DropdownMenu } from 'radix-ui'
import { ModelItems, ModelPicker } from './EmployeeTools'
import { EmployeeCatalogContext } from './useEmployeeCatalog'
import { createElement } from 'react'
import { renderToStaticMarkup as render } from 'react-dom/server'
import { prerender } from 'react-dom/static'
import { TooltipProvider } from '@/components/ui/tooltip'
import { PresenceContext } from './EmployeeAvatar'
import { describe, expect, it, vi } from 'vitest'
import appSource from '../../../App.tsx?raw'
import routeChunksSource from '@/lib/route-chunks.tsx?raw'
import pageSource from './DigitalEmployeePage.tsx?raw'
import viewSource from './DigitalEmployeeView.tsx?raw'
import workspaceSource from './useEmployeeWorkspace.ts?raw'
import { AskForm, resolveAskInvalidFocusTarget } from './AskForm'
import { DigitalEmployeeSidebar, EmployeeHistory, EmployeeSetupEmptyState } from './EmployeeContacts'
import { employeeSetupGuide } from './employeeSetup'
import { ConversationView, canReportVisibleMessages, hasVisibleMessageRect, observeInitialScrollArea, resolveOpenFocusTarget, selectVisibleReadCandidate, shouldQueueComposerKey, shouldSubmitComposerKey } from './DigitalEmployeeView'
import type { DigitalEmployeeConversation, DigitalEmployeeMessage } from './digitalEmployeeApi'

const renderToStaticMarkup = (node: Parameters<typeof render>[0]) => render(createElement(TooltipProvider, null, node))
// 验证最终的 Markdown 结构时，等 React 加载正文渲染器。同步渲染仍可验证占位内容。
async function renderWithContent(node: Parameters<typeof render>[0]) {
  const { prelude } = await prerender(createElement(TooltipProvider, null, node))
  return new Response(prelude).text()
}
const noop = () => {}
const fsModule = 'node:fs'
const { readFileSync } = await import(/* @vite-ignore */ fsModule) as { readFileSync: (path: URL, encoding: 'utf8') => string }
const themeSource = readFileSync(new URL('../../../index.css', import.meta.url), 'utf8')
const agents = [{ id: 'writer', name: '写作助手', description: '整理材料' }, { id: 'reviewer', name: '复核助手' }]
const conversations: DigitalEmployeeConversation[] = [
  { id: 'c1', agentId: 'writer', title: '本周总结', status: 'idle', createdAt: 100, updatedAt: 200 },
  { id: 'c2', agentId: 'reviewer', title: '其它助手会话', status: 'idle', createdAt: 100, updatedAt: 100 },
]
const messages: DigitalEmployeeMessage[] = [
  { id: 'm1', conversationId: 'c1', clientMessageId: 'client-1', role: 'user', text: '整理本周进展', status: 'complete', createdAt: 100 },
  { id: 'm2', conversationId: 'c1', role: 'assistant', text: '好的，请补充受众。', status: 'complete', createdAt: 101 },
]


describe('数字员工页面静态结构', () => {
  it('壳层从正式页面 lazy 分包，不再引用数字员工占位导出', () => {
    // 路由分包表在 lib/route-chunks.tsx，App 从表里取组件渲染。
    expect(routeChunksSource).toContain("'/digital-employee': chunk(() => import('@/pages/admin/digital-employee/DigitalEmployeePage').then(m => ({ default: m.DigitalEmployeePage })))")
    expect(`${routeChunksSource}${appSource}`).not.toContain("import('@/pages/admin/coming-soon/pages').then(m => ({ default: m.DigitalEmployeePage")
    expect(appSource).toContain("routeChunks['/digital-employee'].Component")
  })

  it('目标电脑忙时提示自动恢复，旧清单只展示不可选', () => {
    for (const ids of [undefined, ['old/model']]) {
      const html = renderToStaticMarkup(createElement(EmployeeCatalogContext.Provider, {
        value: { state: { key: 'writer', started: 0, ids, waiting: true }, refresh: noop },
      }, createElement(DropdownMenu.Root, { open: true }, createElement(DropdownMenu.Content, null,
        createElement(ModelItems, { agent: agents[0], disabled: false, onChange: async () => {} }),
      ))))
      expect(html).toContain('空闲后自动更新')
      expect(html).not.toContain('重试')
      if (ids) expect(html.match(/<div[^>]*title="old\/model"[^>]*>/)?.[0]).toContain('aria-disabled="true"')
    }
  })

  it('持续推理在模型按钮中使用中文，助手自定义档位仍保留原名', () => {
    const picker = (thought: string) => render(createElement(ModelPicker, {
      agent: { ...agents[0], description: 'codex' }, model: 'gpt-6.3-astra', thought, disabled: false, onChange: async () => {},
    }))
    expect(picker('persistent')).toContain('gpt-6.3-astra · 持续推理')
    expect(picker('custom')).toContain('gpt-6.3-astra · custom')
  })

  it('手机按钮只显示型号，读屏和桌面保留服务商与思考深度', () => {
    const model = 'deepseek-official::deepseek-v4-pro'
    const picker = (phone: boolean) => render(createElement(EmployeeCatalogContext.Provider, {
      value: { state: { key: 'writer', started: 0, ids: [model],
        choices: [{ id: model, provider: 'deepseek-official' }] }, refresh: noop },
    }, createElement(ModelPicker, { agent: agents[0], model, phone, thought: 'high', disabled: false, onChange: async () => {} })))
    expect(picker(true).replace(/<[^>]+>/g, '')).toBe('DeepSeek V4 Pro')
    expect(picker(true)).toContain('切换模型，当前 deepseek-official / DeepSeek V4 Pro · 高')
    expect(picker(false).replace(/<[^>]+>/g, '')).toBe('deepseek-official / DeepSeek V4 Pro · 高')
  })

  it('默认模型显示已保存档位，无显式选择时不把当前会话的设置当成默认值', () => {
    const html = (model?: string, thought?: string) => render(createElement(EmployeeCatalogContext.Provider, {
      value: { state: { key: 'writer', started: 0, ids: ['fast'], defaultModel: 'fast',
        choices: [{ id: 'fast', provider: 'alpha', thought: { current: 'low', values: ['low','high'] } }] }, refresh: noop },
    }, createElement(ModelPicker, { agent: agents[0], forDefaults: true, model, thought, disabled: false, onChange: async () => {} })))
    expect(html()).toContain('默认模型，当前 助手默认')
    expect(html('fast')).not.toContain('· 低')
    expect(html('fast','high')).toContain('· 高')
  })

  it('模型菜单只标识当前模型，未单独指定时跟随默认模型', () => {
    const menu = (model?: string) => renderToStaticMarkup(createElement(EmployeeCatalogContext.Provider, {
      value: { state: { key: 'writer', started: 0, ids: ['default', 'fast'], defaultModel: 'default' }, refresh: noop },
    }, createElement(DropdownMenu.Root, { open: true }, createElement(DropdownMenu.Content, null,
      createElement(ModelItems, { agent: agents[0], model, disabled: false, onChange: async () => {} }),
    ))))
    for (const model of [undefined, '', 'fast']) {
      const html = menu(model)
      const current = html.match(/<div[^>]*aria-current="true"[^>]*>/g)
      expect(current).toHaveLength(1)
      expect(current?.[0]).toContain(`title="${model || 'default'}"`)
      expect(html).not.toContain('lucide-check')
    }
    expect(menu('removed')).not.toContain('aria-current="true"')
    expect(menu('removed')).toContain('恢复助手默认')
    expect(menu('fast')).not.toContain('恢复助手默认')
  })

  it('名册保留各助手：右栏只列当前助手的会话', () => {
    const html = renderToStaticMarkup(createElement(DigitalEmployeeSidebar, {
      agents, conversations, selectedAgentId: 'writer', loading: false, error: null,
      onRetry: noop, onSelectAgent: noop, onSelectConversation: noop,
    }))
    expect(html).toContain('aria-label="数字员工名册"')
    expect(html).toContain('aria-label="助手名册"')
    expect(html).toContain('写作助手')
    expect(html).toContain('复核助手')
    expect(html).not.toContain('href="/assistants"')
    expect(html).not.toContain('aria-label="写作助手 的会话"')
    expect(html.match(/aria-current="true"/g)).toHaveLength(1)
    const history = renderToStaticMarkup(createElement(EmployeeHistory, {
      agent: agents[0], conversations, selectedConversationId: 'c1', positions: {}, onSelectConversation: noop,
    }))
    expect(history).toContain('本周总结')
    expect(history).not.toContain('其它助手会话')
    expect(history).toContain('aria-current="true"')
    expect(html).not.toContain('仅看未读')
    expect(html).not.toContain('可用助手')
    expect(html + history).not.toContain('lucide-ellipsis')
    const renderHistory = (position: string) => renderToStaticMarkup(createElement(EmployeeHistory, {
      agent: agents[0], conversations: [{ ...conversations[0], lastReplyId: 'reply' }],
      selectedConversationId: '', positions: { c1: position }, onSelectConversation: noop,
    }))
    expect(renderHistory('older')).toContain('employee-unread')
    expect(renderHistory('reply')).not.toContain('employee-unread')
    expect(renderHistory('older')).toContain('>未读<')
    expect(renderHistory('reply')).not.toMatch(/>未读<|✓ 已读/)
    expect(html).toContain('aria-label="搜索助手或会话"')
    // JSX 片段里的 // 不是注释：源码注释不得当成文字渲染出来（SVG 命名空间里的 // 不算）。
    expect(html).not.toMatch(/\/\/\s*[\u4e00-\u9fff]/)
  })

  it('名册按助手分组：电脑离线只标状态、不沉底；共享与未读各自标注；待答与输入中按助手标注', () => {
    const mixed: DigitalEmployeeConversation[] = [
      { ...conversations[0], lastReplyId: 'a2' },
      { id: 'c3', agentId: 'reviewer', title: '等待补充的会话', status: 'waiting_input', createdAt: 300, updatedAt: 300 },
      { id: 'c4', agentId: 'shared', title: '正在生成', status: 'running', createdAt: 400, updatedAt: 400, preview: '写了一半' },
    ]
    const html = renderToStaticMarkup(createElement(DigitalEmployeeSidebar, {
      agents: [
        { id: 'offline', name: '离线助手', online: false },
        { id: 'writer', name: '写作助手', enabled: true, online: true },
        { id: 'reviewer', name: '复核助手' },
        { id: 'shared', name: '共享助手', shared: true, enabled: true, online: true },
      ],
      conversations: mixed, selectedAgentId: 'shared', loading: false, error: null,
      positions: { c1: 'a1', c3: '', c4: '' }, onRetry: noop, onSelectAgent: noop, onSelectConversation: noop,
    }))
    // 顺序：待我回答（复核助手）→ 有未读（写作助手）→ 最近活动（共享助手）→ 电脑离线的仍按时间留在这里。
    expect(html).not.toContain('aria-label="未读会话"')
    const roster = html.slice(html.indexOf('aria-label="助手名册"'))
    const order = ['复核助手', '写作助手', '共享助手', '离线助手'].map(name => roster.indexOf(name))
    expect(order.every(index => index >= 0)).toBe(true)
    expect([...order].sort((left, right) => left - right)).toEqual(order)
    expect(roster).not.toMatch(/>(在线|离线|已停用)<\/span>/)
    expect(roster).toContain('aria-label="助手所在电脑离线"')
    expect(html).toContain('>共享</span>')
    expect(html).toContain('>待答</span>')
    // 运行状态在名册保留一处。
    expect(html.match(/>输入中<\/span>/g)).toHaveLength(1)
    expect(roster.slice(order[2], order[3])).toContain('>输入中</span>')
    expect(html).toContain('title="共享助手：正在生成"')
    // 离线助手不能新建会话，但本身仍在名册里。
    expect(html).toContain('离线助手')
  })

  it('同一助手只显示一次输入中，右栏只给正在生成的会话标记进行中', () => {
    const active: DigitalEmployeeConversation[] = [
      { ...conversations[0], status: 'running', preview: '整理本周进展' },
      { ...conversations[0], id: 'c3', status: 'running', title: '周报' },
      { ...conversations[0], id: 'c4', status: 'waiting_input', title: '补充信息' },
    ]
    const sidebar = (items: DigitalEmployeeConversation[]) => renderToStaticMarkup(createElement(DigitalEmployeeSidebar, {
      agents, conversations: items, selectedAgentId: 'reviewer', loading: false, error: null,
      onRetry: noop, onSelectAgent: noop, onSelectConversation: noop,
    }))
    expect(sidebar(active).match(/>输入中</g)).toHaveLength(1)
    expect(sidebar(active.slice(1))).toContain('>输入中<')
    expect(sidebar(active.slice(2))).not.toContain('输入中')
    const history = renderToStaticMarkup(createElement(EmployeeHistory, {
      agent: agents[0], conversations: active, selectedConversationId: 'c1', positions: {}, onSelectConversation: noop,
    }))
    expect(history).toContain('整理本周进展')
    expect(history.match(/>进行中</g)).toHaveLength(2)
    expect(history).not.toContain('>待答<')
    expect(history).not.toMatch(/响应中|输入中|运行中|data-slot="spinner"/)
  })

  it('历史会话只显示当前最重要的状态，重试覆盖旧失败，未读边框独立保留', () => {
    const render = (patch: Partial<DigitalEmployeeConversation>) => renderToStaticMarkup(createElement(EmployeeHistory, {
      agent: agents[0], conversations: [{ ...conversations[0], ...patch }],
      selectedConversationId: 'c1', positions: {}, onSelectConversation: noop,
    }))
    const failed = { lastFailed: true, lastReplyId: 'failed', preview: '不应显示的失败详情' }
    expect(render(failed)).toContain('>出错<')
    expect(render(failed)).toContain('employee-unread')
    expect(render(failed)).not.toMatch(/>未读<|不应显示的失败详情/)
    expect(render({ ...failed, status: 'running' })).toContain('>进行中<')
    expect(render({ ...failed, status: 'running' })).not.toMatch(/>出错<|>未读</)
    for (const status of ['waiting_input', 'interrupted'] as const) {
      expect(render({ status })).not.toContain('data-slot="badge"')
      expect(render({ status, manualUnread: 'manual' })).toContain('>未读<')
    }
    expect(render({ manualUnread: 'manual' })).toContain('>未读<')
    expect(render({})).not.toContain('data-slot="badge"')
  })

  it('没有可用摘要时名册显示会话标题，右栏不重复标题或暴露中断详情', () => {
    const interrupted = { ...conversations[0], status: 'interrupted' as const, preview: '内部中断信息' }
    const sidebar = renderToStaticMarkup(createElement(DigitalEmployeeSidebar, {
      agents, conversations: [interrupted], selectedAgentId: 'writer', loading: false, error: null,
      onRetry: noop, onSelectAgent: noop, onSelectConversation: noop,
    }))
    expect(sidebar).toContain('>本周总结<')
    const history = renderToStaticMarkup(createElement(EmployeeHistory, {
      agent: agents[0], conversations: [interrupted, { ...interrupted, id: 'empty', status: 'idle', title: '新会话', preview: '' }],
      selectedConversationId: 'c1', positions: {}, onSelectConversation: noop,
    }))
    expect(history.match(/>本周总结</g)).toHaveLength(1)
    expect(sidebar + history).not.toMatch(/暂无消息摘要|内部中断信息/)
  })

  it('名册隐藏已停用的助手和分组入口，保留已启用但离线的助手；全部停用时可去助手管理', () => {
    const disabled = { id: 'off', name: '停用助手', enabled: false }
    const html = renderToStaticMarkup(createElement(DigitalEmployeeSidebar, {
      agents: [disabled, { id: 'mine', name: '我的助手', enabled: true, online: false }],
      conversations: [{ id: 'c-off', agentId: 'off', title: '停用前的会话', status: 'idle', createdAt: 100, updatedAt: 100 }],
      selectedAgentId: 'off', loading: false, error: null,
      onRetry: noop, onSelectAgent: noop, onSelectConversation: noop,
    }))
    expect(html).toContain('我的助手')
    expect(html).not.toMatch(/已停用|停用助手|停用前的会话/)

    const all = renderToStaticMarkup(createElement(DigitalEmployeeSidebar, {
      agents: [disabled],
      conversations: [],
      selectedAgentId: '', loading: false, error: null,
      onRetry: noop, onSelectAgent: noop, onSelectConversation: noop,
    }))
    expect(all).toContain('没有已启用的助手')
    expect(all).toMatch(/href="\/assistants"[^>]*>去助手管理/)
    expect(all).not.toMatch(/已停用|停用助手/)
  })

  it('搜索为空时显示名册和新增助手入口', () => {
    // 静态渲染读不到输入框里的字，这里用搜索结果为空的形态覆盖空态。
    const html = renderToStaticMarkup(createElement(DigitalEmployeeSidebar, {
      agents, conversations, selectedAgentId: '', loading: false, error: null,
      onRetry: noop, onSelectAgent: noop, onSelectConversation: noop,
    }))
    expect(html).not.toContain('没有匹配的助手或会话')
    expect(html).toContain('aria-label="新增助手"')
  })

  it('名册显示无历史说明，不把技术 preset 当作助手简介', () => {
    const html = renderToStaticMarkup(createElement(DigitalEmployeeSidebar, {
      agents: [{ id: 'a1', name: '同名助手', description: 'zcode' }, { id: 'a2', name: '同名助手', description: 'zcode' }],
      conversations: [], selectedAgentId: 'a1', loading: false, error: null,
      onRetry: noop, onSelectAgent: noop, onSelectConversation: noop,
    }))
    expect(html.match(/尚未开始会话/g)).toHaveLength(2)
    expect(html).not.toContain('>zcode<')
    expect(html).not.toContain('class="sr-only">尚未开始会话')
  })

  it('上手清单在电脑接入未开通时指向平台部署负责人，不把人支去「联系管理员」；已有可用共享助手时不再提开通', () => {
    const empty = { hosts: [], profiles: [], agents: [], offlineAgentIds: [], nodes: {} }
    const blocked = renderToStaticMarkup(createElement(EmployeeSetupEmptyState, {
      guide: employeeSetupGuide({ ...empty, sharedProfiles: [], daemon: { enabled: false, disabledReason: null } }), loading: false,
    }))
    expect(blocked).toContain('电脑接入尚未开通，请联系平台部署负责人。也可以请同事把助手共享给你。')
    expect(blocked).not.toContain('联系管理员')

    const shared = renderToStaticMarkup(createElement(EmployeeSetupEmptyState, {
      guide: employeeSetupGuide({ ...empty, sharedProfiles: [{ id: 'shared', offline: false }], daemon: { enabled: false, disabledReason: null } }), loading: false,
    }))
    expect(shared).toContain('<p class="text-xs text-muted-foreground">也可以请同事把助手共享给你。</p>')
    expect(shared).not.toContain('请联系平台部署负责人')
  })

  it('未读汇总与头像辅助文本按会话计数，同一联系人的多个会话不会合并', () => {
    const unreadConversations: DigitalEmployeeConversation[] = [
      { ...conversations[0], lastReplyId: 'a2' },
      { ...conversations[1], lastReplyId: 'b2' },
      { id: 'c3', agentId: 'writer', title: '周报润色', status: 'idle', createdAt: 300, updatedAt: 300, lastReplyId: 'a4' },
    ]
    const html = renderToStaticMarkup(createElement(DigitalEmployeeSidebar, {
      agents, conversations: unreadConversations, selectedAgentId: 'writer', loading: false, error: null,
      positions: { c1: 'a1', c2: 'b1', c3: 'a3' }, onRetry: noop, onSelectAgent: noop, onSelectConversation: noop,
    }))
    expect(html).not.toContain('仅看未读')
    expect(html).toContain('aria-label="2 个会话未读"')
    expect(html).toContain('aria-label="1 个会话未读"')
    expect(html).not.toContain('条未读')
  })

  it('升级时会话顶部显示传输百分比，切换时说明本机预览会恢复', () => {
    const view = (state: 'transferring' | 'applying') => renderToStaticMarkup(createElement(ConversationView, {
      conversation: conversations[0], agent: { ...agents[0]!, daemonUpdate: {state, version:'1.3.0', received: 10, total: 40} },
      messages, asks: [], notice: null, askHistory: [], loading: false, error: null,
      pollingError: null, sendError: null, draft: '', sending: false, cancelling: false,
      answeringAskId: null, askError: null, onRetry: noop, onRetryPolling: noop, onDraftChange: noop,
      onSend: noop, onCancel: noop, onAnswerAsk: noop, onSuggestion: noop,
    }))
    expect(view('transferring')).toContain('Daemon 1.3.0 · 正在传输升级包 25%')
    expect(view('applying')).toContain('本机预览将自动恢复')
  })

  it('右栏展示持久消息、发送框与键盘提示，空闲会话可以发送', () => {
    const html = renderToStaticMarkup(createElement(ConversationView, {
      conversation: conversations[0], agent: agents[0], messages, asks: [], notice: null, askHistory: [], loading: false, error: null,
      pollingError: null, sendError: null, draft: '继续整理', sending: false, cancelling: false,
      answeringAskId: null, askError: null, onRetry: noop, onRetryPolling: noop, onDraftChange: noop,
      onSend: noop, onCancel: noop, onAnswerAsk: noop, onSuggestion: noop,
    }))
    for (const text of ['本周总结', '整理本周进展', '好的，请补充受众。', '发送消息', 'Enter 发送', '继续整理']) expect(html).toContain(text)
    expect(html).toContain('aria-label="聊天消息"')
    expect(html).toContain('data-align="block-end"')
    expect(html.indexOf('data-align="block-end"')).toBeGreaterThan(html.indexOf('id="employee-message"'))
    expect(html).not.toContain('id="employee-message" disabled=""')
  })

  it('回答过的提问连同答案留在对应的助手回复前，等待回答时不再显示「等待助手输出」', () => {
    const html = renderToStaticMarkup(createElement(ConversationView, {
      conversation: { ...conversations[0], status: 'waiting_input' }, agent: agents[0],
      messages: [...messages, { id: 'm3', conversationId: 'c1', role: 'user', text: '提问', status: 'complete', createdAt: 102 }, { id: 'm4', conversationId: 'c1', role: 'assistant', text: '', status: 'running', createdAt: 102 }],
      asks: [{ id: 'ask-2', questions: [{ id: 'q9', label: '优先级', type: 'text' }] }], notice: null, askHistory: [
        { id: 'ask-1', messageId: 'm2', status: 'answered', createdAt: 101, questions: [{ id: 'q1', label: '优先级', type: 'text', required: true }, { id: 'q2', label: '加急', type: 'boolean' }, { id: 'q3', label: '备注', type: 'text' }], answers: [['高', '紧急'], ['true'], []] },
      ],
      loading: false, error: null, pollingError: null, sendError: null, draft: '', sending: false, cancelling: false,
      answeringAskId: null, askError: null, onRetry: noop, onRetryPolling: noop, onDraftChange: noop,
      onSend: noop, onCancel: noop, onAnswerAsk: noop, onSuggestion: noop,
    }))
    expect(html).toContain('已回答助手的提问')
    expect(html).toContain('高、紧急')
    expect(html).toContain('是')
    expect(html).toContain('未填写')
    expect(html).not.toContain('>*</span>')
    expect(html).toContain('等待回答')
    expect(html).toContain('需要你补充信息')
    expect(html).not.toContain('等待助手输出')
    expect(html).toContain('请先回答上面的提问')
  })

  it('ASK 渲染多个独立问题、必填标记和说明', () => {
    const html = renderToStaticMarkup(createElement(AskForm, {
      ask: { id: 'ask-1', message: '请提供本周汇报所需的受众与篇幅', questions: [
        { id: 'q1', label: '材料面向谁', description: '填写读者角色', required: true, type: 'text', minLength: 2, maxLength: 40 },
        { id: 'q2', label: '篇幅要求', type: 'text', maxLength: 20 },
      ] }, busy: false, onSubmit: noop,
    }))
    expect(html).toContain('回答以下 2 个问题')
    expect(html).toContain('请提供本周汇报所需的受众与篇幅')
    expect(html).toContain('材料面向谁')
    expect(html).toContain('填写读者角色；至少 2 个字符；最多 40 个字符')
    expect(html).toContain('篇幅要求')
    expect(html).toContain('最多 20 个字符')
    expect(html.match(/data-slot="textarea"/g)).toHaveLength(2)
    expect(html.match(/maxlength="(?:40|20)"/gi)).toHaveLength(2)
    expect(html).toContain('required=""')
    expect(html).toContain('提交回答')
  })

  it('自定义回答使用短提示并保留优先于选项的规则', () => {
    const html = renderToStaticMarkup(createElement(AskForm, {
      ask: { id: 'ask-custom', questions: [
        { id: 'priority', label: '优先级', type: 'string', options: [{ value: 'high', label: '高' }] },
        { id: 'priority_other', label: '自定义回答', type: 'string' },
      ] }, busy: false, onSubmit: noop,
    }))
    expect(html).toContain('aria-label="自定义回答"')
    expect(html).toContain('placeholder="其他：自定义回答（优先于选项）"')
    expect(html).not.toContain('填写后优先于上面的选项')
  })

  it('ASK 根据 type/options/multiSelect 选择单行、数字、单选、多选和布尔控件', () => {
    const html = renderToStaticMarkup(createElement(AskForm, {
      ask: { id: 'ask-types', questions: [
        { id: 'name', label: '名称', type: 'string' },
        { id: 'single', label: '单选', type: 'string', options: [{ value: 'a', label: '选项 A' }] },
        { id: 'multi', label: '多选', type: 'string', multiSelect: true, minItems: 1, maxItems: 2, options: [{ value: 'a', label: '选项 A' }, { value: 'b', label: '选项 B', description: '补充说明' }] },
        { id: 'count', label: '数量', type: 'number', minimum: 0, maximum: 10.5 },
        { id: 'rank', label: '顺序', type: 'integer', minimum: 1, maximum: 5 },
        { id: 'confirmed', label: '是否确认', type: 'boolean', required: true },
      ] }, busy: false, onSubmit: noop,
    }))
    expect(html.match(/data-slot="input"/g)).toHaveLength(3)
    expect(html.match(/data-slot="select-trigger"/g)).toHaveLength(2)
    expect(html.match(/data-slot="checkbox"/g)).toHaveLength(2)
    expect(html.match(/type="number"/g)).toHaveLength(2)
    expect(html).toContain('step="any"')
    expect(html).toContain('step="1"')
    expect(html).toContain('范围为 0 到 10.5')
    expect(html).toContain('须为整数；范围为 1 到 5')
    expect(html).toContain('至少选择 1 项；最多选择 2 项')
    expect(html).toContain('role="group" aria-labelledby=')
    expect(html).toContain('补充说明')
    expect(html).toContain('aria-required="true"')
  })

  it('ASK 省略界面自生成的至少选择 0 项，保留有效上界和可访问说明关联', () => {
    const html = renderToStaticMarkup(createElement(AskForm, {
      ask: { id: 'ask-zero-min', questions: [
        { id: 'multi', label: '范围', type: 'string', multiSelect: true, minItems: 0, maxItems: 3, options: [{ value: 'a', label: '选项 A' }] },
      ] }, busy: false, onSubmit: noop,
    }))
    expect(html).not.toContain('至少选择 0 项')
    expect(html).toContain('最多选择 3 项')
    expect(html).toMatch(/role="group"[^>]*aria-describedby="[^"]*-description"/)
  })

  it('ASK 校验按问题顺序定位，多选聚焦首个真实复选框而不是题组', () => {
    const questions = [
      { id: 'text', label: '文本', type: 'text' as const },
      { id: 'single', label: '单选', type: 'string' as const, options: [{ value: 'a', label: '选项 A' }] },
      { id: 'multi', label: '多选', type: 'string' as const, multiSelect: true, options: [{ value: 'a', label: '选项 A' }, { value: 'b', label: '选项 B' }] },
    ]
    expect(resolveAskInvalidFocusTarget(questions, { 2: '至少选择 1 项', 1: '请回答这个问题' }, 'form')).toEqual({
      scrollTargetId: 'form-question-1', focusTargetId: 'form-question-1',
    })
    expect(resolveAskInvalidFocusTarget(questions, { 2: '至少选择 1 项' }, 'form')).toEqual({
      scrollTargetId: 'form-question-2', focusTargetId: 'form-question-2-option-0',
    })
    expect(resolveAskInvalidFocusTarget(questions, { 0: '请回答这个问题' }, 'form')).toEqual({
      scrollTargetId: 'form-question-0', focusTargetId: 'form-question-0',
    })
    expect(resolveAskInvalidFocusTarget(questions, {}, 'form')).toBeNull()
  })

  it('数据区分别有空态、加载骨架和带重试的错误态', () => {
    const empty = renderToStaticMarkup(createElement(DigitalEmployeeSidebar, {
      agents: [], conversations: [], selectedAgentId: '', loading: false, error: null,
      onRetry: noop, onSelectAgent: noop, onSelectConversation: noop,
    }))
    expect(empty).toContain('暂无可用助手')
    expect(empty).toContain('href="/assistants"')

    const loading = renderToStaticMarkup(createElement(ConversationView, {
      conversation: conversations[0], agent: agents[0], messages: [], asks: [], notice: null, askHistory: [], loading: true, error: null,
      pollingError: null, sendError: null, draft: '', sending: false, cancelling: false,
      answeringAskId: null, askError: null, onRetry: noop, onRetryPolling: noop, onDraftChange: noop,
      onSend: noop, onCancel: noop, onAnswerAsk: noop, onSuggestion: noop,
    }))
    expect(loading).toContain('aria-label="正在加载消息"')
    expect(loading).toContain('data-slot="spinner"')
    expect(loading).toContain('>正在加载消息…<')
    expect(loading).not.toContain('aria-label="聊天消息"')

    const failed = renderToStaticMarkup(createElement(ConversationView, {
      conversation: conversations[0], agent: agents[0], messages: [], asks: [], notice: null, askHistory: [], loading: false, error: '记录暂不可用',
      pollingError: null, sendError: null, draft: '', sending: false, cancelling: false,
      answeringAskId: null, askError: null, onRetry: noop, onRetryPolling: noop, onDraftChange: noop,
      onSend: noop, onCancel: noop, onAnswerAsk: noop, onSuggestion: noop,
    }))
    expect(failed).toContain('消息加载失败')
    expect(failed).toContain('记录暂不可用')
    expect(failed).toContain('重试')
  })
})

describe('对话区', () => {
  const base = {
    agent: agents[0], loading: false, error: null, pollingError: null, sendError: null, sending: false, cancelling: false,
    answeringAskId: null, askError: null, onRetry: noop, onRetryPolling: noop, onDraftChange: noop,
    onSend: noop, onCancel: noop, onAnswerAsk: noop, onSuggestion: noop,
  }
  it('名册与会话头同步指示可用性，不将上一轮失败当作掉线，历史消息不重复显示状态点', () => {
    for (const [agent, label] of [
      [{ ...agents[0], enabled: true, online: true }, '可用'],
      [{ ...agents[0], enabled: true, online: false }, '助手所在电脑离线'],
      [{ ...agents[0], shared: true, online: true }, '可用'],
      [agents[0], '暂时无法确认连接状态'],
    ] as const) {
      const roster = renderToStaticMarkup(createElement(DigitalEmployeeSidebar, {
        agents: [agent], conversations, selectedAgentId: agent.id, loading: false, error: null,
        onRetry: noop, onSelectAgent: noop, onSelectConversation: noop,
      }))
      const chat = renderToStaticMarkup(createElement(ConversationView, {
        ...base, agent, conversation: { ...conversations[0], lastFailed: true }, messages, asks: [], askHistory: [], notice: null, draft: '',
      }))
      for (const html of [roster, chat]) {
        expect(html.match(/data-slot="avatar-badge"/g)).toHaveLength(1)
        expect(html).toContain(`aria-label="${label}"`)
      }
    }
  })

  it('刷新中或失败时不沿用绿色，停用优先于电脑离线和刷新状态', () => {
    const chat = (state: 'checking' | 'unknown' | null, patch: { enabled?: boolean; online?: boolean; offline?: boolean }) =>
      renderToStaticMarkup(createElement(PresenceContext.Provider, { value: state }, createElement(ConversationView, {
        ...base, agent: { ...agents[0], online: true, ...patch }, conversation: conversations[0], messages,
        asks: [], askHistory: [], notice: null, draft: '',
      })))
    expect(chat('checking', {})).toContain('aria-label="正在检测连接状态"')
    expect(chat('unknown', {})).toContain('aria-label="暂时无法确认连接状态"')
    expect(chat('unknown', { enabled: false, online: false })).toContain('aria-label="助手已停用"')
    expect(chat(null, { offline: true })).toContain('aria-label="助手已停用"')
  })

  it('引用与提问分开呈现，普通 Markdown 引用仍可编辑', () => {
    const render = (draft: string) => renderToStaticMarkup(createElement(ConversationView, {
      ...base, conversation: conversations[0], messages: [user, reply], asks: [], askHistory: [], notice: null, draft,
    }))
    const html = render('> 引用 · 小助手\n> 第一段\n> 第二段\n\n继续提问')
    expect(html).toContain('取消引用')
    expect(html).toContain('第二段')
    expect(html).toContain('>继续提问</textarea>')
    const ordinary = render('> 普通文本\n\n继续提问')
    expect(ordinary).not.toContain('取消引用')
    expect(ordinary).toContain('&gt; 普通文本')
  })

  it.each(['codex', 'zcode', 'deepseek'])('%s 历史会话不借用助手或目录的最新档位', description => {
    const chat = (model?: string, thought?: string) => renderToStaticMarkup(createElement(EmployeeCatalogContext.Provider, {
      value: { state: { key: 'writer', started: 0, ids: ['fast'], defaultModel: 'fast',
        choices: [{ id: 'fast', provider: 'alpha', thought: { current: 'low', values: ['low','high'] } }] }, refresh: noop },
    }, createElement(ConversationView, {
      ...base, conversation: { ...conversations[0], model, thought }, messages, asks: [], notice: null, askHistory: [], draft: '',
      agent: { ...agents[0], description, defaultModel: 'fast', defaultThought: 'low' }, onModel: async () => {},
    })))
    expect(chat()).toContain('切换模型，当前 会话档位待确认')
    expect(chat('fast')).not.toContain('fast · 低')
    expect(chat('fast','high')).toContain('fast · 高')
  })

  it('新会话和历史会话的输入区不提供工作目录入口', () => {
    expect(pageSource).not.toContain('onDirectory=')
    const agent = { ...agents[0], cwd: 'C:\\preview\\assistant-workspace' }
    const conversation = { ...conversations[0], cwd: 'C:\\preview\\session-workspace' }
    for (const current of [null, conversation]) {
      const html = renderToStaticMarkup(createElement(ConversationView, {
        ...base, agent, conversation: current, messages: [], asks: [], notice: null, askHistory: [], draft: '', onAttach: noop,
      }))
      expect(html).toContain('aria-label="添加文件"')
      expect(html).not.toContain('选择新会话的工作目录')
      expect(html).not.toContain('assistant-workspace')
      expect(html).not.toContain('session-workspace')
    }
  })

  it('OpenBot 可以新建会话，ACP 工具栏和快捷内容入口只出现在自有 ACP 会话', () => {
    const renderAgent = (description: string) => renderToStaticMarkup(createElement(ConversationView, {
      ...base, conversation: conversations[0], messages: [], asks: [], notice: null, askHistory: [], draft: '',
      agent: { ...agents[0], description }, onModel: async () => {}, onAttach: noop, onCreate: noop, quickInputsFor: 'member',
    }))
    const openbot = renderAgent('OpenBot')
    expect(openbot).toContain('新建会话')
    for (const control of ['切换模型', '添加文件', '快捷内容']) {
      expect(renderAgent('zcode')).toContain(control)
      expect(openbot).not.toContain(control)
    }
  })
  const user = { id: 'u1', conversationId: 'c1', role: 'user' as const, text: '帮我写个脚本', status: 'complete' as const, createdAt: 100 }
  const reply = { id: 'a1', conversationId: 'c1', role: 'assistant' as const, text: '好的，**这是一个脚本**：\n\n```bash\necho hi\n```', status: 'complete' as const, createdAt: 101 }

  const phone = {
    ...base, conversation: conversations[0], mobileChatOpen: true, mobileLayout: true, messages: [user, reply],
    asks: [], notice: null, askHistory: [], draft: '', onBack: noop, onHistory: noop, onModel: async () => {},
  }

  it('手机回看本人图片时展示可放大的原比例图片，保留下载，正文不重复显示下载文件', async () => {
    const { DeliveryContext } = await import('./Deliveries')
    const file = { id: 'pic', path: '图片/示例 (1).PNG', messageId: reply.id, size: 2048, createdAt: 1, cloud: true, syncing: false, failed: false }
    const desk = { cid: 'c1', agent: 'writer', online: false, files: [file], save: noop, retry: noop, locate: noop, show: noop }
    const text = '已画好。\n[下载文件](图片/示例%20%281%29.PNG)'
    const show = (mobileLayout: boolean, desktop: boolean, shared = false) => renderWithContent(createElement(DeliveryContext.Provider, { value: desk },
      createElement(ConversationView, { ...phone, mobileLayout, agent: { ...agents[0], shared }, messages: [user, { ...reply, text, desktop: desktop || undefined }] })))
    for (const desktop of [false, true]) {
      const html = await show(true, desktop)
      expect(html).toContain('已画好。')
      expect(html).not.toContain('下载文件')
      expect(html).toContain('aria-label="放大 示例 (1).PNG"')
      expect(html).toMatch(/<img[^>]*loading="lazy"[^>]*delivery=pic&amp;preview=1/)
      expect(html).toContain('delivery=pic&amp;download=1')
      expect(html).not.toContain('path=')
    }
    expect(await show(true, false, true)).not.toContain('delivery=pic')
    expect(await show(false, false)).not.toContain('放大 示例 (1).PNG')
  })

  it('手机会话保留工作入口，正文不再挤在头像和刻度之间，附件以外的提问原文仍可复制', async () => {
    const text = '请核对并逐条列出遗漏事项。'.repeat(35)
    const html = await renderWithContent(createElement(ConversationView, {
      ...phone, onBranch: noop, messages: [{ ...user, text }, { ...reply, elapsedMs: 385000 }],
    }))
    const header = html.slice(html.indexOf('<header'), html.indexOf('</header>'))
    for (const action of ['返回助手列表', '会话成果', '会话记录', '会话操作']) expect(header).toContain('aria-label="' + action + '"')
    expect(header).not.toContain('切换模型')
    expect(html).toContain('切换模型')
    expect(html).toContain('data-variant="ghost" data-align="start"')
    expect(header).toMatch(/<h2[^>]*>本周总结<\/h2>.*写作助手/)
    expect(html).toContain('data-slot="bubble" data-variant="default" data-align="end"')
    expect(html).toContain('aria-label="提问操作"')
    expect(html).toContain('aria-label="回复操作"')
    expect(html).not.toContain('employee-outline')
    expect(html).toContain(text)
    expect(html).toContain('复制这条消息')
    const beforeCopy = html.slice(0, html.indexOf('复制这条消息'))
    expect(beforeCopy.replace(/<[^>]+>/g, '')).toContain('用时 6 分 25 秒')
    expect(html.match(/用时 /g)).toHaveLength(1)
    expect(html).toContain('<pre')
    expect(html).toContain('复制这条回复')
  })

  it('翻页后只剩回复时仍能看到用时，失败回复不会借用下一轮的时间', () => {
    const renderPage = (messages: DigitalEmployeeMessage[]) => renderToStaticMarkup(createElement(ConversationView, { ...phone, messages }))
    const last = { ...reply, elapsedMs: 8500 }
    expect(renderPage([last])).toContain('用时 8 秒')
    const failed = { ...reply, status: 'failed' as const, text: '发送失败', elapsedMs: 1200 }
    const html = renderPage([user, failed, { ...user, id: 'u2' }, { ...last, id: 'a2' }])
    expect(html).not.toContain('用时 1 秒')
    expect(html.indexOf('用时 8 秒')).toBeGreaterThan(html.indexOf('发送失败'))
    expect(html.split('用时 8 秒')).toHaveLength(2)
  })

  it.each([
    ['旧版', '原会话已有其他消息，本次未发送。请核对桌面记录，或从平台上次回复创建分支继续。', '原会话已有其他消息，请核对桌面记录，或从已确认的回复创建分支。'],
    ['新版', '无法确认桌面与平台的会话记录一致，本次未发送。请核对桌面记录，或从已确认的回复创建分支继续。', '无法确认桌面与平台的会话记录一致。请核对桌面记录，或从已确认的回复创建分支。'],
  ])('手机只合并明确未发送的%s桌面冲突，保留草稿和其他错误', (_, text, rejection) => {
    const failed = { ...reply, status: 'failed' as const, text }
    const show = (last: typeof failed, control: string, sendError: string | null = null) => renderToStaticMarkup(createElement(ConversationView, {
      ...phone, control, messages: [user, last], draft: '保留这段草稿', onRetryReply: noop, sendError,
    }))
    const html = show(failed, 'changed')
    expect(html).toContain('本条未发送')
    expect(html).toContain('记录待核对，发送已暂停')
    expect(html).toContain('处理')
    expect(html).not.toContain(failed.text)
    expect(show(failed, 'changed', rejection)).not.toContain(rejection)
    expect(show(failed, 'changed', '其他错误')).toContain('其他错误')
    expect(html).toContain('保留这段草稿')
    expect(html.match(/<textarea[^>]+>/)?.[0]).not.toContain('disabled=""')
    expect(html.match(/<button[^>]*aria-label="发送"[^>]*>/)?.[0]).toContain('disabled')
    expect(show({ ...failed, text: '电脑离线' }, 'changed')).toContain('电脑离线')
    expect(show({ ...failed, text: '本轮已提交，请核对原会话' }, 'uncertain')).toContain('本轮已提交，请核对原会话')
    expect(show(failed, 'ready')).toContain(failed.text)
  })

  it('用户右侧使用 outgoing 主题气泡，助手左侧灰底气泡保留 Markdown 与复制按钮', async () => {
    const html = await renderWithContent(createElement(ConversationView, { ...base, conversation: conversations[0], messages: [user, reply], asks: [], notice: null, askHistory: [], draft: '' }))
    expect(html).toContain('data-slot="bubble" data-variant="default" data-align="end"')
    expect(html).toContain('data-slot="bubble" data-variant="muted" data-align="start"')
    expect(html).toContain('max-w-[92%] sm:max-w-[80%]')
    expect(html).toContain('employee-avatar')
    expect(themeSource).toContain('--color-outgoing:')
    expect(themeSource).toContain('@apply bg-outgoing text-outgoing-foreground')
    expect(html).toContain('帮我写个脚本')
    expect(html).toContain('<strong')
    expect(html).toContain('<pre')
    expect(html).toContain('data-slot="code-block-header"')
    expect(html.replace(/<[^>]+>/g, '')).toContain('echo hi')
    expect(html).toContain('aria-label="复制这条回复"')
    expect(html).toContain('data-slot="message-scroller-button"')
    expect(html).toContain('回到最新消息')
  })

  it.each([true, false])('例行检查不弹提醒，仍拦住直接发送并保留可用的排队入口，手机模式 %s', mobileLayout => {
    const view = { ...phone, mobileLayout, draft: '保留草稿', onQueue: noop }
    const render = (control: string, reason?: string) => renderToStaticMarkup(createElement(ConversationView, {
      ...view, control, collaboration: reason ? { enabled: true, available: true, automatic: false, revision: 'rev', eventId: 1, reason } : undefined,
    }))
    for (const control of ['checking', 'platform']) {
      const html = render(control)
      expect(html).not.toContain('data-slot="alert"')
      expect(html).toContain('保留草稿')
      expect(html.match(/<button[^>]*aria-label="发送"[^>]*>/)?.[0]).toContain('disabled=""')
      expect(html.match(/<textarea[^>]*id="employee-message"[^>]*>/)?.[0]).not.toContain('disabled=""')
    }
    for (const html of [render('changed', 'syncing'), render('checking', 'running')]) {
      expect(html).not.toContain('data-slot="alert"')
      expect(html).toContain('排队发送')
    }
    expect(render('ready').match(/<button[^>]*aria-label="发送"[^>]*>/)?.[0]).not.toContain('disabled=""')
    expect(render('offline')).toContain('桌面助手未连接')
    expect(render('uncertain')).toContain('上次提交结果待确认')
    expect(render('desktop', 'approval')).toContain('请在桌面端确认审批')
  })

  it('回复中不重复播报电脑的运行进度，仍显示需要用户处理的请求', () => {
    const render = (reason: string, control = 'platform') => renderToStaticMarkup(createElement(ConversationView, {
      ...phone, control, conversation: { ...conversations[0], status: 'running' },
      messages: [user, { ...reply, status: 'running' }], collaboration: {
        enabled: true, available: true, revision: 'rev', realtime: true, eventId: 1, automatic: false, reason,
        live: { turn: 'turn', replyId: reply.id, inputs: [], steer: false, preview: '' },
      },
    }))
    expect(render('running')).not.toContain('桌面端正在生成回复')
    expect(render('running', 'desktop')).not.toContain('桌面端正在生成回复')
    expect(render('input')).toContain('桌面端正在等待输入')
  })

  it('发送即时反馈、拒发与执行中断分开呈现', () => {
    const view = { ...base, conversation: conversations[0], messages: [user, reply], asks: [], notice: null, askHistory: [], draft: '消息' }
    expect(renderToStaticMarkup(createElement(ConversationView, { ...view, sending: true }))).toContain('正在发送…')
    const blocked = renderToStaticMarkup(createElement(ConversationView, {
      ...view, agent: { ...agents[0], online: true, requiredDaemon: '0.18.0' },
      messages: [user, { ...reply, status: 'interrupted', text: '请将目标电脑上的 Daemon 升级到 0.18.0 或更高版本，本轮未发送' }],
    }))
    expect(blocked).toContain('查看电脑升级')
    expect(blocked).not.toContain('已停止生成')
    expect(blocked).toContain('本轮未发送')
  })

  it('双端协同投影终端问题、同轮补充和公开答复，切换到已落库的回复后忽略迟到预览', () => {
    const live = { inputs: [{key:'one',text:'终端提问'}, {key:'two',text:'同轮补充'}], turn:'turn', steer:true, preview:'公开答复' }
    const view = { ...base, agent:agents[0], messages:[user, reply], asks:[], askHistory:[], notice:null, conversation:conversations[0], draft:'继续', onQueue:noop,
      collaboration:{ enabled:true, available:true, revision:'rev', realtime:true, live, eventId:0, automatic:false } }
    const html = renderToStaticMarkup(createElement(ConversationView, { ...view, control:'desktop' }))
    expect(html).toContain('终端提问')
    expect(html).toContain('同轮补充')
    expect(html).toContain('公开答复')
    expect(html).toContain('补充到当前任务')
    expect(html).toContain('发送方式')
    const done = renderToStaticMarkup(createElement(ConversationView, { ...view,
      collaboration:{...view.collaboration, live:{...live,replyId:reply.id}} }))
    expect(done).not.toContain('公开答复')
  })

  it('生成中只显示计时，不渲染分段正文和执行详情', () => {
    const html = renderToStaticMarkup(createElement(ConversationView, { ...base, conversation: { ...conversations[0], status: 'running' }, messages: [user, { ...reply, text: '第一段正文', status: 'running', steps: [{ kind:'execute', status:'in_progress', files:[] }] }], asks: [], notice: null, askHistory: [], draft: '' }))
    expect(html).not.toContain('第一段正文')
    expect(html).toContain('正在思考…')
    expect(html).toContain('00:00')
    expect(html).not.toContain('执行过程')
    expect(html).not.toContain('正在执行命令')
    expect(html).not.toContain('aria-label="复制这条回复"')
  })

  it('停止等待期间锁定重复提交和中断，终态后不再显示旧提示', () => {
    const view = { ...base, agent:agents[0], messages:[user,{ ...reply, text:'', status:'running' as const }],
      asks:[], notice:'employee_stop_offline', askHistory:[], draft:'下一条', onQueue:noop }
    const html = renderToStaticMarkup(createElement(ConversationView, { ...view, conversation:{...conversations[0],status:'running'} }))
    expect(html).toContain('已请求停止，电脑重连后将继续核对')
    expect(html.match(/<button[^>]*aria-label="中断生成"[^>]*>/)?.[0]).toContain('disabled')
    expect(html).not.toMatch(/<button(?![^>]*disabled)[^>]*aria-label="排队发送"/)
    const done = renderToStaticMarkup(createElement(ConversationView, { ...view, conversation:{...conversations[0],status:'idle'} }))
    expect(done).not.toContain('已请求停止')
  })

  it('静默命令只在当前任务运行时提醒，不遮挡停止或排队发送', () => {
    const view = { ...base, agent:agents[0], messages:[user,{ ...reply, text:'', status:'running' as const }],
      asks:[], notice:'employee_silent_command', askHistory:[], draft:'下一条', onQueue:noop }
    const html = renderToStaticMarkup(createElement(ConversationView, { ...view, conversation:{...conversations[0],status:'running'} }))
    expect(html.match(/命令仍在执行/g)).toHaveLength(1)
    expect(html).toContain('aria-label="中断生成"')
    expect(html).toContain('aria-label="排队发送"')
    expect(html).not.toContain('employee_silent_command')
    const done = renderToStaticMarkup(createElement(ConversationView, { ...view, conversation:{...conversations[0],status:'idle'} }))
    expect(done).not.toContain('命令仍在执行')
  })

  it('助手还没有输出时显示思考状态；运行中输入框可以继续打字，发送位置是停止按钮', () => {
    const html = renderToStaticMarkup(createElement(ConversationView, { ...base, conversation: { ...conversations[0], status: 'running' }, messages: [user, { ...reply, text: '', status: 'running' }], asks: [], notice: null, askHistory: [], draft: '' }))
    expect(html).toContain('role="status"')
    expect(html).toContain('正在思考…')
    expect(html).toContain('aria-label="中断生成"')
    expect(html).not.toContain('aria-label="发送"')
    expect(html).not.toContain('id="employee-message" disabled=""')
  })

  it('被停止的回复保留已生成的内容并标注已停止；只有停止说明时不重复显示正文', () => {
    const withText = renderToStaticMarkup(createElement(ConversationView, { ...base, conversation: conversations[0], messages: [user, { ...reply, text: '写了一半的内容', status: 'interrupted' }], asks: [], notice: null, askHistory: [], draft: '' }))
    expect(withText).toContain('写了一半的内容')
    expect(withText).toContain('已停止生成，以上是停止前已经生成的内容')
    const noticeOnly = renderToStaticMarkup(createElement(ConversationView, { ...base, conversation: conversations[0], messages: [user, { ...reply, text: '本轮已停止', status: 'interrupted' }], asks: [], notice: null, askHistory: [], draft: '' }))
    expect(noticeOnly.match(/本轮已停止/g)).toHaveLength(1)
    expect(noticeOnly.slice(noticeOnly.indexOf('data-message-id="a1"'))).not.toContain('data-slot="bubble-content"')
  })

  it('本人的快捷内容紧随添加文件菜单，共享助手仍隐藏这两个入口', () => {
    const render = (compact: boolean, shared: boolean) => renderToStaticMarkup(createElement(EmployeeCatalogContext.Provider, {
      value: { state: { key: 'writer', started: 0, compact }, refresh: noop },
    }, createElement(ConversationView, {
      ...base, agent: { ...agents[0], shared }, conversation: conversations[0], messages: [user, reply],
      asks: [], notice: null, askHistory: [], draft: '', onAttach: noop, quickInputsFor: 'member',
    })))
    expect(render(false, false)).toContain('aria-label="添加文件"')
    expect(render(false, false)).not.toContain('压缩上下文')
    expect(render(true, false)).toMatch(/aria-label="添加文件和压缩上下文".*aria-label="快捷内容"/s)
    expect(render(true, true)).not.toMatch(/添加文件|选择附件|压缩上下文|快捷内容/)
  })

  it('新会话显示助手介绍和起始建议入口', () => {
    const html = renderToStaticMarkup(createElement(ConversationView, { ...base, conversation: conversations[0], messages: [], asks: [], notice: null, askHistory: [], draft: '' }))
    expect(html).toContain('我是 写作助手')
    expect(html).toContain('aria-label="可以这样开始"')
    expect(html).toContain('介绍一下你能帮我做什么')
  })

  it('无会话也能向在线助手发送首条；离线时保留记录但禁用输入', () => {
    const online = renderToStaticMarkup(createElement(ConversationView, { ...base, conversation: null, messages: [], asks: [], notice: null, askHistory: [], draft: '直接开始' }))
    expect(online).toContain('新对话')
    expect(online).toContain('我是 写作助手')
    expect(online).toContain('直接开始')
    expect(online).toContain('介绍一下你能帮我做什么')
    expect(online).not.toMatch(/<textarea[^>]*id="employee-message"[^>]*disabled=""/)

    // 电脑没连上：记录照常显示，输入框暂不可用，恢复后接着聊。
    const offline = renderToStaticMarkup(createElement(ConversationView, { ...base, conversation: null, agent: { ...agents[0], online: false }, messages: [], asks: [], notice: null, askHistory: [], draft: '' }))
    expect(offline).not.toContain('>离线</span>')
    expect(offline).toContain('placeholder="助手所在电脑未连接，恢复后可继续对话"')
    expect(offline.match(/data-slot="avatar-badge"/g)).toHaveLength(1)
    expect(online.match(/data-slot="avatar-badge"/g)).toHaveLength(1)
    expect(offline).toContain('恢复连接后即可对话')
    expect(offline).toMatch(/<textarea[^>]*id="employee-message"[^>]*disabled=""/)
  })

  it('助手停用后会话只能查看：没有输入框，改为说明与去向；共享的助手说明是所有者停用的', () => {
    const own = renderToStaticMarkup(createElement(ConversationView, { ...base, conversation: conversations[0], agent: { ...agents[0], enabled: false }, messages, asks: [], notice: null, askHistory: [], draft: '还没发出的草稿' }))
    expect(own).not.toContain('>已停用</span>')
    expect(own).toContain('这个会话只能查看')
    expect(own).toContain('助手已停用，重新启用后可以继续对话')
    expect(own).toContain('href="/assistants"')
    expect(own).not.toContain('id="employee-message"')
    expect(own).not.toContain('还没发出的草稿')
    // 「新建会话」也不可用。
    const createDisabled = renderToStaticMarkup(createElement(ConversationView, { ...base, conversation: conversations[0], agent: { ...agents[0], enabled: false }, messages, asks: [], notice: null, askHistory: [], draft: '', onCreate: noop }))
    expect(createDisabled).toMatch(/<button[^>]*aria-label="新建会话"[^>]*disabled=""/)

    const shared = renderToStaticMarkup(createElement(ConversationView, { ...base, conversation: conversations[0], agent: { ...agents[0], shared: true, enabled: false }, messages, asks: [], notice: null, askHistory: [], draft: '' }))
    expect(shared).toContain('助手已被所有者停用，这个会话只能查看')
    expect(shared).toContain('>共享</span>')
    expect(shared).not.toContain('href="/assistants"')
  })

  it('自己的离线助手直达关联电脑，共享助手只提示联系所有者', () => {
    const chat = (agent: typeof agents[number] & { online?: boolean; hostId?: string; shared?: boolean }) =>
      renderToStaticMarkup(createElement(ConversationView, {
        ...base, conversation: conversations[0], agent, messages, asks: [], notice: null, askHistory: [], draft: '保留草稿',
      }))
    const offline = chat({ ...agents[0], online: false, hostId: 'my-computer' })
    expect(offline).toContain('href="/assistants#computers/my-computer"')
    expect(offline).toContain('查看电脑连接')
    expect(offline).toContain('保留草稿')
    const shared = chat({ ...agents[0], online: false, shared: true, hostId: 'other-computer' })
    expect(shared).toContain('联系助手所有者')
    expect(shared).not.toContain('other-computer')
    expect(chat({ ...agents[0], online: false })).toContain('href="/assistants#computers"')
    expect(chat({ ...agents[0], online: true, hostId: 'my-computer' })).not.toContain('查看电脑连接')
  })

  it('空闲共享助手的顶栏只留共享徽章，连接状态由头像表示', () => {
    const html = renderToStaticMarkup(createElement(ConversationView, { ...base, conversation: conversations[0], agent: { ...agents[0], shared: true, enabled: true, online: true }, messages, asks: [], notice: null, askHistory: [], draft: '' }))
    const header = html.slice(html.indexOf('<header'), html.indexOf('</header>'))
    expect(header).not.toContain('>在线</span>')
    expect(header).toContain('aria-label="可用"')
    expect(header).toContain('>共享</span>')
    expect(header.match(/data-slot="badge"/g)).toHaveLength(1)
    expect(header).not.toContain('整理材料')
    expect(header).not.toContain('@max-[560px]:flex-col')
  })

  it('会话记录不展示已归档入口，归档视图只显示已归档会话并提供返回入口', () => {
    const history = (archived: boolean) => renderToStaticMarkup(createElement(EmployeeHistory, {
      agent: agents[0], selectedConversationId: 'c1', positions: {}, onSelectConversation: noop,
      conversations: [conversations[0], { ...conversations[0], id: 'old', title: '旧记录', archived: true }],
      archived, onBack: noop,
    }))
    expect(history(false)).not.toContain('已归档')
    expect(history(false)).not.toContain('旧记录')
    expect(history(true)).toContain('旧记录')
    expect(history(true)).toContain('返回列表')
    expect(history(true)).not.toContain('本周总结')
  })

  it('会话操作由聊天区触发，顶栏移除按钮，空会话和管理中不拦截右键', () => {
    const withMenu = renderToStaticMarkup(createElement(ConversationView, { ...base, conversation: conversations[0], messages, asks: [], notice: null, askHistory: [], draft: '', onRename: noop, onDelete: noop }))
    expect(withMenu).not.toContain('aria-label="会话操作"')
    expect(withMenu).toContain('aria-keyshortcuts="Shift+F10"')
    const withoutConversation = renderToStaticMarkup(createElement(ConversationView, { ...base, conversation: null, messages: [], asks: [], notice: null, askHistory: [], draft: '', onRename: noop, onDelete: noop }))
    expect(withoutConversation).not.toContain('aria-keyshortcuts="Shift+F10"')
    const busy = renderToStaticMarkup(createElement(ConversationView, { ...base, conversation: conversations[0], messages, asks: [], notice: null, askHistory: [], draft: '', onRename: noop, onDelete: noop, managing: true }))
    expect(busy).not.toContain('aria-keyshortcuts="Shift+F10"')
  })

  it('复制走带回退的 copyText：同事用局域网 IP 打开时 navigator.clipboard 不存在，照样能复制', () => {
    expect(viewSource).toContain('copyText(text)')
    // 只看代码，不看注释：注释里为了解释原因会提到那个接口。
    expect(viewSource.replace(/\/\/.*$/gm, '')).not.toContain('navigator.clipboard')
    expect(viewSource).not.toContain('当前浏览器不支持一键复制')
    // 整段对话也经同一个入口复制，页面不另写一套。
    expect(pageSource).toContain('stream.copyConversation()')
  })

  it('最后一条回复失败或被停止时给「重试」：把这一轮的问题原样再发一次；正常回复与更早的失败不给', () => {
    const failed = { ...reply, id: 'a-failed', text: '助手未返回完整回复，请重新发送消息', status: 'failed' as const }
    const stopped = { ...reply, id: 'a-stopped', text: '本轮已停止', status: 'interrupted' as const }
    const render = (list: DigitalEmployeeMessage[], extra: Record<string, unknown> = {}) => renderToStaticMarkup(createElement(ConversationView, {
      ...base, conversation: { ...conversations[0], status: 'interrupted' }, messages: list, asks: [], notice: null, askHistory: [], draft: '', onRetryReply: noop, ...extra,
    }))
    const withFailed = render([user, failed])
    expect(withFailed).toMatch(/<button[^>]*aria-label="重试这一轮"[^>]*>/)
    expect(withFailed).toContain('失败')
    const withStopped = render([user, stopped])
    expect(withStopped.match(/aria-label="重试这一轮"/g)).toHaveLength(1)
    // 没传重试、或最后一条回复正常时，不出现重试；更早的失败留在记录里，不再提供重试。
    expect(render([user, failed], { onRetryReply: undefined })).not.toContain('重试这一轮')
    expect(render([user, reply])).not.toContain('重试这一轮')
    expect(render([user, failed, user, reply])).not.toContain('重试这一轮')
    // 连着两轮都失败：只有最后那一轮给重试，更早的失败不会被当成这一轮的问题重发。
    expect(render([user, failed, { ...user, id: 'u2', text: '第二个问题' }, { ...failed, id: 'a-failed-2' }]).match(/aria-label="重试这一轮"/g)).toHaveLength(1)
    // 发送中禁用，避免连点开出两轮。
    expect(render([user, failed], { sending: true })).toMatch(/<button[^>]*aria-label="重试这一轮"[^>]*disabled=""/)
    expect(render([user, failed], { agent: { ...agents[0], online: false } })).toMatch(/<button[^>]*aria-label="重试这一轮"[^>]*disabled=""/)
    expect(render([user, failed], { conversation: { ...conversations[0], status: 'running' } })).toMatch(/<button[^>]*aria-label="重试这一轮"[^>]*disabled=""/)
    // 重试走正常的发送路径：新的一轮、新的请求 ID，服务端的停用、离线与限额检查照旧生效。
    expect(pageSource).toContain('onRetryReply={(text: string) => { void stream.sendMessage(text) }}')
    expect(viewSource).toContain('retryablePrompt(messages)')
  })

  it('灵动岛模型入口在输入区，标题栏只保留导航与会话操作', async () => {
    vi.resetModules()
    vi.doMock('@/lib/island', () => ({ island: {} }))
    try {
      const { ConversationView: DesktopChat } = await vi.importActual<typeof import('./DigitalEmployeeView')>('./DigitalEmployeeView')
      const html = renderToStaticMarkup(createElement(DesktopChat, {
        ...base, agent: { ...agents[0], defaultModel: 'minimax::MiniMax-M4' }, conversation: conversations[0], messages: [user, reply], asks: [], notice: null, askHistory: [],
        draft: '', onCreate: noop, onModel: async () => {}, onHistory: noop, onBack: noop,
      }))
      const header = html.slice(html.indexOf('<header'), html.indexOf('</header>'))
      expect(header.match(/aria-label="返回助手列表"/g)).toHaveLength(1)
      expect(header).toMatch(/<h2[\s\S]*aria-label="返回助手列表"[\s\S]*aria-label="会话操作"/)
      expect(header).not.toContain('切换模型')
      expect(html.slice(html.indexOf('<form'), html.indexOf('</form>'))).toContain('切换模型，当前 MiniMax-M4')
      expect(html).not.toMatch(/本次会话目录|新建会话|展开会话侧栏|收起会话侧栏/)
    } finally { vi.doUnmock('@/lib/island') }
  })

  it('「会话操作」菜单第一项是复制对话；只传复制时也出现菜单', () => {
    const onlyCopy = renderToStaticMarkup(createElement(ConversationView, { ...base, conversation: conversations[0], messages, asks: [], notice: null, askHistory: [], draft: '', onCopyConversation: noop }))
    expect(onlyCopy).toContain('aria-keyshortcuts="Shift+F10"')
    const menu = viewSource.slice(viewSource.indexOf('const menuItems ='), viewSource.indexOf('const backButton ='))
    expect(menu).toContain('<Copy />复制对话')
    expect(menu.indexOf('复制对话')).toBeLessThan(menu.indexOf('重命名'))
    expect(menu.indexOf('重命名')).toBeLessThan(menu.indexOf('删除会话'))
    expect(menu).toContain('variant="destructive"')
  })

  it('排队消息显示在输入区上方并说明何时发出；移除与编辑入口齐全', () => {
    const running = renderToStaticMarkup(createElement(ConversationView, { ...base, conversation: { ...conversations[0], status: 'running' }, messages: [user, { ...reply, text: '', status: 'running' }], asks: [], notice: null, askHistory: [], draft: '下一条', queue: [{ clientMessageId: 'queue-id', text: '排队的这一条' }], onQueue: noop, onEditQueued: noop, onRemoveQueued: noop }))
    expect(running).toContain('aria-label="排队发送的消息"')
    expect(running).toContain('本轮结束后自动发送')
    expect(running).toContain('排队的这一条')
    expect(running).toContain('编辑')
    expect(running).toContain('aria-label="移除排队消息"')
    expect(running).toContain('Enter 排到本轮结束后发送，Shift + Enter 换行')
    // 生成中仍然可以继续打字，发送位置是停止按钮。
    expect(running).not.toMatch(/<textarea[^>]*id="employee-message"[^>]*disabled=""/)

    // 本轮被停止：如实说明这一条不会自动发出。
    const stopped = renderToStaticMarkup(createElement(ConversationView, { ...base, conversation: { ...conversations[0], status: 'interrupted' }, messages: [user, { ...reply, text: '', status: 'interrupted' }], asks: [], notice: null, askHistory: [], draft: '', queue: [{ clientMessageId: 'queue-id', text: '排队的这一条' }], onRemoveQueued: noop }))
    expect(stopped).toContain('继续发送')
    // 本轮正常结束：马上发出。
    const done = renderToStaticMarkup(createElement(ConversationView, { ...base, conversation: conversations[0], messages: [user, reply], asks: [], notice: null, askHistory: [], draft: '', queue: [{ clientMessageId: 'queue-id', text: '排队的这一条' }], onRemoveQueued: noop }))
    expect(done).toContain('等待发送')
  })

  it('富文本保留排版，移除脚本和事件，远程图片不自动加载', () => {
    const text = '<p><strong onclick="bad()">重要</strong><br><em>提示</em></p>' +
      '<script>bad()</script><img src="https://example.org/p.png" onerror="bad()">'
    const html = renderToStaticMarkup(createElement(AIContent, { text }))
    expect(html).toContain('<strong>重要</strong>')
    expect(html).toContain('<em>提示</em>')
    expect(html).not.toMatch(/bad\(\)|<img|<script/)
  })

  it.each([
    [0, '不到 1 秒'], [999, '不到 1 秒'], [29_000, '29 秒'], [59_999, '59 秒'],
    [60_000, '1 分'], [89_000, '1 分'], [3_599_999, '59 分'],
    [3_600_000, '1 小时'], [3_659_999, '1 小时'], [7_529_000, '2 小时 5 分'],
  ] as const)('回复用时 %i 毫秒显示为 %s', (elapsedMs, label) => {
    const html = renderToStaticMarkup(createElement(ConversationView, {
      ...base, conversation: conversations[0], messages: [user, { ...reply, elapsedMs }],
      asks: [], notice: null, askHistory: [], draft: '',
    }))
    expect(html).toContain('用时 ' + label + '</span>')
  })

  it('新会话、未上报和不支持用量的助手都能打开上下文详情，未知用量不显示为零', () => {
    const view = (description: string, messages: DigitalEmployeeMessage[], usage?: DigitalEmployeeConversation['usage']) =>
      renderToStaticMarkup(createElement(ConversationView, {
        ...base, agent: { ...agents[0], description }, conversation: { ...conversations[0], usage },
        messages, asks: [], notice: null, askHistory: [], draft: '',
      }))
    for (const preset of ['codex', 'zcode', 'deepseek']) {
      const html = view(preset, [])
      expect(html.match(/<button[^>]*aria-label="上下文窗口，首次对话后[^>]*>/)?.[0]).toContain('aria-haspopup="dialog"')
      expect(view(preset, messages)).toContain('上下文窗口，暂未收到上下文用量')
      expect(view(preset, messages)).not.toContain('上下文已用 0%')
      expect(view(preset, messages, { used: 0, size: 1000 })).toContain('上下文已用 0%')
    }
    expect(view('OpenBot', messages)).toContain('当前助手不支持上报上下文用量')
  })

  it('回复显示服务端耗时与上下文窗口的真实用量', () => {
    const html = renderToStaticMarkup(createElement(ConversationView, {
      ...base, conversation: { ...conversations[0], usage: { used: 250, size: 1000 } },
      messages: [user, { ...reply, elapsedMs: 83000, text: '- 一级\n  - 二级\n\n[下载](结果.md)' }],
      asks: [], notice: null, askHistory: [], draft: '',
    }))
    expect(html).toContain('用时 1 分</span>')
    expect(html).toContain('上下文已用 25%')
    expect(html.match(/<ul/g)).toHaveLength(2)
    expect(html).toContain('预览 结果.md')
    expect(html).toContain('conversationId=c1')
  })

  it('旧记录没有计时数据时不显示耗时', () => {
    const html = renderToStaticMarkup(createElement(ConversationView, {
      ...base, conversation: conversations[0], messages: [user, reply], asks: [], notice: null, askHistory: [], draft: '',
      continuations: { a1: '已为助手接续此前 6 轮对话的上下文' },
    }))
    expect(html).not.toContain('已为助手接续')
    expect(html).not.toContain('用时 ')
  })

  it('紧凑顶栏与窄屏操作齐全，消息区占满余量且不再整列居中', () => {
    const html = renderToStaticMarkup(createElement(ConversationView, {
      ...base, conversation: conversations[0], messages: [user, reply], asks: [], notice: null, askHistory: [], draft: '',
      positions: { c1: 'a1' }, onCreate: noop, onBack: noop, onRename: noop, onDelete: noop,
    }))
    expect(html).toContain('class="flex min-h-0 min-w-0 flex-1 flex-col bg-background"')
    expect(html).toContain('h-14')
    expect(html).toContain('aria-label="返回助手列表"')
    expect(html).toContain('lg:hidden')
    expect(html).toContain('aria-keyshortcuts="Shift+F10"')
    expect(html).toContain('aria-label="新建会话"')
    expect(html).not.toContain('aria-label="对话上下文说明"')
    expect(html).toContain('@container')
    expect(html).toContain('>新建</span>')
    expect(html).toContain('>新建会话</span>')
    expect(html).toContain('@min-[400px]:inline')
    expect(html).toContain('@min-[560px]:inline')
    expect(html).not.toContain('@max-[560px]:flex-col')
    expect(html.match(/data-size="icon-lg"/g)?.length).toBeGreaterThanOrEqual(1)
    expect(html).not.toContain('max-w-3xl')
    // 顶栏里不再重复一份历史会话弹层：会话列表在名册里按助手展开。
    expect(html).not.toContain('aria-label="历史会话"')
  })

  it('页面只负责布局：名册、消息流与草稿分别由各自的 hook 维护，当前会话写进地址栏', () => {
    expect(pageSource).toContain('useEmployeeWorkspace(username)')
    expect(pageSource).toContain('useEmployeeDrafts(username)')
    expect(pageSource).toContain('useEmployeeStream({ workspace, drafts, draftsRef, updateDrafts })')
    expect(pageSource).toContain('onRename=')
    expect(pageSource).toContain('onDelete=')
    expect(pageSource).toContain('<RenameConversationDialog')
    expect(pageSource).toContain('<DeleteConversationDialog')
    expect(pageSource).not.toContain('setInterval')
    expect(pageSource).not.toContain('drainDigitalEmployeeEvents')
  })

  it('地址栏里的会话在挂载时读一次，首次加载完成前不改地址栏：刷新后回到原来那段会话', () => {
    // 读参数只能出现在 useState 的初始值里：放进列表请求返回后的回调就晚了，那时同步地址栏的副作用已经把 ?c= 抹掉，
    // 刷新会落到最近的一段会话而不是当前这段。
    expect(workspaceSource.match(/employeeConversationFromSearch\(window\.location\.search, remembered\)/g)).toHaveLength(1)
    expect(workspaceSource).toContain('sessionStorage.getItem(selectionKey)')
    const syncAt = workspaceSource.indexOf('// 当前会话写进地址栏')
    const anchorAt = workspaceSource.indexOf('// 已在本次时再次点侧栏入口')
    expect(syncAt).toBeGreaterThan(0)
    expect(anchorAt).toBeGreaterThan(syncAt)
    expect(workspaceSource.slice(syncAt, anchorAt)).toContain('if (!selectionReady) return')
    expect(workspaceSource).toContain('setSelectionReady(true)')
    // 地址栏点名的会话在首次进入时直接打开（窄屏才看得出差别）；只认首次进入，手动刷新不把人带回对话。
    expect(workspaceSource).toContain('fromAddressBar = !hadSelection && preferred.id === initialConversationId')
    expect(workspaceSource).toContain('if (fromAddressBar) setMobileChatOpen(true)')
  })

  it('仅窄屏存在状态时将身份与操作分行，保留状态、标题和全部入口', () => {
    const cases = [
      { label: '运行中', conversation: { ...conversations[0], status: 'running' as const }, agent: agents[0] },
      { label: '等待回答', conversation: { ...conversations[0], status: 'waiting_input' as const }, agent: agents[0] },
      { label: '已中断', conversation: { ...conversations[0], status: 'interrupted' as const }, agent: agents[0] },
    ]
    for (const item of cases) {
      const html = renderToStaticMarkup(createElement(ConversationView, {
        ...base, conversation: item.conversation, agent: item.agent, messages: [], asks: [], notice: null, askHistory: [], draft: '',
        positions: { c1: '' }, onCreate: noop, onBack: noop, onRename: noop, onDelete: noop,
      }))
      const header = html.slice(html.indexOf('<header'), html.indexOf('</header>'))
      expect(header).toContain(`>${item.label}</span>`)
      expect(header).toContain('@max-[560px]:h-auto')
      expect(header).toContain('@max-[560px]:flex-col')
      expect(header).toContain('@max-[560px]:flex-none')
      expect(header).toContain('@max-[560px]:self-end')
      for (const label of ['返回助手列表', '新建会话']) expect(header).toContain(`aria-label="${label}"`)
    }
  })

  it('不可用的助手不显示重复徽章，已有草稿也能看到离线原因', () => {
    for (const agent of [{ ...agents[0], online: false }, { ...agents[0], enabled: false }]) {
      const html = renderToStaticMarkup(createElement(ConversationView, {
        ...base, agent, conversation: { ...conversations[0], status: 'waiting_input' },
        messages, asks: [], notice: null, askHistory: [], draft: '保留离线草稿',
      }))
      const header = html.slice(html.indexOf('<header'), html.indexOf('</header>'))
      expect(header).not.toContain('data-slot="badge"')
      expect(header).toContain('data-slot="avatar-badge"')
      if ('online' in agent) {
        expect(html).toContain('>保留离线草稿</textarea>')
        expect(html).toMatch(/id="employee-message-hint"(?![^>]*sr-only)[^>]*>助手所在电脑未连接，恢复后可继续对话</)
      } else expect(html).toContain('这个会话只能查看')
    }
  })

  it('没有选中助手时会话头不挂状态徽章：空名册不是「已停用」，输入框只是暂不可用', () => {
    const html = renderToStaticMarkup(createElement(ConversationView, {
      ...base, conversation: null, agent: null, messages: [], asks: [], notice: null, askHistory: [], draft: '', onCreate: noop,
    }))
    const header = html.slice(html.indexOf('<header'), html.indexOf('</header>'))
    expect(header).toContain('数字员工')
    expect(header).not.toContain('data-slot="badge"')
    expect(html).toContain('选择一位助手开始对话')
    expect(html).toContain('placeholder="先选择一位助手"')
    expect(html).not.toContain('这个会话只能查看')
  })

  it('六项追问与长代码表格只占消息滚动区，短视口下输入和发送仍由独立 flex 区域承载', async () => {
    const pending = Array.from({ length: 6 }, (_, index) => ({ id: `ask-${index}`, questions: [{ id: `q-${index}`, label: `追问 ${index + 1}`, type: 'text' as const }] }))
    const richReply = { ...reply, text: '```ts\nconst veryLong = "代码"\n```\n\n| 名称 | 内容 |\n| --- | --- |\n| 长表格 | 不溢出 |' }
    const html = await renderWithContent(createElement(ConversationView, { ...base, conversation: conversations[0], messages: [user, richReply], asks: pending, notice: null, askHistory: [], draft: '继续输入' }))
    expect(html.match(/data-message-id="ask-/g)).toHaveLength(6)
    expect(html.match(/提交回答/g)).toHaveLength(6)
    expect(html).toContain('overflow-y-auto')
    expect(html).toContain('overflow-x-auto')
    expect(html).toContain('<pre')
    // 核对 Markdown 渲染出的表格，页面没有自行实现表格控件。
    expect(html).toContain('<table')
    const composerIndex = html.indexOf('<form class="flex shrink-0')
    expect(composerIndex).toBeGreaterThan(html.indexOf('data-message-id="ask-5"'))
    expect(html).toContain('min-h-0 min-w-0 flex-1 flex-col')
    expect(html).toContain('id="employee-message"')
    expect(html).toContain('aria-label="发送"')
  })

  it('定位期间相关 item 强制 content-visibility:visible，读过的锚点不保留分隔或定位覆盖', () => {
    const positioned = renderToStaticMarkup(createElement(ConversationView, {
      ...base, conversation: conversations[0], messages: [user, { ...reply, createdAt: 1000 }], asks: [], notice: null, askHistory: [], draft: '',
      positions: { c1: '' }, unreadMessageId: 'a1', onRead: noop,
    }))
    expect(positioned.match(/<time /g)).toHaveLength(2)
    expect(positioned).toMatch(/\d+月\d+日 \d{2}:\d{2}/)
    expect(positioned).toContain('aria-label="复制这条消息"')
    expect(positioned).toContain('aria-label="复制这条回复"')
    expect(positioned).toContain('data-message-id="unread-a1"')
    expect(positioned).toContain('新消息')
    expect(positioned).toContain('[content-visibility:visible]')
    expect(positioned).not.toContain('[content-visibility:auto]')

    const alreadyRead = renderToStaticMarkup(createElement(ConversationView, {
      ...base, conversation: conversations[0], messages: [user, reply], asks: [], notice: null, askHistory: [], draft: '',
      positions: { c1: 'a1' }, unreadMessageId: 'a1', onRead: noop,
    }))
    expect(alreadyRead).not.toMatch(/data-message-id="unread-/)
    expect(alreadyRead).not.toContain('>新消息<')
    expect(alreadyRead).toContain('[content-visibility:auto]')
    expect(alreadyRead).not.toContain('[content-visibility:visible]')

    for (const unreadMessageId of ['u1', 'a1']) {
      const invalid = renderToStaticMarkup(createElement(ConversationView, {
        ...base, conversation: conversations[0], messages: [user, { ...reply, status: 'running' }], asks: [], notice: null, askHistory: [], draft: '', unreadMessageId,
      }))
      expect(invalid).not.toMatch(/data-message-id="unread-/)
      expect(invalid).not.toContain('>新消息<')
    }
  })

  it('发送请求期间输入框保持可用，主动打开提供可降级聚焦的标题', () => {
    const html = renderToStaticMarkup(createElement(ConversationView, { ...base, conversation: conversations[0], messages: [], asks: [], notice: null, askHistory: [], draft: '正在发送', sending: true, focusOnOpen: true }))
    expect(html).not.toMatch(/<textarea[^>]*id="employee-message"[^>]*disabled=""/)
    expect(html).toContain('正在发送')
    expect(html).toContain('aria-label="发送"')
    expect(html).toContain('<h2 tabindex="-1"')
  })

  it('实时更新失败保留消息树，并在原消息流提供重试入口', () => {
    const html = renderToStaticMarkup(createElement(ConversationView, {
      ...base, conversation: { ...conversations[0], status: 'running' }, messages: [user, reply], asks: [], notice: null, askHistory: [], draft: '',
      pollingError: '连接暂时中断',
    }))
    expect(html).toContain('data-message-id="polling-error-c1"')
    expect(html).toContain('data-message-id="u1"')
    expect(html).toContain('data-message-id="a1"')
    expect(html).toContain('帮我写个脚本')
    expect(html).toContain('好的，')
    expect(html).toContain('实时更新中断')
    expect(html).toContain('连接暂时中断')
    expect(html).toContain('重试')
  })

  it('中断回复已有正文时展示运行错误原因，不再重复通用停止说明', () => {
    const html = renderToStaticMarkup(createElement(ConversationView, {
      ...base, conversation: { ...conversations[0], status: 'interrupted' }, messages: [user, { ...reply, text: '写了一半的内容', status: 'interrupted' }], asks: [], notice: null, askHistory: [], draft: '',
      runtimeError: '目标电脑连接中断，请确认 Daemon 在线后重试',
    }))
    expect(html).toContain('写了一半的内容')
    expect(html.match(/目标电脑连接中断/g)).toHaveLength(1)
    expect(html).not.toContain('已停止生成，以上是停止前已经生成的内容')
  })
})

describe('对话交互判定', () => {
  it('助手还在回复时普通 Enter 改为排队；Shift+Enter 与输入法组字不排队', () => {
    const pressed = { key: 'Enter', shiftKey: false, isComposing: false, keyCode: 13 }
    expect(shouldQueueComposerKey({ ...pressed, canQueue: true })).toBe(true)
    expect(shouldQueueComposerKey({ ...pressed, canQueue: false })).toBe(false)
    expect(shouldQueueComposerKey({ ...pressed, shiftKey: true, canQueue: true })).toBe(false)
    expect(shouldQueueComposerKey({ ...pressed, isComposing: true, canQueue: true })).toBe(false)
    expect(shouldQueueComposerKey({ ...pressed, keyCode: 229, canQueue: true })).toBe(false)
    expect(shouldQueueComposerKey({ ...pressed, key: 'a', canQueue: true })).toBe(false)
  })

  const enter = { key: 'Enter', shiftKey: false, isComposing: false, keyCode: 13, canSend: true }

  it('只有可发送且非 IME 的普通 Enter 提交，运行中等不可发送状态保留换行', () => {
    expect(shouldSubmitComposerKey(enter)).toBe(true)
    expect(shouldSubmitComposerKey({ ...enter, canSend: false })).toBe(false)
    expect(shouldSubmitComposerKey({ ...enter, shiftKey: true })).toBe(false)
    expect(shouldSubmitComposerKey({ ...enter, isComposing: true })).toBe(false)
    expect(shouldSubmitComposerKey({ ...enter, keyCode: 229 })).toBe(false)
    expect(shouldSubmitComposerKey({ ...enter, key: 'a', keyCode: 65 })).toBe(false)
  })

  it('focusOnOpen 等加载结束才决定唯一焦点目标，加载中移焦或禁用输入时不抢输入焦点', () => {
    expect(resolveOpenFocusTarget(undefined, false)).toBeNull()
    expect(resolveOpenFocusTarget(false, false)).toBeNull()
    expect(resolveOpenFocusTarget(true, true, true)).toBeNull()
    expect(resolveOpenFocusTarget(true, false, false)).toBe('composer')
    expect(resolveOpenFocusTarget(true, true, false)).toBe('heading')
    expect(resolveOpenFocusTarget(true, false, false, true)).toBeNull()
    expect(resolveOpenFocusTarget(true, true, false, true)).toBeNull()
  })
})

describe('首次滚动挂载门控', () => {
  function measurableElement(initial: { clientRects: number; width: number; height: number }) {
    const state = { ...initial }
    return {
      state,
      element: {
        getClientRects: () => ({ length: state.clientRects }),
        getBoundingClientRect: () => ({ width: state.width, height: state.height }),
      } as unknown as Parameters<typeof observeInitialScrollArea>[0],
    }
  }

  it('隐藏与零尺寸变化不释放首次挂载，可测量后仅释放一次并停止观察', () => {
    const { state, element } = measurableElement({ clientRects: 0, width: 0, height: 0 })
    const onMeasurable = vi.fn()
    const disconnect = vi.fn()
    let notify: (() => void) | undefined
    const observe = vi.fn((callback: () => void) => {
      notify = callback
      return { disconnect }
    })
    const stop = observeInitialScrollArea(element, onMeasurable, observe)

    expect(onMeasurable).not.toHaveBeenCalled()
    expect(observe).toHaveBeenCalledTimes(1)
    notify?.()
    expect(onMeasurable).not.toHaveBeenCalled()

    Object.assign(state, { clientRects: 1, width: 390, height: 500 })
    notify?.()
    expect(onMeasurable).toHaveBeenCalledTimes(1)
    expect(disconnect).toHaveBeenCalledTimes(1)

    Object.assign(state, { clientRects: 0, width: 0, height: 0 })
    notify?.()
    expect(onMeasurable).toHaveBeenCalledTimes(1)
    stop()
    expect(disconnect).toHaveBeenCalledTimes(1)
  })

  it('首次已可测量时不注册观察器，隐藏期间清理后不再释放', () => {
    const visible = measurableElement({ clientRects: 1, width: 1024, height: 600 })
    const onVisible = vi.fn()
    const observeVisible = vi.fn()
    observeInitialScrollArea(visible.element, onVisible, observeVisible)
    expect(onVisible).toHaveBeenCalledTimes(1)
    expect(observeVisible).not.toHaveBeenCalled()

    const hidden = measurableElement({ clientRects: 0, width: 0, height: 0 })
    const onHidden = vi.fn()
    const disconnect = vi.fn()
    let notify: (() => void) | undefined
    const stop = observeInitialScrollArea(hidden.element, onHidden, callback => {
      notify = callback
      return { disconnect }
    })
    stop()
    Object.assign(hidden.state, { clientRects: 1, width: 390, height: 500 })
    notify?.()
    expect(disconnect).toHaveBeenCalledTimes(1)
    expect(onHidden).not.toHaveBeenCalled()
  })
})

describe('动态已读与滚动目标', () => {
  const thread: DigitalEmployeeMessage[] = [
    { id: 'u1', conversationId: 'c1', role: 'user', text: '问题', status: 'complete', createdAt: 100 },
    { id: 'a1', conversationId: 'c1', role: 'assistant', text: '一', status: 'complete', createdAt: 101 },
    { id: 'a2', conversationId: 'c1', role: 'assistant', text: '二', status: 'complete', createdAt: 102 },
    { id: 'a3', conversationId: 'c1', role: 'assistant', text: '三', status: 'running', createdAt: 103 },
  ]
  const finished = thread.map(message => message.id === 'a3' ? { ...message, status: 'complete' as const } : message)

  it('定位未稳定、状态未恢复可见或原生文档仍隐藏时都禁止已读上报', () => {
    const ready = { positioned: true, pageVisible: true, documentVisible: true }
    expect(canReportVisibleMessages(ready)).toBe(true)
    expect(canReportVisibleMessages({ ...ready, positioned: false })).toBe(false)
    expect(canReportVisibleMessages({ ...ready, pageVisible: false })).toBe(false)
    expect(canReportVisibleMessages({ ...ready, documentVisible: false })).toBe(false)
  })

  it('连续多条只选最高可见终态，running 变终态后可继续推进且不依赖打开锚点', () => {
    expect(selectVisibleReadCandidate(thread, ['a1', 'a2', 'a3'])).toBe('a2')
    expect(selectVisibleReadCandidate(finished, ['a1', 'a2', 'a3'])).toBe('a3')
    expect(selectVisibleReadCandidate(finished, ['a3'], 'a1')).toBe('a3')
  })

  it('读位置和本地已上报位置都构成下限，避免多未读逐条上报或重复回调', () => {
    expect(selectVisibleReadCandidate(finished, ['a1', 'a2', 'a3'], 'a1', 'a2')).toBe('a3')
    expect(selectVisibleReadCandidate(finished, ['a1', 'a2'], 'a2')).toBeUndefined()
    expect(selectVisibleReadCandidate(finished, ['a1', 'a2', 'a3'], 'a3')).toBeUndefined()
    expect(selectVisibleReadCandidate(finished, ['a1', 'a2', 'a3'], 'deleted')).toBeUndefined()
  })

  it('最后一条在屏幕外时只确认实际可见位置，零尺寸与隐藏视口均不可读', () => {
    expect(selectVisibleReadCandidate(finished, ['a1', 'a2'], 'a1')).toBe('a2')
    const viewport = { top: 100, bottom: 500, width: 390, height: 400 }
    expect(hasVisibleMessageRect(viewport, { top: 450, bottom: 550 })).toBe(true)
    expect(hasVisibleMessageRect(viewport, { top: 500, bottom: 600 })).toBe(false)
    expect(hasVisibleMessageRect(viewport, { top: 0, bottom: 100 })).toBe(false)
    expect(hasVisibleMessageRect({ ...viewport, width: 0 }, { top: 200, bottom: 300 })).toBe(false)
    expect(hasVisibleMessageRect({ ...viewport, height: 0 }, { top: 200, bottom: 300 })).toBe(false)
  })

  it('定位只接受读位置之后的已结束助手锚点，已读或非法锚点不再跳转', () => {
    expect(selectVisibleReadCandidate(finished, ['a1'])).toBe('a1')
    expect(selectVisibleReadCandidate(finished, ['a1'], 'a1')).toBeUndefined()
    expect(selectVisibleReadCandidate(finished, ['a1'], 'a2')).toBeUndefined()
    expect(selectVisibleReadCandidate(finished, ['u1'])).toBeUndefined()
    expect(selectVisibleReadCandidate(thread, ['a3'])).toBeUndefined()
  })
})

describe('授权提示', () => {
  it('旧节点的状态通知不混入思考气泡', () => {
    const html = renderToStaticMarkup(createElement(ConversationView, {
      conversation: { ...conversations[0], status: 'running' }, agent: agents[0], notice: '助手请求执行需要授权的操作（如读写文件、运行命令），已按安全设置自动拒绝（共 2 次）',
      messages: [{ id: 'u1', conversationId: 'c1', role: 'user', text: '写个文件', status: 'complete', createdAt: 100 }, { id: 'a1', conversationId: 'c1', role: 'assistant', text: '', status: 'running', createdAt: 100 }],
      asks: [], askHistory: [], loading: false, error: null, pollingError: null, sendError: null, draft: '', sending: false, cancelling: false,
      answeringAskId: null, askError: null, onRetry: noop, onRetryPolling: noop, onDraftChange: noop,
      onSend: noop, onCancel: noop, onAnswerAsk: noop, onSuggestion: noop,
    }))
    expect(html).toContain('正在思考…')
    expect(html).not.toContain('已按安全设置自动拒绝（共 2 次）')
  })
})

it('分支按父子关系展开，隔离不相关会话和循环数据', () => {
  const root = conversations[0]
  const child = { ...root, id: 'b', parentId: root.id }
  const leaf = { ...root, id: 'c', parentId: child.id }
  expect(branchRows([...conversations, leaf, child], child).map(r => [r.item.id, r.depth])).toEqual([
    ['c1', 0], ['b', 1], ['c', 2],
  ])
  expect(branchRows([child, { ...root, parentId: 'b' }], child)).toHaveLength(2)
})

it('PDF 保留行内内容、嵌套编号、表格单元格和代码，忽略主动内容', () => {
  const items = printBlocks('## 进展\n\n1. 完成 **项目一** 的核对\n   - 已通过\n\n| 项目 | 数量 |\n|---|---|\n|A|10|\n\n~~~ts\nlet x = 1\n~~~\n\n<script>private</script>')
  expect(items).toMatchObject([
    { kind: 'heading', text: '进展' }, { kind: 'text', text: '1. 完成 项目一 的核对' },
    { kind: 'text', text: '• 已通过', depth: 2 }, { kind: 'table', rows: [['项目','数量'],['A','10']] },
    { kind: 'code', text: 'let x = 1' },
  ])
})

it('多来源先选服务商，单来源直达模型，刷新期间仍可选择已同步的选项', () => {
  const menu = (providers: string[]) => {
    const choices = providers.map(provider => ({ id: provider + '::same', provider, verifiedAt: 1 }))
    const state = { key: 'writer', started: 0, choices, ids: choices.map(c => c.id), refreshing: true }
    return renderToStaticMarkup(createElement(EmployeeCatalogContext.Provider, { value: { state, refresh: noop } },
      createElement(DropdownMenu.Root, { open: true }, createElement(DropdownMenu.Content, null,
        createElement(ModelItems, { agent: agents[0], model: 'beta::same', disabled: false, onChange: async () => {} })))))
  }
  const multi = menu(['alpha', 'beta'])
  expect(multi).toContain('模型服务商')
  expect(multi.match(/<div[^>]*aria-current="true"[^>]*>/)?.[0]).toContain('title="beta"')
  expect(multi).not.toContain('>same<')
  const single = menu(['beta'])
  expect(single).not.toContain('模型服务商')
  expect(single).toContain('>same<')
  expect(single.match(/<div[^>]*title="beta::same"[^>]*>/)?.[0]).not.toContain('aria-disabled="true"')
})

it('未保存的外部和桌面同步图片等点击再取，旧版本和其他会话都不自动取图', async () => {
  const { DeliveryContext, MessageDeliveries } = await import('./Deliveries')
  const file = { id: 'pic', path: '图.png', messageId: 'reply', size: null, createdAt: 1, cloud: false, syncing: false, failed: false }
  const card = (path: string, desktop: boolean, stale = false) => {
    const files = [...(stale ? [{ ...file, id: 'new', messageId: 'another', path }] : []), { ...file, path }]
    const value = { cid: 'c', agent: 'a', online: true, files, save: vi.fn(), retry: vi.fn(), locate: vi.fn(), show: vi.fn() }
    return render(createElement(DeliveryContext.Provider, { value }, createElement(MessageDeliveries,
      { agent: 'a', cid: 'c', mid: 'reply', text: '完成', mobile: true, desktop })))
  }
  expect(card('图.png', false)).toMatch(/<img[^>]*path=.*preview=1/)
  for (const html of [card('/其他/图.png', false), card('图.png', true)]) {
    expect(html).not.toContain('<img')
    expect(html).toContain('查看图片')
    expect(html).toContain('下载 图.png')
  }
  expect(card('图.png', false, true)).not.toMatch(/<img|查看图片|下载 图.png|预览 图.png/)
  expect(card('说明.pdf', true)).toBe('')
})

it('离线聊天仅对已保存的文件提供云端下载，未同步文件不能误用本机链接', async () => {
  const {DeliveryContext,MessageDeliveries} = await import('./Deliveries')
  const file = {id:'file1',path:'周报.docx',messageId:'reply',size:2048,createdAt:1,cloud:true,syncing:false,failed:false}
  const value = {cid:'c',agent:'test',online:false,files:[file,{...file,id:'file2',path:'报告.pdf',cloud:false},
    {...file,id:'file3',messageId:'other',path:'另一轮.docx'}],save:vi.fn(),retry:vi.fn(),locate:vi.fn(),show:vi.fn()}
  const body = render(createElement(DeliveryContext.Provider,{value},createElement(MessageDeliveries,
    {agent:'test',cid:'c',mid:'reply',text:'完成'})))
  expect(body).toContain('已存云端')
  expect(body).toContain('2.0 KB')
  expect(body).toContain('delivery=file1')
  expect(body).toContain('下载 周报.docx')
  expect(body).toContain('电脑离线')
  expect(body).not.toMatch(/另一轮|下载 报告.pdf|在工作空间中查看|path=/)
})

it('只对当前会话同一相对路径的已保存副本编号，已被覆盖的旧链接不可下载', async () => {
  const { DeliveryContext, MessageDeliveries } = await import('./Deliveries')
  const file = {id:'v3',path:'A/成果.md',messageId:'last',size:12,createdAt:3,cloud:true,syncing:false,failed:false}
  const value = {cid:'c', agent:'a', online:true, save:vi.fn(), locate:vi.fn(), show:vi.fn(), retry:vi.fn(), files:[
    file, {...file,path:'B/成果.md',id:'other',messageId:'other'},
    {...file,cloud:false,id:'v2',messageId:'missing'}, {...file,id:'v1',messageId:'first'},
  ]}
  const card = (mid: string) => render(createElement(DeliveryContext.Provider,{value},createElement(MessageDeliveries,
    {agent:'a',cid:'c',mid,text:'完成'})))
  expect(card('first')).toMatch(/delivery=v1/)
  expect(card('first')).toContain('第 1 版')
  expect(card('last')).toContain('第 2 版')
  expect(card('missing')).toContain('原版本未保存')
  expect(card('missing')).not.toMatch(/下载|预览|保存到云端/)
})
