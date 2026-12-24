/**
 * Everything the Connections page shows that is data rather than design: the
 * alert channel, vault and CLI names, the demo clock and trend history, the
 * people, the jobs that read datasets, the integration catalog with its
 * dataset seeds, and the connections themselves. Change the page's data here;
 * nothing under `components/` needs to change with it.
 *
 * The data is Signal's own growth team: the sources Signal reads to analyse
 * its product. The app database, the event warehouse and Stripe billing sit
 * beside four ad accounts whose spend Campaign Performance shows, and the
 * campaign names in those accounts are the grid's own. Spotify Ads waits in
 * the catalog: connecting it through Connect Source brings the Spotify
 * campaigns into the grid once its first sync lands. The people are the
 * campaign owners and the signed-in user, and the clock is the grid's last day.
 */
import type {
  ColumnSpec,
  DatasetSeed,
  Integration,
  Person,
  RawConnection,
} from "./components/data"

import { Apple } from "../../components/ui/svgs/apple"
import { AppleDark } from "../../components/ui/svgs/appleDark"
import { Dropbox } from "../../components/ui/svgs/dropbox"
import { GithubDark } from "../../components/ui/svgs/githubDark"
import { GithubLight } from "../../components/ui/svgs/githubLight"
import { Google } from "../../components/ui/svgs/google"
import { GoogleCloud } from "../../components/ui/svgs/googleCloud"
import { Drive as GoogleDrive } from "../../components/ui/svgs/drive"
import { Linear } from "../../components/ui/svgs/linear"
import { Neon } from "../../components/ui/svgs/neon"
import { Planetscale } from "../../components/ui/svgs/planetscale"
import { PlanetscaleDark } from "../../components/ui/svgs/planetscaleDark"
import { Reddit } from "../../components/ui/svgs/reddit"
import { Redis } from "../../components/ui/svgs/redis"
import { Slack } from "../../components/ui/svgs/slack"
import { Spotify } from "../../components/ui/svgs/spotify"
import { Stripe } from "../../components/ui/svgs/stripe"
import { Supabase } from "../../components/ui/svgs/supabase"
import { X } from "../../components/ui/svgs/x"
import { XDark } from "../../components/ui/svgs/xDark"

// customize: the channel failure alerts land in, the secret store and the CLI
// the preview's copy action names.
export const ALERT_CHANNEL = "#growth-data"
export const VAULT_NAME = "Signal 凭据库"
export const CLI_NAME = "signal"

/** The demo clock: every relative time reads against this instant. Campaign
 *  Performance's reporting window ends on the same day. */
export const REFERENCE_MS = Date.parse("2026-09-29T14:20:00Z")
/** Totals before today, oldest first: the stat cards' trend lines. Scaled to
 *  today's 6.5M, which the connections below generate. */
export const ROWS_BY_DAY = [
  5_700_000, 5_980_000, 5_530_000, 6_260_000, 6_590_000, 5_100_000, 4_870_000,
  6_170_000, 6_420_000, 6_350_000, 6_650_000, 6_050_000, 6_250_000,
]
export const FAILED_BY_DAY = [0, 1, 0, 0, 2, 1, 0, 1, 0, 3, 2, 0, 2]
/** Yesterday the warehouse was already degraded and growth-slack paused at
 *  19:00; x-ads failed today. */
export const HEALTHY_YESTERDAY = 11
export const LINKED_LAST_WEEK = 31

// ── Ids ──

export type IntegrationId =
  | "neon"
  | "planetscale"
  | "supabase"
  | "redis"
  | "bigquery"
  | "stripe"
  | "googleAds"
  | "appleAds"
  | "redditAds"
  | "xAds"
  | "spotifyAds"
  | "github"
  | "linear"
  | "slack"
  | "googleDrive"
  | "dropbox"
export type Team = "增长" | "平台" | "计费" | "数据" | "SRE"
export type PersonId =
  | "nick"
  | "sana"
  | "priya"
  | "kenji"
  | "omar"
  | "sofia"
  | "sarah"
  | "david"
  | "emma"
  | "michael"
  | "alex"
export type ConsumerId =
  | "JOB-214"
  | "JOB-219"
  | "JOB-226"
  | "JOB-237"
  | "JOB-240"
  | "JOB-263"
  | "JOB-272"
  | "JOB-304"
  | "SLO-105"
  | "attribution-model"
  | "release-annotations"
  | "experiment-readouts"

// ── People ──

/** Nick Bold, the user signed in to the shell: his actions carry his name. */
export const CURRENT_USER_ID: PersonId = "nick"

export const PEOPLE: Person[] = [
  {
    id: "nick",
    name: "Nick Bold",
    avatar:
      new URL("../../assets/photo-1543299750-19d1d6297053.jpg", import.meta.url).href,
    role: "增长负责人",
    team: "增长",
    initials: "NB",
  },
  {
    id: "sana",
    name: "Sana Qureshi",
    avatar:
      new URL("../../assets/photo-1534528741775-53994a69daeb.jpg", import.meta.url).href,
    role: "效果营销主管",
    team: "增长",
    initials: "SQ",
  },
  {
    id: "priya",
    name: "Priya Patel",
    avatar:
      new URL("../../assets/photo-1488426862026-3ee34a7d66df.jpg", import.meta.url).href,
    role: "增长营销经理",
    team: "增长",
    initials: "PP",
  },
  {
    id: "kenji",
    name: "Kenji Tan",
    avatar:
      new URL("../../assets/photo-1519085360753-af0119f7cbe7.jpg", import.meta.url).href,
    role: "增长工程师",
    team: "增长",
    initials: "KT",
  },
  {
    id: "omar",
    name: "Omar Haddad",
    avatar:
      new URL("../../assets/photo-1507591064344-4c6ce005b128.jpg", import.meta.url).href,
    role: "增长运营主管",
    team: "增长",
    initials: "OH",
  },
  {
    id: "sofia",
    name: "Sofia Romero",
    avatar:
      new URL("../../assets/photo-1517841905240-472988babdf9.jpg", import.meta.url).href,
    role: "数据分析工程师",
    team: "数据",
    initials: "SR",
  },
  {
    id: "sarah",
    name: "Sarah Chen",
    avatar:
      new URL("../../assets/photo-1519699047748-de8e457a634e.jpg", import.meta.url).href,
    role: "安全与合规主管",
    team: "平台",
    initials: "SC",
  },
  {
    id: "david",
    name: "David Kim",
    avatar:
      new URL("../../assets/photo-1607990281513-2c110a25bd8c.jpg", import.meta.url).href,
    role: "计费工程师",
    team: "计费",
    initials: "DK",
  },
  {
    id: "emma",
    name: "Emma Wilson",
    avatar:
      new URL("../../assets/photo-1485893086445-ed75865251e0.jpg", import.meta.url).href,
    role: "发布经理",
    team: "平台",
    initials: "EW",
  },
  {
    id: "michael",
    name: "Michael Rodriguez",
    avatar:
      new URL("../../assets/photo-1584308972272-9e4e7685e80f.jpg", import.meta.url).href,
    role: "基础设施工程师",
    team: "SRE",
    initials: "MR",
  },
  {
    id: "alex",
    name: "Alex Johnson",
    avatar:
      new URL("../../assets/photo-1535713875002-d1d0cf377fde.jpg", import.meta.url).href,
    role: "数据库可靠性工程师",
    team: "SRE",
    initials: "AJ",
  },
]

