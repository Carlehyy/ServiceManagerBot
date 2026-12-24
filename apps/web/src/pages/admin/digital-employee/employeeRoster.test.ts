import { describe, expect, it } from 'vitest'
import type { DigitalEmployeeAgent, DigitalEmployeeConversation } from './digitalEmployeeApi'
import { isContinuationNotice, normalizeConversationTitle } from './digitalEmployeeFlow'
import { islandRoster, employeeAgentBlock, employeeAgentBlockText, employeeRoster, matchEmployeeRosterItem, rosterTarget } from './employeeRoster'

function agent(id: string, name = id, overrides: Partial<DigitalEmployeeAgent> = {}): DigitalEmployeeAgent {
  return { id, name, ...overrides }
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

describe('助手现在能不能对话', () => {
  it('启用且电脑在线时可用；停用优先于电脑离线；两个新字段都缺省时按可用处理', () => {
    expect(employeeAgentBlock(agent('a'))).toBeNull()
    expect(employeeAgentBlock(agent('a', 'a', { enabled: true, online: true }))).toBeNull()
    expect(employeeAgentBlock(agent('a', 'a', { online: false }))).toBe('host_offline')
    expect(employeeAgentBlock(agent('a', 'a', { enabled: false }))).toBe('disabled')
    expect(employeeAgentBlock(agent('a', 'a', { enabled: false, online: false }))).toBe('disabled')
    // 服务端还没更新时只有旧字段：仍按停用处理。
    expect(employeeAgentBlock(agent('a', 'a', { offline: true }))).toBe('disabled')
    expect(employeeAgentBlock(undefined)).toBe('disabled')
    expect(employeeAgentBlock(null)).toBe('disabled')
  })

  it('只读说明分三种：自己的助手、同事共享的助手、电脑没连上', () => {
    expect(employeeAgentBlockText(agent('a', '甲'), 'disabled')).toBe('助手已停用，重新启用后可以继续对话')
    expect(employeeAgentBlockText(agent('s', '乙', { shared: true }), 'disabled')).toBe('助手已被所有者停用，这个会话只能查看')
    expect(employeeAgentBlockText(agent('a', '甲'), 'host_offline')).toBe('助手所在电脑当前未连接，恢复后可以继续对话')
  })
})

describe('名册分组与排序', () => {
  it('已启用的进名册主体、已停用的单独一组；组内按「待我回答 → 有未读 → 最近活动」排列，没有会话的排在后面', () => {
    const agents = [agent('plain', '丙'), agent('idle', '丁'), agent('waiting', '甲'), agent('unread', '乙'), agent('offline', '己', { online: false }), agent('off', '戊', { enabled: false })]
    const conversations = [
      conversation('c-plain', 'plain', 100),
      conversation('c-waiting', 'waiting', 50, { status: 'waiting_input' }),
      conversation('c-unread', 'unread', 10, { lastReplyId: 'u1' }),
      conversation('c-offline', 'offline', 60),
      conversation('c-off', 'off', 999, { lastReplyId: 'x1' }),
    ]
    const roster = employeeRoster(agents, conversations, {})
    expect(roster.active.map(item => item.agent.id)).toEqual(['waiting', 'unread', 'plain', 'offline', 'idle'])
    expect(roster.disabled.map(item => item.agent.id)).toEqual(['off'])
    // 电脑离线只标状态，不沉底也不移出主体。
    expect(roster.active.find(item => item.agent.id === 'offline')?.recent?.id).toBe('c-offline')
    expect(roster.disabled[0]?.recent?.id).toBe('c-off')
  })

  it('同一个助手的多段会话分别保留待答、运行与全部未读；点助手行先打开待答，再未读，最后才是最近的会话', () => {
    const conversations = [
      conversation('running', 'a', 500, { status: 'running', lastReplyId: 'r1' }),
      conversation('waiting-new', 'a', 400, { status: 'waiting_input', lastReplyId: 'w2' }),
      conversation('waiting-old', 'a', 300, { status: 'waiting_input', lastReplyId: 'w1' }),
      conversation('unread', 'a', 200, { lastReplyId: 'u1', preview: '一条尚未阅读的回复' }),
    ]
    const positions = { running: 'r1', 'waiting-new': 'w2', 'waiting-old': 'w1', unread: '' }
    const [item] = employeeRoster([agent('a')], conversations, positions).active
    expect(item.waiting?.id).toBe('waiting-new')
    expect(item.running).toBe(true)
    expect(item.unread.map(entry => entry.id)).toEqual(['unread'])
    expect(rosterTarget(item)?.id).toBe('waiting-new')
    expect(rosterTarget(item, true)?.id).toBe('unread')
    expect(item.conversations.map(entry => entry.id)).toEqual(['running', 'waiting-new', 'waiting-old', 'unread'])
  })

  it('名下的会话按最近活动在前，不依赖传入顺序；同一时刻按 id 稳定排列', () => {
    const shuffled = [conversation('b', 'a', 100), conversation('z', 'a', 300), conversation('a', 'a', 100), conversation('m', 'a', 200)]
    const [item] = employeeRoster([agent('a')], shuffled, {}).active
    expect(item.conversations.map(entry => entry.id)).toEqual(['z', 'm', 'a', 'b'])
    expect(item.recent?.id).toBe('z')
  })

  it('没有会话的助手也留在名册里，互相之间按名称（拼音）稳定排列；排在所有有历史的助手后面', () => {
    const roster = employeeRoster([agent('2', '乙'), agent('3', '丙'), agent('1', '甲'), agent('9', '丁', { enabled: true })], [conversation('c', '9', 5)], {})
    // 丙（bǐng）< 甲（jiǎ）< 乙（yǐ）；有历史的「丁」虽然最近活动很早，仍排在没有会话的前面。
    expect(roster.active.map(item => [item.agent.id, item.recent?.id, rosterTarget(item)?.id])).toEqual([['9', 'c', 'c'], ['3', undefined, undefined], ['1', undefined, undefined], ['2', undefined, undefined]])
  })
})

describe('名册检索', () => {
  const conversations = [
    conversation('recent', 'writer', 300, { title: '最近讨论', preview: '最新进度', lastReplyId: 'r3' }),
    conversation('waiting', 'writer', 200, { title: '材料问答', preview: '请补充受众', status: 'waiting_input', lastReplyId: 'r2' }),
    conversation('unread', 'writer', 100, { title: '周报', preview: '新的周报回复', lastReplyId: 'r1' }),
  ]
  const positions = { recent: 'r3', waiting: 'r2', unread: '' }
  const item = () => employeeRoster([agent('writer', '写作助手')], conversations, positions).active[0]!

  it('助手名命中时保留它的全部会话，并优先打开未读会话', () => {
    const byName = matchEmployeeRosterItem(item(), ' 写作 ', false)
    expect(byName?.matched).toBe(false)
    expect(byName?.target?.id).toBe('unread')
    expect(byName?.item.conversations).toHaveLength(3)
    expect(matchEmployeeRosterItem(item(), '', true)?.target?.id).toBe('unread')

    const withoutWaiting = employeeRoster([agent('writer', '写作助手')], [conversations[0]!, conversations[2]!], positions).active[0]!
    expect(matchEmployeeRosterItem(withoutWaiting, '', false)?.target?.id).toBe('unread')
    const recentOnly = employeeRoster([agent('writer', '写作助手')], [conversations[0]!], positions).active[0]!
    expect(matchEmployeeRosterItem(recentOnly, '', false)?.target?.id).toBe('recent')
  })

  it('标题或摘要命中时只留命中的会话并直达那一段；未读筛选不会命中已读会话', () => {
    const byTitle = matchEmployeeRosterItem(item(), '材料问答', false)
    expect(byTitle?.matched).toBe(true)
    expect(byTitle?.target?.id).toBe('waiting')
    expect(byTitle?.item.conversations.map(entry => entry.id)).toEqual(['waiting'])
    expect(matchEmployeeRosterItem(item(), '最新进度', false)?.target?.id).toBe('recent')
    expect(matchEmployeeRosterItem(item(), '新的周报', false)?.target?.id).toBe('unread')
    expect(matchEmployeeRosterItem(item(), '材料问答', true)).toBeNull()
    expect(matchEmployeeRosterItem(item(), '写作助手', true)?.target?.id).toBe('unread')
    expect(matchEmployeeRosterItem(item(), '不存在的词', false)).toBeNull()
    // 命中只影响这一次的结果，不改名册里的原始列表。
    expect(item().conversations).toHaveLength(3)
  })

  it('姓名搜索不区分大小写；还没有会话的助手按名字能搜到，但在「仅看未读」里不出现', () => {
    const [english] = employeeRoster([agent('english', 'Writer')], [], {}).active
    expect(english).toBeDefined()
    expect(matchEmployeeRosterItem(english!, 'writer', false)).toMatchObject({ matched: false, target: undefined })
    expect(matchEmployeeRosterItem(english!, '', true)).toBeNull()
    expect(matchEmployeeRosterItem(english!, 'writer', true)).toBeNull()
    expect(matchEmployeeRosterItem(english!, '会话', false)).toBeNull()
  })

  it('仅看未读时先打开未读的待答会话，已读的待答会话不算未读', () => {
    const mixed = employeeRoster([agent('a')], [
      conversation('read-waiting', 'a', 300, { status: 'waiting_input', lastReplyId: 'w1' }),
      conversation('unread-plain', 'a', 200, { lastReplyId: 'u1' }),
    ], { 'read-waiting': 'w1', 'unread-plain': '' }).active[0]!
    expect(matchEmployeeRosterItem(mixed, '', true)?.target?.id).toBe('unread-plain')
    const unreadWaiting = employeeRoster([agent('a')], [
      conversation('unread-waiting', 'a', 300, { status: 'waiting_input', lastReplyId: 'w2' }),
      conversation('unread-plain', 'a', 200, { lastReplyId: 'u1' }),
    ], { 'unread-waiting': '', 'unread-plain': '' }).active[0]!
    expect(matchEmployeeRosterItem(unreadWaiting, '', true)?.target?.id).toBe('unread-waiting')
  })
})

describe('会话标题与接续说明', () => {
  it('标题折成单行并去掉首尾空白；空白、超长或含无效字符时给出原因', () => {
    expect(normalizeConversationTitle('  季度\n 复盘\t ')).toEqual({ ok: true, title: '季度 复盘' })
    expect(normalizeConversationTitle('')).toEqual({ ok: false, error: '请输入会话标题' })
    expect(normalizeConversationTitle(' \n\t ')).toEqual({ ok: false, error: '请输入会话标题' })
    expect(normalizeConversationTitle('字'.repeat(121))).toEqual({ ok: false, error: '标题最多 120 个字符' })
    expect(normalizeConversationTitle('字'.repeat(120))).toEqual({ ok: true, title: '字'.repeat(120) })
    // 长度按字符（码点）计：120 个扩展区汉字也是合法标题。
    expect(normalizeConversationTitle('𠮷'.repeat(120))).toEqual({ ok: true, title: '𠮷'.repeat(120) })
    expect(normalizeConversationTitle('标题\u0000')).toEqual({ ok: false, error: '标题包含无效字符' })
  })

  it('只认服务端写下的接续说明；授权提示与其它运行说明不算', () => {
    expect(isContinuationNotice('已为助手接续此前 6 轮对话的上下文')).toBe(true)
    expect(isContinuationNotice('已为助手接续此前 1 轮对话的上下文')).toBe(true)
    expect(isContinuationNotice('助手请求执行需要授权的操作（如读写文件、运行命令），已按安全设置自动拒绝')).toBe(false)
    expect(isContinuationNotice('已为助手接续此前 轮对话的上下文')).toBe(false)
    expect(isContinuationNotice('已为助手接续此前 2 轮对话的上下文，另有内容')).toBe(false)
    expect(isContinuationNotice('')).toBe(false)
    expect(isContinuationNotice(null)).toBe(false)
    expect(isContinuationNotice(undefined)).toBe(false)
  })
})

it('灵动岛隐藏停用助手及其会话，保留离线电脑和共享助手，重新启用后恢复', () => {
  const agents = [
    agent('disabled', '已停用', { enabled: false, online: true }),
    agent('legacy', '旧版停用', { offline: true }),
    agent('offline', '暂时离线', { enabled: true, online: false }),
    agent('shared', '共享', { shared: true }),
  ]
  const items = agents.map(a => conversation(a.id, a.id, 1))
  const visible = islandRoster(agents)
  expect(visible.agents.map(a => a.id)).toEqual(['offline', 'shared'])
  expect(items.filter(visible.includesConversation).map(c => c.id)).toEqual(['offline', 'shared'])
  expect(islandRoster([]).agents).toEqual([])
  expect(islandRoster([{ ...agents[0], enabled: true }]).includesConversation(items[0])).toBe(true)
  expect(employeeRoster(agents, items, {}).disabled).toHaveLength(2)
})

it('已读回复更晚时仍优先进入最新未读，助手固定优先于活动状态', () => {
  const items = employeeRoster([agent('a'),agent('p','固定',{pinned:true})], [
    conversation('most-recent','a',99,{replyAt:90,lastReplyId:'known'}),
    conversation('unread','a',70,{replyAt:70,manualUnread:'explicit'}),
    conversation('older','a',80,{replyAt:50,lastReplyId:'unknown'}),
  ], {'most-recent':'known'}).active
  expect(items[0]?.agent.id).toBe('p')
  expect(items[1]?.latestReply?.replyAt).toBe(90)
  expect(matchEmployeeRosterItem(items[1]!, '', false)?.target?.id).toBe('unread')
})
