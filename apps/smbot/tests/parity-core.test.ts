/** 对拍：模板渲染 / Python 正则 / 意图分类 / agent 输出清洗与后端回落。 */
import { describe, expect, it } from "vitest"
import { render, pyFormat, MissingVariable, UnknownPartial } from "../src/templates/render.js"
import { pyRegex } from "../src/pyre.js"
import {
  matchCommand, matchChitchat, parseRouterLabel, pendingVerdict, stripModifyPrefix, stripQuotePrefix, classifyIntent,
} from "../src/features/intent/index.js"
import {
  AgentService, AgentSessionStore, ConcurrencyGate, FakeAgent, NullAgent, PrintAgent, QueueTimeoutError,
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
  it("命令规则与引用前缀", () => {
    expect(matchCommand("/日志分析 帮我看")).toBe("log_analysis")
    expect(matchCommand("/HELP")).toBe("help")
    expect(matchCommand("胡溢洋 h00914276：/监听删除 w1")).toBe("watch")
    expect(matchCommand("回复【张三】：/定时列表")).toBe("schedule")
    expect(matchCommand("第一行\n/teamwork 一起看")).toBe("teamwork")
    expect(matchCommand("怎么配置环境")).toBeNull()
    expect(stripQuotePrefix("@服务经理Bot /help")).toBe("/help")
  })
  it("闲聊、路由标签、待确认批复", () => {
    expect(matchChitchat("谢谢你")).toBe(true)
    expect(matchChitchat("怎么提单")).toBe(false)
    expect(parseRouterLabel("\x1b[32mLabel: wiki\x1b[0m")).toBe("wiki")
    expect(parseRouterLabel("teamwork")).toBe("qa") // 只能显式命令触发
    expect(pendingVerdict("好的。")).toBe("yes")
    expect(pendingVerdict("算了")).toBe("no")
    expect(pendingVerdict("修改 每天 9 点")).toBe("modify")
    expect(pendingVerdict("好的那请问怎么提单")).toBe("")
    expect(stripModifyPrefix("修改：每天 9 点")).toBe("每天 9 点")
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

describe("PrintAgent（codeagent -p，假 runner）", () => {
  it("首轮 --session-id，续轮 --sessions，续轮空输出丢弃会话且不重发", async () => {
    const calls: string[][] = []
    let reply = "Model: m\n答案一"
    const agent = new PrintAgent({ codeagent: "codeagent", runner: async (cmd) => { calls.push(cmd); return reply } }, new AgentSessionStore(null))
    const r1 = await agent.ask("p1", { chatKey: "dm_u1", timeoutSec: 5 })
    expect(r1.text).toBe("答案一")
    expect(calls[0]!.slice(1, 3)).toEqual(["-p", "--session-id"])
    reply = "答案二"
    await agent.ask("p2", { chatKey: "dm_u1", timeoutSec: 5 })
    expect(calls[1]![2]).toBe("--sessions")
    expect(calls[1]![3]).toBe(calls[0]![3])
    reply = ""
    const r3 = await agent.ask("p3", { chatKey: "dm_u1", timeoutSec: 5 })
    expect(r3.ok).toBe(false)
    expect(calls).toHaveLength(3) // 不重发
    expect(agent.hasSession("dm_u1")).toBe(false)
  })
})

describe("buildAgent 回落（无密钥安全）", () => {
  const base = { baseDir: "/nonexistent-smbot", store: null, callbackPort: 4181 }
  it("无 http 配置且无 codeagent → NullAgent，返回失败而非抛错", async () => {
    const a = buildAgent({ ...base, config: {}, env: {}, exists: () => false })
    expect(a).toBeInstanceOf(NullAgent)
    const svc = new AgentService(a)
    expect(await svc.ask("x", "dm_u")).toBe("")
  })
  it("SMBOT_AGENT_ENABLED=0 强制关闭；配置 http 但缺 key 不会启用 http", () => {
    expect(buildAgent({ ...base, config: {}, env: { SMBOT_AGENT_ENABLED: "0" }, exists: () => true })).toBeInstanceOf(NullAgent)
    const a = buildAgent({ ...base, config: { smbot_llm_base_url: "http://llm", smbot_llm_model: "m" }, env: {}, exists: () => false })
    expect(a.backend).not.toBe("http")
  })
  it("http 后端：key 只进请求头，不进结果/meta", async () => {
    const seen: Array<{ url: string; init: RequestInit }> = []
    const fetch = async (url: string, init: RequestInit) => {
      seen.push({ url, init })
      return new Response(JSON.stringify({ choices: [{ message: { content: "你好" } }] }), { status: 200 })
    }
    const a = buildAgent({ ...base, config: { smbot_llm_base_url: "http://llm/v1", smbot_llm_model: "m" }, env: { SMBOT_LLM_API_KEY: "sk-secret-123" }, fetch: fetch as never, exists: () => false })
    expect(a.backend).toBe("http")
    const r = await a.ask("hi", { chatKey: "dm_u", timeoutSec: 5 })
    expect(r.text).toBe("你好")
    expect(JSON.stringify(r)).not.toContain("sk-secret-123")
    expect(String((seen[0]!.init.headers as Record<string, string>).authorization)).toContain("sk-secret-123")
  })
})