/** Jobs, objectives, services and pages elsewhere in Signal that read a dataset. */
export const CONSUMERS: Record<ConsumerId, { label: string; kind: string }> = {
  "JOB-214": { label: "夜间收入汇总", kind: "定时任务" },
  "JOB-219": { label: "导入广告花费", kind: "定时任务" },
  "JOB-226": { label: "清理过期试用", kind: "定时任务" },
  "JOB-237": { label: "刷新激活评分", kind: "定时任务" },
  "JOB-240": { label: "重建工作区搜索索引", kind: "定时任务" },
  "JOB-263": { label: "注册活动归因", kind: "定时任务" },
  "JOB-272": { label: "导出增长周报", kind: "定时任务" },
  "JOB-304": { label: "核对广告花费与预算", kind: "定时任务" },
  "SLO-105": { label: "事件采集时效", kind: "SLO" },
  "attribution-model": { label: "attribution-model", kind: "服务" },
  "release-annotations": { label: "发布标注", kind: "页面" },
  "experiment-readouts": { label: "实验报告", kind: "页面" },
}

// ── Dataset seeds ──

const id = (name: string, prefix: string, key = false): ColumnSpec => ({
  name,
  type: "id",
  prefix,
  key,
})
const text = (name: string, values: string[], pii = false): ColumnSpec => ({
  name,
  type: "text",
  values,
  pii,
})
const pick = (name: string, values: string[]): ColumnSpec => ({
  name,
  type: "enum",
  values,
})
const num = (
  name: string,
  range: [number, number],
  decimals = 0
): ColumnSpec => ({ name, type: "number", range, decimals })
const money = (name: string, range: [number, number]): ColumnSpec => ({
  name,
  type: "money",
  range,
})
const time = (name: string, future = false): ColumnSpec => ({
  name,
  type: "timestamp",
  future,
})
const day = (name: string): ColumnSpec => ({ name, type: "date" })
const flag = (name: string): ColumnSpec => ({ name, type: "boolean" })
const json = (name: string, values: string[]): ColumnSpec => ({
  name,
  type: "json",
  values,
})

// Demo pools: reserved example domains and documentation IP ranges only.
const EMAILS = [
  "avery.brooks@example.com",
  "m.okafor@example.net",
  "lena.fischer@example.org",
  "j.morales@example.com",
  "rafael.costa@example.net",
  "hana.sato@example.org",
]
const NAMES = [
  "Avery Brooks",
  "Malik Okafor",
  "Lena Fischer",
  "Julia Morales",
  "Rafael Costa",
  "Hana Sato",
]
const IPS = [
  "203.0.113.24",
  "198.51.100.7",
  "203.0.113.181",
  "198.51.100.62",
  "203.0.113.90",
]
/** Workspaces signed up to Signal. */
const COMPANIES = [
  "Northwind Labs",
  "Bluebird Health",
  "Kestrel Analytics",
  "Juniper Travel",
  "Copperline Studio",
  "Lumen Retail",
]
const PLANS = ["free", "team", "team", "business", "enterprise"]
const STRIPE_CCY = ["usd", "usd", "eur", "gbp"]
/** Campaign Performance's channels, by the names the grid gives them. */
const AD_CHANNELS = [
  "Google 搜索",
  "YouTube",
  "Apple Ads",
  "Reddit",
  "X",
  "Spotify",
]
/** Each account's campaigns in Campaign Performance's 30 days, all of them:
 *  Google Ads also runs the grid's YouTube campaigns. */
const GOOGLE_CAMPAIGNS = [
  "数仓同步 常规推广",
  "团队版 线上研讨会",
  "留存分析 常规推广",
  "会话回放 竞品迁移",
]
const APPLE_CAMPAIGNS = [
  "北极星指标 产品导览",
  "数据看板 竞品迁移",
  "北极星指标 常规推广",
  "北极星指标 竞品迁移",
  "北极星指标 品牌精确匹配",
  "会话回放 常规推广",
  "会话回放 品牌精确匹配",
  "数仓同步 品牌精确匹配",
  "实验 常规推广",
  "移动端 SDK 品牌词组匹配",
]
const REDDIT_CAMPAIGNS = ["留存分析 竞品迁移"]
const X_CAMPAIGNS = [
  "数仓同步 竞品迁移",
  "功能开关 免费试用",
  "会话回放 案例研究",
  "转化漏斗 竞品迁移",
  "数据看板 线上研讨会",
  "移动端 SDK 新品发布",
]
const SPOTIFY_CAMPAIGNS = [
  "用户分群 竞品迁移",
  "功能开关 新品发布",
  "移动端 SDK 产品导览",
  "北极星指标 免费试用",
  "团队版 新品发布",
  "数据看板 线上研讨会",
  "会话回放 产品导览",
  "用户细分 常规推广",
]
/** Campaigns that ended before those 30 days: their accounts still list them,
 *  the grid does not. No name here is a campaign in the grid. */
const GOOGLE_ARCHIVED = ["实验 线上研讨会", "数据看板 年度优惠"]
const APPLE_ARCHIVED = ["移动端 SDK 线上研讨会"]
const REDDIT_ARCHIVED = [
  "留存分析 线上研讨会",
  "转化漏斗 新品发布",
  "用户细分 案例研究",
]
const X_ARCHIVED = ["功能开关 案例研究"]
const SPOTIFY_ARCHIVED = ["用户分群 年度优惠"]
const TOP_CAMPAIGNS = [
  "北极星指标 产品导览",
  "数仓同步 常规推广",
  "用户分群 竞品迁移",
  "功能开关 新品发布",
  "会话回放 竞品迁移",
  "团队版 线上研讨会",
]

