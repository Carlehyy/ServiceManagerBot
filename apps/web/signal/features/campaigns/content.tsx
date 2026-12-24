/**
 * Everything Campaign Performance shows that is data rather than design: the
 * reporting window, the campaign owners, and the pools campaign names are
 * drawn from. Change the grid's data here; nothing under `components/` needs
 * to change with it. The seeded generator in `components/data.tsx` builds the
 * 30 rows from these, so the same names always land on the same figures.
 *
 * The campaigns are Signal's own acquisition: each name is a Signal product
 * area and the offer that sells it. The owners are the growth team that owns
 * the ad accounts under Connections, Nick Bold (the signed-in user) among
 * them, and the window ends on the day Connections reads as now.
 */
import type { CampaignOwner } from "./components/data"

/** Last day of the reporting window (UTC midnight), fixed for the demo: the
 *  day of Connections' clock, so both blocks read the same today. */
export const WINDOW_END_MS = Date.UTC(2026, 8, 29)

export const OWNERS: CampaignOwner[] = [
  {
    id: "own_sq",
    initials: "SQ",
    name: "Sana Qureshi",
    avatar:
      new URL("../../assets/photo-1534528741775-53994a69daeb.jpg", import.meta.url).href,
  },
  {
    id: "own_kt",
    initials: "KT",
    name: "Kenji Tan",
    avatar:
      new URL("../../assets/photo-1519085360753-af0119f7cbe7.jpg", import.meta.url).href,
  },
  {
    id: "own_pp",
    initials: "PP",
    name: "Priya Patel",
    avatar:
      new URL("../../assets/photo-1488426862026-3ee34a7d66df.jpg", import.meta.url).href,
  },
  {
    id: "own_oh",
    initials: "OH",
    name: "Omar Haddad",
    avatar:
      new URL("../../assets/photo-1507591064344-4c6ce005b128.jpg", import.meta.url).href,
  },
  {
    id: "own_sr",
    initials: "SR",
    name: "Sofia Romero",
    avatar:
      new URL("../../assets/photo-1517841905240-472988babdf9.jpg", import.meta.url).href,
  },
  {
    id: "own_nb",
    initials: "NB",
    name: "Nick Bold",
    avatar:
      new URL("../../assets/photo-1543299750-19d1d6297053.jpg", import.meta.url).href,
  },
]

/** A Signal product area, the first half of every campaign name. */
export const PRODUCT_LINES = [
  "转化漏斗",
  "留存分析",
  "用户细分",
  "会话回放",
  "功能开关",
  "实验",
  "用户分群",
  "数据看板",
  "北极星指标",
  "数仓同步",
  "移动端 SDK",
  "团队版",
]

/** The offer: the second half of a display or social campaign's name. */
export const CREATIVE_ANGLES = [
  "免费试用",
  "新品发布",
  "常规推广",
  "线上研讨会",
  "案例研究",
  "竞品迁移",
  "年度优惠",
  "产品导览",
]

/** Search campaigns bid on the brand instead. */
export const SEARCH_ANGLES = ["品牌精确匹配", "品牌词组匹配", "常规推广"]
