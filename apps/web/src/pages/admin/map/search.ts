import { MAP_ROWS, type MapRow } from './tiles'
import { configuredRows } from './configured'
import { publishedMap } from './published'
import { allDomainEntries, allGrowthTopics, allSubcategories } from './links'
import { DOMAIN_LANES, MAP_SECTIONS, categoryShortLabel } from './labels'

export type MapSearchKind = 'section' | 'tile' | 'work' | 'growth' | 'domain'

export interface MapSearchEntry {
  kind: MapSearchKind
  /** 命令面板的匹配文本；带上锚点保证唯一。 */
  value: string
  label: string
  hint: string
  /** 页内锚点，不带 #。 */
  hash: string
}

/** 顶栏全局搜索里的地图条目：分区、工作小类、学习主题、领域条目，按小类与主题的标题和内容匹配。 */
export async function publishedSearchEntries() {
  return buildMapSearchEntries(configuredRows(await publishedMap()))
}

export function buildMapSearchEntries(rows: readonly MapRow[] = MAP_ROWS): MapSearchEntry[] {
  if (rows !== MAP_ROWS) return rows.flatMap<MapSearchEntry>(row => [
    { kind: 'section', value: row.id + ' ' + row.label + ' 作战地图', label: row.label, hint: '作战地图 · 分区', hash: row.id },
    ...row.lines.flat().flatMap(module => module.tiles.map(tile => ({
      kind: 'tile' as const, value: tile.id + ' ' + tile.text, label: tile.label, hint: module.title, hash: tile.id,
    }))),
  ])
  const sections = MAP_SECTIONS.map(({ id, label }) => ({
    kind: 'section' as const,
    value: `${id} ${label} 作战地图`,
    label,
    hint: '作战地图 · 分区',
    hash: id,
  }))
  const subcategories = allSubcategories().map(({ category, sub }) => ({
    kind: 'work' as const,
    value: [sub.id, sub.title, sub.summary, ...sub.items.map(item => item.title)].join(' '),
    label: sub.title,
    hint: `${categoryShortLabel(category.id, category.title)} · ${sub.items.length} 项工作`,
    hash: sub.id,
  }))
  const topics = allGrowthTopics().map(({ stage, topic }) => ({
    kind: 'growth' as const,
    value: [topic.id, topic.title, ...topic.points].join(' '),
    label: topic.title,
    hint: `${stage.title} · 学习主题`,
    hash: topic.id,
  }))
  const domain = allDomainEntries().map(({ domain: { name }, kind, entry }) => ({
    kind: 'domain' as const,
    value: [entry.id, entry.title, ...entry.points].join(' '),
    label: entry.title,
    hint: `${name} · ${DOMAIN_LANES.find(lane => lane.kind === kind)?.label ?? ''}`,
    hash: entry.id,
  }))
  return [...sections, ...subcategories, ...topics, ...domain]
}
