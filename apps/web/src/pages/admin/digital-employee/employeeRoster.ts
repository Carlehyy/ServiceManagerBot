import type { DigitalEmployeeAgent, DigitalEmployeeConversation } from './digitalEmployeeApi'
import { hasUnread, matchesEmployeeConversation, type ReadPositions } from './employeeInbox'

/** 助手现在不能对话的原因：所有者停用了它，或它所在的电脑没有连上。 */
export type EmployeeAgentBlock = 'disabled' | 'host_offline'

/**
 * 能不能跟这个助手对话。停用优先于电脑离线：停用的助手连历史都只能看，电脑离线的助手恢复连接就能继续。
 * 两个字段都缺省时按可用处理，连不连得上以实际发送的结果为准。
 */
export function employeeAgentBlock(agent: DigitalEmployeeAgent | null | undefined): EmployeeAgentBlock | null {
  if (!agent) return 'disabled'
  if (agent.enabled === false || agent.offline === true) return 'disabled'
  if (agent.online === false) return 'host_offline'
  return null
}

/** 灵动岛仅投影已启用的助手和会话，不修改网页端名册或历史。 */
export function islandRoster(all: DigitalEmployeeAgent[]) {
  const agents = all.filter(agent => employeeAgentBlock(agent) !== 'disabled')
  const ids = new Set(agents.map(agent => agent.id))
  return { agents, includesConversation: (item: DigitalEmployeeConversation) => ids.has(item.agentId) }
}

/** 只读横幅里的一句话：自己的助手指向助手管理，共享的助手说明是所有者停用的。 */
export function employeeAgentBlockText(agent: DigitalEmployeeAgent, block: EmployeeAgentBlock): string {
  if (block === 'host_offline') return '助手所在电脑当前未连接，恢复后可以继续对话'
  return agent.shared ? '助手已被所有者停用，这个会话只能查看' : '助手已停用，重新启用后可以继续对话'
}

export interface EmployeeRosterItem {
  agent: DigitalEmployeeAgent
  /** 这个助手名下的会话，按最近活动在前。 */
  conversations: DigitalEmployeeConversation[]
  unread: DigitalEmployeeConversation[]
  waiting?: DigitalEmployeeConversation
  running: boolean
  latestReply?: DigitalEmployeeConversation
  recent?: DigitalEmployeeConversation
}

export interface EmployeeRoster {
  /** 已启用的助手：名册主体。 */
  active: EmployeeRosterItem[]
  /** 已停用的助手：收在名册底部，只读。 */
  disabled: EmployeeRosterItem[]
}

function buildItem(agent: DigitalEmployeeAgent, conversations: DigitalEmployeeConversation[], positions: ReadPositions): EmployeeRosterItem {
  // 服务端已按最近活动排好；这里再排一次，不依赖调用方传入的顺序。
  const history = [...conversations].sort((left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id))
  const unread = history.filter(item => hasUnread(item, positions))
    .sort((a, b) => (b.replyAt ?? 0) - (a.replyAt ?? 0))
  return {
    agent,
    conversations: history,
    unread,
    waiting: history.find(item => item.status === 'waiting_input'),
    running: history.some(item => item.status === 'running'),
    latestReply: history.reduce<DigitalEmployeeConversation | undefined>((best, c) =>
      (c.replyAt ?? 0) > (best?.replyAt ?? 0) ? c : best, undefined),
    recent: history[0],
  }
}

/** 待我回答的排最前，其次是有未读的，再按最近活动；都没有历史时按名称稳定排列。 */
function rosterRank(item: EmployeeRosterItem): number {
  if (item.waiting) return 0
  if (item.unread.length) return 1
  return 2
}

export function employeeRoster(agents: DigitalEmployeeAgent[], conversations: DigitalEmployeeConversation[], positions: ReadPositions): EmployeeRoster {
  const byAgent = new Map<string, DigitalEmployeeConversation[]>()
  for (const item of conversations) {
    const list = byAgent.get(item.agentId)
    if (list) list.push(item)
    else byAgent.set(item.agentId, [item])
  }
  const compare = (left: EmployeeRosterItem, right: EmployeeRosterItem) =>
    Number(!!right.agent.pinned) - Number(!!left.agent.pinned) || rosterRank(left) - rosterRank(right)
    || (right.recent?.updatedAt ?? 0) - (left.recent?.updatedAt ?? 0)
    || left.agent.name.localeCompare(right.agent.name, 'zh-CN')
    || left.agent.id.localeCompare(right.agent.id)
  const items = agents.map(agent => buildItem(agent, byAgent.get(agent.id) ?? [], positions)).sort(compare)
  return {
    active: items.filter(item => employeeAgentBlock(item.agent) !== 'disabled'),
    disabled: items.filter(item => employeeAgentBlock(item.agent) === 'disabled'),
  }
}

/** 点助手行时打开哪一段会话：先待我回答，再未读，最后才是最近的会话。 */
export function rosterTarget(item: Pick<EmployeeRosterItem, 'waiting' | 'unread' | 'recent'>, unreadOnly = false): DigitalEmployeeConversation | undefined {
  if (unreadOnly) return item.waiting && item.unread.includes(item.waiting) ? item.waiting : item.unread[0]
  return item.waiting ?? item.unread[0] ?? item.recent
}

export interface EmployeeRosterMatch {
  item: EmployeeRosterItem
  /** 名册行上显示的摘要会话；没有历史时为空。 */
  target?: DigitalEmployeeConversation
  /** 助手名没有命中、靠会话标题或摘要命中：只显示命中的那几段会话。 */
  matched: boolean
}

/**
 * 名册检索：助手名命中时保留它的全部会话；否则只留标题或摘要命中的会话。
 * 「仅看未读」先过一遍未读，再套用同样的匹配。
 */
export function matchEmployeeRosterItem(item: EmployeeRosterItem, query: string, unreadOnly: boolean): EmployeeRosterMatch | null {
  const term = query.trim().toLowerCase()
  if (!term || item.agent.name.toLowerCase().includes(term)) {
    if (unreadOnly && !item.unread.length) return null
    return { item, target: item.unread[0] ?? item.latestReply ?? rosterTarget(item, unreadOnly), matched: false }
  }
  const matched = (unreadOnly ? item.unread : item.conversations).filter(conversation => matchesEmployeeConversation(conversation, term))
  if (!matched.length) return null
  return { item: { ...item, conversations: matched }, target: matched[0], matched: true }
}
