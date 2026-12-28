import { sources, status, type Channel, type Kind, type View } from './channelApi'

export const kinds = Object.keys(sources) as Kind[]
export const filters = { configured: '已配置', attention: '待关注' }

export function channelOverview(view: View) {
  const rows = kinds.map(kind => {
    const row = view.channels.find(c => c.kind === kind)
    const agent = view.agents.find(a => a.id === row?.agentId)
    const ready = !!(row?.enabled && agent?.online && row.state === 'connected')
    const connecting = !!(row?.enabled && agent?.online && row.state === 'connecting')
    const problem = !!row?.enabled && !ready && !connecting
    // 最近一次处理的结果与当前连接相互独立，通道重连后可能还没有记录。
    const receipt = row && row.last && Number.isFinite(new Date(row.last).getTime()) && row.outcome
      ? { time: row.last, outcome: row.outcome } : undefined
    const attention = !!row?.enabled && (problem || receipt?.outcome === 'failed' || receipt?.outcome === 'busy')
    return { kind, row, agent, label: status(row, agent), ready, connecting, problem, receipt, attention }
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