// The app database.
// prettier-ignore
const WORKSPACES: DatasetSeed = { name: "public.workspaces", kind: "table", rows: 182_450, rowBytes: 220, cursor: "updated_at", consumers: ["JOB-240"], columns: [
  id("id", "ws_", true), text("name", COMPANIES), pick("plan", PLANS), num("seats", [1, 240]), time("created_at"), time("updated_at"),
] }
// prettier-ignore
const USERS: DatasetSeed = { name: "public.users", kind: "table", rows: 1_204_559, rowBytes: 180, cursor: "updated_at", consumers: ["JOB-237"], columns: [
  id("id", "usr_", true), id("workspace_id", "ws_"), text("email", EMAILS, true), text("name", NAMES, true), pick("role", ["owner", "admin", "member", "member", "viewer"]), time("last_seen_at"),
] }
// prettier-ignore
const SUBSCRIPTIONS: DatasetSeed = { name: "public.subscriptions", kind: "table", rows: 96_220, rowBytes: 140, cursor: "updated_at", consumers: ["JOB-226"], columns: [
  id("id", "sub_", true), id("workspace_id", "ws_"), pick("plan", ["team", "team", "business", "enterprise"]), pick("status", ["active", "active", "trialing", "past_due", "canceled"]), day("trial_ends_on"), time("updated_at"),
] }
// prettier-ignore
const INVITES: DatasetSeed = { name: "public.invites", kind: "table", rows: 412_880, rowBytes: 120, cursor: "created_at", columns: [
  id("id", "inv_", true), id("workspace_id", "ws_"), text("email", EMAILS, true), pick("status", ["sent", "accepted", "accepted", "expired"]), time("created_at"),
] }
// prettier-ignore
const SAVED_REPORTS: DatasetSeed = { name: "public.saved_reports", kind: "table", rows: 640_118, rowBytes: 260, cursor: "updated_at", columns: [
  id("id", "rep_", true), id("workspace_id", "ws_"), pick("type", ["funnel", "retention", "journey", "metric"]), text("name", ["从注册到激活", "各套餐首周留存", "结账流失", "每周活跃团队"]), time("updated_at"),
] }
// prettier-ignore
const SCHEMA_MIGRATIONS: DatasetSeed = { name: "audit.schema_migrations", kind: "view", rows: 418, rowBytes: 96, columns: [
  text("version", ["20260914_add_invite_status", "20260902_partition_saved_reports", "20260821_plan_enum", "20260810_users_last_seen_idx"]), text("applied_by", ["alex", "signal-migrator"]), time("applied_at"),
] }
// prettier-ignore
const DASHBOARDS: DatasetSeed = { name: "public.dashboards", kind: "table", rows: 88_310, rowBytes: 240, cursor: "updated_at", columns: [
  id("id", "dash_", true), id("workspace_id", "ws_"), text("name", ["增长概览", "激活", "收入", "广告活动"]), num("tiles", [1, 24]), time("updated_at"),
] }

// Billing.
// prettier-ignore
const STRIPE_SUBSCRIPTIONS: DatasetSeed = { name: "subscriptions", kind: "resource", rows: 96_220, rowBytes: 360, cursor: "created", consumers: ["JOB-214", "JOB-226"], columns: [
  id("id", "sub_", true), id("customer", "cus_"), pick("plan", ["team_monthly", "team_annual", "business_annual", "enterprise"]), pick("status", ["active", "active", "trialing", "past_due", "canceled"]), money("amount", [4_900, 480_000]), pick("currency", STRIPE_CCY), time("created"),
] }
// prettier-ignore
const STRIPE_INVOICES: DatasetSeed = { name: "invoices", kind: "resource", rows: 1_118_402, rowBytes: 420, cursor: "created", consumers: ["JOB-214", "JOB-304"], columns: [
  id("id", "in_", true), id("customer", "cus_"), money("amount_paid", [0, 2_400_000]), pick("currency", STRIPE_CCY), pick("status", ["paid", "paid", "paid", "open", "void"]), time("created"),
] }
// prettier-ignore
const STRIPE_CHARGES: DatasetSeed = { name: "charges", kind: "resource", rows: 1_284_553, rowBytes: 410, cursor: "created", columns: [
  id("id", "ch_", true), money("amount", [4_900, 2_400_000]), pick("currency", STRIPE_CCY), pick("status", ["succeeded", "succeeded", "succeeded", "failed", "pending"]), text("receipt_email", EMAILS, true), time("created"),
] }
// prettier-ignore
const STRIPE_CUSTOMERS: DatasetSeed = { name: "customers", kind: "resource", rows: 131_706, rowBytes: 300, cursor: "created", columns: [
  id("id", "cus_", true), text("email", EMAILS, true), text("name", COMPANIES), pick("country", ["US", "GB", "DE", "NL", "IE"]), time("created"),
] }
// prettier-ignore
const STRIPE_REFUNDS: DatasetSeed = { name: "refunds", kind: "resource", rows: 18_204, rowBytes: 220, cursor: "created", columns: [
  id("id", "re_", true), id("charge", "ch_"), money("amount", [4_900, 820_000]), pick("reason", ["requested_by_customer", "duplicate"]), pick("status", ["succeeded", "succeeded", "pending"]), time("created"),
] }
// prettier-ignore
const STRIPE_COUPONS: DatasetSeed = { name: "coupons", kind: "resource", rows: 214, rowBytes: 180, cursor: "created", columns: [
  id("id", "co_", true), text("name", ["年度优惠 20%", "竞品迁移 3 个月", "初创企业计划"]), num("percent_off", [10, 50]), pick("duration", ["once", "repeating", "forever"]), time("created"),
] }
// prettier-ignore
const STRIPE_CREDIT_NOTES: DatasetSeed = { name: "credit_notes", kind: "resource", rows: 2_917, rowBytes: 260, cursor: "created", columns: [
  id("id", "cn_", true), id("invoice", "in_"), money("amount", [900, 480_000]), pick("reason", ["order_change", "product_unsatisfactory", "duplicate"]), time("created"),
] }

