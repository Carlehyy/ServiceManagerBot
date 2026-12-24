import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react"
import {
  dataGridFeatures,
  DataGrid as ReuiDataGrid,
} from "../../../components/reui/data-grid/data-grid"
import { type DataGridI18nOverrides } from "../../../components/reui/data-grid/data-grid-i18n"
import { DataGridPagination } from "../../../components/reui/data-grid/data-grid-pagination"
import { DataGridScrollArea } from "../../../components/reui/data-grid/data-grid-scroll-area"
import { DataGridTable } from "../../../components/reui/data-grid/data-grid-table"
import type { FilterQuery } from "../../../components/reui/filters/filters-types"
import {
  Frame,
  FrameDescription,
  FrameFooter,
  FrameHeader,
  FramePanel,
  FrameTitle,
} from "../../../components/reui/frame"
import {
  useTable,
  type ColumnOrderState,
  type ColumnPinningState,
  type ColumnVisibilityState,
  type OnChangeFn,
  type PaginationState,
  type RowSelectionState,
  type SortingState,
} from "@tanstack/react-table"
import { cn } from "cn"
import { toast } from "sonner"

import { Button } from "../../../components/ui/button"
import { Separator } from "../../../components/ui/separator"

import { CampaignActionsProvider, type CampaignActions } from "./campaign-cells"
import { EMPTY_FILTER_QUERY } from "./campaign-filters"
import { formatDay, formatInteger } from "./campaign-metrics"
import { getCampaignQueryResult, summarize } from "./campaign-query"
import {
  CampaignSheet,
  type CampaignSheetActions,
  type CampaignSheetState,
} from "./campaign-sheet"
import { useCampaignStore } from "./campaign-store"
import {
  ChannelAccountsProvider,
  isConnected,
  type ChannelAccounts,
} from "./channel-accounts"
import { CHART_TOKENS } from "./chart-cells"
import { columns, DEFAULT_COLUMN_VISIBILITY } from "./columns"
import { COLUMN_TREE } from "./columns-menu"
import { draftOf, TOAST_SUCCESS_ICON, WINDOW_DAYS, type Campaign } from "./data"
import {
  DeleteCampaignsDialog,
  type PendingDelete,
} from "./delete-campaigns-dialog"
import { GridToolbar } from "./grid-toolbar"
import { UI_ICONS } from "./icons"
import { KpiBand } from "./kpi-band"
import { SelectionBar } from "./selection-bar"
import { DEFAULT_GRID_SETTINGS, type GridSettings } from "./settings-menu"
import { DotSeparator } from "./value-faces"

const WINDOW_LABEL = `${formatDay(0)} 至 ${formatDay(WINDOW_DAYS - 1)}`
const UNDO_TOAST_MS = 8000
const PAGE_SIZES = [10, 25, 50]

/**
 * Campaign is the grid's one `meta.autoSize` column: once the grid measures
 * its scroll area it takes the room the other columns leave. Only the browser
 * can measure, so the server's HTML sat Campaign at its 160px base and every
 * column after it jumped right at hydration. Until that first measurement,
 * which writes `--data-grid-fill-size:` onto the table viewport's style,
 * these rules give the table and Campaign the widths the grid will compute,
 * with the scroll area as a container: the table max(columns, area), Campaign
 * max(base, area minus the other columns). The grid's own widths then take
 * over unchanged. The values come from `--presize-*`, set below from the
 * table; the selector's `:` tells the property apart from the
 * `var(--data-grid-fill-size, 0px)` the server already writes into `width`.
 */
const PRESIZE = cn(
  "[&_[data-slot=scroll-area-viewport]:has([data-slot=data-grid-table-viewport]:not([style*='--data-grid-fill-size:']))]:@container",
  "[&_[data-slot=data-grid-table-viewport]:not([style*='--data-grid-fill-size:'])]:w-(--presize-table)!",
  "[&_[data-slot=data-grid-table-viewport]:not([style*='--data-grid-fill-size:'])_[data-slot=data-grid-table]]:w-(--presize-table)!",
  "[&_[data-slot=data-grid-table-viewport]:not([style*='--data-grid-fill-size:'])_col]:w-auto!",
  "[&_[data-slot=data-grid-table-viewport]:not([style*='--data-grid-fill-size:'])_th[data-col-id=campaign]]:w-(--presize-campaign)!"
)

