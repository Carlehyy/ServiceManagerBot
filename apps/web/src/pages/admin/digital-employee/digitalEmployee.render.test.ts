import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import appSource from '../../../App.tsx?raw'
import viewSource from './DigitalEmployeeView.tsx?raw'
import { AskForm, resolveAskInvalidFocusTarget } from './AskForm'
import { EmployeeHistoryHeader } from './EmployeeContacts'
import { ConversationView, DigitalEmployeeSidebar, canReportVisibleMessages, hasVisibleMessageRect, observeInitialScrollArea, resolveOpenFocusTarget, selectVisibleReadCandidate, shouldSubmitComposerKey } from './DigitalEmployeeView'
import type { DigitalEmployeeConversation, DigitalEmployeeMessage } from './digitalEmployeeApi'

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
  it('App 从正式页面 lazy 分包，不再引用数字员工占位导出', () => {
    expect(appSource).toContain("lazy(() => import('@/pages/admin/digital-employee/DigitalEmployeePage')")
    expect(appSource).not.toContain("import('@/pages/admin/coming-soon/pages').then(m => ({ default: m.DigitalEmployeePage")
    expect(appSource).toContain("'/digital-employee': DigitalEmployeePage")
  })

  it('联系人保留各助手及最近会话，当前联系人对读屏可见', () => {
    const html = renderToStaticMarkup(createElement(DigitalEmployeeSidebar, {
      agents, conversations, selectedAgentId: 'writer', selectedConversationId: 'c1', loading: false, error: null,
      onRetry: noop, onSelectAgent: noop, onSelectConversation: noop,
    }))
    expect(html).toContain('aria-label="数字员工联系人"')
    expect(html).toContain('aria-label="联系人列表"')
    expect(html).toContain('写作助手')
    expect(html).toContain('复核助手')
    expect(html).toContain('本周总结')
    expect(html).toContain('其它助手会话')
    expect(html).toContain('aria-current="true"')
    expect(html).toContain('bg-primary')
    expect(html).toContain('仅看未读')
    expect(html).toContain('role="status">无未读会话</span>')
  })

  it('无历史联系人显示真实空状态，不把技术 preset 当作助手简介', () => {
    const html = renderToStaticMarkup(createElement(DigitalEmployeeSidebar, {
      agents: [{ id: 'a1', name: '同名助手', description: 'zcode' }, { id: 'a2', name: '同名助手', description: 'zcode' }],
      conversations: [], selectedAgentId: 'a1', selectedConversationId: '', loading: false, error: null,
      onRetry: noop, onSelectAgent: noop, onSelectConversation: noop,
    }))
    expect(html.match(/尚未开始会话/g)).toHaveLength(2)
    expect(html).not.toContain('>zcode<')
    expect(html).toContain('truncate text-sm font-normal text-muted-foreground')
  })

  it('未读汇总与头像辅助文本按会话计数，同一联系人的多个会话不会合并', () => {
    const unreadConversations: DigitalEmployeeConversation[] = [
      { ...conversations[0], lastReplyId: 'a2' },
      { ...conversations[1], lastReplyId: 'b2' },
      { id: 'c3', agentId: 'writer', title: '周报润色', status: 'idle', createdAt: 300, updatedAt: 300, lastReplyId: 'a4' },
    ]
    const html = renderToStaticMarkup(createElement(DigitalEmployeeSidebar, {
      agents, conversations: unreadConversations, selectedAgentId: 'writer', selectedConversationId: 'c1', loading: false, error: null,
      positions: { c1: 'a1', c2: 'b1', c3: 'a3' }, onRetry: noop, onSelectAgent: noop, onSelectConversation: noop,
    }))
    expect(html).toContain('role="status">3 个会话未读</span>')
    expect(html).toContain('aria-label="2 个会话未读"')
    expect(html).toContain('aria-label="1 个会话未读"')
    expect(html).not.toContain('条未读')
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
    expect(html).toContain('id="employee-message"')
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
      agents: [], conversations: [], selectedAgentId: '', selectedConversationId: '', loading: false, error: null,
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
  const user = { id: 'u1', conversationId: 'c1', role: 'user' as const, text: '帮我写个脚本', status: 'complete' as const, createdAt: 100 }
  const reply = { id: 'a1', conversationId: 'c1', role: 'assistant' as const, text: '好的，**这是一个脚本**：\n\n```bash\necho hi\n```', status: 'complete' as const, createdAt: 101 }

  it('用户右侧使用 outgoing 蓝色气泡，助手左侧灰底气泡保留 Markdown 与复制按钮', () => {
    const html = renderToStaticMarkup(createElement(ConversationView, { ...base, conversation: conversations[0], messages: [user, reply], asks: [], notice: null, askHistory: [], draft: '' }))
    expect(html).toContain('data-slot="bubble" data-variant="default" data-align="end"')
    expect(html).toContain('data-slot="bubble" data-variant="muted" data-align="start"')
    expect(html).toContain('max-w-[92%] sm:max-w-[80%]')
    expect(html).not.toContain('data-slot="message-avatar"')
    expect(themeSource).toContain('--color-outgoing:')
    expect(themeSource).toContain('@apply bg-outgoing text-outgoing-foreground')
    expect(html).toContain('帮我写个脚本')
    expect(html).toContain('<strong')
    expect(html).toContain('<pre')
    expect(html).toContain('echo hi')
    expect(html).toContain('aria-label="复制这条回复"')
    expect(html).toContain('data-slot="message-scroller-button"')
    expect(html).toContain('回到最新消息')
  })

  it('助手还没有输出时显示思考状态；运行中输入框可以继续打字，发送位置是停止按钮', () => {
    const html = renderToStaticMarkup(createElement(ConversationView, { ...base, conversation: { ...conversations[0], status: 'running' }, messages: [user, { ...reply, text: '', status: 'running' }], asks: [], notice: null, askHistory: [], draft: '' }))
    expect(html).toContain('role="status"')
    expect(html).toContain('正在思考…')
    expect(html).toContain('aria-label="停止生成"')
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

    const offline = renderToStaticMarkup(createElement(ConversationView, { ...base, conversation: null, agent: { ...agents[0], offline: true }, messages: [], asks: [], notice: null, askHistory: [], draft: '' }))
    expect(offline).toContain('离线')
    expect(offline).toContain('恢复连接后即可对话')
    expect(offline).toMatch(/<textarea[^>]*id="employee-message"[^>]*disabled=""/)
  })

  it('紧凑顶栏与窄屏操作齐全，消息区占满余量且不再整列居中', () => {
    const html = renderToStaticMarkup(createElement(ConversationView, {
      ...base, conversation: conversations[0], messages: [user, reply], asks: [], notice: null, askHistory: [], draft: '',
      history: [conversations[0]], positions: { c1: 'a1' }, onSelectConversation: noop, onCreate: noop, onBack: noop,
    }))
    expect(html).toContain('class="flex min-h-0 min-w-0 flex-1 flex-col bg-background"')
    expect(html).toContain('h-14')
    expect(html).toContain('aria-label="返回助手列表"')
    expect(html).toContain('lg:hidden')
    expect(html).toContain('aria-label="历史会话"')
    expect(html).toContain('aria-label="新建会话"')
    expect(html).toContain('aria-label="对话上下文说明"')
    expect(html).toContain('@container')
    expect(html).toContain('>历史</span>')
    expect(html).toContain('>历史会话</span>')
    expect(html).toContain('>新建</span>')
    expect(html).toContain('>新建会话</span>')
    expect(html).toContain('@min-[400px]:inline')
    expect(html).toContain('@min-[560px]:inline')
    expect(html).not.toContain('@max-[640px]:flex-col')
    expect(html.match(/data-size="icon-lg"/g)?.length).toBeGreaterThanOrEqual(2)
    expect(html).not.toContain('max-w-3xl')
    expect(viewSource).toContain("export { DigitalEmployeeSidebar } from './EmployeeContacts'")
    expect(viewSource).not.toContain('function DigitalEmployeeSidebar(')
  })

  it('仅窄屏存在状态时将身份与操作分行，保留状态、历史文字和全部入口', () => {
    const cases = [
      { label: '运行中', conversation: { ...conversations[0], status: 'running' as const }, agent: agents[0] },
      { label: '等待回答', conversation: { ...conversations[0], status: 'waiting_input' as const }, agent: agents[0] },
      { label: '已中断', conversation: { ...conversations[0], status: 'interrupted' as const }, agent: agents[0] },
      { label: '离线', conversation: { ...conversations[0], status: 'waiting_input' as const }, agent: { ...agents[0], offline: true } },
    ]
    for (const item of cases) {
      const html = renderToStaticMarkup(createElement(ConversationView, {
        ...base, conversation: item.conversation, agent: item.agent, messages: [], asks: [], notice: null, askHistory: [], draft: '',
        history: [item.conversation], positions: { c1: '' }, onSelectConversation: noop, onCreate: noop, onBack: noop,
      }))
      const header = html.slice(html.indexOf('<header'), html.indexOf('</header>'))
      expect(header).toContain(`>${item.label}</span>`)
      expect(header).toContain('@max-[640px]:h-auto')
      expect(header).toContain('@max-[640px]:flex-col')
      expect(header).toContain('@max-[640px]:flex-none')
      expect(header).toContain('@max-[640px]:self-end')
      expect(header).toContain('>历史</span>')
      for (const label of ['返回助手列表', '对话上下文说明', '历史会话', '新建会话']) expect(header).toContain(`aria-label="${label}"`)
      if (item.label === '离线') expect(header).not.toContain('等待回答')
    }
  })

  it('历史弹层标题旁提供可见关闭按钮，不与清空搜索混用', () => {
    const html = renderToStaticMarkup(createElement(EmployeeHistoryHeader, { onClose: noop }))
    expect(html).toContain('data-slot="popover-title"')
    expect(html).toContain('历史会话')
    expect(html).toContain('type="button"')
    expect(html).toContain('aria-label="关闭历史会话"')
    expect(html).toContain('关闭</button>')
  })

  it('六项追问与长代码表格只占消息滚动区，短视口下输入和发送仍由独立 flex 区域承载', () => {
    const pending = Array.from({ length: 6 }, (_, index) => ({ id: `ask-${index}`, questions: [{ id: `q-${index}`, label: `追问 ${index + 1}`, type: 'text' as const }] }))
    const richReply = { ...reply, text: '```ts\nconst veryLong = "代码"\n```\n\n| 名称 | 内容 |\n| --- | --- |\n| 长表格 | 不溢出 |' }
    const html = renderToStaticMarkup(createElement(ConversationView, { ...base, conversation: conversations[0], messages: [user, richReply], asks: pending, notice: null, askHistory: [], draft: '继续输入' }))
    expect(html.match(/data-message-id="ask-/g)).toHaveLength(6)
    expect(html.match(/提交回答/g)).toHaveLength(6)
    expect(html).toContain('overflow-y-auto')
    expect(html).toContain('overflow-x-auto')
    expect(html).toContain('<pre')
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
    expect(positioned).toContain('data-message-id="time-u1"')
    expect(positioned).toContain('data-message-id="time-a1"')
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
  it('助手请求授权被自动拒绝时，在运行中的回复下方显示一行提示', () => {
    const html = renderToStaticMarkup(createElement(ConversationView, {
      conversation: { ...conversations[0], status: 'running' }, agent: agents[0], notice: '助手请求执行需要授权的操作（如读写文件、运行命令），已按安全设置自动拒绝（共 2 次）',
      messages: [{ id: 'u1', conversationId: 'c1', role: 'user', text: '写个文件', status: 'complete', createdAt: 100 }, { id: 'a1', conversationId: 'c1', role: 'assistant', text: '', status: 'running', createdAt: 100 }],
      asks: [], askHistory: [], loading: false, error: null, pollingError: null, sendError: null, draft: '', sending: false, cancelling: false,
      answeringAskId: null, askError: null, onRetry: noop, onRetryPolling: noop, onDraftChange: noop,
      onSend: noop, onCancel: noop, onAnswerAsk: noop, onSuggestion: noop,
    }))
    expect(html).toContain('正在思考…')
    expect(html).toContain('已按安全设置自动拒绝（共 2 次）')
  })
})