// The event warehouse.
// prettier-ignore
const EVENTS: DatasetSeed = { name: "signal.events", kind: "table", rows: 210_554_190, rowBytes: 180, cursor: "received_at", consumers: ["SLO-105", "JOB-237"], columns: [
  id("event_id", "evt_", true), id("user_id", "usr_"), pick("event", ["page_viewed", "report_viewed", "report_saved", "invite_sent", "checkout_completed"]), pick("platform", ["web", "web", "ios", "android"]), json("properties", ['{"plan":"team"}', '{"report":"funnel"}', '{"seats":12}']), time("received_at"),
] }
// prettier-ignore
const ATTRIBUTION: DatasetSeed = { name: "marketing.attribution", kind: "table", rows: 3_406_771, rowBytes: 96, cursor: "touched_at", consumers: ["attribution-model", "JOB-263"], columns: [
  id("session_id", "ses_", true), pick("channel", AD_CHANNELS), text("campaign", TOP_CAMPAIGNS), flag("converted"), time("touched_at"),
] }
// prettier-ignore
const AD_SPEND: DatasetSeed = { name: "marketing.ad_spend_daily", kind: "view", rows: 8_760, rowBytes: 48, consumers: ["JOB-304"], columns: [
  day("date"), pick("channel", AD_CHANNELS), money("spend", [20_000, 2_400_000]), num("conversions", [0, 1_800]),
] }
// prettier-ignore
const SESSIONS: DatasetSeed = { name: "signal.sessions", kind: "table", rows: 18_402_771, rowBytes: 96, cursor: "started_at", consumers: ["JOB-272"], columns: [
  id("session_id", "ses_", true), id("user_id", "usr_"), num("events", [1, 240]), num("duration_s", [5, 5_400]), text("ip_address", IPS, true), time("started_at"),
] }
// prettier-ignore
const TRIAL_CONVERSIONS: DatasetSeed = { name: "growth.trial_conversions", kind: "table", rows: 52_330, rowBytes: 110, cursor: "converted_on", columns: [
  id("workspace_id", "ws_", true), day("trial_started_on"), day("converted_on"), pick("plan", ["team", "business", "enterprise"]), money("first_invoice", [4_900, 480_000]),
] }

// Ad accounts: the spend behind Campaign Performance.
// prettier-ignore
const GOOGLE_ADS_CAMPAIGNS: DatasetSeed = { name: "campaigns", kind: "resource", rows: 18, rowBytes: 380, cursor: "updated_at", columns: [
  id("id", "gads_", true), text("name", [...GOOGLE_CAMPAIGNS, ...GOOGLE_ARCHIVED]), pick("network", ["SEARCH", "SEARCH", "VIDEO"]), pick("status", ["ENABLED", "ENABLED", "PAUSED"]), money("daily_budget", [10_000, 300_000]), time("updated_at"),
] }
// prettier-ignore
const GOOGLE_ADS_STATS: DatasetSeed = { name: "campaign_stats_daily", kind: "resource", rows: 17_520, rowBytes: 140, cursor: "date", consumers: ["JOB-219", "attribution-model"], columns: [
  day("date"), text("campaign", GOOGLE_CAMPAIGNS), num("impressions", [1_200, 480_000]), num("clicks", [40, 18_000]), money("cost", [2_000, 640_000]), num("conversions", [0, 420]),
] }
// prettier-ignore
const GOOGLE_ADS_AD_GROUPS: DatasetSeed = { name: "ad_groups", kind: "resource", rows: 312, rowBytes: 260, cursor: "updated_at", columns: [
  id("id", "adg_", true), text("campaign", GOOGLE_CAMPAIGNS), text("name", ["品牌词", "竞品词", "数仓同步", "留存策略"]), pick("status", ["ENABLED", "PAUSED"]), time("updated_at"),
] }
// prettier-ignore
const GOOGLE_ADS_CONVERSIONS: DatasetSeed = { name: "conversion_actions", kind: "resource", rows: 9, rowBytes: 200, columns: [
  id("id", "ca_", true), pick("name", ["开始试用", "创建工作区", "完成结账"]), pick("category", ["SIGNUP", "PURCHASE"]), flag("primary"),
] }
// prettier-ignore
const APPLE_ADS_CAMPAIGNS: DatasetSeed = { name: "campaigns", kind: "resource", rows: 26, rowBytes: 340, cursor: "modificationTime", columns: [
  id("id", "asa_", true), text("name", [...APPLE_CAMPAIGNS, ...APPLE_ARCHIVED]), pick("adChannelType", ["SEARCH", "SEARCH", "DISPLAY"]), pick("servingStatus", ["RUNNING", "RUNNING", "NOT_RUNNING"]), money("dailyBudget", [5_000, 200_000]), time("modificationTime"),
] }
// prettier-ignore
const APPLE_ADS_REPORTS: DatasetSeed = { name: "campaign_reports_daily", kind: "resource", rows: 13_140, rowBytes: 160, cursor: "date", consumers: ["JOB-219", "attribution-model"], columns: [
  day("date"), text("campaign", APPLE_CAMPAIGNS), num("impressions", [800, 260_000]), num("taps", [30, 14_000]), money("localSpend", [1_500, 420_000]), num("installs", [0, 900]),
] }
// prettier-ignore
const APPLE_ADS_KEYWORDS: DatasetSeed = { name: "keywords", kind: "resource", rows: 1_840, rowBytes: 140, cursor: "modificationTime", columns: [
  id("id", "kw_", true), text("text", ["signal analytics", "product analytics", "funnel analysis", "session replay"]), pick("matchType", ["EXACT", "BROAD"]), money("bidAmount", [80, 900]), time("modificationTime"),
] }
// prettier-ignore
const REDDIT_ADS_CAMPAIGNS: DatasetSeed = { name: "campaigns", kind: "resource", rows: 9, rowBytes: 320, cursor: "modified_at", columns: [
  id("id", "t6_", true), text("name", [...REDDIT_CAMPAIGNS, ...REDDIT_ARCHIVED]), pick("objective", ["CONVERSIONS", "CLICKS"]), pick("configured_status", ["ACTIVE", "PAUSED"]), time("modified_at"),
] }
// prettier-ignore
const REDDIT_ADS_METRICS: DatasetSeed = { name: "campaign_metrics_daily", kind: "resource", rows: 4_380, rowBytes: 140, cursor: "date", consumers: ["JOB-219", "attribution-model"], columns: [
  day("date"), text("campaign", REDDIT_CAMPAIGNS), num("impressions", [2_000, 380_000]), num("clicks", [20, 4_200]), money("spend", [1_000, 180_000]), num("conversions", [0, 120]),
] }
// prettier-ignore
const REDDIT_ADS_AD_GROUPS: DatasetSeed = { name: "ad_groups", kind: "resource", rows: 64, rowBytes: 240, cursor: "modified_at", columns: [
  id("id", "t3_", true), text("campaign", REDDIT_CAMPAIGNS), pick("targeting", ["r/analytics", "r/productmanagement", "r/SaaS", "r/startups"]), pick("configured_status", ["ACTIVE", "PAUSED"]), time("modified_at"),
] }
// prettier-ignore
const X_ADS_CAMPAIGNS: DatasetSeed = { name: "campaigns", kind: "resource", rows: 21, rowBytes: 300, cursor: "updated_at", columns: [
  id("id", "xcmp_", true), text("name", [...X_CAMPAIGNS, ...X_ARCHIVED]), pick("entity_status", ["ACTIVE", "ACTIVE", "PAUSED", "DRAFT"]), money("daily_budget", [5_000, 150_000]), time("updated_at"),
] }
// prettier-ignore
const X_ADS_STATS: DatasetSeed = { name: "line_item_stats_daily", kind: "resource", rows: 10_220, rowBytes: 150, cursor: "date", consumers: ["JOB-219", "attribution-model"], columns: [
  day("date"), text("campaign", X_CAMPAIGNS), num("impressions", [1_500, 520_000]), num("engagements", [30, 9_800]), money("billed_charge", [1_000, 240_000]), num("conversions", [0, 160]),
] }
// prettier-ignore
const X_ADS_LINE_ITEMS: DatasetSeed = { name: "line_items", kind: "resource", rows: 140, rowBytes: 260, cursor: "updated_at", columns: [
  id("id", "xli_", true), text("campaign", X_CAMPAIGNS), pick("objective", ["WEBSITE_CLICKS", "WEBSITE_CONVERSIONS"]), pick("entity_status", ["ACTIVE", "PAUSED"]), time("updated_at"),
] }
// prettier-ignore
const SPOTIFY_ADS_CAMPAIGNS: DatasetSeed = { name: "campaigns", kind: "resource", rows: 24, rowBytes: 300, cursor: "updated_at", columns: [
  id("id", "spc_", true), text("name", [...SPOTIFY_CAMPAIGNS, ...SPOTIFY_ARCHIVED]), pick("objective", ["REACH", "CLICKS", "CONVERSIONS"]), pick("status", ["ACTIVE", "ACTIVE", "PAUSED"]), time("updated_at"),
] }
// prettier-ignore
const SPOTIFY_ADS_STATS: DatasetSeed = { name: "ad_set_stats_daily", kind: "resource", rows: 11_680, rowBytes: 150, cursor: "date", consumers: ["JOB-219", "attribution-model"], columns: [
  day("date"), text("campaign", SPOTIFY_CAMPAIGNS), num("impressions", [3_000, 640_000]), num("clicks", [20, 6_400]), money("spend", [1_000, 210_000]), num("conversions", [0, 140]),
] }
// prettier-ignore
const SPOTIFY_ADS_AD_SETS: DatasetSeed = { name: "ad_sets", kind: "resource", rows: 96, rowBytes: 260, cursor: "updated_at", columns: [
  id("id", "spa_", true), text("campaign", SPOTIFY_CAMPAIGNS), pick("format", ["AUDIO", "VIDEO", "PODCAST"]), pick("status", ["ACTIVE", "PAUSED"]), time("updated_at"),
] }

