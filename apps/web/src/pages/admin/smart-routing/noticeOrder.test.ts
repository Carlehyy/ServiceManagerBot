import { expect, it } from 'vitest'
import { noticeOrder, noticeSummary, waitLabel } from './noticeOrder'
import { noticeTarget } from './decisionSlot'
import { ruleSamples, previewRule } from './smartRoutingFlow'
import { eventQuery } from '../../../../../smbot/src/smart-routing/eventQuery'

it('团队沟通不向工作区或底部回退，打开超级助理时只在助理内显示提醒', () => {
  const footer = {} as HTMLElement
  const employee = {} as HTMLElement
  const assistant = {} as HTMLElement
  const chat = { inTeamChat: true, slot: null, workspaceSlot: null, footerSlot: footer }
  expect(noticeTarget(chat)).toBeNull()
  expect(noticeTarget({ ...chat, workspaceSlot: employee })).toBeNull()
  expect(noticeTarget({ ...chat, slot: assistant })).toBe(assistant)
  const workspace = { ...chat, inTeamChat: false }
  expect(noticeTarget(workspace)).toBe(footer)
  expect(noticeTarget({ ...workspace, workspaceSlot: employee })).toBe(employee)
  expect(noticeTarget({ ...workspace, slot: assistant, workspaceSlot: employee })).toBe(assistant)
  expect(noticeTarget({ ...workspace, footerSlot: null })).toBeNull()
})

it('首条立刻出现，同批可查全部标题，紧急优先，旧的已读卡靠后', () => {
  const queue = Array.from({ length: 12 }, (_, i) => ({
    id: String(i),
    urgent: false,
    opened: false,
    decision: true,
    title: '事项' + i,
    at: 1000000 + i,
    generation: null,
  }))
  expect(noticeOrder(queue, [], 1000020).map((x) => x.key)).toEqual([
    '0',
    '11',
    '10',
    '9',
    '8',
    '7',
    '6',
    '5',
    '4',
    '3',
    '2',
    '1',
  ])
  queue[6]!.urgent = true
  queue[0]!.opened = true
  const shown = noticeOrder(queue, [], 2000000)
  expect(shown[0]?.key).toBe('6')
  expect(shown[1]?.key).toBe('11')
  expect(shown.at(-1)?.unread).toBe(false)
})
it('正反例通过真实优先级判断，反例不残留关键词，全通道没有反例', () => {
  const rule = {
    name: '新',
    channelId: 'x',
    source: 'github',
    eventType: 'issues.opened',
    enabled: true,
    keyword: 'ARCH',
    agentId: 'a',
    attention: 'needed' as const,
  }
  const broad = { ...rule, source: '', eventType: '', keyword: '' }
  const samples = ruleSamples(rule)
  const check = (s: (typeof samples)[number], rules: (typeof rule)[]) =>
    previewRule(rules, s.source, s.type, s.title, s.body, s.summary, 'x')
  expect(samples.map((s) => check(s, [rule]))).toEqual([rule, undefined])
  expect(check(samples[0]!, [broad, rule])).toBe(broad)
  expect(ruleSamples(broad)).toHaveLength(1)
  expect(eventQuery('Issue #11、#23、#11 怎么样了')?.terms).toEqual(['#11', '#23'])
})

it('合并提醒列表按分钟、小时和天显示等待时长', () => {
  expect([0, 59, 60, 1439, 1748].map((m) => waitLabel(m * 60000))).toEqual([
    '刚刚', '59 分钟前', '1 小时前', '23 小时前', '1 天前',
  ])
})

it('紧急协助、待决策和已交稿分别计数，紧急不等于需要用户决定', () => {
  const base = { opened: false, title: '材料', at: 1000, generation: null }
  const rows = noticeOrder([
    { ...base, id: 'a', urgent: true, decision: false },
    { ...base, id: 'b', urgent: false, decision: true },
  ], [{
    op: 'c', title: '简报', due: 2000, created: 1000, urgent: 0, seen: null, version: 1,
    agent: '助理', project: 'p', item: 'i', task: 't', snippet: '内容', finished: true, editable: false,
  }], 2000)
  expect(noticeSummary(rows)).toEqual({ label: '提醒 3 条', breakdown: '待决策 1 · 待办 1 · 成果 1' })
  expect(noticeSummary(rows.filter(row => row.decision)).label).toBe('待决策 1 条')
  expect(rows.map(row => row.key)).toEqual(['a', 'b', 'c'])
  const mixed = noticeOrder([
    { ...base, id: 'blocked', urgent: false, decision: false },
    { ...base, id: 'question', urgent: false, decision: true, at: 1050 },
  ], [], 2000)
  expect(mixed.map(row => row.key)).toEqual(['question', 'blocked'])
})
