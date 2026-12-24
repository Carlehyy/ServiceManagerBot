import { useEffect, useRef, useState, type ReactNode } from "react"
import { zodResolver } from "@hookform/resolvers/zod"
import {
  Frame,
  FrameDescription,
  FrameHeader,
  FramePanel,
  FrameTitle,
} from "../../../components/reui/frame"
import { cn } from "cn"
import { useForm } from "react-hook-form"
import {
  Area,
  AreaChart,
  CartesianGrid,
  XAxis,
  YAxis,
  type XAxisTickContentProps,
} from "recharts"

import { Button } from "../../../components/ui/button"
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "../../../components/ui/chart"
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
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetTitle,
} from "../../../components/ui/sheet"
import {
  Table,
  TableBody,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from "../../../components/ui/table"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../../../components/ui/tabs"
import { ToggleGroup, ToggleGroupItem } from "../../../components/ui/toggle-group"

import { CampaignFormFields } from "./campaign-form-fields"
import {
  campaignFormSchema,
  type CampaignFormValues,
} from "./campaign-form-schema"
import {
  changeOf,
  cpaOf,
  ctrOf,
  dailyConversionsOf,
  dailySpendOf,
  formatCompactCurrency,
  formatCompactInteger,
  formatCurrency,
  formatDay,
  formatInteger,
  formatPercent,
  formatRoas,
  formatWholeCurrency,
  formatWholePercent,
  pacingOf,
  prevCpaOf,
  roasOf,
  weeklyOf,
} from "./campaign-metrics"
import {
  TYPE_LABEL,
  CHANNELS,
  draftOf,
  NEW_CAMPAIGN_DRAFT,
  WINDOW_DAYS,
  type Campaign,
  type CampaignDraft,
} from "./data"
import { UI_ICONS } from "./icons"
import {
  BAR_TONE,
  ChannelTile,
  CountryFace,
  DeltaFace,
  DotSeparator,
  OwnerFace,
  ShareBar,
  StatusFace,
  type BarTone,
} from "./value-faces"

export type CampaignSheetState =
  { mode: "view" | "edit"; id: string } | { mode: "create" }

/** The floating inset shell: a full-height card held off every edge. The
 *  data-[side=right] repeats are Signal's: its sheet primitive sets the right
 *  side's inset, height and width under that variant, which outranks the
 *  plain classes, so without them the sheet sat flush and 24rem wide. */
const SHEET_SHELL =
  "inset-y-4 right-4 left-auto flex h-[calc(100svh-2rem)] w-[min(36rem,calc(100vw-2rem))] max-w-none flex-col gap-0 overflow-hidden rounded-xl p-0 outline-none data-[side=right]:inset-y-4 data-[side=right]:right-4 data-[side=right]:h-[calc(100svh-2rem)] data-[side=right]:w-[min(36rem,calc(100vw-2rem))] data-[side=right]:sm:max-w-none"

/** Pinned under the scrolling body; px-5 keeps it on the band's spine. */
const SHEET_FOOTER =
  "bg-muted flex shrink-0 items-center gap-2 border-t px-5 py-3"

/** Only the body scrolls; header band, tabs and footer stay put. */
const SHEET_BODY =
  "scroll-fade-y no-scrollbar min-h-0 flex-1 scroll-py-10 overflow-y-auto"

const FORM_ID = "data-grid-advanced-1-campaign-form"
const ID_PREFIX = "dga1-campaign"
const NAME_FIELD = `#${ID_PREFIX}-name`

const TABS = [
  { value: "overview", label: "概览" },
  { value: "performance", label: "投放表现" },
  { value: "audience", label: "受众" },
] as const

type SheetTab = (typeof TABS)[number]["value"]

export interface CampaignSheetActions {
  onEdit: (campaign: Campaign) => void
  onCancelEdit: (campaign: Campaign) => void
  onCreate: (draft: CampaignDraft) => void
  onSave: (campaign: Campaign, draft: CampaignDraft) => void
  onSetPaused: (campaign: Campaign, paused: boolean) => void
  onDuplicate: (campaign: Campaign) => void
  onCopyId: (id: string) => void
  onDelete: (campaign: Campaign) => void
}

// ── View: shared pieces ──

function Stat({
  label,
  value,
  meta,
}: {
  label: string
  value: string
  meta: ReactNode
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className="text-lg font-semibold tracking-tight text-foreground tabular-nums">
        {value}
      </span>
      <span className="flex min-w-0 items-center text-xs text-muted-foreground tabular-nums">
        {meta}
      </span>
    </div>
  )
}

/** A secondary frame: dense like the grid's own, one spacing step tighter. */
function FramedSection({
  title,
  hint,
  action,
  flush = false,
  children,
}: {
  title: string
  hint: string
  action?: ReactNode
  /** A table runs edge to edge; everything else keeps the panel inset. */
  flush?: boolean
  children: ReactNode
}) {
  return (
    <Frame dense spacing="sm" className="min-w-0">
      <FrameHeader className="flex-row flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-px">
          <FrameTitle>{title}</FrameTitle>
          <FrameDescription className="text-xs">{hint}</FrameDescription>
        </div>
        {action}
      </FrameHeader>
      <FramePanel className={flush ? "p-0" : undefined}>{children}</FramePanel>
    </Frame>
  )
}

type Fact = { label: string; value: ReactNode }

/** Label and value on one spine, as the sheet blocks lay out record facts. */
function FactGroup({ title, facts }: { title: string; facts: Fact[] }) {
  return (
    <section className="flex min-w-0 flex-col gap-2">
      <h3 className="text-xs font-medium text-muted-foreground">{title}</h3>
      <dl className="grid grid-cols-[7rem_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-sm">
        {facts.map((fact) => (
          <div key={fact.label} className="contents">
            <dt className="text-muted-foreground">{fact.label}</dt>
            <dd className="flex min-w-0 items-center gap-1.5 leading-5 tabular-nums">
              {fact.value}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  )
}

function Muted({ children }: { children: ReactNode }) {
  return <span className="truncate text-muted-foreground">{children}</span>
}

function deliveryLabel(campaign: Campaign) {
  const from = formatDay(campaign.activeFrom)
  const to = formatDay(campaign.activeTo)
  if (campaign.spend === 0) return "尚未投放"
  if (campaign.status === "Ended") return `结束于 ${to}`
  if (campaign.activeFrom > 0) return `上线时间 ${from}`
  if (campaign.activeTo < WINDOW_DAYS - 1) return `最后投放 ${to}`
  return `开始投放 ${from}`
}

const WINDOW_HINT = `${formatDay(0)} 至 ${formatDay(WINDOW_DAYS - 1)}`

// ── View: tabs ──

function OverviewTab({ campaign }: { campaign: Campaign }) {
  const cpa = cpaOf(campaign)
  return (
    <>
      <FramedSection title="过去 30 天" hint={WINDOW_HINT}>
        <div className="grid grid-cols-2 gap-x-4 gap-y-5">
          <Stat
            label="花费"
            value={formatCompactCurrency(campaign.spend)}
            meta={`${formatWholePercent(pacingOf(campaign))} / ${formatCompactCurrency(campaign.budget)}`}
          />
          <Stat
            label="转化次数"
            value={formatInteger(campaign.conversions)}
            meta={
              <DeltaFace
                change={changeOf(
                  campaign.conversions,
                  campaign.prevConversions
                )}
              />
            }
          />
          <Stat
            label="CPA"
            value={cpa === null ? "无" : formatCurrency(cpa)}
            meta={
              <DeltaFace
                change={changeOf(cpa, prevCpaOf(campaign))}
                lowerIsBetter
              />
            }
          />
          <Stat
            label="ROAS"
            value={formatRoas(roasOf(campaign))}
            meta={`目标 ${formatRoas(campaign.targetRoas)}`}
          />
        </div>
      </FramedSection>
      <FactGroup
        title="广告活动"
        facts={[
          { label: "负责人", value: <OwnerFace ownerId={campaign.ownerId} /> },
          { label: "市场", value: <CountryFace code={campaign.market} /> },
          { label: "类型", value: TYPE_LABEL[campaign.type] },
          { label: "投放", value: deliveryLabel(campaign) },
        ]}
      />
      <FactGroup
        title="预算"
        facts={[
          {
            label: "30 天预算",
            value: formatWholeCurrency(campaign.budget),
          },
          {
            label: "已花费",
            value: (
              <>
                <span>{formatWholeCurrency(campaign.spend)}</span>
                <Muted>已用 {formatWholePercent(pacingOf(campaign))}</Muted>
              </>
            ),
          },
          { label: "收入", value: formatWholeCurrency(campaign.revenue) },
          { label: "目标 ROAS", value: formatRoas(campaign.targetRoas) },
        ]}
      />
    </>
  )
}

type TrendMetric = "conversions" | "spend"

const TREND_CONFIG = {
  conversions: { label: "转化次数", color: "var(--color-blue-500)" },
  spend: { label: "花费", color: "var(--color-blue-500)" },
} satisfies ChartConfig

const TREND_OPTIONS: { value: TrendMetric; label: string }[] = [
  { value: "conversions", label: "转化次数" },
  { value: "spend", label: "花费" },
]

// Recharts measures every tick label in a hidden span, and each measure forces
// a full-page style pass: plain labels, interval 0 and no column generator.
const NO_GRID_COLUMNS = () => []

/** A plain SVG label, so Recharts' Text never measures it. */
function DayTick({ x, y, textAnchor, payload }: XAxisTickContentProps) {
  return (
    <text
      x={x}
      y={y}
      dy="0.71em"
      textAnchor={textAnchor}
      className="fill-muted-foreground"
    >
      {formatDay(Number(payload.value))}
    </text>
  )
}

function PerformanceTab({ campaign }: { campaign: Campaign }) {
  const [metric, setMetric] = useState<TrendMetric>("conversions")
  const conversions = dailyConversionsOf(campaign)
  const spend = dailySpendOf(campaign)
  const points = conversions.map((value, day) => ({
    day,
    conversions: value,
    spend: spend[day],
  }))
  const weeks = weeklyOf(campaign)
  const cpa = cpaOf(campaign)
  const format = (value: number) =>
    metric === "spend" ? formatWholeCurrency(value) : formatInteger(value)

  return (
    <>
      <FramedSection
        title="每日趋势"
        hint={WINDOW_HINT}
        action={
          // One joined control: the metric is a single choice, not two buttons.
          <ToggleGroup
            multiple={false}
            variant="outline"
            size="sm"
            spacing={0}
            value={[metric]}
            onValueChange={(value: string[]) => {
              const next = TREND_OPTIONS.find((item) => item.value === value[0])
              if (next) setMetric(next.value)
            }}
            aria-label="图表指标"
          >
            {TREND_OPTIONS.map((item) => (
              <ToggleGroupItem
                key={item.value}
                value={item.value}
                className="text-muted-foreground data-pressed:text-foreground"
              >
                {item.label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        }
      >
        <ChartContainer
          config={TREND_CONFIG}
          initialDimension={{ width: 480, height: 176 }}
          className="aspect-auto h-44 w-full"
        >
          {/* The default accessibility layer lets arrow keys walk the days. */}
          <AreaChart
            data={points}
            margin={{ top: 8, right: 16, bottom: 0, left: 16 }}
          >
            <CartesianGrid
              vertical={false}
              verticalCoordinatesGenerator={NO_GRID_COLUMNS}
            />
            <YAxis hide interval={0} />
            <XAxis
              dataKey="day"
              type="number"
              domain={[0, WINDOW_DAYS - 1]}
              ticks={[0, 7, 14, 21, WINDOW_DAYS - 1]}
              interval={0}
              tick={DayTick}
              tickLine={false}
              axisLine={false}
              tickMargin={8}
            />
            <ChartTooltip
              cursor={{ strokeDasharray: "3 3" }}
              isAnimationActive={false}
              content={
                <ChartTooltipContent
                  labelFormatter={(_, payload) =>
                    formatDay(Number(payload[0]?.payload?.day ?? 0))
                  }
                  formatter={(value) => (
                    <div className="flex flex-1 items-center justify-between gap-6">
                      <span className="text-muted-foreground">
                        {TREND_CONFIG[metric].label}
                      </span>
                      <span className="font-medium text-foreground tabular-nums">
                        {format(Number(value))}
                      </span>
                    </div>
                  )}
                />
              }
            />
            <Area
              key={metric}
              dataKey={metric}
              type="monotone"
              stroke={`var(--color-${metric})`}
              strokeWidth={2}
              fill={`var(--color-${metric})`}
              fillOpacity={0.12}
              dot={false}
              activeDot={{ r: 4, strokeWidth: 2, stroke: "var(--background)" }}
              isAnimationActive={false}
            />
          </AreaChart>
        </ChartContainer>
      </FramedSection>

      <FramedSection
        title="每周明细"
        hint="各周数据之和为总计"
        flush
      >
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="ps-(--frame-panel-px)">周</TableHead>
              <TableHead className="text-right">花费</TableHead>
              <TableHead className="text-right">转化</TableHead>
              <TableHead className="pe-(--frame-panel-px) text-right">
                CPA
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {weeks.map((week) => (
              <TableRow key={week.key}>
                <TableCell className="ps-(--frame-panel-px) text-muted-foreground">
                  {week.label}
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {formatWholeCurrency(week.spend)}
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {formatInteger(week.conversions)}
                </TableCell>
                <TableCell className="pe-(--frame-panel-px) text-right tabular-nums">
                  {week.cpa === null ? "无" : formatCurrency(week.cpa)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
          <TableFooter>
            <TableRow>
              <TableCell className="ps-(--frame-panel-px)">30 天</TableCell>
              <TableCell className="text-right tabular-nums">
                {formatWholeCurrency(campaign.spend)}
              </TableCell>
              <TableCell className="text-right tabular-nums">
                {formatInteger(campaign.conversions)}
              </TableCell>
              <TableCell className="pe-(--frame-panel-px) text-right tabular-nums">
                {cpa === null ? "无" : formatCurrency(cpa)}
              </TableCell>
            </TableRow>
          </TableFooter>
        </Table>
      </FramedSection>
    </>
  )
}

function AudienceTab({ campaign }: { campaign: Campaign }) {
  const share = campaign.newBuyerShare
  const newBuyers = Math.round(campaign.conversions * share)
  const returning = campaign.conversions - newBuyers
  const cpm =
    campaign.impressions > 0
      ? (campaign.spend / campaign.impressions) * 1000
      : 0
  const cpc = campaign.clicks > 0 ? campaign.spend / campaign.clicks : 0
  const cvr = campaign.clicks > 0 ? campaign.conversions / campaign.clicks : 0
  const aov =
    campaign.conversions > 0 ? campaign.revenue / campaign.conversions : 0
  const mix: {
    key: string
    label: string
    count: number
    share: number
    tone: BarTone
  }[] = [
    {
      key: "new",
      label: "新买家",
      count: newBuyers,
      share,
      tone: "accent",
    },
    {
      key: "returning",
      label: "回头客",
      count: returning,
      share: 1 - share,
      tone: "track",
    },
  ]

  return (
    <>
      <FramedSection
        title="买家构成"
        hint={`${formatInteger(campaign.conversions)} 次转化，过去 30 天`}
      >
        <div className="flex flex-col gap-3">
          <ShareBar
            role="img"
            aria-label={`新买家占 ${formatWholePercent(share)}，回头客占 ${formatWholePercent(1 - share)}`}
            parts={mix}
            className="w-full"
          />
          <ul className="flex flex-col gap-1.5 text-sm">
            {mix.map((part) => (
              <li
                key={part.key}
                className="flex items-center justify-between gap-3"
              >
                <span className="flex items-center gap-2">
                  <span
                    aria-hidden="true"
                    className={cn(
                      "size-2 shrink-0 rounded-full",
                      BAR_TONE[part.tone]
                    )}
                  />
                  {part.label}
                </span>
                <span className="flex items-center gap-2 tabular-nums">
                  {formatInteger(part.count)}
                  <span className="w-9 text-right text-muted-foreground">
                    {formatWholePercent(part.share)}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        </div>
      </FramedSection>

      <FactGroup
        title="转化漏斗"
        facts={[
          {
            label: "展示次数",
            value: formatCompactInteger(campaign.impressions),
          },
          {
            label: "点击次数",
            value: (
              <>
                <span>{formatCompactInteger(campaign.clicks)}</span>
                <Muted>{formatPercent(ctrOf(campaign))} 点击率</Muted>
              </>
            ),
          },
          {
            label: "转化次数",
            value: (
              <>
                <span>{formatInteger(campaign.conversions)}</span>
                <Muted>占点击量 {formatPercent(cvr)}</Muted>
              </>
            ),
          },
        ]}
      />
      <FactGroup
        title="单位成本"
        facts={[
          { label: "CPM", value: formatCurrency(cpm) },
          { label: "CPC", value: formatCurrency(cpc) },
          { label: "客单价", value: formatCurrency(aov) },
        ]}
      />
    </>
  )
}

// ── View ──

function CampaignView({
  campaign,
  actions,
}: {
  campaign: Campaign
  actions: CampaignSheetActions
}) {
  const [tab, setTab] = useState<SheetTab>("overview")
  const paused = campaign.status === "Paused"
  const ended = campaign.status === "Ended"

  return (
    <>
      {/* Header band */}
      <div className="flex shrink-0 flex-col border-b px-5 py-3.5">
        <div className="flex items-center justify-between gap-2">
          <span className="font-mono text-xs text-muted-foreground">
            {campaign.id}
          </span>
          <div className="flex shrink-0 items-center gap-1">
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label="更多操作"
                  />
                }
              >
                {UI_ICONS.more}
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-auto">
                <DropdownMenuGroup>
                  <DropdownMenuLabel>广告活动</DropdownMenuLabel>
                  <DropdownMenuItem
                    onClick={() => actions.onDuplicate(campaign)}
                  >
                    {UI_ICONS.duplicate}
                    创建副本
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={() => actions.onCopyId(campaign.id)}
                  >
                    {UI_ICONS.copy}
                    复制 ID
                  </DropdownMenuItem>
                </DropdownMenuGroup>
                <DropdownMenuSeparator />
                <DropdownMenuGroup>
                  <DropdownMenuItem
                    variant="destructive"
                    onClick={() => actions.onDelete(campaign)}
                  >
                    {UI_ICONS.trash}
                    删除
                  </DropdownMenuItem>
                </DropdownMenuGroup>
              </DropdownMenuContent>
            </DropdownMenu>
            <SheetClose
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label="关闭"
                />
              }
            >
              {UI_ICONS.close}
            </SheetClose>
          </div>
        </div>
        <div className="mt-1.5 flex min-w-0 items-center gap-3">
          <ChannelTile channel={campaign.channel} />
          <div className="flex min-w-0 flex-col gap-0.5">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <SheetTitle className="min-w-0 truncate">
                {campaign.name}
              </SheetTitle>
              <StatusFace status={campaign.status} />
            </div>
            <SheetDescription>
              <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span>{CHANNELS[campaign.channel].label}</span>
                <DotSeparator />
                <span>{TYPE_LABEL[campaign.type]}</span>
                <DotSeparator />
                <CountryFace code={campaign.market} named={false} />
              </span>
            </SheetDescription>
          </div>
        </div>
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => actions.onEdit(campaign)}
          >
            {UI_ICONS.edit}
            编辑
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={ended}
            onClick={() => actions.onSetPaused(campaign, !paused)}
          >
            {paused ? UI_ICONS.play : UI_ICONS.pause}
            {paused ? "恢复" : "暂停"}
          </Button>
        </div>
      </div>

      <Tabs
        value={tab}
        onValueChange={(value) => {
          const next = TABS.find((item) => item.value === value)
          if (next) setTab(next.value)
        }}
        className="flex min-h-0 flex-1 flex-col gap-0"
      >
        <div className="shrink-0 border-b px-5">
          <TabsList
            variant="line"
            className="-mb-px no-scrollbar h-10! max-w-full gap-5 overflow-x-auto bg-transparent p-0 max-sm:gap-3"
          >
            {TABS.map((item) => (
              <TabsTrigger
                key={item.value}
                value={item.value}
                className="h-full! flex-none gap-1.5 px-0 text-sm font-medium after:-bottom-px!"
              >
                {item.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </div>
        <div className={SHEET_BODY}>
          <div className="flex flex-col gap-5 px-5 py-5">
            <TabsContent value="overview" className="flex flex-col gap-6">
              <OverviewTab campaign={campaign} />
            </TabsContent>
            <TabsContent value="performance" className="flex flex-col gap-6">
              <PerformanceTab campaign={campaign} />
            </TabsContent>
            <TabsContent value="audience" className="flex flex-col gap-6">
              <AudienceTab campaign={campaign} />
            </TabsContent>
          </div>
        </div>
      </Tabs>
    </>
  )
}

// ── Form: create and edit ──

function CampaignForm({
  campaign,
  actions,
}: {
  /** null is New Campaign; a record is Edit Campaign. */
  campaign: Campaign | null
  actions: CampaignSheetActions
}) {
  // Errors stay hidden until a save is refused; editing never nags before.
  const form = useForm({
    resolver: zodResolver(campaignFormSchema),
    defaultValues: campaign ? draftOf(campaign) : NEW_CAMPAIGN_DRAFT,
  })
  const bodyRef = useRef<HTMLDivElement>(null)

  // Edit opens from the view inside an open sheet, where initialFocus never
  // runs again; the form takes focus itself so it is not dropped on the page.
  useEffect(() => {
    bodyRef.current
      ?.querySelector<HTMLElement>(NAME_FIELD)
      ?.focus({ preventScroll: true })
  }, [])

  function save(values: CampaignFormValues) {
    if (campaign) actions.onSave(campaign, values)
    else actions.onCreate(values)
  }

  return (
    <>
      {/* Header band */}
      <div className="flex shrink-0 flex-col border-b px-5 py-3.5">
        <div className="flex items-center justify-between gap-2">
          <SheetTitle className="min-w-0 text-lg">
            {campaign ? "编辑广告活动" : "新建广告活动"}
          </SheetTitle>
          <SheetClose
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="关闭"
              />
            }
          >
            {UI_ICONS.close}
          </SheetClose>
        </div>
        <SheetDescription className="mt-1">
          {campaign ? (
            <span className="font-mono text-xs">{campaign.id}</span>
          ) : (
            "活动开始投放后才会产生指标数据。"
          )}
        </SheetDescription>
      </div>

      <form
        id={FORM_ID}
        noValidate
        onSubmit={form.handleSubmit(save)}
        className="flex min-h-0 flex-1 flex-col"
      >
        <div ref={bodyRef} className={SHEET_BODY}>
          <div className="flex flex-col gap-5 px-5 py-5">
            <CampaignFormFields idPrefix={ID_PREFIX} form={form} />
          </div>
        </div>

        <div className={SHEET_FOOTER}>
          {campaign ? (
            <Button
              type="button"
              variant="ghost"
              className="me-auto"
              onClick={() => actions.onCancelEdit(campaign)}
            >
              返回
            </Button>
          ) : null}
          <SheetClose
            render={
              <Button
                type="button"
                variant="outline"
                className={campaign ? undefined : "ms-auto"}
              />
            }
          >
            取消
          </SheetClose>
          <Button type="submit">
            {campaign ? null : UI_ICONS.plus}
            {campaign ? "保存更改" : "创建广告活动"}
          </Button>
        </div>
      </form>
    </>
  )
}

// ── Shell ──

export function CampaignSheet({
  state,
  campaign,
  open,
  onOpenChange,
  finalFocus,
  actions,
}: {
  /** The retained state: still set while the sheet animates out. */
  state: CampaignSheetState | null
  campaign: Campaign | null
  open: boolean
  onOpenChange: (open: boolean) => void
  finalFocus: () => HTMLElement | boolean
  actions: CampaignSheetActions
}) {
  const popupRef = useRef<HTMLDivElement>(null)
  const viewing = state?.mode === "view"

  let body: ReactNode = <SheetTitle className="sr-only">广告活动</SheetTitle>
  if (state?.mode === "create") {
    body = <CampaignForm key="create" campaign={null} actions={actions} />
  } else if (state && campaign) {
    body =
      state.mode === "edit" ? (
        <CampaignForm
          key={`edit-${campaign.id}`}
          campaign={campaign}
          actions={actions}
        />
      ) : (
        <CampaignView key={campaign.id} campaign={campaign} actions={actions} />
      )
  }

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        ref={popupRef}
        side="right"
        showCloseButton={false}
        // The view focuses the panel itself; a form opens on its Name field.
        initialFocus={() =>
          viewing
            ? (popupRef.current ?? true)
            : (popupRef.current?.querySelector<HTMLElement>(NAME_FIELD) ?? true)
        }
        finalFocus={finalFocus}
        className={SHEET_SHELL}
      >
        {body}
      </SheetContent>
    </Sheet>
  )
}
