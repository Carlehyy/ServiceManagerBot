import type { RoutingEvent, RoutingRule } from "./models.js"

function matchesFields(rule: RoutingRule, event: RoutingEvent): boolean {
  return rule.enabled
    && (!rule.source || rule.source === event.source)
    && (!rule.eventType || rule.eventType === event.type)
    && (!rule.keyword || [event.title, event.summary, event.body].some(text => text?.toLowerCase().includes(rule.keyword.toLowerCase())))
}

/** 仅匹配明确规则，旧语义条件即使包含来源也不能降级为宽泛匹配。 */
export function matchRoutingRule(rules: readonly RoutingRule[], event: RoutingEvent): RoutingRule | null {
  return rules.find(rule => !rule.semantic && !rule.judgeId && (rule.source || rule.eventType || rule.keyword)
    && matchesFields(rule, event)) ?? null
}
