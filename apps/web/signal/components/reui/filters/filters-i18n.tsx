import type {
  FilterDraftStep,
  FilterIssue,
  FilterIssueReason,
  FilterLabels,
} from "../../../components/reui/filters/filters-types"

/**
 * Chinese labels. `stepAnnouncement` (consumer-composed create
 * wizard) and `showRecords` (a consumer's own panel heading) are unread by the
 * shipped chrome and kept on purpose; do not prune them as dead keys.
 */
export const DEFAULT_FILTER_LABELS: FilterLabels = {
  addFilter: "添加筛选",
  advancedFilter: "高级筛选",
  showRecords: "在当前视图中显示符合以下条件的记录",
  builderEmpty: "尚未设置筛选条件",
  builderEmptyHint: "添加筛选条件以缩小范围。",
  addCondition: "添加筛选",
  addConditionGroup: "添加条件组",
  addToGroup: "向此组添加筛选条件",
  removeGroup: "移除组",
  wrapInGroup: "创建条件组",
  ungroup: "取消分组",
  moveToTopLevel: "移到顶部",
  moveToGroup: (position) => `移到组内 ${position}`,
  reorder: "调整顺序",
  reorderHint: "按 Alt 和上、下方向键调整顺序",
  groupAll: "满足以下所有条件…",
  groupAny: "满足以下任一条件…",
  groupPlaceholder: "将筛选条件拖到这里",
  rowLabel: (condition, depth) => `${condition}，层级 ${depth}`,
  groupLabel: (description, depth) => `${description} 层级 ${depth}`,
  groupAnnouncement: (added) => (added ? "已添加条件组" : "已移除条件组"),
  reorderAnnouncement: (label, position, total) =>
    `${label} 已移至位置 ${position} 共 ${total}`,
  // Destination FIRST after the verb: it is the half a plain reorder cannot
  // say and the half the user cannot see once the row has stopped moving.
  // Position stays last, so this still ends on the "of N" a reorder ends on.
  moveAnnouncement: (label, destination, position, total) =>
    `${label} 已移入 ${destination}，位置 ${position} 共 ${total}`,
  clearAll: "全部清除",
  groupMenu: "条件组选项",
  searchFields: "搜索属性…",
  searchOperators: "搜索运算符…",
  searchOptions: "搜索…",
  back: "返回",
  clear: "清除",
  apply: "应用",
  discard: "放弃更改",
  empty: "暂无结果",
  loading: "加载中…",
  loadingMore: "正在加载更多…",
  loadMore: "加载更多",
  error: "加载失败",
  retry: "重试",
  where: "条件",
  and: "且",
  or: "或",
  combinator: "更改组合方式",
  // The word first: it is what the control SAYS and what a truncated pill
  // stops showing. The action follows, so the name still names an action.
  combinatorLabel: (word) => `${word}，更改组合方式`,
  duplicate: "创建副本",
  negate: "取反",
  convertToAdvanced: "高级编辑器",
  remove: "移除",
  chipMenu: (fieldLabel) => `${fieldLabel} 筛选选项`,
  filtersLabel: "筛选",
  filterLabel: (condition) => condition,
  readOnly: "当前筛选条件为只读。",
  pathSeparator: " > ",
  valuePlaceholder: "输入文本…",
  selectPlaceholder: "请选择…",
  noValue: "无值",
  selectCondition: "选择条件",
  incomplete: "筛选条件不完整",
  branchAffordance: "打开列表",
  exclusiveHint: "无法与其他选项组合",
  exclusiveAnnouncement: (label, cleared) =>
    cleared === 1
      ? `${label} 已选中，已清除另一个选项。`
      : `${label} 已选中。 ${cleared} 个其他选项已清除。`,
  itemCount: (count) => `${count} 项`,
  fieldsLabel: "属性",
  resultsAnnouncement: (count) =>
    count === 1 ? "1 个结果" : `${count} 个结果`,
  actionsLabel: "操作",
  stepAnnouncement: (step, label) => {
    if (step === "field") return `请选择属性。 ${label}`
    if (step === "operator") return `选择条件 ${label}`
    return `输入值 ${label}`
  },
  countAnnouncement: (count) =>
    count === 1 ? "已应用 1 个筛选条件" : `${count} 个筛选条件已应用`,
  valueCount: (count) => `已选 ${count} 项`,
  valueDetail: (summary, values) => `${summary}: ${values.join(", ")}`,
  valueRange: (from, to) => `${from} 至 ${to}`,
  rangeFrom: (fieldLabel) => `${fieldLabel} 从`,
  rangeTo: (fieldLabel) => `${fieldLabel} 至`,
  rangeSeparator: "至",
  negated: (operatorLabel) => `非 ${operatorLabel}`,
  issueOperator: "选择条件",
  issueValue: "输入值",
  issueRange: "输入范围的起始值和结束值",
  issueRangeOrder: "结束值不能小于起始值",
  issueEmptyGroup: "此组尚无条件",
  // "Row", not "condition": an empty GROUP is counted here too and a group is
  // not a condition. Rule and group divs alike carry `data-slot="filter-row"`.
  issueSummary: (count) =>
    count === 1 ? "1 行需要处理" : `${count} 行需要处理`,
}

/**
 * Shallow merge over the defaults, like the cascader's. A deep merge would leak
 * the default back into a replaced function-valued label for the arguments the
 * consumer did not think about.
 */
export function resolveFilterLabels(
  labels?: Partial<FilterLabels>
): FilterLabels {
  if (!labels) return DEFAULT_FILTER_LABELS
  return { ...DEFAULT_FILTER_LABELS, ...labels }
}

/**
 * The sentence for one issue. Takes the ISSUE, not just the reason: a field's
 * `validate` supplies its own words, so `custom` has nothing to look up.
 */
export function filterIssueLabel(
  issue: Pick<FilterIssue, "reason" | "message"> | FilterIssueReason,
  labels: FilterLabels
): string {
  const reason = typeof issue === "string" ? issue : issue.reason
  if (typeof issue !== "string" && issue.message) return issue.message
  if (reason === "missing-operator") return labels.issueOperator
  if (reason === "incomplete-range") return labels.issueRange
  if (reason === "reversed-range") return labels.issueRangeOrder
  if (reason === "empty-group") return labels.issueEmptyGroup
  return labels.issueValue
}

/** The search placeholder for a step's panel. */
export function stepPlaceholder(
  step: FilterDraftStep,
  labels: FilterLabels
): string {
  if (step === "field") return labels.searchFields
  if (step === "operator") return labels.searchOperators
  return labels.searchOptions
}
