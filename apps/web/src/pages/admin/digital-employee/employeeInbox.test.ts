import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { DigitalEmployeeSidebar } from './EmployeeContacts'
import type { DigitalEmployeeAgent, DigitalEmployeeConversation, DigitalEmployeeMessage } from './digitalEmployeeApi'
import { contactPreviewText, contactTime, employeeContacts, firstUnread, hasUnread, initialPositions, matchEmployeeContact, matchesEmployeeConversation, startsTimeGroup } from './employeeInbox'

function agent(id: string, name = id, offline = false): DigitalEmployeeAgent {
  return { id, name, ...(offline ? { offline: true } : {}) }
}

function conversation(id: string, agentId: string, updatedAt: number, overrides: Partial<DigitalEmployeeConversation> = {}): DigitalEmployeeConversation {
  return {
    id,
    agentId,
    title: `会话 ${id}`,
    status: 'idle',
    createdAt: Math.max(1, updatedAt - 1),
    updatedAt,
    ...overrides,
  }
}

function renderSidebar({ error = null, refreshError = null, status = 'idle' }: {
  error?: string | null
  refreshError?: string | null
  status?: DigitalEmployeeConversation['status']
} = {}) {
  const item = conversation('rendered', 'a', 100, { preview: '**已保存**的摘要', lastReplyId: 'r1', status })
  return renderToStaticMarkup(createElement(DigitalEmployeeSidebar, {
    agents: [agent('a', '缓存助手')],
    conversations: [item],
    selectedAgentId: 'a',
    selectedConversationId: item.id,
    loading: false,
    error,
    refreshError,
    positions: { rendered: 'r1' },
    onRetry: () => {},
    onSelectAgent: () => {},
    onSelectConversation: () => {},
  }))
}

describe('联系人聚合与排序', () => {
  it('按每个助手最近会话降序排列，无历史助手保持原顺序排在末尾', () => {
    const agents = [agent('a', '甲'), agent('b', '乙'), agent('c', '丙'), agent('d', '丁')]
    const conversations = [
      conversation('a-new', 'a', 300),
      conversation('b-new', 'b', 200),
      conversation('a-old', 'a', 100),
    ]
    const result = employeeContacts(agents, conversations, {})
    expect(result.map(item => item.agent.id)).toEqual(['a', 'b', 'c', 'd'])
    expect(result[0].history.map(item => item.id)).toEqual(['a-new', 'a-old'])
    expect(result[0].recent?.id).toBe('a-new')
    expect(result[2].recent).toBeUndefined()
  })

  it('同助手多会话分别保留待答、运行和全部未读，不让多个待答遮住未读目标', () => {
    const conversations = [
      conversation('running', 'a', 500, { status: 'running', lastReplyId: 'r1' }),
      conversation('waiting-new', 'a', 400, { status: 'waiting_input', lastReplyId: 'w2' }),
      conversation('waiting-old', 'a', 300, { status: 'waiting_input', lastReplyId: 'w1' }),
      conversation('unread', 'a', 200, { lastReplyId: 'u1', preview: '一条尚未阅读的回复' }),
    ]
    const positions = { running: 'r1', 'waiting-new': 'w2', 'waiting-old': 'w1', unread: '' }
    const [contact] = employeeContacts([agent('a')], conversations, positions)
    expect(contact.waiting?.id).toBe('waiting-new')
    expect(contact.running).toBe(true)
    expect(contact.unread.map(item => item.id)).toEqual(['unread'])
    expect(matchEmployeeContact(contact, '', false)?.target?.id).toBe('waiting-new')
    expect(matchEmployeeContact(contact, '', true)?.target?.id).toBe('unread')
    expect(contact.history.map(item => item.id)).toEqual(['running', 'waiting-new', 'waiting-old', 'unread'])
  })
})

