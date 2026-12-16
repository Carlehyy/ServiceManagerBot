import { DOMAINS, GROWTH, RESOURCES, SOURCES, WORK } from './data'
import type {
  DomainData,
  DomainEntry,
  DomainEntryKind,
  GrowthStage,
  GrowthTopic,
  ResourceGroup,
  SourceDoc,
  SourceRef,
  WorkCategory,
  WorkSubcategory,
} from './data/types'
import { SOURCE_SHORT_LABELS } from './labels'

export interface SubcategoryRef {
  category: WorkCategory
  sub: WorkSubcategory
}

export interface DomainEntryRef {
  domain: DomainData
  kind: DomainEntryKind
  entry: DomainEntry
}

export interface GrowthTopicRef {
  stage: GrowthStage
  topic: GrowthTopic
}

const DOMAIN_KINDS: readonly DomainEntryKind[] = ['flow', 'product', 'moment', 'theme']

const SUBCATEGORIES: SubcategoryRef[] = WORK.flatMap(category => category.subcategories.map(sub => ({ category, sub })))
const SUBCATEGORY_BY_ID = new Map(SUBCATEGORIES.map(ref => [ref.sub.id, ref]))

const DOMAIN_ENTRIES: DomainEntryRef[] = DOMAINS.flatMap(domain =>
  DOMAIN_KINDS.flatMap(kind => domain[`${kind}s`].map(entry => ({ domain, kind, entry }))),
)
const DOMAIN_ENTRY_BY_ID = new Map(DOMAIN_ENTRIES.map(ref => [ref.entry.id, ref]))

const TOPICS: GrowthTopicRef[] = GROWTH.flatMap(stage => stage.topics.map(topic => ({ stage, topic })))
const TOPIC_BY_ID = new Map(TOPICS.map(ref => [ref.topic.id, ref]))

export const allSubcategories = (): SubcategoryRef[] => SUBCATEGORIES
export const subcategoryById = (id: string): SubcategoryRef | undefined => SUBCATEGORY_BY_ID.get(id)
export const allDomainEntries = (): DomainEntryRef[] => DOMAIN_ENTRIES
export const domainEntryById = (id: string): DomainEntryRef | undefined => DOMAIN_ENTRY_BY_ID.get(id)
export const allGrowthTopics = (): GrowthTopicRef[] => TOPICS
export const growthTopicById = (id: string): GrowthTopicRef | undefined => TOPIC_BY_ID.get(id)
export const sourceDocs = (): SourceDoc[] => SOURCES

/** 反向关联：哪些学习主题、领域条目和资料分组引用了这个工作小类。 */
export function workBackRefs(subId: string): { growth: GrowthTopicRef[]; domain: DomainEntryRef[]; resources: ResourceGroup[] } {
  return {
    growth: TOPICS.filter(ref => ref.topic.workRefs.includes(subId)),
    domain: DOMAIN_ENTRIES.filter(ref => ref.entry.workRefs.includes(subId)),
    resources: RESOURCES.filter(group => group.entries.some(entry => entry.workRefs.includes(subId))),
  }
}

export function categoryItemCount(category: WorkCategory): number {
  return category.subcategories.reduce((sum, sub) => sum + sub.items.length, 0)
}

/** 形如 A23—A24、B6、B8—B9 的页码标记。 */
const PAGE_LOC = /^[AB]\d+(?:[—–~至][AB]?\d+)?(?:、[AB]?\d+(?:[—–~至][AB]?\d+)?)*$/

/** 把材料页码标记转成读者能懂的说法：A23—A24 → 第 23—24 页；其他定位原样保留。 */
function formatLoc(loc: string): string {
  if (!PAGE_LOC.test(loc)) return loc
  const pages = loc.match(/\d+(?:[—–~至][AB]?\d+)?/g) ?? []
  return `第 ${pages.map(page => page.replace(/[AB]/g, '')).join('、')} 页`
}

export function sourceLabel(ref: SourceRef): string {
  const name = SOURCE_SHORT_LABELS[ref.doc]
  const loc = formatLoc(ref.loc)
  // 定位本身已经写了资料名（如「培养计划 · 第4讲」）时不再重复前缀。
  if (loc.startsWith(name)) return loc
  return loc === ref.loc ? `${name} · ${loc}` : `${name} ${loc}`
}
