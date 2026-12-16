import type { LucideIcon } from 'lucide-react'
import { ClipboardList, FolderOpen, GraduationCap, Map, Network } from 'lucide-react'
import type { DomainEntryKind, ResourceKind, SourceId } from './data/types'

/** 页内分区：id 即锚点，顺序与页顶分区导航一致。 */
export interface MapSection {
  id: string
  label: string
  icon: LucideIcon
}

export const MAP_SECTIONS: readonly MapSection[] = [
  { id: 'overview', label: '总览', icon: Map },
  { id: 'work', label: '工作地图', icon: ClipboardList },
  { id: 'domain', label: '领域地图', icon: Network },
  { id: 'growth', label: '成长路径', icon: GraduationCap },
  { id: 'resources', label: '资料索引', icon: FolderOpen },
]

/** 作战总图上五大类的短名；完整大类名以数据为准。 */
export const CATEGORY_SHORT_LABELS: Readonly<Record<string, string>> = {
  'work-c1': '准入质量',
  'work-c2': '可用性能力',
  'work-c3': '问题与需求',
  'work-c4': '保障与变更',
  'work-c5': '连接与赋能',
}

export function categoryShortLabel(categoryId: string, fallback: string): string {
  return CATEGORY_SHORT_LABELS[categoryId] ?? fallback
}

/** 出处短标签，完整标题与版本见资料登记表。 */
export const SOURCE_SHORT_LABELS: Record<SourceId, string> = {
  'checklist-v2': '工作 Checklist v2.0',
  'ppt-duty-v13': '职责汇报 V1.3',
  'ppt-org-v13': '组织运作 V1.3',
  'plan-metaerp': '培养计划',
  'team-space': '团队空间',
  'itsm-map': '变更知识地图',
}

/** 领域地图的四条泳道，按「业务 → 承载 → 时刻 → 风险」排列。 */
export const DOMAIN_LANES: ReadonlyArray<{ kind: DomainEntryKind; label: string; hint: string }> = [
  { kind: 'flow', label: '业务流', hint: '领域里跑着哪些业务' },
  { kind: 'product', label: '产品线', hint: '由哪些产品承载' },
  { kind: 'moment', label: '关键时刻', hint: '什么时候压力最大' },
  { kind: 'theme', label: '风险主题', hint: '要提前准备的地方' },
]

export const RESOURCE_KIND_LABELS: Record<ResourceKind, string> = {
  folder: '文件夹',
  file: '文件',
  map: '参考地图',
  system: '工作系统',
}
