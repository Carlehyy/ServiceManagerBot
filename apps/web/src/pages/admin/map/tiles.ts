import { DOMAINS, GROWTH, ROLE, WORK } from './data'
import type {
  DomainEntry,
  GrowthStage,
  GrowthTopic,
  Partner,
  RoleStatement,
  WorkCategory,
  WorkSubcategory,
} from './data/types'
import { categoryShortLabel, DOMAIN_LANES } from './labels'

/**
 * 作战地图的版式模型：把各部分内容整理成「分区行 → 模块 → 条目」三层。
 * 版式参照变更知识地图——一行一个分区，左侧是竖排的类别条，右侧的淡底模块里平铺条目；
 * 条目的内容与出处仍来自 data/，这里只决定谁和谁排在一起、各占多宽。
 * 资料与出处不单独成分区：资料入口收在对应工作条目的详情里，出处收在每条详情的末尾。
 */

/** 条目背后的内容：详情面板按它决定展示什么。 */
export type TileRef =
  | { kind: 'custom' }
  | { kind: 'mission'; index: number }
  | { kind: 'statement'; area: 'duty' | 'boundary'; statement: RoleStatement }
  | { kind: 'partner'; partner: Partner }
  | { kind: 'subcategory'; category: WorkCategory; sub: WorkSubcategory }
  | { kind: 'domain'; lane: string; entry: DomainEntry }
  | { kind: 'topic'; stage: GrowthStage; topic: GrowthTopic }

export interface MapTile {
  id: string
  label: string
  /** 悬停提示：一句话说明这条内容是什么。 */
  hint?: string
  /** 工作小类的全团队序号。 */
  index?: number
  /** 关键词筛选时匹配的文本。 */
  text: string
  detail?: { path: string; description: string; links: { label: string; url: string }[] }
  ref: TileRef
}

export interface MapModule {
  id: string
  title: string
  /** 标题后的一句短说明：放得下就显示，放不下截断，悬停看全文。 */
  note?: string
  tiles: MapTile[]
}

export interface MapRow {
  id: string
  label: string
  /** 模块按行排开：条目多时分几行，每行的模块并排。 */
  lines: MapModule[][]
}

const text = (...parts: string[]) => parts.filter(Boolean).join(' ')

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
  // 条目多的两大类同排，其余三类同排。
  lines: [workModules().slice(0, 2), workModules().slice(2)],
}

const domainRow = (): MapRow => {
  const domain = DOMAINS[0]
  const lanes = DOMAIN_LANES.map<MapModule>(({ kind, label, hint }) => ({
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
  }))
  return { id: 'domain', label: '领域地图', lines: [lanes.slice(0, 2), lanes.slice(2)] }
}

const growthRow = (): MapRow => {
  const stages = GROWTH.map<MapModule>(stage => ({
    id: stage.id,
    title: stage.title,
    tiles: stage.topics.map(topic => ({
      id: topic.id,
      label: topic.title,
      hint: topic.points[0],
      text: text(topic.title, ...topic.points),
      ref: { kind: 'topic', stage, topic },
    })),
  }))
  return { id: 'growth', label: '成长路径', lines: [stages.slice(0, 2), stages.slice(2)] }
}

/** 页面上的分区行，自上而下。 */
export const MAP_ROWS: readonly MapRow[] = [roleRow, workRow, domainRow(), growthRow()]

const TILES: MapTile[] = MAP_ROWS.flatMap(row => row.lines.flat().flatMap(module => module.tiles))
const TILE_BY_ID = new Map(TILES.map(tile => [tile.id, tile]))

export const allTiles = (): MapTile[] => TILES
export const tileById = (id: string): MapTile | undefined => TILE_BY_ID.get(id)

const TILE_GAP = 10
const TILE_PADDING = 22
/** 工作条目前面的序号：两位数字加上与标题的间距。 */
const INDEX_WIDTH = 22
const MODULE_PADDING = 20
/** 文字宽度只是估算，每个条目再留一点余量，免得差一两像素就把单行标题挤成两行。 */
const TILE_SLACK = 6

/**
 * 14px 字号下的单字宽度，按浏览器实测取近似值：汉字 14px；
 * 字母数字在 5–11px 之间，大写偏宽、小写与数字居中，按大写 10、小写 8、数字 9、其余符号 5 估算。
 */
const charWidth = (char: string) => {
  const code = char.charCodeAt(0)
  if (code > 0x2e7f) return 14
  if (code >= 65 && code <= 90) return 10
  if (code >= 97 && code <= 122) return 8
  if (code >= 48 && code <= 57) return 9
  return 5
}

/** 条目文字单行排开时的宽度；只用于伸缩的估算，实际宽度由浏览器排版决定。 */
export function tileTextWidth(tile: MapTile): number {
  const chars = Array.from(tile.label)
  return Math.ceil(chars.reduce((sum, char) => sum + charWidth(char), 0) + TILE_PADDING + (tile.index !== undefined ? INDEX_WIDTH : 0))
}

/**
 * 条目在模块里的伸缩：伸展权重取单行文字宽，行内有富余时按文字长短分摊；
 * 最小宽度略高于单行文字宽的一半，放不下时文字折成两行而不是被挤出去。
 */
export function tileFlex(tile: MapTile): { grow: number; minWidth: number } {
  const natural = tileTextWidth(tile)
  return { grow: natural, minWidth: Math.ceil(natural / 2) + TILE_SLACK }
}

/** 模块在一行里的伸缩：基准与伸展权重都取条目单行排开的总宽（含余量），同一行放不下时按条目多少分摊增减。 */
export function moduleBasis(module: MapModule): number {
  return module.tiles.reduce((sum, tile) => sum + tileTextWidth(tile) + TILE_SLACK, TILE_GAP * (module.tiles.length - 1)) + MODULE_PADDING
}