const campaignsLabel = (count: number) =>
  `${formatInteger(count)} 个广告活动`

/** Module scope: the grid keys its context on these labels' identity. */
const GRID_I18N = {
  labels: {
    paginationInfo: ({ from, to, count }) =>
      `${formatInteger(from)} - ${formatInteger(to)}，共 ${campaignsLabel(count)}`,
  },
} satisfies DataGridI18nOverrides

/** An ordering lock, not an affordance: Move never walks past the gutters. */
const CONTROL_COLUMN_PINNING: ColumnPinningState = {
  start: ["select"],
  end: ["actions"],
}

const HIDEABLE_COLUMN_IDS = COLUMN_TREE.flatMap(
  (group) => group.children?.map((child) => child.value) ?? []
)

const isServing = (campaign: Campaign) =>
  campaign.status !== "Paused" && campaign.status !== "Ended"

/** One toast shape for every write: success icon, and Undo when it can. */
function notify(title: string, description: string, undo?: () => void) {
  toast.success(title, {
    icon: TOAST_SUCCESS_ICON,
    description,
    duration: undo ? UNDO_TOAST_MS : undefined,
    action: undo ? { label: "撤销", onClick: undo } : undefined,
  })
}

export function DataGridView({
  accounts,
}: {
  /** The ad account behind each channel, from the page; see channel-accounts. */
  accounts?: ChannelAccounts
} = {}) {
  const store = useCampaignStore()
  const { create, update, setStatus, remove } = store

  // Only channels with a connected account reach the grid, when the page says.
  const rows = useMemo(
    () =>
      accounts
        ? store.rows.filter((campaign) =>
            isConnected(accounts, campaign.channel)
          )
        : store.rows,
    [accounts, store.rows]
  )
  const notSyncing = accounts
    ? rows.filter((campaign) => accounts[campaign.channel]?.state === "failing")
        .length
    : 0

  const [searchQuery, setSearchQuery] = useState("")
  const [filterQuery, setFilterQuery] =
    useState<FilterQuery>(EMPTY_FILTER_QUERY)
  const [sorting, setSorting] = useState<SortingState>([
    { id: "spend", desc: true },
  ])
  const [pagination, setPagination] = useState<PaginationState>({
    pageIndex: 0,
    pageSize: PAGE_SIZES[0],
  })
  const [columnVisibility, setColumnVisibility] =
    useState<ColumnVisibilityState>(DEFAULT_COLUMN_VISIBILITY)
  const [columnOrder, setColumnOrder] = useState<ColumnOrderState>([])
  const [columnPinning, setColumnPinning] = useState<ColumnPinningState>(
    CONTROL_COLUMN_PINNING
  )
  const [rowSelection, setRowSelection] = useState<RowSelectionState>({})
  const [settings, setSettings] = useState<GridSettings>(DEFAULT_GRID_SETTINGS)

  // The sheet mounts closed; its state is kept after close for the exit.
  const [sheetOpen, setSheetOpen] = useState(false)
  const [sheetState, setSheetState] = useState<CampaignSheetState | null>(null)
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null)
  const [deleteOpen, setDeleteOpen] = useState(false)
  // A created or duplicated row: the grid pages to it on the next render.
  const [revealId, setRevealId] = useState<string | null>(null)

  const searchRef = useRef<HTMLInputElement>(null)
  const originRef = useRef<HTMLElement | null>(null)
  // A delete that starts in the sheet closes it first; the dialog owns focus.
  const deletingRef = useRef(false)
  // Set when a selection-bar action closes the bar, so focus lands on search.
  const restoreFocusRef = useRef(false)

  const data = useMemo(
    () =>
      getCampaignQueryResult({
        rows,
        filterQuery,
        searchQuery,
        sorting,
      }),
    [rows, filterQuery, searchQuery, sorting]
  )
  const summary = useMemo(() => summarize(data), [data])

  const pageCount = Math.max(1, Math.ceil(data.length / pagination.pageSize))
  // A delete or a narrower filter can strand the page index past the end.
  const safePagination =
    pagination.pageIndex < pageCount
      ? pagination
      : { ...pagination, pageIndex: pageCount - 1 }

  if (revealId) {
    const index = data.findIndex((campaign) => campaign.id === revealId)
    setRevealId(null)
    const pageIndex = index >= 0 ? Math.floor(index / pagination.pageSize) : -1
    if (pageIndex >= 0 && pageIndex !== pagination.pageIndex)
      setPagination({ ...pagination, pageIndex })
  }

  const resetPage = useCallback(
    () =>
      setPagination((current) =>
        current.pageIndex === 0 ? current : { ...current, pageIndex: 0 }
      ),
    []
  )

  const handleSearchChange = useCallback(
    (value: string) => {
      setSearchQuery(value)
      setRowSelection({})
      resetPage()
    },
    [resetPage]
  )

  const handleFiltersChange = useCallback(
    (next: FilterQuery) => {
      setFilterQuery(next)
      setRowSelection({})
      resetPage()
    },
    [resetPage]
  )

  const handleClearFilters = useCallback(() => {
    setSearchQuery("")
    setFilterQuery(EMPTY_FILTER_QUERY)
    setRowSelection({})
    resetPage()
  }, [resetPage])

  const handleSortingChange = useCallback<OnChangeFn<SortingState>>(
    (updater) => {
      setSorting(updater)
      resetPage()
    },
    [resetPage]
  )

  const visibleColumns = HIDEABLE_COLUMN_IDS.filter(
    (id) => columnVisibility[id] !== false
  )

  const handleVisibleColumnsChange = useCallback((ids: string[]) => {
    const shown = new Set(ids)
    setColumnVisibility(
      Object.fromEntries(HIDEABLE_COLUMN_IDS.map((id) => [id, shown.has(id)]))
    )
  }, [])

  // ── Sheet and delete flow ──

  const openSheet = useCallback(
    (state: CampaignSheetState, origin: HTMLElement | null) => {
      originRef.current = origin
      setSheetState(state)
      setSheetOpen(true)
    },
    []
  )

  // Read through a ref so requestDelete, and the row context, stay stable.
  const sheetOpenRef = useRef(sheetOpen)
  useEffect(() => {
    sheetOpenRef.current = sheetOpen
  }, [sheetOpen])

  const requestDelete = useCallback(
    (ids: string[], name: string | null, origin: HTMLElement | null) => {
      setPendingDelete({ ids, name, origin })
      if (sheetOpenRef.current) {
        deletingRef.current = true
        setSheetOpen(false)
      }
      setDeleteOpen(true)
    },
    []
  )

  const handleConfirmDelete = () => {
    if (!pendingDelete) return
    const { removed, undo } = remove(pendingDelete.ids)
    const deleted = new Set(pendingDelete.ids)
    setRowSelection((current) =>
      Object.fromEntries(
        Object.entries(current).filter(([id]) => !deleted.has(id))
      )
    )
    setDeleteOpen(false)
    notify(
      removed.length === 1 ? "已删除广告活动" : "已批量删除广告活动",
      removed.length === 1
        ? removed[0].name
        : `${campaignsLabel(removed.length)} 已移除。`,
      undo
    )
  }

  const setPaused = useCallback(
    (campaign: Campaign, paused: boolean) => {
      const { undo } = setStatus([campaign.id], paused ? "Paused" : "Live")
      notify(
        paused ? "已暂停广告活动" : "已恢复广告活动",
        campaign.name,
        undo
      )
    },
    [setStatus]
  )

  const duplicate = useCallback(
    (campaign: Campaign) => {
      const { campaign: copy, undo } = create({
        ...draftOf(campaign),
        name: `${campaign.name} 副本`.slice(0, 60),
        status: "Learning",
      })
      setRevealId(copy.id)
      notify("已复制广告活动", copy.name, undo)
    },
    [create]
  )

  const copyId = useCallback((id: string) => {
    void navigator.clipboard?.writeText(id).catch(() => undefined)
    notify("已复制活动 ID", id)
  }, [])

  // Stable for the session, so the row context never re-renders a cell.
  const rowActions = useMemo<CampaignActions>(
    () => ({
      openDetails: (id, origin) => openSheet({ mode: "view", id }, origin),
      openEdit: (id, origin) => openSheet({ mode: "edit", id }, origin),
      setPaused,
      duplicate,
      copyId,
      requestDelete: (campaign, origin) =>
        requestDelete([campaign.id], campaign.name, origin),
    }),
    [openSheet, setPaused, duplicate, copyId, requestDelete]
  )

  const sheetActions: CampaignSheetActions = {
    onEdit: (campaign) => setSheetState({ mode: "edit", id: campaign.id }),
    onCancelEdit: (campaign) =>
      setSheetState({ mode: "view", id: campaign.id }),
    onCreate: (draft) => {
      const { campaign, undo } = create(draft)
      setSheetState({ mode: "view", id: campaign.id })
      setRevealId(campaign.id)
      notify("已创建广告活动", campaign.name, undo)
    },
    onSave: (campaign, draft) => {
      const result = update(campaign.id, draft)
      if (!result) return
      setSheetState({ mode: "view", id: campaign.id })
      notify("已更新广告活动", result.campaign.name, result.undo)
    },
    onSetPaused: setPaused,
    onDuplicate: duplicate,
    onCopyId: copyId,
    onDelete: (campaign) =>
      requestDelete([campaign.id], campaign.name, originRef.current),
  }

  const sheetCampaign =
    sheetState && sheetState.mode !== "create"
      ? (store.rowsById.get(sheetState.id) ?? null)
      : null

  // ── Table ──

  const table = useTable({
    features: dataGridFeatures,
    // The query already sorts the full set; TanStack only slices the page.
    manualSorting: true,
    autoResetPageIndex: false,
    // No expanding or cell selection here: their resets would add a render per edit.
    autoResetExpanded: false,
    autoResetCellSelection: false,
    pageCount,
    columns,
    data,
    getRowId: (row) => row.id,
    state: {
      sorting,
      pagination: safePagination,
      columnVisibility,
      columnOrder,
      columnPinning,
      rowSelection,
    },
    enableRowSelection: true,
    onSortingChange: handleSortingChange,
    onPaginationChange: setPagination,
    onColumnVisibilityChange: setColumnVisibility,
    onColumnOrderChange: setColumnOrder,
    onColumnPinningChange: setColumnPinning,
    onRowSelectionChange: setRowSelection,
  })

  // The widths PRESIZE holds until the grid first measures.
  const campaignSize = table.getColumn("campaign")?.getSize() ?? 0
  const totalSize = table.getTotalSize()
  const presizeVars = {
    "--presize-table": `max(${totalSize}px, 100cqw)`,
    "--presize-campaign": `max(${campaignSize}px, calc(100cqw - ${totalSize - campaignSize}px))`,
  } as CSSProperties

  const handleResetColumns = () => {
    setColumnVisibility(DEFAULT_COLUMN_VISIBILITY)
    setColumnOrder([])
    table.resetColumnSizing()
    notify("列已重置", "已恢复默认列、顺序和宽度。")
  }

  // Selection spans pages, so the bar reads the selected model, not the page.
  const selected = table.getSelectedRowModel().rows.map((row) => row.original)
  const hasSelection = selected.length > 0
  const selectedSpend = selected.reduce(
    (total, campaign) => total + campaign.spend,
    0
  )
  const pausable = selected.filter(isServing)

  useEffect(() => {
    if (hasSelection || !restoreFocusRef.current) return
    restoreFocusRef.current = false
    searchRef.current?.focus()
  }, [hasSelection])

  const handlePauseSelected = () => {
    const { changed, undo } = setStatus(
      pausable.map((campaign) => campaign.id),
      "Paused"
    )
    restoreFocusRef.current = true
    setRowSelection({})
    notify(`${campaignsLabel(changed.length)} 已暂停`, WINDOW_LABEL, undo)
  }

  const handleExportSelected = () => {
    restoreFocusRef.current = true
    setRowSelection({})
    notify(
      "已加入导出队列",
      `${campaignsLabel(selected.length)}，${WINDOW_LABEL}`
    )
  }

  return (
    <ChannelAccountsProvider value={accounts ?? null}>
      <CampaignActionsProvider value={rowActions}>
        <ReuiDataGrid
          table={table}
          recordCount={data.length}
          emptyMessage="没有匹配的广告活动，请清除筛选或扩大搜索范围。"
          i18n={GRID_I18N}
          getRowStatus={(row) => store.marks[row.id]}
          tableLayout={{
            dense: settings.density === "compact",
            cellBorder: settings.columnLines,
            stripped: settings.rowStripes,
            columnsResizable: settings.resizable,
            columnsMovable: settings.movable,
            // Off on purpose: the pinning state is an ordering lock only.
            columnsPinnable: false,
            headerSticky: true,
            columnsVisibility: true,
          }}
          tableClassNames={{
            edgeCell:
              "first:ps-(--frame-panel-header-px) last:pe-(--frame-panel-header-px)",
          }}
        >
          <Frame
            variant="default"
            spacing="default"
            dense
            className={cn(
              "w-full",
              CHART_TOKENS,
              settings.resizable && PRESIZE
            )}
            style={presizeVars}
          >
            <FrameHeader className="flex-row items-center justify-between gap-3">
              <div className="flex min-w-0 flex-col gap-px">
                <FrameTitle>广告活动表现</FrameTitle>
                <FrameDescription className="flex flex-wrap items-center gap-x-1.5 text-xs">
                  <span className="tabular-nums">
                    {campaignsLabel(rows.length)}
                  </span>
                  <DotSeparator />
                  <span className="tabular-nums">
                    {formatInteger(summary.live)} 个正在投放
                  </span>
                  {notSyncing > 0 ? (
                    <>
                      <DotSeparator />
                      <span className="text-destructive tabular-nums">
                        {formatInteger(notSyncing)} 个未同步
                      </span>
                    </>
                  ) : null}
                  <DotSeparator />
                  <span>{WINDOW_LABEL}</span>
                </FrameDescription>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  aria-label="导出"
                  onClick={() =>
                    notify(
                      "已加入导出队列",
                      `${campaignsLabel(data.length)}符合筛选条件，${WINDOW_LABEL}`
                    )
                  }
                >
                  {UI_ICONS.download}
                  <span className="max-sm:sr-only">导出</span>
                </Button>
                <Button
                  type="button"
                  onClick={(event) =>
                    openSheet({ mode: "create" }, event.currentTarget)
                  }
                >
                  {UI_ICONS.plus}
                  新建广告活动
                </Button>
              </div>
            </FrameHeader>

            <FramePanel className="p-0">
              <KpiBand summary={summary} />
              {/* The bar takes the toolbar's slot at the same height, so the
                rows never shift under the pointer while picking. */}
              {hasSelection ? (
                <SelectionBar
                  count={selected.length}
                  spend={selectedSpend}
                  pausable={pausable.length}
                  onPause={handlePauseSelected}
                  onExport={handleExportSelected}
                  onDelete={(origin) =>
                    requestDelete(
                      selected.map((campaign) => campaign.id),
                      selected.length === 1 ? selected[0].name : null,
                      origin
                    )
                  }
                  onClear={() => {
                    restoreFocusRef.current = true
                    setRowSelection({})
                  }}
                />
              ) : (
                <GridToolbar
                  searchRef={searchRef}
                  searchQuery={searchQuery}
                  onSearchChange={handleSearchChange}
                  filterQuery={filterQuery}
                  onFiltersChange={handleFiltersChange}
                  onClearFilters={handleClearFilters}
                  visibleColumns={visibleColumns}
                  onVisibleColumnsChange={handleVisibleColumnsChange}
                  settings={settings}
                  onSettingsChange={(patch) =>
                    setSettings((current) => ({ ...current, ...patch }))
                  }
                  onResetColumns={handleResetColumns}
                />
              )}
              <Separator />
              <DataGridScrollArea>
                <DataGridTable />
              </DataGridScrollArea>
              <Separator />
              <FrameFooter>
                <DataGridPagination sizes={PAGE_SIZES} />
              </FrameFooter>
            </FramePanel>
          </Frame>
        </ReuiDataGrid>

        <CampaignSheet
          state={sheetState}
          campaign={sheetCampaign}
          open={sheetOpen}
          onOpenChange={setSheetOpen}
          finalFocus={() => {
            if (deletingRef.current) {
              deletingRef.current = false
              return false
            }
            const origin = originRef.current
            return origin?.isConnected ? origin : true
          }}
          actions={sheetActions}
        />

        <DeleteCampaignsDialog
          open={deleteOpen}
          onOpenChange={setDeleteOpen}
          pending={pendingDelete}
          onConfirm={handleConfirmDelete}
        />
      </CampaignActionsProvider>
    </ChannelAccountsProvider>
  )
}
