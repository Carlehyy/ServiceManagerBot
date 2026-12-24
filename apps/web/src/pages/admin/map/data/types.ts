/**
 * 作战地图的内容结构。
 *
 * 此处描述内置地图及其补充资料。管理员发布的地图由 team-contract.ts 校验。
 * 三条硬约束写进了类型与测试：
 * - 每条内容都带出处（sources），能在资料登记表（sources.ts）里找到；
 * - 材料没写的不补写：facts 里没有的键就不显示，拿不准的写进 pending；
 * - 不出现个人姓名、工号与课程排期，协作方一律写角色。
 */

/** 资料登记表的键；页面上展示的标题与版本见 sources.ts。 */
export type SourceId = 'checklist-v2' | 'ppt-duty-v13' | 'ppt-org-v13' | 'plan-metaerp' | 'team-space' | 'itsm-map'

export interface SourceRef {
  doc: SourceId
  /** 页码、分区或单元格范围，例如「A23」或「大类四 · 重大变更」。 */
  loc: string
}

export interface SourceDoc {
  id: SourceId
  title: string
  version: string
  /** 一句话说明这份资料在地图里承担什么，以及已知的使用限制。 */
  note?: string
}

export interface WorkItem {
  /** 工作内容（Checklist 原文）。 */
  title: string
  /** 工作描述（Checklist 原文）。 */
  detail: string
}

/** 小类层面的工作事实：只收录材料明确写了的，没写的键省略。 */
export interface WorkFacts {
  /** 何时做：材料写明的触发条件与频次。 */
  trigger?: string[]
  /** 与谁协同：材料写明的协作方，写角色不写人名。 */
  collaborators?: string[]
  /** 交付与闭环：材料写明的产出、闭环判据。 */
  deliverables?: string[]
}

export interface WorkSubcategory {
  /** 页内锚点，形如 work-s11；编号与 Checklist 的小类顺序一致。 */
  id: string
  /** 全团队通用的小类序号，1 到 14。 */
  index: number
  /** 小类名（原文）。 */
  title: string
  /** 一句话说清这个小类解决什么；只概括材料已有内容。 */
  summary: string
  items: WorkItem[]
  /** 优秀实践（原文，逐条）。 */
  practices: string[]
  facts?: WorkFacts
  /** 材料未定义或口径待确认的事项。 */
  pending?: string[]
  sources: SourceRef[]
}

export interface WorkCategory {
  /** 页内锚点，形如 work-c4。 */
  id: string
  title: string
  /** 大类目标的一句话概括。 */
  summary: string
  subcategories: WorkSubcategory[]
}

/** 一条带出处的定位或边界表述。 */
export interface RoleStatement {
  id: string
  title: string
  text: string
  /** 口径待确认时说明哪一点尚未定论。 */
  pending?: string
  sources: SourceRef[]
}

export interface Partner {
  /** 协作方的角色或组织，写角色不写人名。 */
  role: string
  /** 对这份工作承担什么。 */
  duty: string
  sources: SourceRef[]
}

export interface RoleData {
  /** 岗位定位的一句话表述。 */
  positioning: string
  /** 使命要点。 */
  mission: string[]
  /** 五项主职责。 */
  duties: RoleStatement[]
  /** 职责边界：哪些要负责，哪些由别的角色承担。 */
  boundaries: RoleStatement[]
  /** 协作方及其职责。 */
  partners: Partner[]
  sources: SourceRef[]
}

export type DomainEntryKind = 'flow' | 'product' | 'moment' | 'theme'

export interface DomainEntry {
  id: string
  title: string
  /** 已核实的内容要点；只能确认框架时，把待补内容写进 pending。 */
  points: string[]
  pending?: string
  /** 口径标记：pending 表示材料之间说法不一（口径待确认），缺省表示材料没写到（待补充）。 */
  pendingTone?: 'pending' | 'todo'
  /** 关联的工作小类（WorkSubcategory.id）。 */
  workRefs: string[]
  sources: SourceRef[]
}

export interface DomainData {
  id: string
  name: string
  summary: string
  /** 整个领域的口径说明：材料之间说法不一或尚未核实的内容，标在泳道之前。 */
  pending?: string
  pendingTone?: 'pending' | 'todo'
  /** 业务流。 */
  flows: DomainEntry[]
  /** 产品线。 */
  products: DomainEntry[]
  /** 关键时刻：例行保障与审视节点。 */
  moments: DomainEntry[]
  /** 风险主题。 */
  themes: DomainEntry[]
  sources: SourceRef[]
}

export interface GrowthTopic {
  /** 页内锚点，形如 growth-s2-t4。 */
  id: string
  title: string
  /** 学习要点（培养计划「培训内容简介」原文）。 */
  points: string[]
  /** 关联的工作小类（WorkSubcategory.id）。 */
  workRefs: string[]
  /** 关联的领域条目（DomainEntry.id）。 */
  domainRefs: string[]
  sources: SourceRef[]
}

export interface GrowthStage {
  /** 页内锚点，形如 growth-s1。 */
  id: string
  title: string
  /** 这一阶段要建立起什么认识。 */
  desc: string
  topics: GrowthTopic[]
}

export type ResourceKind = 'folder' | 'file' | 'map' | 'system'

export interface ResourceEntry {
  id: string
  kind: ResourceKind
  title: string
  /** 一句话说明里面是什么、对应哪类工作。 */
  note: string
  /** 只填写已确认可访问的地址；没有就不填，页面不把它渲染成链接。 */
  url?: string
  /** 关联的工作小类（WorkSubcategory.id）。 */
  workRefs: string[]
}

export interface ResourceGroup {
  id: string
  title: string
  /** 分组整体的入口（例如团队空间根目录）；组内条目没有单独地址时统一走这里。 */
  url?: string
  urlLabel?: string
  entries: ResourceEntry[]
}
