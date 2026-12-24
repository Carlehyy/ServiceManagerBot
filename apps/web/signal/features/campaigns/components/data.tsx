import { type ComponentProps, type ReactNode } from "react"
import type { Badge } from "../../../components/reui/badge"

import { Apple } from "../../../components/ui/svgs/apple"
import { AppleDark } from "../../../components/ui/svgs/appleDark"
import { Google } from "../../../components/ui/svgs/google"
import { Reddit } from "../../../components/ui/svgs/reddit"
import { Spotify } from "../../../components/ui/svgs/spotify"
import { X } from "../../../components/ui/svgs/x"
import { XDark } from "../../../components/ui/svgs/xDark"
import { Youtube } from "../../../components/ui/svgs/youtube"
import { CircleCheckIcon } from "lucide-react"

import {
  CREATIVE_ANGLES,
  OWNERS,
  PRODUCT_LINES,
  SEARCH_ANGLES,
  WINDOW_END_MS,
} from "../content"

export { OWNERS, WINDOW_END_MS }

export type Channel =
  "google" | "youtube" | "apple" | "reddit" | "x" | "spotify"

export type CampaignStatus =
  "Live" | "Learning" | "Limited" | "Paused" | "Ended"

export type CampaignType =
  "Prospecting" | "Retargeting" | "Brand Search" | "Lookalike" | "Winback"

export type CountryCode =
  "US" | "GB" | "CA" | "AU" | "DE" | "FR" | "ES" | "JP" | "BR" | "MX"

export interface CampaignOwner {
  id: string
  name: string
  initials: string
  avatar?: string
}

export interface Campaign {
  id: string
  name: string
  channel: Channel
  type: CampaignType
  status: CampaignStatus
  market: CountryCode
  ownerId: string
  /** Budget for the 30-day window, USD. */
  budget: number
  spend: number
  prevSpend: number
  impressions: number
  clicks: number
  conversions: number
  prevConversions: number
  revenue: number
  targetRoas: number
  /** Share of conversions from first-time buyers, 0 to 1. */
  newBuyerShare: number
  /** First and last delivering day, as indexes into the window. */
  activeFrom: number
  activeTo: number
  seed: number
  searchText: string
}

export const TOAST_SUCCESS_ICON = (
  <CircleCheckIcon className="size-4 text-success" aria-hidden="true" />
)

export const WINDOW_DAYS = 30

export const CHANNEL_ORDER: Channel[] = [
  "google",
  "youtube",
  "apple",
  "reddit",
  "x",
  "spotify",
]

export const CHANNELS: Record<Channel, { label: string; logo: ReactNode }> = {
  google: { label: "Google 搜索", logo: <Google aria-hidden="true" /> },
  youtube: { label: "YouTube", logo: <Youtube aria-hidden="true" /> },
  apple: {
    label: "Apple Ads",
    logo: (
      <>
        <Apple aria-hidden="true" className="dark:hidden" />
        <AppleDark aria-hidden="true" className="hidden dark:block" />
      </>
    ),
  },
  reddit: { label: "Reddit", logo: <Reddit aria-hidden="true" /> },
  x: {
    label: "X",
    logo: (
      <>
        <X aria-hidden="true" className="dark:hidden" />
        <XDark aria-hidden="true" className="hidden dark:block" />
      </>
    ),
  },
  spotify: { label: "Spotify", logo: <Spotify aria-hidden="true" /> },
}

export const STATUS_LABEL: Record<CampaignStatus, string> = {
  Live: "投放中",
  Learning: "学习中",
  Limited: "受限",
  Paused: "已暂停",
  Ended: "已结束",
}

export const TYPE_LABEL: Record<CampaignType, string> = {
  Prospecting: "潜客开发",
  Retargeting: "再营销",
  "Brand Search": "品牌搜索",
  Lookalike: "相似受众",
  Winback: "客户召回",
}

export const STATUS_ORDER: CampaignStatus[] = [
  "Live",
  "Learning",
  "Limited",
  "Paused",
  "Ended",
]

export const statusBadgeVariant: Record<
  CampaignStatus,
  ComponentProps<typeof Badge>["variant"]
> = {
  Live: "success-light",
  Learning: "info-light",
  Limited: "warning-light",
  Paused: "outline",
  Ended: "outline",
}

export const TYPE_ORDER: CampaignType[] = [
  "Prospecting",
  "Retargeting",
  "Brand Search",
  "Lookalike",
  "Winback",
]

export const COUNTRY_ORDER: CountryCode[] = [
  "US",
  "GB",
  "CA",
  "AU",
  "DE",
  "FR",
  "ES",
  "JP",
  "BR",
  "MX",
]

export const COUNTRY_NAME: Record<CountryCode, string> = {
  US: "美国",
  GB: "英国",
  CA: "加拿大",
  AU: "澳大利亚",
  DE: "德国",
  FR: "法国",
  ES: "西班牙",
  JP: "日本",
  BR: "巴西",
  MX: "墨西哥",
}

