import { useState } from "react"
import { Badge } from "../../../components/reui/badge"
import { Frame, FramePanel } from "../../../components/reui/frame"
import { IconTile } from "../../../components/reui/icon-tile"

import { Button } from "../../../components/ui/button"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../../../components/ui/empty"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "../../../components/ui/input-group"
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemSeparator,
  ItemTitle,
} from "../../../components/ui/item"
import { Switch } from "../../../components/ui/switch"
import { ToggleGroup, ToggleGroupItem } from "../../../components/ui/toggle-group"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "../../../components/ui/tooltip"

import {
  bytesOf,
  consumerLabel,
  DATASET_KINDS,
  formatBytes,
  formatCompact,
  formatRelative,
  linkedOf,
  plural,
  type Connection,
  type Dataset,
} from "./data"
import { UI_ICONS } from "./icons"
import { DotSeparator } from "./value-faces"

type Show = "all" | "linked" | "unlinked"

const SHOW_OPTIONS: { value: Show; label: string }[] = [
  { value: "all", label: "全部" },
  { value: "linked", label: "已关联" },
  { value: "unlinked", label: "未关联" },
]

function DatasetRow({
  dataset,
  onToggle,
  onPreview,
  onAccept,
}: {
  dataset: Dataset
  onToggle: (
    dataset: Dataset,
    linked: boolean,
    origin: HTMLElement | null
  ) => void
  onPreview: (dataset: Dataset) => void
  onAccept: (dataset: Dataset) => void
}) {
  const pii = dataset.columns.some((column) => column.pii)
  const consumers = dataset.consumers ?? []
  const drift = dataset.linked && dataset.drift.length > 0
  return (
    // px-2 matches the 8px vertical inset: the tile sits 9px from every edge.
    <Item size="xs" className="px-2">
      {/* translate-y-0 centres the 40px tile; phones give its room to the name. */}
      <ItemMedia className="translate-y-0 max-sm:hidden">
        <IconTile variant="outline" aria-hidden="true">
          {DATASET_KINDS[dataset.kind].icon}
        </IconTile>
      </ItemMedia>
      <ItemContent className="min-w-0 gap-0.5">
        <ItemTitle className="max-w-full min-w-0">
          <button
            type="button"
            onClick={() => onPreview(dataset)}
            className="min-w-0 cursor-pointer truncate text-left font-mono underline-offset-2 hover:text-primary hover:underline"
          >
            {dataset.name}
          </button>
          {drift ? (
            <Badge variant="warning-light" className="shrink-0">
              {plural(dataset.drift.length, "New Column")}
            </Badge>
          ) : dataset.discovered ? (
            <Badge variant="info-light" className="shrink-0">
              已发现
            </Badge>
          ) : null}
        </ItemTitle>
        {/* One line: each dot travels with its segment, the tail truncates. */}
        <ItemDescription className="flex min-w-0 items-center gap-1.5 text-xs tabular-nums">
          <span className="shrink-0">{formatCompact(dataset.rows)} 行</span>
          <span className="flex shrink-0 items-center gap-1.5 max-sm:hidden">
            <DotSeparator />
            {formatBytes(bytesOf(dataset))}
          </span>
          <span className="flex min-w-0 items-center gap-1.5 sm:shrink-0">
            <DotSeparator />
            <span className="truncate">
              {dataset.linked
                ? dataset.syncedAt === null
                  ? "等待首次同步"
                  : `已同步 ${formatRelative(dataset.syncedAt)}`
                : "未同步"}
            </span>
          </span>
          {pii ? (
            <span className="flex shrink-0 items-center gap-1.5">
              <DotSeparator />
              <span className="inline-flex items-center gap-1 [&_svg:not([class*=size-])]:size-3">
                {UI_ICONS.lock}
                个人信息
              </span>
            </span>
          ) : null}
          {consumers.length > 0 ? (
            <span className="flex min-w-0 shrink-[4] items-center gap-1.5 max-sm:hidden">
              <DotSeparator />
              <span className="truncate">
                使用方 {consumers.map(consumerLabel).join(", ")}
              </span>
            </span>
          ) : null}
        </ItemDescription>
      </ItemContent>
      <ItemActions className="gap-1">
        {drift ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-sm"
                  variant="outline"
                  aria-label={`接受新增列 ${dataset.name}`}
                  onClick={() => onAccept(dataset)}
                />
              }
            >
              {UI_ICONS.check}
            </TooltipTrigger>
            <TooltipContent>接受新增列</TooltipContent>
          </Tooltip>
        ) : null}
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label={`预览 ${dataset.name}`}
                onClick={() => onPreview(dataset)}
              />
            }
          >
            {UI_ICONS.rows}
          </TooltipTrigger>
          <TooltipContent>预览行</TooltipContent>
        </Tooltip>
        <Switch
          size="sm"
          checked={dataset.linked}
          onCheckedChange={(checked) =>
            // The switch holds focus after the click; a confirm returns it there.
            onToggle(
              dataset,
              checked,
              document.activeElement instanceof HTMLElement
                ? document.activeElement
                : null
            )
          }
          aria-label={`关联 ${dataset.name}`}
        />
      </ItemActions>
    </Item>
  )
}

