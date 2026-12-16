import { DOMAINS, GROWTH, RESOURCES, ROLE, SOURCES, WORK } from './data'
import type {
  DomainEntry,
  GrowthStage,
  GrowthTopic,
  Partner,
  ResourceEntry,
  ResourceGroup,
  RoleStatement,
  SourceDoc,
  WorkCategory,
  WorkSubcategory,
} from './data/types'
import { categoryShortLabel, DOMAIN_LANES, RESOURCE_KIND_LABELS } from './labels'

/**
 * 作战地图的版式模型：把各部分内容整理成「分区行 → 模块 → 条目」三层。
 * 版式参照变更知识地图——一行一个分区，左侧是竖排的类别条，右侧的淡底模块里平铺条目；
 * 条目的内容与出处仍来自 data/，这里只决定谁和谁排在一起。
 */

/** 条目背后的内容：详情面板按它决定展示什么。 */
export type TileRef =
  | { kind: 'mission'; index: number }
  | { kind: 'statement'; area: 'duty' | 'boundary'; statement: RoleStatement }
  | { kind: 'partner'; partner: Partner }
  | { kind: 'subcategory'; category: WorkCategory; sub: WorkSubcategory }
  | { kind: 'domain'; lane: string; entry: DomainEntry }
  | { kind: 'topic'; stage: GrowthStage; topic: GrowthTopic }
  | { kind: 'resource'; group: ResourceGroup; entry: ResourceEntry }
  | { kind: 'source'; doc: SourceDoc }

export interface MapTile {
  id: string
  label: string
  /** 悬停提示：一句话说明这条内容是什么。 */
  hint?: string
  /** 工作小类的全团队序号。 */
  index?: number
  /** 有地址的条目直接打开原链接，不进详情。 */
  href?: string
  /** 暂无地址的材料：置灰显示，点开只看说明。 */
  pending?: boolean
  /** 关键词筛选时匹配的文本。 */
  text: string
  ref: TileRef
}

export interface MapModule {
  id: string
  title: string
  /** 标题下的小字：模块的完整名称或范围。 */
  note?: string
  /** 模块整体的入口，例如分组所在的团队空间目录。 */
  href?: string
  hrefLabel?: string
  tiles: MapTile[]
}

export interface MapRow {
  id: string
  label: string
  /** 行首的一句定位说明。 */
  intro?: string
  /** 模块按行排开：条目多时分几行，每行的模块并排。 */
  lines: MapModule[][]
  /** 模块的最小宽度（像素）：决定宽屏下一行最多并排几个模块，窗口变窄时据此换行。 */
  basis: number
  /** 辅助色：用于补充说明性质的分区。 */
  alt?: boolean
}

const text = (...parts: string[]) => parts.filter(Boolean).join(' ')

/** 模块最小宽度的几档：两列并排的行用宽的，四个模块同排的行用窄的。 */
const BASIS = { pair: 384, triple: 320, quad: 216 }

const statementTiles = (area: 'duty' | 'boundary', statements: RoleStatement[]): MapTile[] => statements.map(statement => ({
  id: statement.id,
  label: statement.title,
  hint: statement.text,
  text: text(statement.title, statement.text),
  ref: { kind: 'statement', area, statement },
}))

const roleRow: MapRow = {
  id: 'overview',
  label: '岗位使命',
  intro: ROLE.positioning,
  basis: BASIS.pair,
  lines: [
    [
      {
        id: 'role-mission',
        title: '使命',
        tiles: ROLE.mission.map((mission, index) => ({ id: `role-mission-${index + 1}`, label: mission, text: mission, ref: { kind: 'mission', index } })),
      },
      { id: 'role-duty', title: '五项主职责', tiles: statementTiles('duty', ROLE.duties) },
    ],
    [
      { id: 'role-boundary', title: '职责边界', tiles: statementTiles('boundary', ROLE.boundaries) },
      {
        id: 'role-partner',
        title: '协作方',
        tiles: ROLE.partners.map((partner, index) => ({
          id: `role-partner-${index + 1}`,
          label: partner.role,
          hint: partner.duty,
          text: text(partner.role, partner.duty),
          ref: { kind: 'partner', partner },
        })),
      },
    ],
  ],
}

const workModules = (): MapModule[] => WORK.map<MapModule>(category => ({
  id: category.id,
  title: categoryShortLabel(category.id, category.title),
  note: category.title,
  tiles: category.subcategories.map(sub => ({
    id: sub.id,
    label: sub.title,
    hint: sub.summary,
    index: sub.index,
    text: text(sub.title, sub.summary, ...sub.practices, ...sub.items.flatMap(item => [item.title, item.detail])),
    ref: { kind: 'subcategory', category, sub },
  })),
}))

