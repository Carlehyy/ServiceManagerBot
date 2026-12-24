import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../../../components/ui/alert-dialog"

import { formatInteger } from "./campaign-metrics"

/** Centred by layout, not the stock -50% translate: an odd height lands that on
 *  a half pixel and smears every 1px separator across two rows. */
const CRISP_CENTER = "inset-0 m-auto h-fit translate-x-0 translate-y-0"

/** One confirm for a row, the sheet and the selection bar. */
export type PendingDelete = {
  ids: string[]
  /** The campaign name for one row; the count speaks for a batch. */
  name: string | null
  origin: HTMLElement | null
}

export function DeleteCampaignsDialog({
  open,
  onOpenChange,
  pending,
  onConfirm,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Kept while the dialog closes, so the exit animation keeps its copy. */
  pending: PendingDelete | null
  onConfirm: () => void
}) {
  const count = pending?.ids.length ?? 0
  const noun = "广告活动"

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent
        size="sm"
        className={CRISP_CENTER}
        finalFocus={() =>
          pending?.origin?.isConnected ? pending.origin : true
        }
      >
        <AlertDialogHeader>
          <AlertDialogTitle>删除{noun}？</AlertDialogTitle>
          <AlertDialogDescription>
            {pending?.name ? (
              <span className="font-medium text-foreground">
                {pending.name}
              </span>
            ) : (
              <span className="font-medium text-foreground tabular-nums">
                {formatInteger(count)} 个广告活动
              </span>
            )}{" "}
            将停止投放，并从所有报表中移除。删除后可立即撤销。
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>取消</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={onConfirm}>
            删除{count === 1 ? noun : ` ${formatInteger(count)} 个${noun}`}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