// Feature flags.
// prettier-ignore
const FLAGS: DatasetSeed = { name: "flags:*", kind: "keyspace", rows: 1_840, rowBytes: 380, columns: [
  text("key", ["flags:new-onboarding", "flags:usage-billing", "flags:funnel-builder-v2", "flags:ai-insights"]), pick("state", ["on", "on", "partial", "off"]), num("rollout_pct", [0, 100]),
] }
// prettier-ignore
const EXPOSURES: DatasetSeed = { name: "exposures:*", kind: "keyspace", rows: 3_906_118, rowBytes: 120, consumers: ["experiment-readouts"], columns: [
  text("key", ["exposures:new-onboarding:usr_7f3a", "exposures:usage-billing:usr_b18e", "exposures:funnel-builder-v2:usr_2c9f"]), pick("variant", ["control", "treatment"]), num("ttl_s", [600, 86_400]),
] }
// prettier-ignore
const EXPERIMENTS: DatasetSeed = { name: "experiments:*", kind: "keyspace", rows: 211, rowBytes: 520, columns: [
  text("key", ["experiments:checkout-copy", "experiments:trial-length", "experiments:invite-nudge"]), pick("status", ["running", "running", "concluded"]), num("ttl_s", [3_600, 604_800]),
] }

// Engineering.
// prettier-ignore
const GH_DEPLOYMENTS: DatasetSeed = { name: "deployments", kind: "resource", rows: 18_204, rowBytes: 340, cursor: "created_at", consumers: ["release-annotations"], columns: [
  num("id", [1_840_000_000, 1_849_999_999]), pick("repository", ["signal-web", "ingest-api", "query-engine", "sdk-js"]), pick("ref", ["v4.19.0", "v4.18.2", "v2.7.1", "v1.32.0"]), pick("environment", ["production", "staging", "sandbox"]), text("creator", ["emma-wilson", "github-actions[bot]", "argo-rollouts[bot]"]), time("created_at"),
] }
// prettier-ignore
const GH_PULLS: DatasetSeed = { name: "pull_requests", kind: "resource", rows: 46_117, rowBytes: 900, cursor: "updated_at", columns: [
  num("number", [3_100, 4_380]), pick("repository", ["signal-web", "ingest-api", "query-engine"]), text("title", ["加速大规模用户分群的漏斗查询", "添加会话回放脱敏规则", "通过功能开关发布按量计费", "将 ClickHouse 驱动升级到 2.8"]), pick("state", ["merged", "merged", "open", "closed"]), time("updated_at"),
] }
// prettier-ignore
const GH_RUNS: DatasetSeed = { name: "workflow_runs", kind: "resource", rows: 912_448, rowBytes: 610, cursor: "run_started_at", columns: [
  num("id", [11_200_000_000, 11_299_999_999]), pick("workflow", ["ci", "ci", "deploy", "nightly-e2e"]), pick("conclusion", ["success", "success", "success", "failure", "cancelled"]), num("duration_s", [48, 1_420]), time("run_started_at"),
] }
// prettier-ignore
const GH_ISSUES: DatasetSeed = { name: "issues", kind: "resource", rows: 8_441, rowBytes: 1_200, cursor: "updated_at", columns: [
  num("number", [1_200, 2_960]), pick("repository", ["signal-web", "ingest-api"]), text("title", ["漏斗图缺少最后一步", "留存表时区解析有误", "记录事件 API 的速率限制"]), json("labels", ['["bug","p2"]', '["analytics"]', '["docs"]']), time("updated_at"),
] }
// prettier-ignore
const LINEAR_ISSUES: DatasetSeed = { name: "issues", kind: "resource", rows: 12_906, rowBytes: 820, cursor: "updatedAt", columns: [
  text("identifier", ["GROW-1182", "GROW-1179", "DATA-640", "ADS-311", "GROW-1174"]), text("title", ["跟踪结账流失", "令牌撤销后重新连接 X Ads", "将数仓加载时间限制在 30 分钟内", "从表格迁出第四季度预算"]), pick("priority", ["urgent", "high", "medium", "low"]), pick("state", ["triage", "in_progress", "in_review", "done"]), time("updatedAt"),
] }
// prettier-ignore
const LINEAR_CYCLES: DatasetSeed = { name: "cycles", kind: "resource", rows: 96, rowBytes: 240, columns: [
  num("number", [38, 42]), day("startsAt"), day("endsAt"), num("completedScope", [18, 64]),
] }