const workRow: MapRow = {
  id: 'work',
  label: '工作地图',
  basis: BASIS.triple,
  // 条目标题最长的「可用性能力」与「准入质量」同排，各分到更多宽度；其余三类同排。
  lines: [workModules().slice(0, 2), workModules().slice(2)],
}

const domainRow = (): MapRow => {
  const domain = DOMAINS[0]
  return {
    id: 'domain',
    label: '领域地图',
    intro: `${domain.name}：${domain.summary}`,
    basis: BASIS.quad,
    lines: [[...DOMAIN_LANES.map<MapModule>(({ kind, label, hint }) => ({
      id: `domain-${kind}`,
      title: label,
      note: hint,
      tiles: domain[`${kind}s`].map(entry => ({
        id: entry.id,
        label: entry.title,
        hint: entry.points[0],
        text: text(entry.title, ...entry.points),
        ref: { kind: 'domain', lane: label, entry },
      })),
    }))]],
  }
}

const growthRow: MapRow = {
  id: 'growth',
  label: '成长路径',
  basis: BASIS.quad,
  lines: [[...GROWTH.map<MapModule>(stage => ({
    id: stage.id,
    title: stage.title,
    note: stage.desc,
    tiles: stage.topics.map(topic => ({
      id: topic.id,
      label: topic.title,
      hint: topic.points[0],
      text: text(topic.title, ...topic.points),
      ref: { kind: 'topic', stage, topic },
    })),
  }))]],
}

const groupModule = (id: string): MapModule => {
  const group = RESOURCES.find(item => item.id === id)
  if (!group) throw new Error(`资料分组不存在：${id}`)
  return {
    id: group.id,
    title: group.title,
    href: group.url,
    hrefLabel: group.urlLabel,
    tiles: group.entries.map(entry => ({
      id: entry.id,
      label: entry.title,
      hint: entry.note,
      href: entry.url,
      pending: !entry.url,
      text: text(entry.title, entry.note, RESOURCE_KIND_LABELS[entry.kind]),
      ref: { kind: 'resource', group, entry },
    })),
  }
}

const resourcesRow: MapRow = {
  id: 'resources',
  label: '资料索引',
  basis: BASIS.pair,
  // 条目标题最长的两组各占半行；其余按用途两两同排。
  lines: [
    ['res-role', 'res-c1'].map(groupModule),
    ['res-c2', 'res-c3'].map(groupModule),
    ['res-c4', 'res-c5'].map(groupModule),
    ['res-plan', 'res-entry'].map(groupModule),
  ],
}

const sourcesRow: MapRow = {
  id: 'sources',
  label: '资料来源',
  basis: BASIS.quad,
  alt: true,
  lines: [[{
    id: 'source-list',
    title: '地图内容引用的材料',
    tiles: SOURCES.map(doc => ({
      id: `source-${doc.id}`,
      label: text(doc.title, doc.version),
      hint: doc.note,
      pending: true,
      text: text(doc.title, doc.version),
      ref: { kind: 'source', doc },
    })),
  }]],
}

/** 页面上的分区行，自上而下。 */
export const MAP_ROWS: readonly MapRow[] = [roleRow, workRow, domainRow(), growthRow, resourcesRow, sourcesRow]

const TILES: MapTile[] = MAP_ROWS.flatMap(row => row.lines.flat().flatMap(module => module.tiles))
const TILE_BY_ID = new Map(TILES.map(tile => [tile.id, tile]))

export const allTiles = (): MapTile[] => TILES
export const tileById = (id: string): MapTile | undefined => TILE_BY_ID.get(id)

/**
 * 条目方块的最小列宽：让最长的标题折成两行也放得下（正文 14px，一个汉字占一格）。
 * 带序号的工作条目再留出序号的位置，否则文字会被挤到第三行而截断。
 */
export function tileMinWidth(label: string, indexed = false): number {
  const perLine = Math.ceil(label.length / 2)
  return Math.max(96, perLine * 14 + 26 + (indexed ? 24 : 0))
}

/** 模块里条目的网格：按最宽的一条定列宽，放得下几列就排几列。 */
export function moduleGrid(module: MapModule): string {
  const min = Math.max(...module.tiles.map(tile => tileMinWidth(tile.label, tile.index !== undefined)))
  return `repeat(auto-fill, minmax(min(100%, ${min}px), 1fr))`
}

/** 同一行里按内容分宽：标题长的模块分到更多宽度。 */
export function moduleGrow(module: MapModule): number {
  const longest = Math.max(0, ...module.tiles.map(tile => tile.label.length))
  return Math.max(2, Math.min(6, longest / 6))
}
