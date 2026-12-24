import * as z from "zod"

import {
  CHANNEL_ORDER,
  COUNTRY_ORDER,
  OWNERS,
  STATUS_ORDER,
  TYPE_ORDER,
} from "./data"

const CAMPAIGN_NAME_MAX = 60
export const BUDGET_MIN = 500
const BUDGET_MAX = 1_000_000
export const TARGET_MIN = 0.1
const TARGET_MAX = 50

/** An enum's order as the tuple z.enum takes, keeping its type. */
const tupleOf = <T extends string>(values: readonly T[]) =>
  [...values] as [T, ...T[]]

/** New Campaign and Edit Campaign's fields, checked in the browser before a
 *  save. The numbers stay text, as the draft keeps them, so an emptied input
 *  never snaps to 0. */
export const campaignFormSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "请输入活动名称。")
    .max(CAMPAIGN_NAME_MAX, "名称不能超过 60 个字符。"),
  channel: z.enum(tupleOf(CHANNEL_ORDER), "请选择渠道。"),
  type: z.enum(tupleOf(TYPE_ORDER), "请选择类型。"),
  market: z.enum(tupleOf(COUNTRY_ORDER), "请选择市场。"),
  ownerId: z.enum(tupleOf(OWNERS.map((owner) => owner.id)), "请选择负责人。"),
  status: z.enum(tupleOf(STATUS_ORDER), "请选择状态。"),
  budget: z
    .string()
    .refine((value) => {
      const budget = Number(value)
      return (
        value.trim() !== "" && Number.isFinite(budget) && budget >= BUDGET_MIN
      )
    }, "30 天预算不得低于 $500。")
    .refine(
      (value) => Number(value) <= BUDGET_MAX,
      "30 天预算不得高于 $1,000,000。"
    ),
  // Blank uses the type's default target.
  targetRoas: z.string().refine((value) => {
    if (!value.trim()) return true
    const target = Number(value)
    return (
      Number.isFinite(target) && target >= TARGET_MIN && target <= TARGET_MAX
    )
  }, "目标应在 0.1x 至 50x 之间。"),
})

export type CampaignFormValues = z.infer<typeof campaignFormSchema>
