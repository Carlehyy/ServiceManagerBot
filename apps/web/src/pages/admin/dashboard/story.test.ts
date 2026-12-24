import { describe, expect, it } from "vitest"

import {
  CAMPAIGNS,
  CHANNELS,
  type Channel,
} from "../../../../signal/features/campaigns/components/data"
import { OWNERS, WINDOW_END_MS } from "../../../../signal/features/campaigns/content"
import {
  INTEGRATIONS,
  PEOPLE,
  RAW_CONNECTIONS,
  REFERENCE_MS,
  type IntegrationId,
} from "../../../../signal/features/connections/content"

import { EMPTY_FILTER_QUERY } from "../../../../signal/features/campaigns/components/campaign-filters"
import { getCampaignQueryResult, summarize } from "../../../../signal/features/campaigns/components/campaign-query"
import { CONNECTIONS } from "../../../../signal/features/connections/components/data"
import { ACCOUNT_CHANNELS, channelAccounts } from "../../../../signal/features/home/channel-accounts"

// Home shows both blocks as one story; their data files must agree on it.
type Seed = { name: string; columns: { name: string; values?: string[] }[] }

/** The values a seed's column can take, for columns that list them. */
function columnValues(seeds: Seed[], column: string) {
  return seeds.flatMap((seed) =>
    seed.columns
      .filter((item) => item.name === column)
      .flatMap((item) => item.values ?? [])
  )
}

/** An ad account's datasets: its catalog starters and every connection's. */
function accountSeeds(integration: IntegrationId): Seed[] {
  return [
    ...INTEGRATIONS[integration].starter,
    ...RAW_CONNECTIONS.filter((raw) => raw.integration === integration).flatMap(
      (raw) => raw.datasets.map(([seed]) => seed)
    ),
  ]
}

const runsOn = (name: string, channels: Channel[]) =>
  CAMPAIGNS.some(
    (campaign) => campaign.name === name && channels.includes(campaign.channel)
  )

describe("campaigns and connections on Home", () => {
  it("keeps the initial totals and searches localized names, markets and types together", () => {
    const accounts = channelAccounts(CONNECTIONS)
    const rows = CAMPAIGNS.filter((campaign) => accounts[campaign.channel])
    expect(summarize(rows)).toMatchObject({ count: 22, live: 13, belowTarget: 13 })
    const search = (searchQuery: string) => getCampaignQueryResult({
      rows,
      searchQuery,
      filterQuery: EMPTY_FILTER_QUERY,
      sorting: [{ id: "spend", desc: true }],
    })
    expect(search("北极星指标 巴西 潜客开发").map((row) => row.id)).toEqual(["cmp_x09qn"])
    expect(search("北极星指标 巴西 再营销")).toEqual([])
  })

  it("reads the same today in both blocks", () => {
    const day = (ms: number) => new Date(ms).toISOString().slice(0, 10)
    expect(day(WINDOW_END_MS)).toBe(day(REFERENCE_MS))
  })

  it("has every campaign owner in Connections, with the same face", () => {
    for (const owner of OWNERS) {
      const person = PEOPLE.find((item) => item.name === owner.name)
      expect(person, owner.name).toBeDefined()
      expect(person?.avatar, owner.name).toBe(owner.avatar)
    }
  })

  it("offers an ad platform in the catalog for every channel the grid has", () => {
    const covered = new Set(
      Object.entries(ACCOUNT_CHANNELS)
        .filter(([integration]) => integration in INTEGRATIONS)
        .flatMap(([, channels]) => channels)
    )
    for (const campaign of CAMPAIGNS)
      expect(covered.has(campaign.channel), campaign.name).toBe(true)
  })

  it("lists every grid campaign in its ad account, and no other channel's", () => {
    const gridNames = new Set(CAMPAIGNS.map((campaign) => campaign.name))
    for (const [integration, channels] of Object.entries(ACCOUNT_CHANNELS)) {
      const listed = columnValues(
        accountSeeds(integration as IntegrationId).filter(
          (seed) => seed.name === "campaigns"
        ),
        "name"
      )
      for (const campaign of CAMPAIGNS.filter((item) =>
        channels.includes(item.channel)
      ))
        expect(listed, `${integration}: ${campaign.name}`).toContain(
          campaign.name
        )
      // Anything else an account lists ended before the grid's 30 days.
      for (const name of listed)
        if (!runsOn(name, channels))
          expect(gridNames.has(name), `${integration}: ${name}`).toBe(false)
    }
  })

  it("reports only the grid's campaigns, on their own channel, in each ad account", () => {
    for (const [integration, channels] of Object.entries(ACCOUNT_CHANNELS)) {
      const names = columnValues(
        accountSeeds(integration as IntegrationId),
        "campaign"
      )
      expect(names.length, integration).toBeGreaterThan(0)
      for (const name of names)
        expect(runsOn(name, channels), `${integration}: ${name}`).toBe(true)
    }
  })

  it("names channels as the grid does in the warehouse and the budgets", () => {
    const labels = Object.values(CHANNELS).map((channel) => channel.label)
    // Slack's datasets have a channel column too, for chat channels.
    const seeds = RAW_CONNECTIONS.filter(
      (raw) =>
        raw.integration === "bigquery" || raw.integration === "googleDrive"
    ).flatMap((raw) => raw.datasets.map(([seed]) => seed))
    const channels = columnValues(seeds, "channel")
    expect(channels.length).toBeGreaterThan(0)
    for (const channel of channels) expect(labels).toContain(channel)
  })
})
