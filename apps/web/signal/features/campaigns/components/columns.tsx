import { type DataGridFeatures } from "../../../components/reui/data-grid/data-grid"
import { DataGridColumnHeader } from "../../../components/reui/data-grid/data-grid-column-header"
import {
  DataGridTableRowSelect,
  DataGridTableRowSelectAll,
} from "../../../components/reui/data-grid/data-grid-table"
import { type Column, type ColumnDef } from "@tanstack/react-table"

import {
  ActionsCell,
  CampaignCell,
  ConversionsCell,
  CpaCell,
  CtrCell,
  ImpressionsCell,
  SpendCell,
} from "./campaign-cells"
import { changeOf, cpaOf, ctrOf, roasOf } from "./campaign-metrics"
import { NewBuyersBar, RoasBullet, TrendSparkline } from "./chart-cells"
import { type Campaign } from "./data"
import { CountryFace, OwnerFace, StatusFace } from "./value-faces"

type HeaderColumn = Column<DataGridFeatures, Campaign, unknown>

/** A number column's title ends where its figures end: the wrapper cancels
 *  the header button's own inset, so the label sits on the cell padding. */
function EndTitle({ column }: { column: HeaderColumn }) {
  return (
    <div className="-me-2 flex min-w-0 flex-1 justify-end">
      <DataGridColumnHeader column={column} visibility />
    </div>
  )
}

/** Figures end on the cell padding, under their end-aligned title. */
const END_CELL = "text-end"

/** The row menu sits centred between equal insets, the end one the frame's. */
const ACTIONS_CELL = "ps-(--frame-panel-header-px)"

// Module scope; sorting is manual (campaign-query.ts). Data columns resize, as
// their handle draws the head divider; the two control columns stay fixed.
export const columns: ColumnDef<DataGridFeatures, Campaign>[] = [
  {
    id: "select",
    header: () => <DataGridTableRowSelectAll />,
    cell: ({ row }) => <DataGridTableRowSelect row={row} />,
    enableSorting: false,
    enableResizing: false,
    enableHiding: false,
    // Frame inset 16, box 16, the same 16 after it, and the 1px column line.
    size: 49,
  },
  {
    accessorKey: "name",
    id: "campaign",
    header: ({ column }) => <DataGridColumnHeader column={column} />,
    cell: ({ row }) => <CampaignCell campaign={row.original} />,
    enableHiding: false,
    minSize: 160,
    size: 160,
    meta: { headerTitle: "广告活动", autoSize: true },
  },
  {
    accessorKey: "status",
    id: "status",
    header: ({ column }) => <DataGridColumnHeader column={column} visibility />,
    cell: ({ row }) => <StatusFace status={row.original.status} />,
    size: 88,
    meta: { headerTitle: "状态" },
  },
  {
    accessorKey: "market",
    id: "market",
    header: ({ column }) => <DataGridColumnHeader column={column} visibility />,
    cell: ({ row }) => <CountryFace code={row.original.market} named={false} />,
    size: 92,
    meta: { headerTitle: "市场" },
  },
  {
    accessorKey: "ownerId",
    id: "owner",
    header: ({ column }) => <DataGridColumnHeader column={column} visibility />,
    cell: ({ row }) => <OwnerFace ownerId={row.original.ownerId} />,
    minSize: 140,
    size: 160,
    meta: { headerTitle: "负责人" },
  },
  {
    accessorKey: "spend",
    id: "spend",
    header: ({ column }) => <EndTitle column={column} />,
    cell: ({ row }) => <SpendCell campaign={row.original} />,
    size: 116,
    meta: { headerTitle: "花费", cellClassName: END_CELL },
  },
  {
    accessorKey: "conversions",
    id: "conversions",
    header: ({ column }) => <EndTitle column={column} />,
    cell: ({ row }) => <ConversionsCell campaign={row.original} />,
    size: 128,
    meta: { headerTitle: "转化次数", cellClassName: END_CELL },
  },
  {
    accessorFn: (row) => changeOf(row.conversions, row.prevConversions),
    id: "trend",
    header: ({ column }) => <DataGridColumnHeader column={column} visibility />,
    cell: ({ row }) => <TrendSparkline campaign={row.original} />,
    minSize: 120,
    size: 120,
    meta: { headerTitle: "趋势" },
  },
  {
    accessorFn: (row) => cpaOf(row),
    id: "cpa",
    header: ({ column }) => <EndTitle column={column} />,
    cell: ({ row }) => <CpaCell campaign={row.original} />,
    size: 112,
    meta: { headerTitle: "CPA", cellClassName: END_CELL },
  },
  {
    accessorFn: (row) => roasOf(row),
    id: "roas",
    header: ({ column }) => <EndTitle column={column} />,
    cell: ({ row }) => <RoasBullet campaign={row.original} />,
    minSize: 128,
    size: 128,
    meta: { headerTitle: "ROAS" },
  },
  {
    accessorKey: "newBuyerShare",
    id: "newBuyers",
    header: ({ column }) => <EndTitle column={column} />,
    cell: ({ row }) => <NewBuyersBar campaign={row.original} />,
    minSize: 128,
    size: 128,
    meta: { headerTitle: "新买家" },
  },
  {
    accessorFn: (row) => ctrOf(row),
    id: "ctr",
    header: ({ column }) => <EndTitle column={column} />,
    cell: ({ row }) => <CtrCell campaign={row.original} />,
    size: 104,
    meta: { headerTitle: "点击率", cellClassName: END_CELL },
  },
  {
    accessorKey: "impressions",
    id: "impressions",
    header: ({ column }) => <EndTitle column={column} />,
    cell: ({ row }) => <ImpressionsCell campaign={row.original} />,
    size: 128,
    meta: { headerTitle: "展示次数", cellClassName: END_CELL },
  },
  {
    id: "actions",
    header: () => <span className="sr-only">操作</span>,
    cell: ({ row }) => <ActionsCell campaign={row.original} />,
    enableSorting: false,
    enableResizing: false,
    enableHiding: false,
    size: 60,
    meta: { cellClassName: ACTIONS_CELL },
  },
]

/** Optional columns start hidden; the default set fits the home preview panel
 *  (about 1,095px) and Campaign, the one autoSize column, takes the slack. */
export const DEFAULT_COLUMN_VISIBILITY = {
  market: false,
  owner: false,
  ctr: false,
  impressions: false,
}
