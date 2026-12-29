import type { RoutingEvent, RoutingRule } from "./models.js"

function mismatch(rule: RoutingRule, event: RoutingEvent, channel?: string) {
  if (!rule.enabled || rule.semantic || rule.judgeId) return "未启用"
  if (rule.startsAt && rule.startsAt > Date.now()) return "尚未生效"
  if (rule.channelId && rule.channelId !== channel) return "通道不同"
  if (rule.source && rule.source !== event.source) return "来源不同"
  if (rule.eventTypes?.length ? !rule.eventTypes.includes(event.type) : rule.eventType && rule.eventType !== event.type)
    return "类型不同"
  if (rule.keyword && ![event.title, event.summary, event.body].some(text => text?.toLowerCase().includes(rule.keyword.toLowerCase())))
    return "未找到关键词"
  if (!(rule.channelId || rule.source || rule.eventTypes?.length || rule.eventType || rule.keyword)) return "缺少条件"
  return ""
}

/** One deterministic evaluator for receipt, dry run and historical explanation. */
export function routingTrace(rules: readonly RoutingRule[], event: RoutingEvent, channel?: string) {
  let index: number | null = null
  const steps = rules.map((rule, i) => {
    const reason = index === null ? mismatch(rule, event, channel) : "未评估"
    if (!reason) index = i
    return { name: rule.name, reason: reason || "命中" }
  })
  return { steps, index: index as number | null }
}

export function matchRoutingRule(rules: readonly RoutingRule[], event: RoutingEvent, channel?: string): RoutingRule | null {
  return rules.find(rule => !mismatch(rule, event, channel)) ?? null
}
