import { trace } from "../src/smart-routing/ledger.js"
import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import type { AuthService } from "../src/admin/auth.js"
import { runtimeDataPath } from "../src/paths.js"
import { ModelStorage } from "../src/model-config/storage.js"
import { collectUsage, personalLead } from "../src/personal-assistant/routing.js"
import { seedAssistantModel } from "./fixtures/assistant-model.js"
import { choices, extractMethod } from "../src/personal-assistant/agent.js"
import { documentSchema } from "../src/model-config/contract.js"
import { createSmartRoutingRuntime, type SmartRoutingRuntime } from "../src/smart-routing/runtime.js"
import { SmartRoutingStore } from "../src/smart-routing/store.js"

const model = choices(documentSchema.parse({
  version: 1, revision: 1, providers: [{
    id: randomUUID(), name: "合成模型", kind: "chat", enabled: true, protocol: "openai",
    endpoint: "https://offline.invalid/v1", apiKey: "", engineId: "",
    models: [{ name: "offline", slot: "chat", preferred: true }],
  }],
}))[0]!
const event = { source: "service", type: "update", title: "费用减免", event_id: "one" }
const ask = JSON.stringify({ action: "ask", reason: "责任待核实，是否受理？", options: ["受理核查", "暂缓"] })

function stream(content = ask, finish_reason: string | null = "stop") {
  const frame = { choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason }] }
  return new Response("data: " + JSON.stringify(frame) + "\n\ndata: [DONE]\n\n")
}

let runtime: SmartRoutingRuntime
afterEach(async () => {
  await runtime?.close()
  runtime?.store.close()
  runtime = undefined!
})

// Use the actual worker and adapter, replacing only the upstream service.
function start(first: () => Response, second = () => stream(), baseDir?: string, sample = event) {
  const store = new SmartRoutingStore(null)
  const transport = vi.fn<typeof fetch>().mockImplementationOnce(async () => first()).mockImplementation(async () => second())
  runtime = createSmartRoutingRuntime(store, {
    registry: { catalog: () => ({ status: "ready", agents: new Map() }), open: () => { throw Error("unexpected dispatch") } },
    personal: baseDir ? personalLead(baseDir, {
      pluginIdentity: () => ({ owner: "member" }), activeCredentialStamp: () => "active",
    } as unknown as AuthService, transport) : () => ({
      id: "@personal", name: "助理", fingerprint: "test",
      async infer(prompt, signal) {
        const text = await extractMethod(model, "处理工单", prompt, signal, transport, "处理事件中枢事项")
        return { text }
      },
    }),
  })
  store.saveEnabled(1, true, store.settings(1).revision)
  store.saveAssistant(1, { ...store.assistant(1), agentId: "@personal", enabled: true })
  const { id } = runtime.ingest(1, sample)
  expect(runtime.ingest(1, sample)).toMatchObject({ id, replayed: true })
  const finish = async (recovering=false) => {
    await vi.waitFor(() => expect(store.getRun(1, id)?.finishedAt).toBeTruthy(), { timeout: 18000 })
    expect(store.listRuns(1, 1).total).toBe(1)
    expect(store.pendingCount(1)).toBe(recovering?0:1)
    if(recovering)expect(store.items.list(1,1,"all","").items[0]).toMatchObject({status:"waiting"})
    return store.getRun(1, id)
  }
  return { store, finish, transport }
}

