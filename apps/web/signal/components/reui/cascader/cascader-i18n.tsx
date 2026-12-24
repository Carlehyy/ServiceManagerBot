import type {
  CascaderLabels,
  CascaderMode,
} from "../../../components/reui/cascader/cascader-types"

/** Name of the root level. Hoisted so the root announcement can reuse it. */
const ROOT_LEVEL = "顶层"

/** Hoisted for the same reason: several defaults end in an item count. */
const itemCount = (count: number) =>
  `${count} 项`

/**
 * Chinese defaults. Every string the primitive can render lives here, so a
 * consumer can translate the whole surface by passing `labels`.
 */
export const CASCADER_LABELS: CascaderLabels = {
  // Deliberately NOT lowercased. `toLowerCase()` is locale-hostile - it maps
  // Turkish "İ" to a two-code-point sequence and German "İstanbul" style
  // proper nouns lose their casing - and a label is already written the way
  // its author wants it read.
  search: (parentLabel) =>
    parentLabel ? `搜索 ${parentLabel}...` : "搜索…",
  back: "返回",
  loading: "加载中…",
  loadingMore: "正在加载更多…",
  loadMore: "加载更多",
  error: "无法加载选项。",
  retry: "重试",
  empty: "未找到结果。",
  selectedCount: (count) => `已选 ${count} 项`,
  breadcrumbLabel: "面包屑导航",
  chipsLabel: "已选项",
  removeChip: (label) => `移除 ${label}`,
  pathSeparator: "/",
  rootLevel: ROOT_LEVEL,
  itemCount,
  branchAffordance: "子菜单",
  selectedState: "已选",
  partiallySelectedState: "部分选中",
  columnsLabel: "层级",
  actionsLabel: "操作",
  submenuAffordance: "打开菜单",
  panelLabel: "选项",
  keyboardHint: (mode: CascaderMode, dir: "ltr" | "rtl") => {
    // "Deeper" is the direction the text runs, so the level keys mirror in
    // RTL and the hint has to name the mirrored pair there - an LTR-worded
    // hint would teach exactly the wrong keys.
    const open = dir === "rtl" ? "左" : "右"
    const back = dir === "rtl" ? "右" : "左"
    if (mode === "tree") {
      return `按 ${open} 方向键展开，按 ${back} 方向键折叠。`
    }
    if (mode === "columns") {
      return `按 ${open} 方向键打开下一列，按 ${back} 方向键返回。`
    }
    return `按 ${open} 方向键打开分支，按 ${back} 方向键返回。`
  },
  rootAnnouncement: (count) => `${ROOT_LEVEL}, ${itemCount(count)}`,
  expandedAnnouncement: (label, count) =>
    `${label} 已展开， ${itemCount(count)}`,
  collapsedAnnouncement: (label) => `${label} 已折叠`,
  levelAnnouncement: (parentLabel, depth, count) =>
    `${parentLabel}，层级 ${depth}, ${itemCount(count)}`,
  resultsAnnouncement: (count) =>
    count === 1 ? "1 个结果" : `${count} 个结果`,
  maxReachedAnnouncement: (max) => `选择上限 ${max} 已达到`,
  cascadeAnnouncement: (label, count, selecting) =>
    `${label} ${selecting ? "已选中" : "已取消选择"}，同步调整了 ${itemCount(count)}`,
  searchingAnnouncement: "搜索中…",
}

/**
 * Shallow-merges consumer overrides over the defaults, so `labels` can carry a
 * single key without restating the rest.
 */
export function resolveCascaderLabels(
  labels?: Partial<CascaderLabels>
): CascaderLabels {
  if (!labels) return CASCADER_LABELS
  return { ...CASCADER_LABELS, ...labels }
}

/** Resolves the search placeholder, which may be a string or a function. */
export function resolveCascaderSearchLabel(
  labels: CascaderLabels,
  parentLabel?: string
): string {
  return typeof labels.search === "function"
    ? labels.search(parentLabel)
    : labels.search
}
