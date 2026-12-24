import { api } from '@/lib/api'
import type { TeamMap, TeamTile } from '../../../../../smbot/src/admin/team-contract'
import { ROLE } from './data'
import { MAP_ROWS, tileById, type MapRow, type MapTile } from './tiles'

function introduction(tile: MapTile) {
  if (tile.ref.kind === 'mission') return ROLE.positioning
  if (tile.ref.kind === 'topic') return tile.ref.stage.desc
  return tile.hint || tile.label
}

/** 首次编辑和恢复默认时复制内置层级。原有清单、出处等由稳定标识关联，无需写进表格。 */
export function defaultMap(): TeamMap {
  return MAP_ROWS.map(row => ({
    id: row.id, label: row.label,
    modules: row.lines.flat().map(module => ({
      id: module.id, label: module.title, note: module.note ?? '',
      tiles: module.tiles.map(tile => ({
        id: tile.id, label: tile.label, description: introduction(tile), links: [], keepDetails: true,
      })),
    })),
  }))
}

function configuredTile(tile: TeamTile, path: string): MapTile {
  const original = tile.keepDetails ? tileById(tile.id) : undefined
  return {
    id: tile.id, label: tile.label, hint: tile.description,
    ref: original?.ref ?? { kind: 'custom' }, index: original?.index,
    detail: { path, description: tile.description, links: tile.links },
    text: [path, tile.label, tile.description, ...tile.links.map(link => link.label),
      original?.label === tile.label && introduction(original) === tile.description ? original.text : ''].join(' '),
  }
}

export function configuredRows(map: TeamMap | null): readonly MapRow[] {
  if (!map) return MAP_ROWS
  return map.map(row => {
    const modules = row.modules.map(module => ({
      id: module.id, title: module.label, note: module.note,
      tiles: module.tiles.map(tile => configuredTile(tile, row.label + ' › ' + module.label)),
    }))
    // 保持内置地图原有的 2+3 排列。更多模块按每行两个排布。
    const lines = []
    for (let i = 0; i < modules.length;) {
      const count = modules.length - i === 3 ? 3 : 2
      lines.push(modules.slice(i, i + count))
      i += count
    }
    return { id: row.id, label: row.label, lines }
  })
}

export async function publishedRows() {
  const { map } = await api<{ map: TeamMap | null }>('GET', '/api/team/map')
  return configuredRows(map)
}
