import { useMemo } from "react"

import { DataGridView as CampaignPerformance } from "../../../features/campaigns/components/data-grid-view"
import { type Connection } from "../../../features/connections/components/data"

import { channelAccounts } from "../channel-accounts"

/** Campaign Performance fed by the ad accounts in Connections. */
export function LinkedCampaigns({
  connections,
}: {
  connections: Connection[]
}) {
  const accounts = useMemo(() => channelAccounts(connections), [connections])
  return <CampaignPerformance accounts={accounts} />
}