// Team chat.
// prettier-ignore
const SLACK_CHANNELS: DatasetSeed = { name: "channels", kind: "resource", rows: 14, rowBytes: 200, columns: [
  id("id", "C0", true), text("name", ["#growth", "#growth-data", "#launches", "#ads-alerts", "#signal-feedback"]), num("members", [6, 140]), flag("is_private"), time("created"),
] }
// prettier-ignore
const SLACK_MESSAGES: DatasetSeed = { name: "messages", kind: "resource", rows: 1_208_440, rowBytes: 700, cursor: "ts", columns: [
  text("ts", ["1727619583.004119", "1727619421.002210", "1727618904.000318"]), pick("channel", ["#growth", "#ads-alerts", "#launches"]), text("text", ["13:00 以来 X 的花费没有变化？", "正在发布 signal-web v4.19.0", "第四季度预算表新增一列"], true), time("posted_at"),
] }

// Planning sheets.
// prettier-ignore
const BUDGET_SHEET: DatasetSeed = { name: "第四季度广告活动预算", kind: "sheet", rows: 184, rowBytes: 160, consumers: ["JOB-304"], columns: [
  text("campaign", TOP_CAMPAIGNS), pick("channel", AD_CHANNELS), money("monthly_budget", [200_000, 9_000_000]), num("target_roas", [25, 80], 1), day("updated_on"),
] }
// prettier-ignore
const GOALS_SHEET: DatasetSeed = { name: "2026 财年目标", kind: "sheet", rows: 64, rowBytes: 120, columns: [
  text("goal", ["激活率", "首周留存", "结账转化", "每周活跃团队", "试用转付费"]), num("target_pct", [150, 900], 1), text("owner", ["Nick Bold", "Priya Patel", "Kenji Tan"]), day("due_on"),
] }
// prettier-ignore
const PRICING_SHEET: DatasetSeed = { name: "定价实验", kind: "sheet", rows: 42, rowBytes: 90, columns: [
  pick("plan", ["team", "business"]), money("price", [2_900, 9_900]), text("approved_by", ["Nick Bold", "Sofia Romero"]), day("effective"),
] }

// Partner files.
// prettier-ignore
const PARTNER_FILES: DatasetSeed = { name: "/partners/conversions", kind: "folder", rows: 214_118, rowBytes: 110, cursor: "converted_on", columns: [
  text("file", ["PARTNER_20260929_1300.csv", "PARTNER_20260929_1200.csv", "PARTNER_20260928_2100.csv"]), id("record_id", "pcv_", true), text("partner", COMPANIES), money("payout", [2_000, 140_000]), day("converted_on"),
] }
// prettier-ignore
const PARTNER_ARCHIVE: DatasetSeed = { name: "/partners/archive", kind: "folder", rows: 3_148_022, rowBytes: 110, columns: [
  text("file", ["PARTNER_20250930_2300.csv", "PARTNER_20250630_2300.csv"]), id("record_id", "pcv_", true), money("payout", [2_000, 140_000]), day("converted_on"),
] }

// ── Integrations ──

// prettier-ignore
export const INTEGRATIONS: Record<IntegrationId, Integration> = {
  neon:        { label: "Neon",             engine: "Postgres",      category: "database",  auth: "password",       endpointLabel: "主机",         endpointHint: "ep-name.us-east-1.aws.neon.tech", principal: "signal_sync",                 frequency: "15m",      logo: <Neon aria-hidden="true" />,        starter: [WORKSPACES, USERS, SUBSCRIPTIONS] },
  planetscale: { label: "PlanetScale",      engine: "MySQL",         category: "database",  auth: "password",       endpointLabel: "主机",         endpointHint: "aws.connect.psdb.cloud",           principal: "signal-readonly",             frequency: "1h",
    logo: (<><Planetscale className="dark:hidden" aria-hidden="true" /><PlanetscaleDark className="hidden dark:block" aria-hidden="true" /></>), starter: [WORKSPACES, USERS, INVITES] },
  supabase:    { label: "Supabase",         engine: "Postgres",      category: "database",  auth: "password",       endpointLabel: "主机",         endpointHint: "db.project-ref.supabase.co",       principal: "signal_sync",                 frequency: "15m",      logo: <Supabase aria-hidden="true" />,    starter: [USERS, INVITES, SAVED_REPORTS] },
  redis:       { label: "Redis",            engine: "Redis 7",       category: "database",  auth: "password",       endpointLabel: "主机",         endpointHint: "redis.internal:6380",              principal: "signal-ro",                   frequency: "realtime", logo: <Redis aria-hidden="true" />,       starter: [FLAGS, EXPOSURES] },
  bigquery:    { label: "BigQuery",         engine: "Google Cloud",  category: "warehouse", auth: "serviceAccount", endpointLabel: "项目",      endpointHint: "project-id",                       principal: "signal-sync service account", frequency: "6h",       logo: <GoogleCloud aria-hidden="true" />, starter: [EVENTS, ATTRIBUTION, SESSIONS] },
  stripe:      { label: "Stripe",           engine: "REST API",      category: "app",       auth: "apiKey",         endpointLabel: "账号",      endpointHint: "acct_...",                         principal: "受限密钥，仅限读取",   frequency: "1h",       logo: <Stripe aria-hidden="true" />,      starter: [STRIPE_SUBSCRIPTIONS, STRIPE_INVOICES, STRIPE_CHARGES, STRIPE_CUSTOMERS] },
  googleAds:   { label: "Google Ads",       engine: "REST API",      category: "app",       auth: "oauth",          endpointLabel: "客户 ID",  endpointHint: "123-456-7890",                     principal: "OAuth 应用",                   frequency: "1h",       logo: <Google aria-hidden="true" />,      starter: [GOOGLE_ADS_CAMPAIGNS, GOOGLE_ADS_STATS] },
  appleAds:    { label: "Apple Search Ads", engine: "REST API",      category: "app",       auth: "apiKey",         endpointLabel: "组织", endpointHint: "orgId 1234567",                    principal: "API 用户，仅限读取",         frequency: "1h",
    logo: (<><Apple className="dark:hidden" aria-hidden="true" /><AppleDark className="hidden dark:block" aria-hidden="true" /></>), starter: [APPLE_ADS_CAMPAIGNS, APPLE_ADS_REPORTS] },
  redditAds:   { label: "Reddit Ads",       engine: "REST API",      category: "app",       auth: "oauth",          endpointLabel: "广告账号",   endpointHint: "t2_account",                       principal: "OAuth 应用",                   frequency: "1h",       logo: <Reddit aria-hidden="true" />,      starter: [REDDIT_ADS_CAMPAIGNS, REDDIT_ADS_METRICS] },
  xAds:        { label: "X Ads",            engine: "REST API",      category: "app",       auth: "apiKey",         endpointLabel: "广告账号",   endpointHint: "18ce54xxxxx",                      principal: "广告 API 密钥，仅限读取",      frequency: "15m",
    logo: (<><X className="dark:hidden" aria-hidden="true" /><XDark className="hidden dark:block" aria-hidden="true" /></>), starter: [X_ADS_CAMPAIGNS, X_ADS_STATS] },
  spotifyAds:  { label: "Spotify Ads",      engine: "REST API",      category: "app",       auth: "oauth",          endpointLabel: "广告账号",   endpointHint: "广告账号 ID",                    principal: "OAuth 应用",                   frequency: "1h",       logo: <Spotify aria-hidden="true" />,     starter: [SPOTIFY_ADS_CAMPAIGNS, SPOTIFY_ADS_STATS, SPOTIFY_ADS_AD_SETS] },
  github:      { label: "GitHub",           engine: "REST API",      category: "app",       auth: "githubApp",      endpointLabel: "组织", endpointHint: "github.com/org",                   principal: "Signal GitHub App",           frequency: "15m",
    logo: (<><GithubLight className="dark:hidden" aria-hidden="true" /><GithubDark className="hidden dark:block" aria-hidden="true" /></>), starter: [GH_DEPLOYMENTS, GH_PULLS, GH_RUNS] },
  linear:      { label: "Linear",           engine: "GraphQL API",   category: "app",       auth: "oauth",          endpointLabel: "工作区",    endpointHint: "linear.app/workspace",             principal: "OAuth 应用",                   frequency: "1h",       logo: <Linear aria-hidden="true" />,      starter: [LINEAR_ISSUES, LINEAR_CYCLES] },
  slack:       { label: "Slack",            engine: "Web API",       category: "app",       auth: "oauth",          endpointLabel: "工作区",    endpointHint: "workspace.slack.com",              principal: "Signal 机器人",                  frequency: "15m",      logo: <Slack aria-hidden="true" />,       starter: [SLACK_CHANNELS, SLACK_MESSAGES] },
  googleDrive: { label: "Google Drive",     engine: "Sheets API",    category: "files",     auth: "serviceAccount", endpointLabel: "共享云端硬盘", endpointHint: "共享云端硬盘名称",                principal: "drive-sync service account",  frequency: "24h",      logo: <GoogleDrive aria-hidden="true" />, starter: [BUDGET_SHEET, GOALS_SHEET] },
  dropbox:     { label: "Dropbox",          engine: "Files API",     category: "files",     auth: "oauth",          endpointLabel: "文件夹",       endpointHint: "/Team folder/path",                principal: "signal-partners app",         frequency: "1h",       logo: <Dropbox aria-hidden="true" />,     starter: [PARTNER_FILES, PARTNER_ARCHIVE] },
}