export const OWNER_BY_ID = new Map(OWNERS.map((owner) => [owner.id, owner]))

// ── Generator ──

/** Three pages at the default page size; a demo never needs more to prove CRUD. */
export const CAMPAIGN_COUNT = 30

/** Audiences each network actually sells; search networks carry brand terms. */
export const CHANNEL_TYPES: Record<Channel, CampaignType[]> = {
  google: ["Prospecting", "Retargeting", "Brand Search", "Winback"],
  youtube: ["Prospecting", "Retargeting", "Lookalike", "Winback"],
  apple: ["Brand Search", "Prospecting"],
  reddit: ["Prospecting", "Retargeting", "Lookalike"],
  x: ["Prospecting", "Retargeting", "Lookalike", "Winback"],
  spotify: ["Prospecting", "Lookalike"],
}

/** Per-channel cost and response curves; CPM in USD, rates as fractions. */
const CHANNEL_PROFILE: Record<
  Channel,
  { cpm: number; ctr: number; cvr: number; aov: number }
> = {
  google: { cpm: 48, ctr: 0.038, cvr: 0.045, aov: 128 },
  youtube: { cpm: 9.5, ctr: 0.0065, cvr: 0.021, aov: 142 },
  apple: { cpm: 30, ctr: 0.06, cvr: 0.015, aov: 115 },
  reddit: { cpm: 4.6, ctr: 0.0052, cvr: 0.018, aov: 109 },
  x: { cpm: 5.8, ctr: 0.0071, cvr: 0.014, aov: 104 },
  spotify: { cpm: 11, ctr: 0.0045, cvr: 0.02, aov: 136 },
}

const TYPE_PROFILE: Record<
  CampaignType,
  { cpm: number; ctr: number; cvr: number; target: number; newBuyers: number }
> = {
  Prospecting: { cpm: 1, ctr: 1, cvr: 1, target: 2.5, newBuyers: 0.78 },
  Retargeting: { cpm: 1.3, ctr: 1.3, cvr: 2.4, target: 6, newBuyers: 0.22 },
  "Brand Search": { cpm: 1, ctr: 1.8, cvr: 1.4, target: 8, newBuyers: 0.48 },
  Lookalike: { cpm: 1.1, ctr: 1.05, cvr: 1.1, target: 3, newBuyers: 0.7 },
  Winback: { cpm: 1.2, ctr: 1.2, cvr: 1.6, target: 4.5, newBuyers: 0.12 },
}

