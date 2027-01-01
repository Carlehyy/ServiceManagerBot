import type { TeamMap, TeamTile } from '../../../../../smbot/src/admin/team-contract'
import { GROWTH, ROLE } from './data'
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

const previousDescriptions = new Map([
  ['boundary-2', '服务经理统筹目标、进展与问题闭环，产品 SRE Leader 与产品团队负责可用性措施的实际落地和技术执行。'],
  ['boundary-4', '流程明确、职责清晰的事务直接对接产品团队，服务经理聚焦复杂专项和无明确责任人的事项。'],
  ['boundary-5', '专业安全技术与问题由安全 COE 或安全专家负责，服务经理与 OCC 协同支撑安全相关统一性事项。'],
])

/** 已发布地图可能复制自旧内置模板。只有标识和原文均相同的字段才采用现行文案。 */
export function mapWithCurrentCopy(map: TeamMap): TeamMap {
  const stage = GROWTH.find(item => item.id === 'growth-s1')
  return map.map(row => ({
    ...row,
    modules: row.modules.map(module => ({
      ...module,
      label: stage && module.id === stage.id && module.label === '一、服务经理职责' ? stage.title : module.label,
      tiles: module.tiles.map(tile => {
        const labelChanged = tile.id === 'growth-t1' && tile.label === 'MetaERP服务经理JD与两次汇报材料'
        const previous = previousDescriptions.get(tile.id)
        const descriptionChanged = previous !== undefined && previous === tile.description
        if (!labelChanged && !descriptionChanged) return tile
        const current = tileById(tile.id)
        if (!current) return tile
        return {
          ...tile,
          label: labelChanged ? current.label : tile.label,
          description: descriptionChanged ? introduction(current) : tile.description,
        }
      }),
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
  return mapWithCurrentCopy(map).map(row => {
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