export const INTEGRATION_IDS = [
  "neon",
  "planetscale",
  "supabase",
  "redis",
  "bigquery",
  "stripe",
  "googleAds",
  "appleAds",
  "redditAds",
  "xAds",
  "spotifyAds",
  "github",
  "linear",
  "slack",
  "googleDrive",
  "dropbox",
] satisfies IntegrationId[]

// ── Seed ──

// prettier-ignore
export const RAW_CONNECTIONS: RawConnection[] = [
  { id: "CON-101", name: "app-primary", integration: "neon", environment: "production", endpoint: "ep-quiet-signal-41.us-east-1.aws.neon.tech", frequency: "15m", ownerId: "alex", createdAt: "2025-11-04T10:12:00Z",
    credential: { hint: "••••a71c", rotatedAt: "2026-09-01T05:01:00Z", rotatedBy: "JOB-290" },
    health: "healthy", pattern: "ssssssssssssssssssssssss", offsetMin: 0, rowsPerRun: 9_200, durationSec: 38,
    datasets: [[WORKSPACES, true], [USERS, true], [SUBSCRIPTIONS, true], [INVITES, true], [SAVED_REPORTS, false], [SCHEMA_MIGRATIONS, false]],
    discoverable: [DASHBOARDS] },
  { id: "CON-102", name: "stripe-billing", integration: "stripe", environment: "production", endpoint: "acct_1Q8xSignalHQ", frequency: "1h", ownerId: "david", createdAt: "2025-10-21T15:40:00Z",
    credential: { hint: "rk_live_••••9f2c", rotatedAt: "2026-08-14T09:30:00Z", rotatedBy: "david" },
    health: "healthy", pattern: "ssssssssssssssssssssssss", offsetMin: 5, rowsPerRun: 14_600, durationSec: 96,
    datasets: [[STRIPE_SUBSCRIPTIONS, true], [STRIPE_INVOICES, true], [STRIPE_CHARGES, true], [STRIPE_CUSTOMERS, true], [STRIPE_REFUNDS, false], [STRIPE_COUPONS, false]],
    discoverable: [STRIPE_CREDIT_NOTES] },
  { id: "CON-103", name: "analytics-warehouse", integration: "bigquery", environment: "production", endpoint: "signal-analytics-prod", frequency: "6h", ownerId: "sofia", createdAt: "2025-12-02T11:05:00Z",
    credential: { hint: "key ••••3e8d", rotatedAt: "2026-07-19T13:22:00Z", rotatedBy: "sofia" },
    health: "degraded", issue: "加载耗时 41 分钟，超出 30 分钟的预算，槽位配额使用率达 92%", pattern: "---s-----s-----p-----p--", offsetMin: 0, rowsPerRun: 1_240_000, durationSec: 2_460,
    datasets: [[EVENTS, true], [ATTRIBUTION, true], [AD_SPEND, true], [SESSIONS, false], [TRIAL_CONVERSIONS, false]] },
  { id: "CON-104", name: "google-ads", integration: "googleAds", environment: "production", endpoint: "482-115-9036", frequency: "1h", ownerId: "priya", createdAt: "2026-01-12T09:00:00Z",
    credential: { hint: "ya29.••••d204", principal: "OAuth 登录身份 Priya Patel", rotatedAt: "2026-09-03T16:10:00Z", rotatedBy: "priya" },
    health: "healthy", pattern: "ssssssssssssssssssssssss", offsetMin: 10, rowsPerRun: 620, durationSec: 14,
    datasets: [[GOOGLE_ADS_CAMPAIGNS, true], [GOOGLE_ADS_STATS, true], [GOOGLE_ADS_AD_GROUPS, false]],
    discoverable: [GOOGLE_ADS_CONVERSIONS] },
  { id: "CON-105", name: "x-ads", integration: "xAds", environment: "production", endpoint: "18ce54qz1fh", frequency: "15m", ownerId: "kenji", createdAt: "2026-03-08T14:30:00Z",
    credential: { hint: "••••77e0", rotatedAt: "2026-06-30T08:00:00Z", rotatedBy: "kenji" },
    health: "failing", issue: "X Ads API 返回 401，广告账号 18ce54qz1fh 的访问令牌已撤销", failingSince: "2026-09-29T13:00:00Z", pattern: "ssssssssssssssssssssssff", offsetMin: 0, rowsPerRun: 2_240, durationSec: 52,
    datasets: [[X_ADS_CAMPAIGNS, true], [X_ADS_STATS, true], [X_ADS_LINE_ITEMS, false]] },
  { id: "CON-106", name: "flag-evaluations", integration: "redis", environment: "production", endpoint: "redis-flags.signal.internal:6380", frequency: "realtime", ownerId: "michael", createdAt: "2026-02-17T10:45:00Z",
    credential: { hint: "••••5b19", rotatedAt: "2026-09-01T05:03:00Z", rotatedBy: "JOB-290" },
    health: "healthy", pattern: "ssssssssssssssssssssssss", offsetMin: 0, rowsPerRun: 5_100, durationSec: 4,
    datasets: [[FLAGS, true], [EXPOSURES, true], [EXPERIMENTS, false]] },
  { id: "CON-107", name: "signal-github", integration: "github", environment: "production", endpoint: "github.com/signal-hq", frequency: "15m", ownerId: "emma", createdAt: "2025-10-02T12:00:00Z",
    credential: { hint: "安装实例 51208833", rotatedAt: "2026-04-11T10:00:00Z", rotatedBy: "emma" },
    health: "healthy", pattern: "ssssssssssspssssssssssss", offsetMin: 0, rowsPerRun: 310, durationSec: 22, failureNote: "触发 GitHub API 二级速率限制，60 秒后已恢复",
    datasets: [[GH_DEPLOYMENTS, true], [GH_PULLS, true], [GH_RUNS, true], [GH_ISSUES, false]] },
  { id: "CON-108", name: "reddit-ads", integration: "redditAds", environment: "production", endpoint: "t2_signalhq", frequency: "1h", ownerId: "nick", createdAt: "2026-04-28T08:20:00Z",
    credential: { hint: "rd_oauth_••••c0de", principal: "OAuth 登录身份 Nick Bold", rotatedAt: "2026-07-07T11:00:00Z", rotatedBy: "nick", expiresAt: "2026-10-05T11:00:00Z" },
    health: "healthy", pattern: "ssssssssssssssssssssssss", offsetMin: 15, rowsPerRun: 180, durationSec: 6,
    datasets: [[REDDIT_ADS_CAMPAIGNS, true], [REDDIT_ADS_METRICS, true], [REDDIT_ADS_AD_GROUPS, false]] },
  { id: "CON-109", name: "growth-slack", integration: "slack", environment: "production", endpoint: "signal-hq.slack.com", frequency: "15m", ownerId: "omar", createdAt: "2026-05-19T17:00:00Z",
    credential: { hint: "xoxb-••••41aa", rotatedAt: "2026-05-19T17:00:00Z", rotatedBy: "omar" },
    health: "healthy", paused: { at: "2026-09-28T19:00:00Z", by: "omar", note: "因迁移到 Enterprise Grid 暂停" }, pattern: "ssssxxxxxxxxxxxxxxxxxxxx", offsetMin: 0, rowsPerRun: 1_180, durationSec: 11,
    datasets: [[SLACK_CHANNELS, true], [SLACK_MESSAGES, true]] },
  { id: "CON-110", name: "growth-planning", integration: "googleDrive", environment: "production", endpoint: "Growth Planning", frequency: "24h", ownerId: "sofia", createdAt: "2026-06-03T09:10:00Z",
    credential: { hint: "key ••••19b2", rotatedAt: "2026-06-03T09:10:00Z", rotatedBy: "sofia" },
    health: "healthy", pattern: "-----------s------------", offsetMin: 0, rowsPerRun: 248, durationSec: 31,
    datasets: [[BUDGET_SHEET, true, [money("q4_adjustment", [-500_000, 500_000]), text("approver", ["Sana Qureshi", "Nick Bold"])]], [GOALS_SHEET, true], [PRICING_SHEET, false]] },
  { id: "CON-111", name: "apple-search-ads", integration: "appleAds", environment: "production", endpoint: "orgId 8172440", frequency: "1h", ownerId: "sana", createdAt: "2026-02-02T13:40:00Z",
    credential: { hint: "••••8d1f", rotatedAt: "2026-08-29T10:15:00Z", rotatedBy: "sana" },
    health: "healthy", pattern: "sssssssfssssssssssssssss", offsetMin: 2, rowsPerRun: 940, durationSec: 44, failureNote: "Apple Search Ads 的 21:00 报告返回 503，已在下一小时重试",
    datasets: [[APPLE_ADS_CAMPAIGNS, true], [APPLE_ADS_REPORTS, true], [APPLE_ADS_KEYWORDS, false]] },
  { id: "CON-112", name: "app-staging", integration: "neon", environment: "staging", endpoint: "ep-calm-tide-07.us-east-1.aws.neon.tech", frequency: "1h", ownerId: "alex", createdAt: "2026-03-30T10:00:00Z",
    credential: { hint: "••••0c3b", rotatedAt: "2026-09-01T05:04:00Z", rotatedBy: "JOB-290" },
    health: "healthy", pattern: "ssssssssssssssssssssssss", offsetMin: 12, rowsPerRun: 2_050, durationSec: 18,
    datasets: [[{ ...USERS, rows: 41_208, consumers: [] }, true], [{ ...WORKSPACES, rows: 4_120, consumers: [] }, true], [{ ...SUBSCRIPTIONS, rows: 912, consumers: [] }, false]] },
  { id: "CON-113", name: "stripe-test", integration: "stripe", environment: "sandbox", endpoint: "acct_1Q8xSignalHQ（测试模式）", frequency: "1h", ownerId: "david", createdAt: "2026-01-09T16:25:00Z",
    credential: { hint: "rk_test_••••0b7e", rotatedAt: "2026-01-09T16:25:00Z", rotatedBy: "david" },
    health: "healthy", pattern: "ssssssssssssssssssssssss", offsetMin: 8, rowsPerRun: 310, durationSec: 9,
    datasets: [[{ ...STRIPE_SUBSCRIPTIONS, rows: 1_284, consumers: [] }, true], [{ ...STRIPE_INVOICES, rows: 6_903, consumers: [] }, true], [{ ...STRIPE_CHARGES, rows: 140 }, false]] },
]
