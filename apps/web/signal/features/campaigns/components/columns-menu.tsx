import {
  Cascader,
  CascaderContent,
  CascaderEmpty,
  CascaderList,
  CascaderPanel,
  CascaderStatus,
  CascaderTrigger,
} from "../../../components/reui/cascader/cascader"
import { CascaderItems } from "../../../components/reui/cascader/cascader-item"
import {
  CascaderBreadcrumb,
  CascaderInput,
  CascaderNav,
} from "../../../components/reui/cascader/cascader-nav"
import type { CascaderNode } from "../../../components/reui/cascader/cascader-types"

import { Button } from "../../../components/ui/button"
import { UI_ICONS } from "./icons"
import { InfoIcon, HashIcon, ChartLineIcon } from "lucide-react"

/** The hideable columns, grouped by what they show. Campaign and the control
 *  columns are fixed, so they never appear here. */
export const COLUMN_TREE: CascaderNode[] = [
  {
    value: "details",
    label: "详情",
    icon: <InfoIcon className="size-4" aria-hidden="true" />,
    children: [
      { value: "status", label: "状态" },
      { value: "market", label: "市场", keywords: ["country", "国家"] },
      { value: "owner", label: "负责人" },
    ],
  },
  {
    value: "metrics",
    label: "指标",
    icon: <HashIcon className="size-4" aria-hidden="true" />,
    children: [
      { value: "spend", label: "花费", keywords: ["budget", "pacing", "预算", "进度"] },
      { value: "conversions", label: "转化次数" },
      { value: "cpa", label: "CPA", keywords: ["cost", "成本"] },
      { value: "ctr", label: "点击率", keywords: ["clicks", "点击"] },
      { value: "impressions", label: "展示次数" },
    ],
  },
  {
    value: "charts",
    label: "图表",
    icon: <ChartLineIcon className="size-4" aria-hidden="true" />,
    children: [
      { value: "trend", label: "趋势", keywords: ["sparkline"] },
      { value: "roas", label: "ROAS", keywords: ["bullet", "target", "目标"] },
      { value: "newBuyers", label: "新买家", keywords: ["share", "占比"] },
    ],
  },
]

export function ColumnsMenu({
  value,
  onValueChange,
}: {
  /** The visible hideable column ids. */
  value: string[]
  onValueChange: (value: string[]) => void
}) {
  return (
    <Cascader
      multiple
      items={COLUMN_TREE}
      value={value}
      // Deep search reaches a column two levels down without drilling first.
      searchScope="deep"
      revealSelected={false}
      onValueChange={(next) => onValueChange(next)}
    >
      <CascaderTrigger
        aria-label="列"
        showIcon={false}
        render={<Button type="button" variant="outline" />}
      >
        {UI_ICONS.columns}
        <span className="max-sm:sr-only">列</span>
      </CascaderTrigger>
      <CascaderContent align="end" className="w-64">
        <CascaderPanel>
          <CascaderNav>
            <CascaderInput placeholder="搜索列" />
          </CascaderNav>
          <CascaderBreadcrumb />
          <CascaderEmpty />
          <CascaderList>
            <CascaderItems />
          </CascaderList>
          <CascaderStatus />
        </CascaderPanel>
      </CascaderContent>
    </Cascader>
  )
}