it.each(["使用备用", "取消备用", "认证失败", "备用也限流"] as const)("主模型受限时复核成员的选择：%s", async scenario => {
  const dir = mkdtempSync(join(tmpdir(), "routing-fallback-"))
  try {
    seedAssistantModel(dir, 1)
    const spaces = new ModelStorage(runtimeDataPath(dir, "personalAssistant", "isolated"))
    const catalog = new ModelStorage(runtimeDataPath(dir, "modelConfig", "isolated"))
    const [primary, backup] = choices(documentSchema.parse(catalog.read(1)))
    const doc = { version: 2, revision: 1, modelRevision: 1, owner: "member", model: primary!.id,
      fallback: backup!.id, memory: "", rooms: [], files: [] }
    spaces.write(1, doc)
    const { finish, transport, store } = start(() => {
      if (scenario === "取消备用") spaces.write(1, { ...doc, fallback: undefined, revision: 2 })
      return new Response(null, { status: scenario === "认证失败" ? 401 : 429 })
    }, () => scenario === "备用也限流" ? new Response(null, { status: 429 }) : stream(), dir)
    const run = await finish(scenario === "备用也限流")
    const names = transport.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).model)
    const switched = scenario === "使用备用" || scenario === "备用也限流"
    expect(names).toEqual(switched ? ["离线演示", "离线备用"] : ["离线演示"])
    if (scenario === "使用备用") {
      expect(run).toMatchObject({ status: "completed", reason: expect.stringContaining("备用模型") })
      expect(store.listAttention(1, 1).items[0]?.options).toHaveLength(2)
      transport.mockResolvedValueOnce(new Response(null, { status: 429 }))
      await expect(runtime.preview(1, [], event)).resolves.toMatchObject({ action: "ask" })
      expect(store.listRuns(1, 1).total).toBe(1)
    } else {
      expect(run?.status).toBe("failed")
      if(scenario!=="备用也限流")expect(store.listAttention(1, 1).items[0]?.options).toEqual([])
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 24000)

it.each([
  ["服务过载", () => new Response("private", { status: 503 })],
  ["连接中断", () => { throw Object.assign(Error("private"), { code: "ECONNRESET" }) }],
  ["提前断流", () => stream('{"action":"ignore","reason":"未完成"}', null)],
  ["输出截断", () => stream('{"action":"ignore","reason":"未完成"}', "length")],
] as const)("%s后同一轮恢复，只采纳完整结果且只生成一张决策卡", async (_, first) => {
  const { store, finish, transport } = start(first)
  expect(await finish()).toMatchObject({ status: "completed", reason: null })
  expect(transport).toHaveBeenCalledTimes(2)
  expect(store.listAttention(1, 1).items[0]?.options).toEqual(["受理核查", "暂缓"])
}, 20000)

it.each([
  ["默认", {}, [4096, 8192]],
  ["已设上限", { maxTokens: 4096 }, [4096, 4096]],
  ["窗口不足", { contextWindow: 10240 }, [4096, 4096]],
] as const)("后台请示被截断，只在有余量且未指定上限时扩大补试输出：%s", async (_, params, expected) => {
  const dir = mkdtempSync(join(tmpdir(), "routing-budget-"))
  try {
    seedAssistantModel(dir, 1)
    const catalog = new ModelStorage(runtimeDataPath(dir, "modelConfig", "isolated"))
    const config = documentSchema.parse(catalog.read(1))
    Object.assign(config.providers[0]!.models[0]!, params)
    catalog.write(1, config)
    const { finish, transport } = start(() => stream(ask, "length"), () => stream(), dir)
    expect(await finish()).toMatchObject({ status: "completed" })
    expect(transport.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).max_completion_tokens)).toEqual(expected)
    expect(catalog.read(1)).toEqual(config)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 20000)

it("持续输出截断只补试一次，保留具体原因且不接受半份回执", async () => {
  const limited = () => stream(ask, "length")
  const { finish, transport } = start(limited, limited)
  expect(await finish()).toMatchObject({ status: "failed", reason: expect.stringContaining("输出上限") })
  expect(transport).toHaveBeenCalledTimes(2)
  expect(transport.mock.calls[1]?.[1]?.body).toContain("精简")
}, 20000)

it.each([
  [401, "模型认证失败，请检查模型配置"],
  [429, "模型请求受限，请检查配额或稍后再试"],
] as const)("HTTP %i 不立即重试，不透传服务响应", async (status, reason) => {
  const { finish, transport } = start(() => new Response("private", { status }))
  expect(await finish(status===429)).toMatchObject({ status: "failed", reason })
  expect(transport).toHaveBeenCalledTimes(1)
})

it("格式纠正和服务故障共享一次补试，不会倍增调用", async () => {
  const { finish, transport } = start(() => stream("{"), () => new Response(null, { status: 503 }))
  expect(await finish(true)).toMatchObject({ status: "failed", reason: expect.stringContaining("暂时不可用") })
  expect(transport).toHaveBeenCalledTimes(2)
}, 20000)

it("补试前重新检查授权，暂停后不再发起请求", async () => {
  const { store, finish, transport } = start(() => {
    store.saveEnabled(1, false, store.settings(1).revision)
    return new Response(null, { status: 502 })
  })
  expect(await finish()).toMatchObject({ status: "failed", reason: expect.stringContaining("暂停") })
  expect(transport).toHaveBeenCalledTimes(1)
})

it.each(["正向", "反向", "全部截断", "格式错误"] as const)("两次主模型失败后按成员配置切换：%s", async scenario => {
  const dir = mkdtempSync(join(tmpdir(), "routing-recovery-"))
  try {
    seedAssistantModel(dir, 1)
    const spaces = new ModelStorage(runtimeDataPath(dir, "personalAssistant", "isolated"))
    const catalog = new ModelStorage(runtimeDataPath(dir, "modelConfig", "isolated"))
    const models = choices(documentSchema.parse(catalog.read(1)))
    if (scenario === "反向") models.reverse()
    const [primary, backup] = models
    spaces.write(1, { version: 2, revision: 1, modelRevision: 1, owner: "member", model: primary!.id,
      fallback: backup!.id, memory: "", rooms: [], files: [] })
    const fail = () => scenario === "格式错误" ? stream("{") : stream("PRIVATE_PARTIAL", "length")
    let second = true
    const { store, finish, transport } = start(fail, () => {
      if (!second && scenario !== "全部截断") return stream()
      second = false
      return fail()
    }, dir)
    const run = await finish()
    const requests = transport.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))
    expect(requests.map(r => r.model)).toEqual([primary!.m.name, primary!.m.name, backup!.m.name])
    expect(requests[2].max_completion_tokens).toBe(4096)
    const ref = String(store.db.prepare("SELECT ref FROM sr_inbox").get()!.ref)
    expect(trace(store.db, 2, ref, 0)).toBeNull()
    const steps = trace(store.db, 1, ref, 0)!.steps
    expect(JSON.stringify(steps)).not.toContain("PRIVATE_PARTIAL")
    expect(steps.find(s => s.kind === "开始办理")?.attempts).toMatchObject([
      { role: "主模型", budget: 4096, action: "补试" },
      { role: "主模型", budget: scenario === "格式错误" ? 4096 : 8192, action: "切换备用" },
      { role: "备用模型", budget: 4096, action: scenario === "全部截断" ? "停止" : "完成" },
    ])
    const card = store.listAttention(1, 1).items[0]!
    if (scenario === "全部截断") {
      expect(run?.status).toBe("failed")
      expect(card).toMatchObject({ reanalyze: true, options: [] })
      store.answer(1, card.id, { choice: "reanalyze" })
      store.answer(1, card.id, { choice: "reanalyze" })
      expect(store.listRuns(1, 1).total).toBe(2)
      expect(store.db.prepare("SELECT 1 FROM sr_history WHERE kind='answer'").get()).toBeUndefined()
      expect(store.db.prepare("SELECT 1 FROM sr_steps WHERE kind='本人已答复'").get()).toBeUndefined()
    } else {
      expect(run?.status).toBe("completed")
      expect(card.options).toHaveLength(2)
      expect(() => store.answer(1, card.id, { choice: "reanalyze" })).toThrow()
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
}, 25000)

it("流式用量只取平台返回的非负整数，不保存正文、地址或原始响应", () => {
  const metrics = {}
  collectUsage('data: {"usage":{"prompt_tokens":45,"completion_tokens":36,"completion_tokens_details":{"reasoning_tokens":24}},"text":"private"}', metrics)
  collectUsage('data: {"usage":{"prompt_tokens":-9,"completion_tokens":"unknown"}}', metrics)
  expect(metrics).toEqual({ input:45, output:36, reasoning:24 })
  const missing = {}
  collectUsage('data: {"usage":null}\ndata: [DONE]', missing)
  expect(missing).toEqual({})
})

it.each([
  ["api.minimaxi.com","MiniMax-M4",{},"high",8192],
  ["open.bigmodel.cn","glm-5.4",{reasoning:"low",maxTokens:5000},"low",5000],
  ["open.bigmodel.cn","glm-5.3-flash",{contextWindow:10240},"high",4096],
] as const)("复杂决策按真实请求记录档位，成员限制不变 %s %s",async(host,name,params,effort,budget)=>{
  const dir=mkdtempSync(join(tmpdir(),"routing-adaptive-"))
  try {
    seedAssistantModel(dir,1)
    const catalog = new ModelStorage(runtimeDataPath(dir,"modelConfig","isolated"))
    const config = documentSchema.parse(catalog.read(1))
    const provider=config.providers[0]!
    provider.endpoint="https://"+host+"/v1"
    Object.assign(provider.models[0]!,params,{name})
    catalog.write(1,config)
    const {finish,transport,store}=start(()=>stream(),()=>stream(),dir)
    await finish()
    const body=JSON.parse(String(transport.mock.calls[0]![1]?.body))
    expect(body.reasoning_effort).toBe(effort)
    expect(body.max_tokens ?? body.max_completion_tokens).toBe(budget)
    const row=store.db.prepare("SELECT profile FROM sr_model_attempts").get()!
    expect(JSON.parse(String(row.profile))).toMatchObject({phase:"plan",tier:3,effort,
      source:"reasoning" in params?"成员指定":"事件策略",validation:expect.any(Number)})
    expect(catalog.read(1)).toEqual(config)
  } finally {rmSync(dir,{recursive:true,force:true})}
},20000)

it.each([
  [false, false, ["medium", "low", "high"]],
  [true, false, ["low", "medium", "high"]],
  [false, true, ["medium", "low", "low"]],
] as const)("主模型限流后备用首答遗漏必决项，反向=%s 手动=%s", async (reverse, manual, efforts) => {
  const dir = mkdtempSync(join(tmpdir(), "routing-effort-"))
  try {
    seedAssistantModel(dir, 1)
    const catalog = new ModelStorage(runtimeDataPath(dir, "modelConfig", "isolated"))
    const config = documentSchema.parse(catalog.read(1))
    const provider = config.providers[0]!
    config.providers = [["api.minimaxi.com", "MiniMax-M4"], ["open.bigmodel.cn", "glm-5.4"]].map(([host, name]) => ({
      ...provider, name: name!, id: randomUUID(), endpoint: "https://" + host + "/v1",
      models: [{ ...provider.models[0]!, preferred: name === "MiniMax-M4", name: name!, reasoning: manual && name === "glm-5.4" ? "low" : "auto" }],
    }))
    catalog.write(1, config)
    const models = choices(config)
    const primary = models.find(m => m.m.name === (reverse ? "glm-5.4" : "MiniMax-M4"))!
    const backup = models.find(m => m.id !== primary.id)!
    new ModelStorage(runtimeDataPath(dir, "personalAssistant", "isolated")).write(1, {
      version: 2, revision: 1, modelRevision: 1, owner: "member", model: primary.id,
      fallback: backup.id, memory: "", rooms: [], files: [],
    })
    let calls = 0
    const {finish, transport, store} = start(() => new Response(null, {status:429}),
      () => ++calls === 1 || manual ? stream(JSON.stringify({action:"ignore",reason:"无需办理"})) : stream(JSON.stringify({
        action:"ask", reason:"请确认培训时间", brief:{
          question:"选择哪个时段？", whyYou:"取决于本人日程", recommendation:"建议先核实上午的日程", recommended:0,
          options:["上午","下午"].map(label=>({label,benefit:"保留名额",tradeoff:"占用时间",scope:"仅记录偏好"})),
          evidenceIds:["F1"],
        },
      })),
      dir, {...event, title:"请本人决定上午还是下午参加培训"})
    await finish()
    const requests = transport.mock.calls.map(([,init]) => JSON.parse(String(init?.body)))
    expect(requests.map(q => q.model)).toEqual([primary.m.name, backup.m.name, backup.m.name])
    expect(requests.map(q => q.reasoning_effort)).toEqual(efforts)
    const card = store.listAttention(1, 1).items[0]!
    if (manual) expect(card).toMatchObject({ reanalyze: true, options: [] })
    else {
      expect(card.brief?.options).toHaveLength(2)
      expect(card.brief?.unverified).toBe(false)
    }
    expect(catalog.read(1)).toEqual(config)
  } finally {
    rmSync(dir, {recursive:true, force:true})
  }
}, 24000)
