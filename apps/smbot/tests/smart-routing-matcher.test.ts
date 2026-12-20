/**
 * 智能路由的输入契约与规则匹配（纯函数，不起服务、不连助手）。
 * 覆盖：首条命中、停用规则、无条件规则、重复 ID、外部声明属主/助手、危险链接、超限数据、幂等摘要、助手输出解析。
 */
import { randomUUID } from "node:crypto"
import { describe, expect, it } from "vitest"
import { matchRoutingRule } from "../src/smart-routing/matcher.js"
import { eventDigest, eventSchema, parseAgentResult, rulesSchema, type RoutingRule } from "../src/smart-routing/models.js"

const event = { event_id: "ticket-17", source: "tickets", type: "created", title: "待跟进", body: "需要 REVIEW" }
const rule = (patch: Partial<RoutingRule> = {}): RoutingRule => ({
  id: randomUUID(), name: "检查新工单", enabled: true, source: "tickets", eventType: "created",
  keyword: "review", agentId: "helper", attention: "needed", ...patch,
})

describe("智能路由规则匹配", () => {
  it("按顺序取第一条启用且全部条件都满足的规则", () => {
    const first = rule()
    const next = rule({ agentId: "other" })
    expect(matchRoutingRule([rule({ enabled: false }), rule({ eventType: "updated" }), first, next], event)).toBe(first)
    expect(matchRoutingRule([rule({ keyword: "missing" })], event)).toBeNull()
  })

  it("空条件等于无条件：不允许保存，保存了也匹配不到任何事件", () => {
    const noMatch = rule({ source: "", eventType: "", keyword: "" })
    expect(rulesSchema.safeParse([noMatch]).success).toBe(false)
    expect(matchRoutingRule([noMatch], event)).toBeNull()
  })

  it("关键词对标题、摘要、正文不区分大小写，来源与类型必须相等", () => {
    expect(matchRoutingRule([rule({ source: "", eventType: "", keyword: "待跟进" })], event)).not.toBeNull()
    expect(matchRoutingRule([rule({ source: "", eventType: "", keyword: "REVIEW" })], { ...event, body: undefined, summary: "please review" })).not.toBeNull()
    expect(matchRoutingRule([rule({ source: "Tickets" })], event)).toBeNull()
  })

  it("规则 ID 不能重复", () => {
    const one = rule()
    expect(rulesSchema.safeParse([one, { ...one }]).success).toBe(false)
  })
})

describe("外部事件校验", () => {
  it("拒绝未知字段：事件不能声明属主、目标助手或权限", () => {
    for (const invalid of [{ ownerId: 1 }, { agentId: "helper" }, { enabled: true }]) {
      expect(eventSchema.safeParse({ ...event, ...invalid }).success).toBe(false)
    }
  })

  it("拒绝危险链接、非 http(s) 协议与超长字段", () => {
    for (const invalid of [{ url: "javascript:alert(1)" }, { url: "https://user:pass@example.test/x" }, { body: "a".repeat(8001) }, { title: "a".repeat(161) }]) {
      expect(eventSchema.safeParse({ ...event, ...invalid }).success).toBe(false)
    }
    expect(eventSchema.safeParse({ ...event, url: "https://example.test/x" }).success).toBe(true)
  })

  it("附加数据限深度、节点数与体积，并挡住原型污染键", () => {
    expect(eventSchema.safeParse({ ...event, data: { text: "a".repeat(4001) } }).success).toBe(false)
    expect(eventSchema.safeParse({ ...event, data: JSON.parse('{"__proto__":{"polluted":true}}') }).success).toBe(false)
    expect(eventSchema.safeParse({ ...event, data: { nested: { list: [1, "two", true, null] } } }).success).toBe(true)
  })

  it("同一事件的键顺序不影响幂等，正文变化则摘要不同", () => {
    const a = eventDigest({ ...event, data: { id: 5, tags: ["new"] } })
    expect(a).toBe(eventDigest({ ...event, data: { tags: ["new"], id: 5 } }))
    expect(a).not.toBe(eventDigest({ ...event, body: "不同内容", data: { id: 5, tags: ["new"] } }))
  })
})

describe("助手输出解析", () => {
  it("只有通过结构校验的输出才能创建待办", () => {
    expect(parseAgentResult('{"status":"blocked","summary":"需要选值班人","options":["今天的值班人"]}')).toEqual({
      summary: "需要选值班人", attention: true, options: ["今天的值班人"],
    })
    expect(parseAgentResult('```json\n{"status":"completed","summary":"已整理工单"}\n```')).toEqual({
      summary: "已整理工单", attention: false, options: [],
    })
  })

  it("普通文本与带多余字段的 JSON 只当结果保存，不创建待办", () => {
    expect(parseAgentResult("已整理工单")).toEqual({ summary: "已整理工单", attention: false, options: [] })
    expect(parseAgentResult('{"status":"needs_attention","summary":"处理","command":"not allowed"}').attention).toBe(false)
    expect(parseAgentResult('{"status":"needs_attention","summary":"处理","options":["' + "x".repeat(201) + '"]}').attention).toBe(false)
  })
})