export function DatasetsTab({
  connection,
  onToggle,
  onPreview,
  onAccept,
  onRefresh,
}: {
  connection: Connection
  onToggle: (
    dataset: Dataset,
    linked: boolean,
    origin: HTMLElement | null
  ) => void
  onPreview: (dataset: Dataset) => void
  onAccept: (dataset: Dataset) => void
  onRefresh: () => void
}) {
  const [search, setSearch] = useState("")
  const [show, setShow] = useState<Show>("all")
  const query = search.trim().toLowerCase()
  const visible = connection.datasets.filter(
    (dataset) =>
      (show === "all" || dataset.linked === (show === "linked")) &&
      (!query || dataset.name.toLowerCase().includes(query))
  )
  const linked = linkedOf(connection)

  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <InputGroup className="min-w-0 flex-1 basis-40">
          <InputGroupAddon align="inline-start">
            {UI_ICONS.search}
          </InputGroupAddon>
          <InputGroupInput
            placeholder="搜索数据集…"
            aria-label="搜索数据集"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          {search ? (
            <InputGroupAddon align="inline-end">
              <InputGroupButton
                aria-label="清除搜索"
                size="icon-xs"
                onClick={() => setSearch("")}
              >
                {UI_ICONS.close}
              </InputGroupButton>
            </InputGroupAddon>
          ) : null}
        </InputGroup>
        <ToggleGroup
          multiple={false}
          value={[show]}
          onValueChange={(value: string[]) => {
            const next = SHOW_OPTIONS.find((item) => item.value === value[0])
            if (next) setShow(next.value)
          }}
          variant="outline"
          spacing={0}
          aria-label="显示的数据集"
        >
          {SHOW_OPTIONS.map((item) => (
            <ToggleGroupItem
              key={item.value}
              value={item.value}
              className="text-muted-foreground data-pressed:text-foreground"
            >
              {item.label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </div>

      <Frame dense spacing="default" className="min-w-0">
        {/* px-2.25 puts the text on the rows' tile spine, 9px in from the
            panel, which dense pulls flush with the frame's inner edge. */}
        <div className="flex flex-wrap items-center justify-between gap-2 px-2.25 py-(--frame-panel-header-py)">
          <p className="text-sm text-muted-foreground tabular-nums">
            已关联 <span className="font-medium text-foreground">{linked.length}</span> /{" "}
            {plural(connection.datasets.length, "dataset")}
          </p>
          <Button type="button" size="sm" variant="ghost" onClick={onRefresh}>
            {UI_ICONS.scan}
            刷新架构
          </Button>
        </div>
        <FramePanel className="p-0">
          {visible.length === 0 ? (
            <Empty className="py-8">
              <EmptyHeader>
                <EmptyMedia variant="icon">{UI_ICONS.search}</EmptyMedia>
                <EmptyTitle>无匹配的数据集</EmptyTitle>
                <EmptyDescription>
                  请尝试其他名称或显示全部数据集。
                </EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setSearch("")
                    setShow("all")
                  }}
                >
                  清除
                </Button>
              </EmptyContent>
            </Empty>
          ) : (
            // No group inset: the separators run edge to edge of the panel.
            <ItemGroup className="gap-0">
              {visible.map((dataset, index) => (
                <div key={dataset.id} role="listitem" className="contents">
                  {index > 0 ? <ItemSeparator className="my-0" /> : null}
                  <DatasetRow
                    dataset={dataset}
                    onToggle={onToggle}
                    onPreview={onPreview}
                    onAccept={onAccept}
                  />
                </div>
              ))}
            </ItemGroup>
          )}
        </FramePanel>
      </Frame>
    </>
  )
}