describe('联系人匹配与跳转目标', () => {
  const conversations = [
    conversation('recent', 'writer', 300, { title: '最近讨论', preview: '最新进度', lastReplyId: 'r3' }),
    conversation('waiting', 'writer', 200, { title: '材料问答', preview: '请补充受众', status: 'waiting_input', lastReplyId: 'r2' }),
    conversation('unread', 'writer', 100, { title: '周报', preview: '新的周报回复', lastReplyId: 'r1' }),
  ]
  const positions = { recent: 'r3', waiting: 'r2', unread: '' }
  const [contact] = employeeContacts([agent('writer', '写作助手')], conversations, positions)

  it('姓名命中时依次选择待答、未读和最近会话', () => {
    expect(matchEmployeeContact(contact, ' 写作 ', false)).toEqual({ target: conversations[1], matched: false })
    expect(matchEmployeeContact(contact, '', true)?.target?.id).toBe('unread')

    const [withoutWaiting] = employeeContacts([agent('writer', '写作助手')], [conversations[0], conversations[2]], positions)
    expect(matchEmployeeContact(withoutWaiting, '', false)?.target?.id).toBe('unread')
    const [recentOnly] = employeeContacts([agent('writer', '写作助手')], [conversations[0]], positions)
    expect(matchEmployeeContact(recentOnly, '', false)?.target?.id).toBe('recent')
  })

  it('标题或摘要命中时直达对应会话，未读筛选不会命中已读会话', () => {
    expect(matchEmployeeContact(contact, '材料问答', false)).toEqual({ target: conversations[1], matched: true })
    expect(matchEmployeeContact(contact, '最新进度', false)?.target?.id).toBe('recent')
    expect(matchEmployeeContact(contact, '新的周报', false)?.target?.id).toBe('unread')
    expect(matchEmployeeContact(contact, '材料问答', true)).toBeNull()
    expect(matchEmployeeContact(contact, '写作助手', true)?.target?.id).toBe('unread')
    expect(matchEmployeeContact(contact, '不存在的词', false)).toBeNull()
  })

  it('姓名搜索不区分大小写，没有历史的助手仍保留 agent 选择目标', () => {
    const [english] = employeeContacts([agent('english', 'Writer')], [], {})
    expect(matchEmployeeContact(english, 'writer', false)).toEqual({ target: undefined, matched: false })
    expect(matchEmployeeContact(english, '', true)).toBeNull()
  })
})

describe('未读位置', () => {
  const conversations = [
    conversation('a', 'agent', 100, { lastReplyId: 'a-2' }),
    conversation('b', 'agent', 90, { lastReplyId: 'b-1' }),
    conversation('empty', 'agent', 80),
  ]

  it('首次打开以各会话最后回复为基线，不把历史记录全部标为未读', () => {
    const positions = initialPositions(conversations, null)
    expect(positions).toEqual({ a: 'a-2', b: 'b-1', empty: '' })
    expect(conversations.some(item => hasUnread(item, positions))).toBe(false)
  })

  it('恢复已读位置，只为回复变化和新出现的会话产生未读', () => {
    const next = [...conversations, conversation('new', 'agent', 110, { lastReplyId: 'new-1' })]
    const positions = initialPositions(next, JSON.stringify({ a: 'a-1', b: 'b-1', empty: '' }))
    expect(positions).toEqual({ a: 'a-1', b: 'b-1', empty: '', new: '' })
    expect(hasUnread(next[0], positions)).toBe(true)
    expect(hasUnread(next[1], positions)).toBe(false)
    expect(hasUnread(next[2], positions)).toBe(false)
    expect(hasUnread(next[3], positions)).toBe(true)
  })

  it.each(['损坏的 JSON', '[]', 'null'])('存储内容无效时从当前列表重新建立基线：%s', stored => {
    const positions = initialPositions(conversations, stored)
    expect(positions).toEqual({ a: 'a-2', b: 'b-1', empty: '' })
    expect(conversations.some(item => hasUnread(item, positions))).toBe(false)
  })

  it('没有最后回复时不产生未读，缺失位置的新回复可以产生未读', () => {
    expect(hasUnread(conversations[2], {})).toBe(false)
    expect(hasUnread(conversations[0], {})).toBe(true)
    expect(hasUnread(conversations[0], { a: 'a-2' })).toBe(false)
  })

  it('第一条未读从已读回复之后定位，并跳过仍在运行的助手消息', () => {
    const messages: DigitalEmployeeMessage[] = [
      { id: 'u1', conversationId: 'a', role: 'user', text: '问题', status: 'complete', createdAt: 1 },
      { id: 'a1', conversationId: 'a', role: 'assistant', text: '已读回复', status: 'complete', createdAt: 2 },
      { id: 'a2', conversationId: 'a', role: 'assistant', text: '生成中', status: 'running', createdAt: 3 },
      { id: 'u2', conversationId: 'a', role: 'user', text: '补充', status: 'complete', createdAt: 4 },
      { id: 'a3', conversationId: 'a', role: 'assistant', text: '新回复', status: 'complete', createdAt: 5 },
    ]
    expect(firstUnread(messages, 'a1')).toBe('a3')
    expect(firstUnread(messages, 'u1')).toBe('a1')
    expect(firstUnread(messages, '')).toBe('a1')
    expect(firstUnread(messages, 'a3')).toBeUndefined()
  })
})

