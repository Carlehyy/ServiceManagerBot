/** 对拍：模板渲染 / Python 正则 / 意图分类 / agent 输出清洗与后端回落。 */
import { describe, expect, it } from "vitest"
import { render, pyFormat, MissingVariable, UnknownPartial } from "../src/templates/render.js"
import { pyRegex } from "../src/pyre.js"
import {
  matchCommand, matchChitchat, parseRouterLabel, stripQuotePrefix, classifyIntent,
} from "../src/features/intent/index.js"
import { matchRetiredCommand } from "../src/features/retired.js"
import {
  AgentService, ConcurrencyGate, FakeAgent, NullAgent, QueueTimeoutError,
  buildAgent, classifyError, extractFinalReply, stripThinking,
} from "../src/agent/index.js"

describe("templates.render（template.py 语法）", () => {
  it("变量、if/else、each、partial", () => {
    const tpl = "Hi {{name}}{{#if vip}} VIP{{else}} 普通{{/if}}:{{#each items}}[{{@index}}{{.}}]{{/each}} {{> foot}}"
    expect(render(tpl, { name: "胡", vip: false, items: ["a", "b"] }, { partials: { foot: "完" } })).toBe("Hi 胡 普通:[0a][1b] 完")
    expect(render("{{#if x}}Y{{/if}}", { x: [] })).toBe("")
  })
  it("缺变量 / 未知 partial 抛错（与 Python 一致，不静默）", () => {
    expect(() => render("{{nope}}", {})).toThrow(MissingVariable)
    expect(() => render("{{> nope}}", {})).toThrow(UnknownPartial)
  })
  it("pyFormat：单花括号 + {{ }} 转义", () => {
    expect(pyFormat("Q={question} {{literal}}", { question: "x" })).toBe("Q=x {literal}")
  })
})

describe("pyRegex（Python Unicode \\b/\\w）", () => {
  it("中文命令后的 \\b", () => {
    expect(pyRegex("^/日志分析\\b").test("/日志分析 看下")).toBe(true)
    expect(new RegExp("^/日志分析\\b").test("/日志分析 看下")).toBe(false) // 原生 JS 的坑
    expect(pyRegex("^/help\\b", "i").test("/helper")).toBe(false)
  })
  it("字符类里的 \\w 与无意义转义", () => {
    expect(pyRegex("^[\\w-]+$").test("服务_经理-1")).toBe(true)
    expect(pyRegex("a\\:b").test("a:b")).toBe(true)
  })
})

describe("intent.classify", () => {
  it("命令规则与引用前缀（定时/监听/autofix 已下线，不再进入命令路由）", () => {
    expect(matchCommand("/日志分析 帮我看")).toBe("log_analysis")
    expect(matchCommand("/HELP")).toBe("help")
    expect(matchCommand("胡溢洋 h00914276：/监听删除 w1")).toBeNull()
    expect(matchCommand("回复【张三】：/定时列表")).toBeNull()
    expect(matchCommand("第一行\n/teamwork 一起看")).toBe("teamwork")
    expect(matchCommand("怎么配置环境")).toBeNull()
    expect(stripQuotePrefix("@服务经理Bot /help")).toBe("/help")
    // 已下线命令由 retired 匹配器固定兜住（同一候选口径：整句/剥引用前缀/逐行）
    expect(matchRetiredCommand("胡溢洋 h00914276：/监听删除 w1")).toBe("watch")
    expect(matchRetiredCommand("回复【张三】：/定时列表")).toBe("schedule")
    expect(matchRetiredCommand("/autofix 登录")).toBe("autofix")
    expect(matchRetiredCommand("/自动修复 --dry-run")).toBe("autofix")
    expect(matchRetiredCommand("怎么配置定时提醒")).toBeNull()
  })
  it("闲聊、路由标签", () => {
    expect(matchChitchat("谢谢你")).toBe(true)
    expect(matchChitchat("怎么提单")).toBe(false)
    expect(parseRouterLabel("\x1b[32mLabel: wiki\x1b[0m")).toBe("wiki")
    expect(parseRouterLabel("teamwork")).toBe("qa") // 只能显式命令触发
  })
  it("LLM 路由失败/无 agent 默认 qa", async () => {
    expect(await classifyIntent(null, "{question}", "x")).toBe("qa")
    const svc = new AgentService(new FakeAgent(() => "onebox"))
    expect(await classifyIntent(svc, "Q:{question} C:{context}", "查告警")).toBe("onebox")
    expect(await classifyIntent(new AgentService(new FakeAgent(() => "")), "{question}", "x")).toBe("qa")
  })
})

describe("agent 输出清洗", () => {
  it("extractFinalReply 去噪 / stripThinking / classifyError", () => {
    const out = "Model: x\nSession: abc\n\x1b[33mINFO boot\x1b[0m\n真正的回答\n第二行"
    expect(extractFinalReply(out)).toBe("真正的回答\n第二行")
    expect(stripThinking("<thinking>想</thinking> 答")).toBe("答")
    expect(classifyError("HTTP 404 not found")).toBe("http_404")
    expect(classifyError("Session not found")).toBe("session_lost")
    expect(classifyError("read ECONNRESET")).toBe("transient")
    expect(classifyError("request timed out")).toBe("timeout")
  })
})

describe("ConcurrencyGate", () => {
  it("同 key 串行，全局槽位限流，排队超时", async () => {
    const g = new ConcurrencyGate(1)
    const order: string[] = []
    const slow = g.run("a", async () => { order.push("a1"); await new Promise((r) => setTimeout(r, 30)); order.push("a1e") }, 5)
    const next = g.run("a", async () => { order.push("a2") }, 5)
    await Promise.all([slow, next])
    expect(order).toEqual(["a1", "a1e", "a2"])
    const hold = g.run("x", () => new Promise((r) => setTimeout(r, 300)), 5)
    await expect(g.run("y", async () => 1, 0.05)).rejects.toBeInstanceOf(QueueTimeoutError)
    await hold
  })
})

describe("buildAgent（ACP 唯一后端，无密钥安全回落）", () => {
  const base = { baseDir: "/nonexistent-smbot", store: null, accessPolicy: () => null }
  it("默认装配本机 ACP 路由：未配置策略按拒绝口径返回失败而非抛错", async () => {
    const a = buildAgent({ ...base, config: {}, env: {} })
    expect(a.backend).toBe("acp")
    expect(a.routeInfo?.("h00914276")).toEqual({ backend: "denied", reason: "access_denied" })
    const r = await a.askOnce("x", { timeoutSec: 5, requesterId: "h00914276" })
    expect(r.ok).toBe(false)
  })
  it("SMBOT_AGENT_ENABLED=0 / agent_backend=none 整体停用；旧后端取值不再启用任何其他后端", () => {
    expect(buildAgent({ ...base, config: {}, env: { SMBOT_AGENT_ENABLED: "0" } })).toBeInstanceOf(NullAgent)
    expect(buildAgent({ ...base, config: { agent_backend: "none" }, env: {} })).toBeInstanceOf(NullAgent)
    const legacy = buildAgent({ ...base, config: { agent_backend: "http", smbot_llm_base_url: "http://llm", smbot_llm_model: "m" }, env: { SMBOT_LLM_API_KEY: "sk-secret-123" } })
    expect(legacy.backend).toBe("acp")
  })
})
