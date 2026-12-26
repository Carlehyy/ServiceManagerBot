import { sources, status, type Channel, type Kind, type View } from './channelApi'

export const kinds = Object.keys(sources) as Kind[]
export const filters = { all: '全部', configured: '已配置', attention: '待关注', new: '未接入' }

export function channelOverview(view: View) {
  const rows = kinds.map(kind => {
    const row = view.channels.find(c => c.kind === kind)
    const agent = view.agents.find(a => a.id === row?.agentId)
    const ready = !!(row?.enabled && agent?.online && row.state === 'connected')
    const connecting = !!(row?.enabled && agent?.online && row.state === 'connecting')
    const problem = !!row?.enabled && !ready && !connecting
    // 最近一次处理的结果与当前连接相互独立，通道重连后可能还没有记录。
    const receipt = row?.enabled && row.last && Number.isFinite(new Date(row.last).getTime()) && row.outcome
      ? { time: row.last, outcome: row.outcome } : undefined
    const attention = problem || receipt?.outcome === 'failed' || receipt?.outcome === 'busy'
    return { kind, row, agent, label: status(row, agent), ready, connecting, problem, receipt, attention }
  })
  const configured = rows.filter(item => item.row)
  const unconfigured = rows.filter(item => !item.row)
  const enabled = configured.filter(item => item.row?.enabled)
  const recent = enabled.flatMap(({ kind, receipt }) => receipt ? [{ kind, ...receipt }] : [])
    .sort((a, b) => b.time - a.time).slice(0, 3)
  return {
    groups: { all: [...configured, ...unconfigured], configured, attention: enabled.filter(item => item.attention), new: unconfigured },
    recent, enabled: enabled.length, ready: enabled.filter(item => item.ready).length,
    connecting: enabled.filter(item => item.connecting).length,
    issues: enabled.filter(item => item.problem).length,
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
