import { expect, it } from 'vitest'
import { noticeOrder, waitLabel } from './noticeOrder'
import { ruleSamples, previewRule } from './smartRoutingFlow'
import { eventQuery } from '../../../../../smbot/src/smart-routing/eventQuery'

it('首条立刻出现，同批可查全部标题，紧急优先，旧的已读卡靠后', () => {
  const queue = Array.from({ length: 12 }, (_, i) => ({
    id: String(i),
    urgent: false,
    opened: false,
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
