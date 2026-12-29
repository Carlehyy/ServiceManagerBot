import type { Delivery } from './DeliveryDialog'
export type Head = { id: string; urgent: boolean; opened: boolean; title: string; at: number; generation: number | null }
export function noticeOrder(queue: Head[], deliveries: Delivery[], now: number) {
  const rows = [
    ...queue.map((n) => ({
      key: n.id,
      title: n.title,
      kind: n.urgent ? '紧急' : '待办',
      at: n.generation ?? n.at,
      rank: n.urgent ? 0 : n.opened ? 4 : 1,
      unread: !n.opened,
    })),
    ...deliveries.map((d) => ({
      key: d.op,
      title: d.title,
      kind: '成果',
      at: d.due,
      rank: d.seen ? 5 : d.urgent ? 1 : 3,
      unread: !d.seen,
    })),
  ].sort((a, b) => a.rank - b.rank || b.at - a.at)
  if (rows[0]?.kind === '待办' && rows[0].unread) {
    const start = rows.filter((r) => r.rank === 1 && r.kind === '待办' && r.at > now - 300000).at(-1)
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
