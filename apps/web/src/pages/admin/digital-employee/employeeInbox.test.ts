import { describe, expect, it } from 'vitest'
import type { DigitalEmployeeConversation, DigitalEmployeeMessage } from './digitalEmployeeApi'
import { employeeRoster, matchEmployeeRosterItem } from './employeeRoster'
import { contactPreviewText, contactTime, firstUnread, hasUnread, initialPositions, matchesEmployeeConversation, startsTimeGroup } from './employeeInbox'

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

describe('未读位置', () => {
  it('同一账号在另一端推进已读，重新登录以服务端回执为准', () => {
    const items = [conversation('a', 'agent', 1, { lastReplyId: 'two', readReplyId: 'two' })]
    expect(initialPositions(items, JSON.stringify({ a: 'one' }))).toEqual({ a: 'two' })
    expect(initialPositions([{ ...items[0]!, lastReplyId: 'three' }], null)).toEqual({ a: 'two' })
  })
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

describe('会话与消息时间', () => {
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

describe('会话摘要的纯文本显示', () => {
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

  it('折成单行或截在数据中间时只显示图表类型和完整标题', () => {
    const raw = '```smbot-chart\n{"version":1,"type":"donut","title":"甲乙占比","points":[{"label":"甲","value":25},{"label":"乙","value":75}]}\n```'
    const preview = raw.slice(0, 100).replace(/\s+/g, ' ')
    expect(contactPreviewText(preview)).toBe('环形图 · 甲乙占比')
    expect(contactPreviewText('```smbot-chart {"version":2,"type":"line","title":"交付","series":["计划","实际"],"points":['))
      .toBe('折线图 · 交付')
    expect(contactPreviewText(raw.slice(0, raw.indexOf('占比')))).toBe('环形图')
    expect(contactPreviewText('结论 ' + raw + ' ```s')).toBe('结论 环形图 · 甲乙占比')
    expect(contactPreviewText('本月业绩 ```smbot-cha')).toBe('本月业绩')
    expect(contactPreviewText('```smbot-chart {"type":"line","title":"标记 ``` 示例","points":[]} ```')).toBe('折线图 · 标记 ``` 示例')
    expect(contactPreviewText('~~~smbot-chart\n{"version":2,"unknown":true}')).toBe('图表')
    expect(contactPreviewText('**进度** ' + raw + ' 已复核')).toBe('进度 环形图 · 甲乙占比 已复核')
    const item = conversation('chart', 'writer', 100, { replyPreview: preview })
    expect(matchesEmployeeConversation(item, '环形图')).toBe(true)
    expect(matchesEmployeeConversation(item, 'donut')).toBe(true)
  })

  it('多个图表不吞掉中间说明，也不改动普通代码或正文中的图表名称', () => {
    const mixed = '总览 ```SMBOT-CHART {"title":"一季度","type":"bar"} ``` 路径 ```mermaid graph LR; A-->B ``` 结束'
    expect(contactPreviewText(mixed)).toBe('总览 柱状图 · 一季度 路径 流程图 结束')
    for (const other of ['smbot-chart 示例', '```json {"title":"普通 JSON"} ```', '使用 `mermaid` 语法', '```mermaid-extra x ```'])
      expect(contactPreviewText(other)).toBe(other)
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

    const [item] = employeeRoster([{ id: 'writer', name: '写作助手' }], [rich], { rich: 'r1' })
    expect(matchEmployeeRosterItem(item, '重点和细节', false)?.target?.id).toBe('rich')
    expect(matchEmployeeRosterItem(item, '**细节**', false)?.target?.id).toBe('rich')
  })
})
