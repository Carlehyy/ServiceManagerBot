import { useEffect, useMemo, useState } from 'react'
import { DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import type { MapAnchor } from './anchors'
import { DetailDialog } from './components/DetailDialog'
import { MapRows } from './components/MapRows'
import { MapSearch } from './components/MapSearch'
import { MAP_ROWS, type MapRow } from './tiles'

/** 分区和模块只定位，条目同时展示详情。弹窗内搜索只高亮，不改分享地址。 */
export default function MapPage({ anchor, onTarget, rows = MAP_ROWS }: {
  rows?: readonly MapRow[]
  anchor: MapAnchor | null
  onTarget: (id: string) => void
}) {
  const [flash, setFlash] = useState<string | null>(null)
  const tiles = useMemo(() => new Map(rows.flatMap(row => row.lines.flat().flatMap(module =>
    module.tiles.map(tile => [tile.id, tile] as const)))), [rows])
  const id = anchor?.id
  const kind = anchor?.kind
  const active = anchor?.kind === 'tile' ? anchor.id : null

  useEffect(() => {
    if (id) {
      document.getElementById(id)?.scrollIntoView({ block: kind === 'section' ? 'start' : 'center' })
      setFlash(id)
    }
  }, [id, kind])

  useEffect(() => {
    if (!flash) return
    const timer = window.setTimeout(() => setFlash(null), 2200)
    return () => window.clearTimeout(timer)
  }, [flash])

  const locate = (id: string) => {
    document.getElementById(id)?.scrollIntoView({ block: 'center' })
    setFlash(id)
  }

  return <div className="mx-auto flex min-h-0 w-full max-w-[1180px] flex-col gap-3">
    <div className="flex shrink-0 flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:pr-8">
      <DialogHeader>
        <DialogTitle>作战地图</DialogTitle>
        <DialogDescription className="sr-only">选择条目查看介绍和相关链接</DialogDescription>
      </DialogHeader>
      <MapSearch rows={rows} onPick={locate} />
    </div>
    <div className="min-h-0 overflow-y-auto overscroll-contain p-1">
      <MapRows rows={rows} active={active} flash={flash} onOpen={onTarget} />
    </div>
    <DetailDialog tiles={tiles} tile={active ? tiles.get(active) ?? null : null} onJump={onTarget} onClose={() => onTarget('')} />
  </div>
}

// 成员工作区按需预载整个地图视图，避免将内置资料打入登录页首包。
export { parseMapAnchor } from './anchors'
export { configuredRows } from './configured'
