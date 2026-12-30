import type { Delivery } from './DeliveryDialog'
export type Head = { id: string; urgent: boolean; opened: boolean; decision: boolean; title: string; at: number; generation: number | null }
export function noticeOrder(queue: Head[], deliveries: Delivery[], now: number) {
  const rows = [
    ...queue.map((n) => ({
      key: n.id,
      title: n.title,
      kind: n.urgent ? '紧急' : n.decision ? '待决策' : '待办',
      decision: n.decision,
      at: n.generation ?? n.at,
      rank: n.urgent ? 0 : n.opened ? 4 : n.decision ? 1 : 2,
      unread: !n.opened,
    })),
    ...deliveries.map((d) => ({
      key: d.op,
      title: d.title,
      kind: '成果',
      decision: false,
      at: d.due,
      rank: d.seen ? 5 : 3,
      unread: !d.seen,
    })),
  ].sort((a, b) => a.rank - b.rank || b.at - a.at)
  if (rows[0]?.rank === 1 && rows[0].kind !== '成果') {
    const start = rows.filter((r) => r.rank === 1 && r.kind !== '成果' && r.at > now - 300000).at(-1)
    if (start) rows.unshift(...rows.splice(rows.indexOf(start), 1))
  }
  return rows
}

export function waitLabel(elapsed: number) {
  const minutes = Math.floor(elapsed / 60000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return minutes + ' 分钟前'
  if (minutes < 1440) return Math.floor(minutes / 60) + ' 小时前'
  return Math.floor(minutes / 1440) + ' 天前'
}

export function noticeSummary(rows: ReturnType<typeof noticeOrder>) {
  const decisions = rows.filter(row => row.decision).length
  const deliveries = rows.filter(row => row.kind === '成果').length
  const other = rows.length - decisions - deliveries
  const groups = [['待决策', decisions], ['待办', other], ['成果', deliveries]] as const
  const present = groups.filter(([, count]) => count > 0)
  const label = (present.length === 1 ? present[0]![0] : '提醒') + ' ' + rows.length + ' 条'
  return { label, breakdown: present.map(([name, count]) => name + ' ' + count).join(' · ') }
}