describe('联系人与消息时间', () => {
  const now = new Date(2026, 11, 19, 15, 30)
  const at = (year: number, month: number, date: number, hour = 9, minute = 5) => new Date(year, month, date, hour, minute).getTime() / 1000

  it('当天显示时间，昨天显示昨天，较早日期显示月日', () => {
    expect(contactTime(at(2026, 11, 19), now)).toBe('09:05')
    expect(contactTime(at(2026, 11, 18), now)).toBe('昨天')
    expect(contactTime(at(2026, 11, 18), now, true)).toBe('昨天 09:05')
    expect(contactTime(at(2026, 10, 1), now)).toBe('11月1日')
    expect(contactTime(at(2026, 10, 1), now, true)).toBe('11月1日 09:05')
  })

  it('跨年日期包含年份，无效时间保持为空', () => {
    expect(contactTime(at(2025, 11, 31), now)).toBe('2025年12月31日')
    expect(contactTime(0, now)).toBe('')
    expect(contactTime(-1, now)).toBe('')
    expect(contactTime(Number.NaN, now)).toBe('')
    expect(contactTime(Number.POSITIVE_INFINITY, now)).toBe('')
  })

  it('五分钟或跨天才开始新的消息时间分组', () => {
    const start = at(2026, 11, 19, 9, 0)
    expect(startsTimeGroup(start)).toBe(true)
    expect(startsTimeGroup(start + 299, start)).toBe(false)
    expect(startsTimeGroup(start + 300, start)).toBe(true)
    const beforeMidnight = at(2026, 11, 18, 23, 59)
    expect(startsTimeGroup(at(2026, 11, 19, 0, 0), beforeMidnight)).toBe(true)
  })
})

describe('联系人摘要的纯文本显示', () => {
  it('去掉明确的标题、粗体和安全链接标记，只保留可读文字', () => {
    const original = '## 周报 **已完成** [查看详情](https://example.com/report) [邮件](mailto:ops@example.com)'
    expect(contactPreviewText(original)).toBe('周报 已完成 查看详情 邮件')
    expect(original).toBe('## 周报 **已完成** [查看详情](https://example.com/report) [邮件](mailto:ops@example.com)')
  })

  it('不误删普通井号、星号、方括号、相对链接或裸网址', () => {
    for (const text of [
      'C# 语言；议题 ## 12',
      '保留 2 ** 3 ** 4 和 ** 未成对的粗体',
      '保留 [方括号]、[相对链接](/docs) 与 [普通文本](不是网址)',
      '直接访问 https://example.com/a#section',
    ]) expect(contactPreviewText(text)).toBe(text)
  })

  it('空摘要统一回退为空字符串，由界面显示占位说明', () => {
    expect(contactPreviewText()).toBe('')
    expect(contactPreviewText('  ')).toBe('')
  })
})

describe('原文与可见摘要搜索', () => {
  it('加粗两侧连词可按可见文本命中，同时保留原文关键词搜索', () => {
    const rich = conversation('rich', 'writer', 100, { preview: '**重点**和**细节**', lastReplyId: 'r1' })
    expect(contactPreviewText(rich.preview)).toBe('重点和细节')
    expect(matchesEmployeeConversation(rich, '重点和细节')).toBe(true)
    expect(matchesEmployeeConversation(rich, '**重点**')).toBe(true)
    expect(matchesEmployeeConversation(rich, '重点**和**细节')).toBe(true)
    expect(matchesEmployeeConversation(rich, '无关内容')).toBe(false)

    const [contact] = employeeContacts([agent('writer', '写作助手')], [rich], { rich: 'r1' })
    expect(matchEmployeeContact(contact, '重点和细节', false)?.target?.id).toBe('rich')
    expect(matchEmployeeContact(contact, '**细节**', false)?.target?.id).toBe('rich')
  })
})

describe('联系人列表的非浏览器渲染', () => {
  it('加载失败时保留已有联系人和摘要，并显示重试', () => {
    const html = renderSidebar({ error: '加载服务暂不可用' })
    for (const text of ['联系人加载失败', '加载服务暂不可用', '重试', '缓存助手', '已保存的摘要', 'aria-label="联系人列表"']) {
      expect(html).toContain(text)
    }
  })

  it('刷新失败时保留已有联系人和摘要，并说明刷新失败', () => {
    const html = renderSidebar({ refreshError: '刷新请求超时' })
    for (const text of ['刷新失败', '刷新请求超时', '缓存助手', '已保存的摘要', 'aria-label="联系人列表"']) {
      expect(html).toContain(text)
    }
    expect(html).not.toContain('联系人加载失败')
  })

  it('列表中的运行中使用中性 outline 徽章', () => {
    const html = renderSidebar({ status: 'running' })
    const badge = html.match(/<span data-slot="badge"[^>]*>运行中<\/span>/)?.[0]
    expect(badge).toBeDefined()
    expect(badge).toContain('border-border')
    expect(badge).not.toContain('bg-info')
  })
})