/** Small seeded PRNG so every reload builds the same rows. */
export function createRandom(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const between = (random: () => number, min: number, max: number) =>
  min + random() * (max - min)

function pick<T>(random: () => number, items: readonly T[]): T {
  return items[Math.floor(random() * items.length)]
}

function pickStatus(roll: number): CampaignStatus {
  if (roll < 0.52) return "Live"
  if (roll < 0.64) return "Learning"
  if (roll < 0.74) return "Limited"
  if (roll < 0.9) return "Paused"
  return "Ended"
}

// 36^5 ids; the multiplier shares no factor with 2 or 3, so ids never repeat.
const ID_SPACE = 36 ** 5
const campaignId = (index: number) =>
  `cmp_${(ID_SPACE + ((index * 7_919_993) % ID_SPACE)).toString(36).slice(1)}`

function createCampaign(index: number): Campaign {
  const seed = 0x51f2 + index * 977
  const random = createRandom(seed)

  const channel = pick(random, CHANNEL_ORDER)
  const type = pick(random, CHANNEL_TYPES[channel])
  const status = pickStatus(random())
  const market = pick(random, COUNTRY_ORDER)
  const owner = pick(random, OWNERS)
  const angle = pick(
    random,
    type === "Brand Search" ? SEARCH_ANGLES : CREATIVE_ANGLES
  )
  const name = `${pick(random, PRODUCT_LINES)} ${angle}`

  const last = WINDOW_DAYS - 1
  let activeFrom = 0
  let activeTo = last
  if (status === "Learning") activeFrom = Math.round(between(random, 12, 25))
  if (status === "Paused") activeTo = Math.round(between(random, 9, 24))
  if (status === "Ended") activeTo = Math.round(between(random, 10, 22))
  const activeShare = (activeTo - activeFrom + 1) / WINDOW_DAYS

  // Log-uniform budgets from 2K to 90K, snapped to the nearest 500.
  const budget =
    Math.round(
      Math.exp(between(random, Math.log(2000), Math.log(90000))) / 500
    ) * 500
  const pace =
    status === "Limited"
      ? between(random, 0.97, 1)
      : status === "Ended"
        ? between(random, 0.94, 1)
        : status === "Live"
          ? between(random, 0.72, 1.03)
          : activeShare * between(random, 0.85, 1)
  const spend = Math.round(budget * pace)

  const channelProfile = CHANNEL_PROFILE[channel]
  const typeProfile = TYPE_PROFILE[type]
  // One quality factor per campaign spreads ROAS around its target.
  const quality =
    status === "Limited"
      ? between(random, 1.05, 1.6)
      : between(random, 0.62, 1.55)

  const impressions = Math.round(
    (spend / (channelProfile.cpm * typeProfile.cpm)) * 1000
  )
  const clicks = Math.round(
    impressions *
      channelProfile.ctr *
      typeProfile.ctr *
      between(random, 0.8, 1.2)
  )
  const conversions = Math.round(
    clicks * channelProfile.cvr * typeProfile.cvr * quality
  )
  const revenue = Math.round(
    conversions * channelProfile.aov * between(random, 0.86, 1.14)
  )

  // Learning campaigns launched inside the window, so they have no prior period.
  const growth = between(random, -0.38, 0.46)
  const prevConversions =
    status === "Learning" ? 0 : Math.round(conversions / (1 + growth))
  const prevSpend =
    status === "Learning" ? 0 : Math.round(spend * between(random, 0.82, 1.18))

  const newBuyerShare = Math.min(
    0.96,
    Math.max(0.04, typeProfile.newBuyers + between(random, -0.14, 0.14))
  )

  const id = campaignId(index)
  return {
    id,
    name,
    channel,
    type,
    status,
    market,
    ownerId: owner.id,
    budget,
    spend,
    prevSpend,
    impressions,
    clicks,
    conversions,
    prevConversions,
    revenue,
    targetRoas: typeProfile.target,
    newBuyerShare,
    activeFrom,
    activeTo,
    seed,
    searchText: searchTextOf({
      name,
      id,
      channel,
      type,
      market,
      ownerId: owner.id,
    }),
  }
}

/** Lowercased haystack for the toolbar search; rebuilt on every edit. */
function searchTextOf(
  campaign: Pick<
    Campaign,
    "name" | "id" | "channel" | "type" | "market" | "ownerId"
  >
) {
  return [
    campaign.name,
    campaign.id,
    CHANNELS[campaign.channel].label,
    TYPE_LABEL[campaign.type],
    COUNTRY_NAME[campaign.market],
    campaign.market,
    OWNER_BY_ID.get(campaign.ownerId)?.name ?? "",
  ]
    .join(" ")
    .toLowerCase()
}

// ── Create and edit ──

/** What the form edits; numbers stay text so an emptied input never snaps to 0. */
export interface CampaignDraft {
  name: string
  channel: Channel
  type: CampaignType
  market: CountryCode
  ownerId: string
  status: CampaignStatus
  budget: string
  targetRoas: string
}

export const typeDefaults = (type: CampaignType) => ({
  targetRoas: TYPE_PROFILE[type].target,
  newBuyerShare: TYPE_PROFILE[type].newBuyers,
})

export const NEW_CAMPAIGN_DRAFT: CampaignDraft = {
  name: "",
  channel: "google",
  type: "Prospecting",
  market: "US",
  ownerId: "own_sq",
  status: "Learning",
  budget: "5000",
  targetRoas: "",
}

export const draftOf = (campaign: Campaign): CampaignDraft => ({
  name: campaign.name,
  channel: campaign.channel,
  type: campaign.type,
  market: campaign.market,
  ownerId: campaign.ownerId,
  status: campaign.status,
  budget: String(campaign.budget),
  targetRoas: String(campaign.targetRoas),
})

/** The edited fields applied to a record; delivery history is never rewritten. */
export function applyDraft(campaign: Campaign, draft: CampaignDraft): Campaign {
  const next = {
    ...campaign,
    name: draft.name.trim(),
    channel: draft.channel,
    type: draft.type,
    market: draft.market,
    ownerId: draft.ownerId,
    status: draft.status,
    budget: Number(draft.budget),
    targetRoas: draft.targetRoas.trim()
      ? Number(draft.targetRoas)
      : typeDefaults(draft.type).targetRoas,
  }
  return { ...next, searchText: searchTextOf(next) }
}

/** A launch from the form: no delivery yet, so every metric starts at zero. */
export function campaignFromDraft(
  draft: CampaignDraft,
  index: number
): Campaign {
  const id = campaignId(index)
  const blank: Campaign = {
    id,
    name: "",
    channel: draft.channel,
    type: draft.type,
    status: draft.status,
    market: draft.market,
    ownerId: draft.ownerId,
    budget: 0,
    spend: 0,
    prevSpend: 0,
    impressions: 0,
    clicks: 0,
    conversions: 0,
    prevConversions: 0,
    revenue: 0,
    targetRoas: 0,
    newBuyerShare: typeDefaults(draft.type).newBuyerShare,
    activeFrom: WINDOW_DAYS - 1,
    activeTo: WINDOW_DAYS - 1,
    seed: 0x51f2 + index * 977,
    searchText: "",
  }
  return applyDraft(blank, draft)
}

export const CAMPAIGNS: Campaign[] = Array.from(
  { length: CAMPAIGN_COUNT },
  (_, index) => createCampaign(index)
)
