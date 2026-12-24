import { useEffect, useRef, type ReactNode } from "react"
import { Badge, type BadgeProps } from "../../../components/reui/badge"
import { Frame, FramePanel } from "../../../components/reui/frame"
import { toast } from "sonner"

import { Button } from "../../../components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../../components/ui/dropdown-menu"
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../../../components/ui/empty"
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "../../../components/ui/hover-card"
import {
  Item,
  ItemActions,
  ItemContent,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from "../../../components/ui/item"
import { Separator } from "../../../components/ui/separator"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "../../../components/ui/tooltip"

import {
  AUTH_KINDS,
  consumerLabel,
  expiringIn,
  formatClock,
  formatRelative,
  formatSpanDays,
  lastGoodSync,
  linkedOf,
  plural,
  type Connection,
  type SheetTab,
} from "./data"
import { TOAST_ERROR_ICON, TOAST_SUCCESS_ICON, UI_ICONS } from "./icons"
import { SectionHeader } from "./section-header"
import { IntegrationFace, IntegrationLogo, OwnerFace } from "./value-faces"

type Kind = "failing" | "degraded" | "expiring" | "drift" | "paused"

type Act = (origin: HTMLElement, fallback: () => HTMLElement | null) => void

type Issue = {
  key: string
  kind: Kind
  connection: Connection
  label: string
  variant: BadgeProps["variant"]
  /** The full story, revealed in the row's hover card. */
  detail: string
  since: string | null
  action: { label: string; icon: ReactNode; run: Act }
}

type AttentionHandlers = {
  onOpenConnection: (id: string, tab: SheetTab, origin: HTMLElement) => void
  /** `fallback` names where focus goes if the fix removes the opener's row. */
  onRotate: (
    connection: Connection,
    origin: HTMLElement,
    fallback: () => HTMLElement | null
  ) => void
  onRenew: (id: string) => void
  onResume: (ids: string[]) => void
  onSync: (ids: string[]) => void
}

/** Everything a person has to act on, worst first: one row per problem. */
function issuesOf(connections: Connection[], handlers: AttentionHandlers) {
  const issues: Issue[] = []
  const live = connections.filter((connection) => !connection.paused)
  for (const connection of live) {
    if (connection.health !== "failing") continue
    issues.push({
      key: `${connection.id}-failing`,
      kind: "failing",
      connection,
      label: "失败",
      variant: "destructive-light",
      detail: connection.issue ?? "最近几次运行失败。",
      since: connection.failingSince
        ? `自 ${formatClock(connection.failingSince)} UTC`
        : null,
      action: {
        label: "轮换",
        icon: UI_ICONS.key,
        run: (origin, fallback) =>
          handlers.onRotate(connection, origin, fallback),
      },
    })
  }
  for (const connection of live) {
    if (connection.health !== "degraded") continue
    issues.push({
      key: `${connection.id}-degraded`,
      kind: "degraded",
      connection,
      label: "性能下降",
      variant: "warning-light",
      detail: connection.issue ?? "同步出现延迟。",
      since: null,
      action: {
        label: "检查",
        icon: UI_ICONS.view,
        run: (origin) =>
          handlers.onOpenConnection(connection.id, "overview", origin),
      },
    })
  }
  for (const connection of connections) {
    const left = expiringIn(connection)
    if (left === null) continue
    issues.push({
      key: `${connection.id}-expiring`,
      kind: "expiring",
      connection,
      label: "令牌即将过期",
      variant: "warning-light",
      detail: `${AUTH_KINDS[connection.credential.kind].label} 授权将在 ${formatSpanDays(left)}后到期，同步也将停止。`,
      since: null,
      action: {
        label: "续期",
        icon: UI_ICONS.sync,
        run: () => handlers.onRenew(connection.id),
      },
    })
  }
  for (const connection of connections) {
    for (const dataset of connection.datasets) {
      if (!dataset.linked || dataset.drift.length === 0) continue
      issues.push({
        key: `${dataset.id}-drift`,
        kind: "drift",
        connection,
        label: "架构变更",
        variant: "warning-light",
        detail: `${dataset.name} 上游新增 ${dataset.drift.map((column) => column.name).join("、")}。`,
        since: null,
        action: {
          label: "检查",
          icon: UI_ICONS.columns,
          run: (origin) =>
            handlers.onOpenConnection(connection.id, "datasets", origin),
        },
      })
    }
  }
  for (const connection of connections) {
    if (!connection.paused) continue
    issues.push({
      key: `${connection.id}-paused`,
      kind: "paused",
      connection,
      label: "已暂停",
      variant: "outline",
      detail: connection.pauseNote
        ? `${connection.pauseNote}.`
        : "同步已暂停。",
      since:
        connection.pausedAt === undefined
          ? null
          : `已暂停 ${formatRelative(connection.pausedAt)}`,
      action: {
        label: "恢复",
        icon: UI_ICONS.resume,
        run: () => handlers.onResume([connection.id]),
      },
    })
  }
  return issues
}

function summaryOf(issues: Issue[]) {
  return issues
    .map((issue) => `${issue.label}: ${issue.connection.name}. ${issue.detail}`)
    .join("\n")
}

/** The row's detail on hover: the issue, then who owns it and what it feeds. */
function IssueCard({ issue }: { issue: Issue }) {
  const { connection } = issue
  const synced = lastGoodSync(connection.runs)
  const linked = linkedOf(connection)
  const consumers = [
    ...new Set(linked.flatMap((dataset) => dataset.consumers ?? [])),
  ]
  const rows: [string, ReactNode][] = [
    [
      "集成",
      <IntegrationFace
        key="integration"
        integration={connection.integration}
      />,
    ],
    ["负责人", <OwnerFace key="owner" ownerId={connection.ownerId} compact />],
    ["上次成功同步", synced === null ? "暂无" : formatRelative(synced)],
    ["数据集", `已关联 ${linked.length} / ${connection.datasets.length}`],
  ]
  if (consumers.length > 0)
    rows.push(["使用方", consumers.map(consumerLabel).join(", ")])
  return (
    <>
      <div className="flex min-w-0 items-center justify-between gap-3">
        <span className="min-w-0 truncate font-medium">{connection.name}</span>
        <Badge variant={issue.variant} className="shrink-0">
          {issue.label}
        </Badge>
      </div>
      <p className="text-xs text-pretty text-muted-foreground">
        {issue.since ? `${issue.since}: ` : ""}
        {issue.detail}
      </p>
      <Separator />
      <dl className="flex flex-col gap-1.5 text-xs">
        {rows.map(([label, value]) => (
          <div
            key={label}
            className="flex min-w-0 items-center justify-between gap-3"
          >
            <dt className="shrink-0 text-muted-foreground">{label}</dt>
            <dd className="flex min-w-0 justify-end truncate text-right tabular-nums">
              {value}
            </dd>
          </div>
        ))}
      </dl>
    </>
  )
}

export function AttentionList({
  connections,
  className,
  ...handlers
}: AttentionHandlers & { connections: Connection[]; className?: string }) {
  const issues = issuesOf(connections, handlers)
  // Action buttons by issue key: a fix removes its own row, so focus moves on.
  const buttons = useRef(new Map<string, HTMLButtonElement>())
  const menuRef = useRef<HTMLButtonElement>(null)
  const pendingFocus = useRef<string | null>(null)

  /** The next surviving action, else the first, else the header menu. */
  const focusTarget = (key: string | null) =>
    (key ? buttons.current.get(key) : undefined) ??
    buttons.current.values().next().value ??
    menuRef.current

  useEffect(() => {
    const key = pendingFocus.current
    if (key === null) return
    pendingFocus.current = null
    focusTarget(key)?.focus({ preventScroll: true })
  })

  function neighbourOf(key: string) {
    const index = issues.findIndex((issue) => issue.key === key)
    return issues[index + 1]?.key ?? issues[index - 1]?.key ?? null
  }

  const idsOf = (kind: Kind) =>
    issues
      .filter((issue) => issue.kind === kind)
      .map((issue) => issue.connection.id)
  const pausedIds = idsOf("paused")
  const expiringIds = idsOf("expiring")
  const slowIds = idsOf("degraded")

  function copySummary() {
    const failed = () =>
      toast.error("复制失败", {
        icon: TOAST_ERROR_ICON,
        description: "剪贴板访问被阻止。",
      })
    // Clipboard access can be refused (an iframe, an insecure origin), so both paths answer.
    if (!navigator.clipboard) {
      failed()
      return
    }
    navigator.clipboard.writeText(summaryOf(issues)).then(
      () =>
        toast.success("已复制摘要", {
          icon: TOAST_SUCCESS_ICON,
          description: plural(issues.length, "item"),
        }),
      failed
    )
  }

  return (
    <Frame dense spacing="default" className={className}>
      <SectionHeader
        title="待处理事项"
        description={
          issues.length > 0
            ? `${plural(issues.length, "item")}，按严重程度排序`
            : "暂无待处理事项"
        }
      >
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                ref={menuRef}
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="处理操作"
              />
            }
          >
            {UI_ICONS.more}
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-56">
            <DropdownMenuGroup>
              <DropdownMenuLabel>批量修复</DropdownMenuLabel>
              <DropdownMenuItem
                disabled={pausedIds.length === 0}
                onClick={() => handlers.onResume(pausedIds)}
              >
                {UI_ICONS.resume}
                恢复已暂停的连接
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={expiringIds.length === 0}
                onClick={() => expiringIds.forEach(handlers.onRenew)}
              >
                {UI_ICONS.key}
                续期即将过期的令牌
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={slowIds.length === 0}
                onClick={() => handlers.onSync(slowIds)}
              >
                {UI_ICONS.sync}
                立即同步性能下降的连接
              </DropdownMenuItem>
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuItem
                disabled={issues.length === 0}
                onClick={copySummary}
              >
                {UI_ICONS.copy}
                复制摘要
              </DropdownMenuItem>
            </DropdownMenuGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </SectionHeader>
      <FramePanel>
        {issues.length === 0 ? (
          <Empty className="py-8">
            <EmptyHeader>
              <EmptyMedia variant="icon">{UI_ICONS.shield}</EmptyMedia>
              <EmptyTitle>全部正常</EmptyTitle>
              <EmptyDescription>
                所有连接均正常，数据已更新。
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <ItemGroup className="gap-0">
            {issues.map((issue) => (
              // Rows sit on the panel's own inset: no second side padding.
              <Item key={issue.key} size="xs" className="px-0">
                <ItemMedia>
                  <IntegrationLogo
                    integration={issue.connection.integration}
                    size="xs"
                  />
                </ItemMedia>
                <ItemContent className="min-w-0">
                  <ItemTitle className="max-w-full min-w-0">
                    {/* Hover or focus reveals the detail; a click opens the connection. */}
                    <HoverCard>
                      <HoverCardTrigger
                        render={
                          <button
                            type="button"
                            onClick={(event) =>
                              handlers.onOpenConnection(
                                issue.connection.id,
                                "overview",
                                event.currentTarget
                              )
                            }
                            className="min-w-0 cursor-pointer truncate text-left underline-offset-2 outline-offset-2 hover:text-primary hover:underline focus-visible:outline-2 focus-visible:outline-ring/50"
                          />
                        }
                      >
                        {issue.connection.name}
                      </HoverCardTrigger>
                      <HoverCardContent
                        align="start"
                        className="flex w-80 flex-col gap-2.5"
                      >
                        <IssueCard issue={issue} />
                      </HoverCardContent>
                    </HoverCard>
                    <Badge variant={issue.variant} className="shrink-0">
                      {issue.label}
                    </Badge>
                  </ItemTitle>
                </ItemContent>
                <ItemActions>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          ref={(node) => {
                            if (node) buttons.current.set(issue.key, node)
                            else buttons.current.delete(issue.key)
                          }}
                          type="button"
                          size="icon-sm"
                          variant="outline"
                          aria-label={`${issue.action.label} ${issue.connection.name}`}
                          onClick={(event) => {
                            const neighbour = neighbourOf(issue.key)
                            // Resume and Renew remove the row at once; Rotate waits on its dialog.
                            if (
                              issue.kind === "paused" ||
                              issue.kind === "expiring"
                            )
                              pendingFocus.current = neighbour
                            issue.action.run(event.currentTarget, () =>
                              focusTarget(neighbour)
                            )
                          }}
                        />
                      }
                    >
                      {issue.action.icon}
                    </TooltipTrigger>
                    <TooltipContent>{issue.action.label}</TooltipContent>
                  </Tooltip>
                </ItemActions>
              </Item>
            ))}
          </ItemGroup>
        )}
      </FramePanel>
    </Frame>
  )
}
