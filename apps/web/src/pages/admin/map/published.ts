import { api } from '@/lib/api'
import type { TeamMap } from '../../../../../smbot/src/admin/team-contract'
import type { MapRow } from './tiles'

export async function publishedMap(signal?: AbortSignal) {
  const { map } = await api<{ map: TeamMap | null }>('GET', '/api/team/map', undefined, { signal })
  if (map !== null && !Array.isArray(map)) throw new Error('地图加载失败')
  return map
}

export type MapState = undefined | 'failed' | {
  Page: typeof import('./MapPage').default
  parseMapAnchor: typeof import('./anchors').parseMapAnchor
  rows: readonly MapRow[]
}

/** 每个成员工作区各自持有，切页保留，退出时取消。预载和首次点击共用进行中的请求。 */
export function createMapLoader(update: (state: MapState) => void) {
  let pending: AbortController | undefined
  let previous: string | undefined

  async function refresh() {
    if (pending) return
    const request = new AbortController()
    pending = request
    try {
      const [{ default: Page, parseMapAnchor, configuredRows }, map] = await Promise.all([
        import('./MapPage'), publishedMap(request.signal),
      ])
      if (request.signal.aborted) return
      // 内容未变时避免重建条目、搜索索引和已打开的详情。
      const snapshot = JSON.stringify(map)
      if (snapshot === previous) return
      update({ Page, parseMapAnchor, rows: configuredRows(map) })
      previous = snapshot
    } catch {
      if (request.signal.aborted) return
      request.abort()
      previous = undefined
      update('failed')
    } finally {
      if (pending === request) pending = undefined
    }
  }

  function cancel() {
    pending?.abort()
    pending = undefined
  }

  return { refresh, cancel }
}
