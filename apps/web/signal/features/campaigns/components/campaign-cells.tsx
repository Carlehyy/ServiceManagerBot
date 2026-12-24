import { createContext, memo, useContext } from "react"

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
  changeOf,
  cpaOf,
  ctrOf,
  formatCompactCurrency,
  formatCompactInteger,
  formatCurrency,
  formatInteger,
  formatPercent,
  formatWholePercent,
  pacingOf,
  prevCpaOf,
} from "./campaign-metrics"
import { AccountSyncFace } from "./channel-accounts"
import {
  TYPE_LABEL, CHANNELS, type Campaign } from "./data"
import { UI_ICONS } from "./icons"
import {
  ChannelTile,
  CountryFace,
  DeltaFace,
  DotSeparator,
} from "./value-faces"

export interface CampaignActions {
  /** origin: the control that opened it, which takes focus back on close. */
  openDetails: (id: string, origin: HTMLElement | null) => void
  openEdit: (id: string, origin: HTMLElement | null) => void
  setPaused: (campaign: Campaign, paused: boolean) => void
  duplicate: (campaign: Campaign) => void
  copyId: (id: string) => void
  requestDelete: (campaign: Campaign, origin: HTMLElement | null) => void
}

const CampaignActionsContext = createContext<CampaignActions | null>(null)

export const CampaignActionsProvider = CampaignActionsContext.Provider

function useCampaignActions() {
  const actions = useContext(CampaignActionsContext)
  if (!actions) {
    throw new Error("Campaign cells must render inside CampaignActionsProvider")
  }
  return actions
}

export const CampaignCell = memo(function CampaignCell({
  campaign,
}: {
  campaign: Campaign
}) {
  const { openDetails } = useCampaignActions()

  return (
    <div className="flex min-w-0 items-center gap-2.5">
      <ChannelTile channel={campaign.channel} />
      <div className="flex min-w-0 flex-col gap-0.5">
        <button
          type="button"
          onClick={(event) => openDetails(campaign.id, event.currentTarget)}
          aria-label={`打开 ${campaign.name}, ${CHANNELS[campaign.channel].label}`}
          className="cursor-pointer truncate text-left font-medium text-foreground underline-offset-2 transition-colors hover:text-primary hover:underline"
        >
          {campaign.name}
        </button>
        <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          <span className="shrink-0">
            <CountryFace code={campaign.market} named={false} />
          </span>
          <DotSeparator />
          <span className="truncate">{TYPE_LABEL[campaign.type]}</span>
          <AccountSyncFace channel={campaign.channel} />
        </span>
      </div>
    </div>
  )
})

/** Spend with its pacing against the 30-day budget. */
export const SpendCell = memo(function SpendCell({
  campaign,
}: {
  campaign: Campaign
}) {
  return (
    <div className="flex min-w-0 flex-col items-end gap-0.5">
      <span className="font-medium text-foreground tabular-nums">
        {formatCompactCurrency(campaign.spend)}
      </span>
      <span className="truncate text-xs text-muted-foreground tabular-nums">
        {formatWholePercent(pacingOf(campaign))} /{" "}
        {formatCompactCurrency(campaign.budget)}
      </span>
    </div>
  )
})

export const ConversionsCell = memo(function ConversionsCell({
  campaign,
}: {
  campaign: Campaign
}) {
  return (
    <div className="flex min-w-0 flex-col items-end gap-0.5">
      <span className="font-medium text-foreground tabular-nums">
        {formatInteger(campaign.conversions)}
      </span>
      <DeltaFace
        change={changeOf(campaign.conversions, campaign.prevConversions)}
      />
    </div>
  )
})

export const CpaCell = memo(function CpaCell({
  campaign,
}: {
  campaign: Campaign
}) {
  const cpa = cpaOf(campaign)
  if (cpa === null) {
    return <span className="text-xs text-muted-foreground">暂无转化</span>
  }

  return (
    <div className="flex min-w-0 flex-col items-end gap-0.5">
      <span className="text-foreground tabular-nums">
        {formatCurrency(cpa)}
      </span>
      <DeltaFace change={changeOf(cpa, prevCpaOf(campaign))} lowerIsBetter />
    </div>
  )
})

export const CtrCell = memo(function CtrCell({
  campaign,
}: {
  campaign: Campaign
}) {
  return (
    <div className="flex min-w-0 flex-col items-end gap-0.5">
      <span className="text-foreground tabular-nums">
        {formatPercent(ctrOf(campaign))}
      </span>
      <span className="truncate text-xs text-muted-foreground tabular-nums">
        {formatCompactInteger(campaign.clicks)} 次点击
      </span>
    </div>
  )
})

export const ImpressionsCell = memo(function ImpressionsCell({
  campaign,
}: {
  campaign: Campaign
}) {
  return (
    <span className="text-foreground tabular-nums">
      {formatCompactInteger(campaign.impressions)}
    </span>
  )
})

export const ActionsCell = memo(function ActionsCell({
  campaign,
}: {
  campaign: Campaign
}) {
  const actions = useCampaignActions()
  const paused = campaign.status === "Paused"
  const ended = campaign.status === "Ended"
  // Menu items unmount on select, so focus returns to the row's trigger.
  const origin = () =>
    document.querySelector<HTMLElement>(`[data-row-actions="${campaign.id}"]`)

  // Centred, so the gaps stay equal whatever size the style gives icon-sm.
  return (
    <div className="flex justify-center">
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              data-row-actions={campaign.id}
              aria-label={`操作 ${campaign.name}`}
            />
          }
        >
          {UI_ICONS.more}
        </DropdownMenuTrigger>
        <DropdownMenuContent side="bottom" align="end" className="w-auto">
          <DropdownMenuGroup>
            <DropdownMenuLabel>广告活动</DropdownMenuLabel>
            <DropdownMenuItem
              onClick={() => actions.openDetails(campaign.id, origin())}
            >
              {UI_ICONS.view}
              查看详情
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={() => actions.openEdit(campaign.id, origin())}
            >
              {UI_ICONS.edit}
              编辑
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={ended}
              onClick={() => actions.setPaused(campaign, !paused)}
            >
              {paused ? UI_ICONS.play : UI_ICONS.pause}
              {paused ? "恢复" : "暂停"}
            </DropdownMenuItem>
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuGroup>
            <DropdownMenuItem onClick={() => actions.duplicate(campaign)}>
              {UI_ICONS.duplicate}
              创建副本
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => actions.copyId(campaign.id)}>
              {UI_ICONS.copy}
              复制 ID
            </DropdownMenuItem>
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuGroup>
            <DropdownMenuItem
              variant="destructive"
              onClick={() => actions.requestDelete(campaign, origin())}
            >
              {UI_ICONS.trash}
              删除
            </DropdownMenuItem>
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
})
