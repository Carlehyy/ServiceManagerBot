/**
 * 结构化规则匹配：规则按保存顺序求值，第一条全部条件都满足且已启用的规则胜出。
 * 不调用模型，命中与否都能在执行记录里解释。
 */
import type { RoutingEvent, RoutingRule } from "./models.js"

export function matchRoutingRule(rules: readonly RoutingRule[], event: RoutingEvent): RoutingRule | null {
  const texts = [event.title, event.summary, event.body].map(text => text?.toLowerCase() ?? "")
  return rules.find(rule => rule.enabled
    // 没有任何条件的规则等于吞下所有事件：保存时已拒绝，这里再挡一次，绕过校验的脏数据也不会命中。
    && Boolean(rule.source || rule.eventType || rule.keyword)
    && (!rule.source || rule.source === event.source)
    && (!rule.eventType || rule.eventType === event.type)
    && (!rule.keyword || texts.some(text => text.includes(rule.keyword.toLowerCase())))) ?? null
}
