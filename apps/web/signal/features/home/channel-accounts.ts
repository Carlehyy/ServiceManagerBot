import { type ChannelAccounts } from "../../features/campaigns/components/channel-accounts"
import { type Channel } from "../../features/campaigns/components/data"
import {
  type Connection,
  type IntegrationId,
} from "../../features/connections/components/data"

/**
 * Home's one piece of glue between its two blocks: which ad platform reports
 * which of Campaign Performance's channels. Google Ads also runs YouTube.
 */
export const ACCOUNT_CHANNELS: Partial<Record<IntegrationId, Channel[]>> = {
  googleAds: ["google", "youtube"],
  appleAds: ["apple"],
  redditAds: ["reddit"],
  xAds: ["x"],
  spotifyAds: ["spotify"],
}

const SEVERITY = { live: 0, paused: 1, failing: 2 }

/**
 * The ad account behind each channel, as Connections holds it now. An account
 * still on its first sync has nothing to show yet, so its channels wait for
 * it; a channel with more than one account takes the worst of them.
 */
export function channelAccounts(connections: Connection[]): ChannelAccounts {
  const accounts: ChannelAccounts = {}
  for (const connection of connections) {
    const channels = ACCOUNT_CHANNELS[connection.integration]
    if (!channels || connection.health === "pending") continue
    const account = {
      name: connection.name,
      state:
        connection.health === "failing"
          ? ("failing" as const)
          : connection.paused
            ? ("paused" as const)
            : ("live" as const),
      issue: connection.issue,
    }
    for (const channel of channels) {
      const current = accounts[channel]
      if (!current || SEVERITY[account.state] > SEVERITY[current.state])
        accounts[channel] = account
    }
  }
  return accounts
}
