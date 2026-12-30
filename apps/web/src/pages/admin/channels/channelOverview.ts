import { sources, type Agent, type Channel, type Kind, type View } from './channelApi'

export const kinds = Object.keys(sources) as Kind[]
export const filters = { configured: '已添加通道', attention: '异常通道' }

export type ChannelRecovery = 'key' | 'wechat' | 'credentials' | 'assistant'

const issues = {
  key: { target: 'key', label: '调用密钥失效', action: '更新调用密钥', detail: '生成新密钥后，请同步更新调用方。' },
  wechat: { target: 'wechat', label: '微信授权过期', action: '重新扫码', detail: '用微信重新扫码并确认，然后保存通道。' },
  credentials: { target: 'credentials', label: '接入凭据失效', action: '检查接入凭据', detail: '核对接入凭据后重新保存。' },
  assistant: { target: 'assistant', label: '助手不可用', action: '更换助手', detail: '请选择一位已启用的助手接收消息。' },
  computer: { target: 'computer', label: '电脑离线', action: '排查电脑', detail: '处理助手所在电脑恢复连接后，才能继续处理消息。' },
  connection: { target: 'credentials', label: '连接异常', action: '检查连接配置', detail: '请检查接入参数、应用权限和网络。' },
} as const

function channelIssue(row?: Channel, agent?: Agent) {
  if (!row?.enabled) return
  if (row.state === 'expired') return row.kind === 'webhook' ? issues.key : row.kind === 'wechat' ? issues.wechat : issues.credentials
  if (!agent) return issues.assistant
  if (!agent.online) return issues.computer
  if (row.state !== 'connected' && row.state !== 'connecting') return issues.connection
}

export function channelTestUnavailable(row: Channel, agent?: Agent) {
  if (row.kind === 'wechat' && row.state === 'expired') return '请先重新扫码并保存通道。'
  if (!agent) return '请先选择一位已启用的处理助手。'
  if (!agent.online) return '请先恢复处理助手所在电脑的连接。'
}

export function channelOverview(view: View) {
  const rows = kinds.map(kind => {
    const row = view.channels.find(c => c.kind === kind)
    const agent = view.agents.find(a => a.id === row?.agentId)
    const ready = !!(row?.enabled && agent?.online && row.state === 'connected')
    const connecting = !!(row?.enabled && agent?.online && row.state === 'connecting')
    const issue = channelIssue(row, agent)
    const problem = !!issue
    const label = issue?.label ?? (!row ? '未配置' : !row.enabled ? '已停用' :
      connecting ? '连接中' : kind === 'webhook' ? '已启用' : '已连接')
    // 最近一次处理的结果与当前连接相互独立，早期汇总可能没有对应明细。
    const receipt = row && row.last && Number.isFinite(new Date(row.last).getTime()) && row.outcome
      ? { time: row.last, outcome: row.outcome } : undefined
    const attention = !!row?.enabled && (problem || receipt?.outcome === 'failed' || receipt?.outcome === 'busy')
    return { kind, row, agent, label, ready, connecting, problem, issue, receipt, attention }
  })
  // 当前连接异常优先于上次处理异常，非异常通道沿用来源顺序。
  const priority = (item: typeof rows[number]) => item.problem ? 0 : item.attention ? 1 : 2
  const configured = rows.filter(item => item.row).sort((a, b) => priority(a) - priority(b))
  return {
    items: rows,
    groups: { configured, attention: configured.filter(item => item.attention) },
    available: rows.filter(item => !item.row),
  }
}

export function channelDefaults(kind: Kind, row?: Channel) {
  const config: Record<string, string> = { ...row?.config }
  if (kind === 'discord') {
    config.allowAllChannels ??= 'true'
    for (const key of ['channelIds', 'userIds']) {
      if (config[key]) config[key] = config[key].replaceAll(',', '\n')
    }
  }
  return { config, agentId: row?.agentId ?? '', model: row?.model ?? '', enabled: row?.enabled ?? false,
    rotate: kind === 'webhook' && row?.state === 'expired' }
}

type ChannelDraft = ReturnType<typeof channelDefaults>

export function changedChannel(initial: ChannelDraft, draft: ChannelDraft) {
  if (initial.agentId !== draft.agentId || initial.model !== draft.model ||
    initial.enabled !== draft.enabled || initial.rotate !== draft.rotate) return true
  const keys = new Set([...Object.keys(initial.config), ...Object.keys(draft.config)])
  return [...keys].some(key => (initial.config[key] ?? '') !== (draft.config[key] ?? ''))
}
