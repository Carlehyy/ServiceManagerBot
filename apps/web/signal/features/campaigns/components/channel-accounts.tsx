/**
 * The ad accounts behind the grid's channels, when the page knows them. Home
 * passes them from Connections: a channel without an account stays out of the
 * grid and the New Campaign form, and one whose account is failing or paused
 * marks its campaigns. Without accounts the grid shows every channel, as the
 * block ships.
 */
import { createContext, useContext } from "react"
import { CircleAlertIcon, CirclePauseIcon } from "lucide-react"
import { cn } from "cn"

import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "../../../components/ui/tooltip"

import { type Channel } from "./data"

type ChannelAccount = {
  /** The connection's name, as Connections shows it. */
  name: string
  state: "live" | "failing" | "paused"
  /** What is wrong while it fails. */
  issue?: string
}

export type ChannelAccounts = Partial<Record<Channel, ChannelAccount>>

const ChannelAccountsContext = createContext<ChannelAccounts | null>(null)

export const ChannelAccountsProvider = ChannelAccountsContext.Provider

/** null when the page passed no accounts. */
export const useChannelAccounts = () => useContext(ChannelAccountsContext)

/** Every channel counts as connected when the page passed no accounts. */
export const isConnected = (
  accounts: ChannelAccounts | null | undefined,
  channel: Channel
) => !accounts || accounts[channel] !== undefined

/** Spend and conversions hold their last sync while the account is down.
 *  Icon only, so the campaign's market and type keep the narrow line; the
 *  grid's description counts the failing ones in words. It renders inside
 *  CampaignCell, which is memoized already. */
export function AccountSyncFace({ channel }: { channel: Channel }) {
  const account = useChannelAccounts()?.[channel]
  if (!account || account.state === "live") return null
  const failing = account.state === "failing"

  return (
    <Tooltip>
      <TooltipTrigger
        aria-label={failing ? "未同步" : "同步已暂停"}
        className={cn(
          "-m-1 flex shrink-0 cursor-default items-center p-1 outline-none focus-visible:ring-1 focus-visible:ring-ring",
          failing ? "text-destructive" : "text-muted-foreground"
        )}
      >
        {failing ? (
          <CircleAlertIcon className="size-3" aria-hidden="true" />
        ) : (
          <CirclePauseIcon className="size-3" aria-hidden="true" />
        )}
      </TooltipTrigger>
      <TooltipContent className="max-w-64">
        {failing
          ? `${account.name} 同步失败${account.issue ? `: ${account.issue}` : ""}。花费和转化数据停留在上次成功同步。`
          : `${account.name} 已暂停，花费和转化数据停留在上次同步。`}
      </TooltipContent>
    </Tooltip>
  )
}
