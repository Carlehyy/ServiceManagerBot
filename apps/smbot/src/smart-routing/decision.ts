import { z } from "zod"

const line = (max: number) => z.string().trim().min(1).max(max)
  .refine(value => !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value))
const quote = line(200).refine(value => value.length >= 4)
const fields = {
  question: line(100),
  background: line(250).optional(),
  analysis: line(250).optional(),
  whyYou: line(180),
  defer: line(160).optional(),
  recommendation: line(180),
  recommended: z.int().min(0).max(4),
  options: z.array(z.strictObject({
    label: line(50), benefit: line(150), tradeoff: line(150), scope: line(250),
  })).min(2).max(5),
}
const validOptions = ({ options, recommended, background, analysis, defer }: {
  options: { label: string }[]; recommended: number; background?: string; analysis?: string; defer?: string
}) =>
  (background ? !!analysis && !!defer : !analysis && !defer) &&
  recommended < options.length && new Set(options.map(option => option.label)).size === options.length

export const decisionDraftSchema = z.strictObject({ ...fields, evidence: z.array(quote).max(4) }).refine(validOptions)
const storedBrief = z.strictObject({
  ...fields,
  evidence: z.array(z.strictObject({ quote, kind: z.enum(["event", "result"]), at: z.number() })).max(4),
  unverified: z.boolean(),
}).refine(validOptions)

export type DecisionDraft = z.infer<typeof decisionDraftSchema>
export type DecisionBrief = z.infer<typeof storedBrief>

export function readDecisionBrief(value: unknown): DecisionBrief | undefined {
  if (typeof value !== "string") return
  try { return storedBrief.safeParse(JSON.parse(value)).data } catch { return }
}

export const DECISION_EXAMPLE = '{"question":"请决定的具体问题","background":"触发事件和背景","analysis":"已做的排查及尚待核实的事实","whyYou":"实际授权限制或需要本人取舍的原因","defer":"已知时限和暂缓的影响","recommendation":"助理建议及理由","recommended":0,"evidence":[],"options":[{"label":"方案一","benefit":"收益","tradeoff":"代价或风险","scope":"本次明确同意的动作和边界"},{"label":"方案二","benefit":"收益","tradeoff":"代价或风险","scope":"本次明确同意的动作和边界"}]}'
export const SHORT_DECISION = '{"question":"待决定的问题","whyYou":"需要本人取舍的原因","recommendation":"建议和理由","recommended":0,"evidence":[],"options":[{"label":"方案一","benefit":"收益","tradeoff":"风险","scope":"批准范围"},{"label":"方案二","benefit":"收益","tradeoff":"风险","scope":"批准范围"}]}'
export const OPTION_GUIDANCE = [
  "优先给出两个实质不同的方案，最多五个。逐项写明收益、代价和本次批准的具体动作及边界，每项尽量在 40 字内。recommended 从 0 开始。",
  "仅请示时，brief.evidence 优先给出一至两条关键原文，最多四条，每条 4 至 200 字，必须逐字摘自外部事件标题、摘要、正文或历史助手反馈，不加省略号或改写。没有原文就传空数组。不要引用凭据、内部路径或敏感信息。",
].join("\n")
export const DECISION_GUIDANCE =
  "请示时用短句分别写明背景、已做工作、请示原因和暂缓影响，避免重复。只有已知时限和已配置的规则才能写成事实。\n" + OPTION_GUIDANCE
