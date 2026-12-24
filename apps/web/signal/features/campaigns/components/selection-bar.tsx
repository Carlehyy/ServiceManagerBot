import { Button } from "../../../components/ui/button"

import { formatCompactCurrency, formatInteger } from "./campaign-metrics"
import { UI_ICONS } from "./icons"
import { DotSeparator } from "./value-faces"

/** Takes the toolbar's slot at the same height, so rows never shift. */
export function SelectionBar({
  count,
  spend,
  pausable,
  onPause,
  onExport,
  onDelete,
  onClear,
}: {
  count: number
  spend: number
  /** Selected campaigns that are still serving. */
  pausable: number
  onPause: () => void
  onExport: () => void
  onDelete: (origin: HTMLElement) => void
  onClear: () => void
}) {
  return (
    <div
      role="region"
      aria-label="已选广告活动"
      className="flex flex-wrap items-center justify-between gap-2 bg-muted/40 px-(--frame-panel-header-px) py-(--frame-panel-header-py)"
    >
      <p className="flex items-center gap-2 text-sm">
        <span className="font-medium text-foreground tabular-nums">
          已选 {formatInteger(count)} 项
        </span>
        <DotSeparator />
        <span className="text-muted-foreground tabular-nums">
          花费 {formatCompactCurrency(spend)}
        </span>
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="outline"
          disabled={pausable === 0}
          onClick={onPause}
        >
          {UI_ICONS.pause}
          暂停
        </Button>
        <Button type="button" variant="outline" onClick={onExport}>
          {UI_ICONS.download}
          导出
        </Button>
        <Button
          type="button"
          variant="destructive"
          onClick={(event) => onDelete(event.currentTarget)}
        >
          {UI_ICONS.trash}
          删除
        </Button>
        <Button
          type="button"
          variant="ghost"
          className="text-muted-foreground"
          onClick={onClear}
        >
          清除
        </Button>
      </div>
    </div>
  )
}
