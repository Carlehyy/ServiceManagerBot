import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import appSource from '../../../App.tsx?raw'
import { AskForm } from './AskForm'
import { ConversationView, DigitalEmployeeSidebar } from './DigitalEmployeeView'
import type { DigitalEmployeeConversation, DigitalEmployeeMessage } from './digitalEmployeeApi'

const noop = () => {}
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
  it('App 从正式页面 lazy 分包，不再引用数字员工占位导出', () => {
    expect(appSource).toContain("lazy(() => import('@/pages/admin/digital-employee/DigitalEmployeePage')")
    expect(appSource).not.toContain("import('@/pages/admin/coming-soon/pages').then(m => ({ default: m.DigitalEmployeePage")
    expect(appSource).toContain("'/digital-employee': DigitalEmployeePage")
  })

  it('左栏只显示当前助手的会话，选中态对读屏可见', () => {
    const html = renderToStaticMarkup(createElement(DigitalEmployeeSidebar, {
      agents, conversations, selectedAgentId: 'writer', selectedConversationId: 'c1', loading: false, error: null,
      onRetry: noop, onSelectAgent: noop, onSelectConversation: noop,
    }))
    expect(html).toContain('可用助手')
    expect(html).toContain('写作助手')
    expect(html).toContain('复核助手')
    expect(html).toContain('本周总结')
    expect(html).not.toContain('其它助手会话')
    expect(html).toContain('aria-pressed="true"')
    expect(html).toContain('历史会话')
  })

  it('右栏展示持久消息、发送框与键盘提示，空闲会话可以发送', () => {
    const html = renderToStaticMarkup(createElement(ConversationView, {
      conversation: conversations[0], agent: agents[0], messages, asks: [], askHistory: [], loading: false, error: null,
      pollingError: null, runtimeError: null, sendError: null, draft: '继续整理', sending: false, cancelling: false,
      answeringAskId: null, askError: null, onRetry: noop, onRetryPolling: noop, onDraftChange: noop,
      onSend: noop, onCancel: noop, onAnswerAsk: noop,
    }))
    for (const text of ['本周总结', '整理本周进展', '好的，请补充受众。', '发送消息', 'Enter 发送', '继续整理']) expect(html).toContain(text)
    expect(html).toContain('aria-label="聊天消息"')
    expect(html).toContain('id="employee-message"')
    expect(html).not.toContain('id="employee-message" disabled=""')
  })

  it('回答过的提问连同答案留在对应的助手回复前，等待回答时不再显示「等待助手输出」', () => {
    const html = renderToStaticMarkup(createElement(ConversationView, {
      conversation: { ...conversations[0], status: 'waiting_input' }, agent: agents[0],
      messages: [...messages, { id: 'm3', conversationId: 'c1', role: 'user', text: '提问', status: 'complete', createdAt: 102 }, { id: 'm4', conversationId: 'c1', role: 'assistant', text: '', status: 'running', createdAt: 102 }],
      asks: [{ id: 'ask-2', questions: [{ id: 'q9', label: '优先级', type: 'text' }] }], askHistory: [
        { id: 'ask-1', messageId: 'm2', status: 'answered', createdAt: 101, questions: [{ id: 'q1', label: '优先级', type: 'text' }, { id: 'q2', label: '加急', type: 'boolean' }, { id: 'q3', label: '备注', type: 'text' }], answers: [['高', '紧急'], ['true'], []] },
      ],
      loading: false, error: null, pollingError: null, runtimeError: null, sendError: null, draft: '', sending: false, cancelling: false,
      answeringAskId: null, askError: null, onRetry: noop, onRetryPolling: noop, onDraftChange: noop,
      onSend: noop, onCancel: noop, onAnswerAsk: noop,
    }))
    expect(html).toContain('已回答助手的提问')
    expect(html).toContain('高、紧急')
    expect(html).toContain('是')
    expect(html).toContain('未填写')
    expect(html).toContain('等待回答')
    expect(html).toContain('助手在等你回答下面的提问')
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

  it('数据区分别有空态、加载骨架和带重试的错误态', () => {
    const empty = renderToStaticMarkup(createElement(DigitalEmployeeSidebar, {
      agents: [], conversations: [], selectedAgentId: '', selectedConversationId: '', loading: false, error: null,
      onRetry: noop, onSelectAgent: noop, onSelectConversation: noop,
    }))
    expect(empty).toContain('暂无可用助手')
    expect(empty).toContain('href="/assistants"')

    const loading = renderToStaticMarkup(createElement(ConversationView, {
      conversation: conversations[0], agent: agents[0], messages: [], asks: [], askHistory: [], loading: true, error: null,
      pollingError: null, runtimeError: null, sendError: null, draft: '', sending: false, cancelling: false,
      answeringAskId: null, askError: null, onRetry: noop, onRetryPolling: noop, onDraftChange: noop,
      onSend: noop, onCancel: noop, onAnswerAsk: noop,
    }))
    expect(loading).toContain('aria-label="正在加载消息"')

    const failed = renderToStaticMarkup(createElement(ConversationView, {
      conversation: conversations[0], agent: agents[0], messages: [], asks: [], askHistory: [], loading: false, error: '记录暂不可用',
      pollingError: null, runtimeError: null, sendError: null, draft: '', sending: false, cancelling: false,
      answeringAskId: null, askError: null, onRetry: noop, onRetryPolling: noop, onDraftChange: noop,
      onSend: noop, onCancel: noop, onAnswerAsk: noop,
    }))
    expect(failed).toContain('消息加载失败')
    expect(failed).toContain('记录暂不可用')
    expect(failed).toContain('重试')
  })
})
