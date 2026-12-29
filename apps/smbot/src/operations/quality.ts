import { z } from "zod"
import { hash } from "./sources.js"
import type { Entry } from "./ledger.js"
import type { Quality } from "./contract.js"

// This vocabulary is local. Neither expectations nor previous scores enter inference.
export const indicators = [
  "交稿版次",
  "回复格式",
  "文件一致性",
  "耗时异常",
  "相对偏慢",
  "任务未达成",
  "重复失败",
  "重试成功",
  "返工再交",
  "时区待核",
  "历史状态",
  "文件交付需求",
  "工作目录需求",
  "重复询问",
  "中断恢复",
  "执行接管",
  "正文标签",
  "文件名核对",
  "历史边界",
  "统计口径",
  "清单数量",
  "主动更正",
] as const
const expected = z.enum(["应告警", "不告警", "需核实"])
export type Label = {
  generated?: boolean
  expected: z.infer<typeof expected>
  signals: string[]
  origin: "独立复核" | "管理员"
  at: number
}
const hex = z.hex().length(64)
export const labeling = z.strictObject({
  action: z.literal("评估标注"),
  origin: z.enum(["管理员", "独立复核"]).optional(),
  items: z
    .array(
      z.strictObject({
        key: hex,
        revision: hex,
        expected: expected.nullable(),
        audit: z
          .strictObject({
            cause: z.enum(["未评", "有依据", "需改进"]),
            advice: z.enum(["未评", "可行", "需改进"]),
            test: z.enum(["未评", "可验证", "需改进"]),
          })
          .optional(),
        signals: z.array(z.enum(indicators)).max(indicators.length),
      }),
    )
    .min(1)
    .max(250),
})
export const labelRevision = (r: Entry) => hash([r.key, r.signature, r.checked, r.labelVersion ?? 0])
export const alarming = (v?: string) => v === "问题" || v === "疑似问题"
export const facts = (r: Entry) => [
  ...new Set([...(r.indicators ?? []), ...(r.observations ?? []).map((o) => o.kind)]),
]
export const verdict = (r: Entry) => r.decision?.verdict ?? r.ai?.verdict
export function compare(expected: Label, value?: string, observed: string[] = []) {
  if (!value) return "待分析"
  if (expected.expected === "应告警" && !alarming(value)) return "漏报"
  if (expected.expected === "不告警" && alarming(value)) return "误报"
  if (expected.expected === "需核实" && value !== "待核实") return "证据越界"
  if (expected.expected === "不告警" && value === "待核实") return "未判定"
  return expected.signals.some((s) => !observed.includes(s)) ? "线索缺失" : "一致"
}
export function quality(r: Entry): Quality | undefined {
  if (!r.label || r.concealed) return
  const before = r.previous && compare(r.label, r.previous.verdict, r.previous.indicators)
  const result = compare(r.label, verdict(r), facts(r))
  const delta =
    !before || r.recheck
      ? undefined
      : before === result
        ? "持平"
        : before === "一致"
          ? "新增偏差"
          : result === "一致"
            ? "修正"
            : "仍有偏差"
  const judgment = { ...r.label, signals: [] }
  return {
    ...r.label,
    audit: r.audit,
    previousAudit: r.previous?.audit,
    result,
    before,
    delta,
    modelResult: compare(judgment, r.ai?.verdict),
    judgment: compare(judgment, verdict(r)),
    priorJudgment: r.previous && compare(judgment, r.previous.verdict),
    missing: r.label.signals.filter((k) => !facts(r).includes(k)),
  }
}
export function snapshot(r: Entry) {
  return {
    verdict: verdict(r)!,
    modelVerdict: r.ai?.verdict,
    indicators: facts(r),
    mode: r.mode ?? (r.signalVersion ? "分类分析" : undefined),
    model: r.aiModel,
    at: r.checked,
    version: r.analysisVersion ?? "旧版",
    audit: r.audit,
  }
}
