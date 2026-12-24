import { describe, expect, it } from "vitest"

import { CHANNEL_ORDER } from "../../../../signal/features/campaigns/components/data"
import {
  CONNECTIONS,
  type Connection,
} from "../../../../signal/features/connections/components/data"

import { channelAccounts } from "../../../../signal/features/home/channel-accounts"

const byName = (name: string) => {
  const connection = CONNECTIONS.find((item) => item.name === name)
  if (!connection) throw new Error(`No ${name} in the seed`)
  return connection
}

const without = (name: string) =>
  CONNECTIONS.filter((connection) => connection.name !== name)

/** A Spotify Ads account as Connect Source makes it, before and after its
 *  first sync lands. */
const spotify = (health: Connection["health"]): Connection => ({
  ...byName("google-ads"),
  id: "CON-115",
  name: "spotify-ads",
  integration: "spotifyAds",
  health,
})

describe("channelAccounts", () => {
  it("starts with every channel but Spotify, which Connect Source brings", () => {
    const accounts = channelAccounts(CONNECTIONS)
    expect(Object.keys(accounts).sort()).toEqual(
      CHANNEL_ORDER.filter((channel) => channel !== "spotify").sort()
    )
  })

  it("reports Google Search and YouTube through the one Google Ads account", () => {
    const accounts = channelAccounts(CONNECTIONS)
    expect(accounts.google?.name).toBe("google-ads")
    expect(accounts.youtube?.name).toBe("google-ads")
  })

  it("marks X failing while x-ads fails, with its issue", () => {
    const { x } = channelAccounts(CONNECTIONS)
    expect(x?.state).toBe("failing")
    expect(x?.name).toBe("x-ads")
    expect(x?.issue).toMatch(/401/)
  })

  it("clears the mark once x-ads is healthy again", () => {
    const fixed = CONNECTIONS.map((connection) =>
      connection.name === "x-ads"
        ? { ...connection, health: "healthy" as const, issue: undefined }
        : connection
    )
    expect(channelAccounts(fixed).x?.state).toBe("live")
  })

  it("marks a paused account's channels paused", () => {
    const paused = CONNECTIONS.map((connection) =>
      connection.name === "google-ads"
        ? { ...connection, paused: true }
        : connection
    )
    const accounts = channelAccounts(paused)
    expect(accounts.google?.state).toBe("paused")
    expect(accounts.youtube?.state).toBe("paused")
  })

  it("waits for a new account's first sync before its channel shows", () => {
    expect(
      channelAccounts([...CONNECTIONS, spotify("pending")]).spotify
    ).toBeUndefined()
    expect(
      channelAccounts([...CONNECTIONS, spotify("healthy")]).spotify
    ).toEqual(expect.objectContaining({ name: "spotify-ads", state: "live" }))
  })

  it("drops a deleted account's channels", () => {
    expect(channelAccounts(without("reddit-ads")).reddit).toBeUndefined()
  })

  it("takes the worst of two accounts on one channel", () => {
    const second = {
      ...byName("x-ads"),
      id: "CON-115",
      name: "x-ads-eu",
      health: "healthy" as const,
      issue: undefined,
    }
    expect(channelAccounts([second, ...CONNECTIONS]).x?.name).toBe("x-ads")
  })
})
