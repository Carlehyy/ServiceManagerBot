import { expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ConnectedSource } from './ChannelsPanel'
import { channelOverview, channelDefaults, changedChannel } from './channelOverview'
import type { Channel, Kind } from './channelApi'

const agents = [{ id: 'a', name: '在线助手', online: true, cwd: '' }, { id: 'b', name: '离线助手', online: false, cwd: '' }]
function channel(kind: Kind, patch: Partial<Channel> = {}): Channel {
  return { kind, id: kind, revision: 'r', enabled: true, agentId: 'a', config: {}, hasSecret: false,
    state: 'connected', duplicates: 0, ...patch }
}

it('连接就绪与消息结果分别判断，主动停用、连接中和未接入不误报警', () => {
  const report = channelOverview({ agents, channels: [
    channel('webhook', { last: 30, outcome: 'failed' }),
    channel('mqtt', { state: 'connecting' }),
    channel('wechat', { enabled: false, last: 40, outcome: 'busy', agentId: 'b' }),
    channel('discord', { state: 'expired', agentId: 'gone' }),
    channel('feishu', { agentId: 'b', last: 20, outcome: 'sent' }),
  ] })
  expect(report).toMatchObject({ ready: 1, enabled: 4, connecting: 1, issues: 2 })
  expect(report.groups.attention.map(item => item.label)).toEqual(['电脑离线', '已启用', '需重新授权'])
  expect(report.groups.all.at(-1)?.kind).toBe('dingtalk')
  expect(report.groups.new.map(item => item.kind)).toEqual(['dingtalk'])
  expect(report.recent.map(item => item.outcome)).toEqual(['failed', 'sent'])
})

it('按接收时间取最近三条，过滤无效时间，保留队列已满和助手缺失的告警', () => {
  const report = channelOverview({ agents, channels: [
    channel('wechat', { last: 1, outcome: 'sent' }),
    channel('feishu', { last: 3, outcome: 'busy' }),
    channel('dingtalk', { last: 4, outcome: 'processing' }),
    channel('mqtt', { last: 2, outcome: 'sent' }),
    channel('webhook', { last: Infinity, outcome: 'sent', agentId: 'gone' }),
  ] })
  expect(report.recent.map(item => item.kind)).toEqual(['dingtalk', 'feishu', 'mqtt'])
  expect(report.groups.attention.map(item => item.kind)).toEqual(['feishu', 'webhook'])
})

it('首次接入仍提供所有来源，不生成处理记录', () => {
  const report = channelOverview({ agents: [], channels: [] })
  expect(report.groups.new).toHaveLength(6)
  expect(report.groups.attention).toEqual([])
  expect(report.recent).toEqual([])
})

it('来源卡区分已连接但处理失败和授权失效，未观测时不显示零条', () => {
  function card(row: Channel, volume: number | null) {
    const item = channelOverview({ agents, channels: [row] }).groups.configured[0]!
    return renderToStaticMarkup(createElement(ConnectedSource, {
      item, volume, analyze: vi.fn(), edit: vi.fn(), toggle: vi.fn(),
    }))
  }
  const failed = card(channel('dingtalk', { outcome: 'failed', last: 10 }), 2)
  for (const text of ['已连接', '处理失败', '近七天 2 条', '配置钉钉']) expect(failed).toContain(text)
  const expired = card(channel('wechat', { state: 'expired' }), null)
  expect(expired).toContain('重新授权微信')
  expect(expired).not.toContain('近七天 0 条')
  expect(card(channel('wechat'), 0)).toContain('近七天 0 条')
})

it('接入参数恢复原值后不拦截退出，清空原值、切换助手或轮换密钥仍算修改', () => {
  const row = channel('discord', { config: { channelIds: '11,22' } })
  const draft = channelDefaults('discord', row)
  expect(draft.config.channelIds).toBe('11\n22')
  expect(row.config.channelIds).toBe('11,22')
  expect(changedChannel(draft, { ...draft, config: { ...draft.config, secret: '' } })).toBe(false)
  expect(changedChannel(draft, { ...draft, config: {} })).toBe(true)
  expect(changedChannel(draft, { ...draft, agentId: 'b' })).toBe(true)
  expect(changedChannel(draft, { ...draft, enabled: false })).toBe(true)
  const hook = channelDefaults('webhook', channel('webhook', { state: 'expired' }))
  expect(hook.rotate).toBe(true)
  expect(changedChannel(hook, { ...hook, rotate: false })).toBe(true)
})
