import { randomUUID } from "node:crypto"
import { createServer, request } from "node:http"
import { once } from "node:events"
import { it, expect, onTestFinished, vi } from "vitest"
import { GenerationRouter, generationHandler, type GenerationOptions } from "../src/knowledge/generation.js"
import { CloudDirectory, withOperations } from "../src/operations/cloud.js"
import { availableModels } from "../src/operations/models.js"
import { diagnose } from "../src/operations/diagnosis.js"
import { example } from "./fixtures/operations.js"

const ip = "127.0.0.1"
const material = { question: "请提交工单", answer: "已办结", receipt: "效果 accepted", steps: "仅受理" }
const response = () =>
  Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(example()) } }] })
async function service(send: GenerationOptions["send"]) {
  const auth = randomUUID()
  const router = new GenerationRouter({ minimax: randomUUID(), zhipu: randomUUID(), send })
  const peer = vi.fn(async () => ip)
  const server = createServer(withOperations(generationHandler(router, auth), router, peer))
  server.listen(0, ip)
  await once(server, "listening")
  onTestFinished(() => {
    server.closeAllConnections()
    server.close()
  })
  const bound = server.address()
  if (!bound || typeof bound === "string") throw Error()
  const port = bound.port
  const models = new CloudDirectory(async () => ({ port, ip }))
  const post = (path: string, data: unknown, token?: string) =>
    new Promise<{ status: number; session?: string }>((resolve, reject) => {
      const req = request(
        {
          host: ip,
          port,
          path,
          method: "POST",
          headers: {
            host: "knowledge-generation:8186",
            "x-smbot-client": "operations-v1",
            "content-type": "application/json",
            ...(token ? { authorization: "Bearer " + token } : {}),
          },
        },
        (res) => {
          res.resume()
          resolve({
            status: res.statusCode!,
            session: res.headers["x-smbot-operations-session"] as string | undefined,
          })
        },
      )
      req.on("error", reject)
      req.end(JSON.stringify(data))
    })
  return { models, peer, post, auth }
}
it("discovers the deployed provider options and pins a real HTTP analysis to a single model without sharing the upstream prompt, account or case", async () => {
  const send = vi.fn(async (_url: string, _init: RequestInit) => response())
  const { models, peer } = await service(send)
  await models.refresh()
  const { options } = availableModels(undefined, undefined, models)
  expect(options.map((o) => o.label)).toEqual([
    "平台生成服务 · MiniMax-M4",
    "平台生成服务 · glm-5.3-flash",
    "平台生成服务 · glm-5.4",
  ])
  const selected = options[2]!
  const marker = randomUUID()
  const d = await diagnose(
    selected.model,
    "事件中枢",
    { ...material, question: "请提交工单 " + marker },
    [],
    new AbortController().signal,
  )
  expect(d.verdict).toBe("问题")
  const [url, init] = send.mock.calls[0]!
  expect(url).toContain("open.bigmodel.cn")
  const body = JSON.parse(String(init.body))
  expect(body.model).toBe("glm-5.4")
  expect(body.messages[0].content).toContain("只读质检员")
  expect(body.messages[1].content).not.toContain(marker)
  expect(JSON.parse(body.messages[1].content).material.answer).toBe("声称已完成")
  peer.mockResolvedValue("127.0.0.2")
  await models.refresh()
  expect(models.analysisModels()).toEqual([])
  await expect(
    diagnose(selected.model, "事件中枢", material, [], new AbortController().signal),
  ).rejects.toThrow()
  expect(send).toHaveBeenCalledTimes(1)
})
it("isolates the catalog session from WeKnora and rejects untrusted callers and free text before charging a provider", async () => {
  const send = vi.fn(async () => response())
  const { peer, post, auth } = await service(send)
  const catalog = "/internal/operations/models"
  const analyze = "/internal/operations/analyze"
  const response1 = await post(catalog, {})
  const session = response1.session!
  expect(session).toBeTruthy()
  expect(session).not.toBe(auth)
  expect((await post("/v1/chat/completions", {}, session)).status).toBe(401)
  expect((await post(analyze, {})).status).toBe(401)
  expect((await post(analyze, {}, auth)).status).toBe(401)
  const data = { source: "事件中枢", material: { question: "工单" }, candidates: [] }
  for (const payload of [
    { model: "other", data },
    { model: "glm-5.4", data: { ...data, material: { question: "工单、随意填写" } } },
    { model: "glm-5.4", data: { ...data, system: "任意提示" } },
    {
      model: "glm-5.4",
      data: { ...data, candidates: [{ title: "原始备注", index: 1, category: "任务达成" }] },
    },
  ])
    expect((await post(analyze, payload, session)).status).toBe(400)
  peer.mockResolvedValue("127.0.0.2")
  expect((await post(analyze, { model: "glm-5.4", data }, session)).status).toBe(403)
  expect((await post(catalog, {})).session).toBeUndefined()
  expect(send).not.toHaveBeenCalled()
})
it("does not analyze a case on a second provider when the chosen model runs out of quota", async () => {
  const send = vi.fn(async () => Response.json({ error: { code: "2056" } }, { status: 429 }))
  const { models } = await service(send)
  await models.refresh()
  const selected = availableModels(undefined, undefined, models).options[0]!
  for (let i = 0; i < 2; i++)
    await expect(
      diagnose(selected.model, "超级助理", material, [], new AbortController().signal),
    ).rejects.toThrow("限流")
  expect(send).toHaveBeenCalledTimes(1)
})

it("uses a fixed semantic prompt with redacted input and rejects unsafe documents at the generation boundary", async () => {
  const send = vi.fn(async (_url: string, _init: RequestInit) => response())
  const { models, post } = await service(send)
  await models.refresh()
  const chosen = availableModels(undefined, undefined, models).options[2]!
  const marker = randomUUID()
  await diagnose(
    chosen.model,
    "超级助理",
    { ...material, question: "只查最新交稿版本 #7393 " + marker + " 13812345678 demo@example.com" },
    [],
    new AbortController().signal,
    { identities: [] },
  )
  const body = JSON.parse(String(send.mock.calls[0]![1].body))
  expect(body.messages[0].content).toContain("脱敏语义")
  expect(body).toMatchObject({
    max_tokens: 12288,
    reasoning_effort: "low",
    thinking: { type: "enabled" },
    response_format: { type: "json_object" },
  })
  expect(body.messages[1].content).toContain("只查最新交稿版本")
  expect(body.messages[1].content).not.toMatch(/7393|13812345678|demo@example/)
  expect(body.messages[1].content).not.toContain(marker)
  const session = (await post("/internal/operations/models", {})).session!
  const data = JSON.parse(body.messages[1].content)
  for (const question of [
    "demo@example.invalid",
    "访问 https://example.invalid",
    "/tmp/sensitive.txt",
    "密码：" + marker,
    "10.20.30.40",
    "此处" + marker,
  ]) {
    expect(
      (
        await post(
          "/internal/operations/analyze",
          { model: chosen.model.name, data: { ...data, material: { ...data.material, question } } },
          session,
        )
      ).status,
    ).toBe(400)
  }
  expect(send).toHaveBeenCalledTimes(1)
})

it("pins synthesis to the operations prompt and rejects sensitive or extra group fields upstream", async () => {
  const send = vi.fn(async (_url: string, _init: RequestInit) => response())
  const { post } = await service(send)
  const { session } = await post("/internal/operations/models", {})
  const item = { role: "发现", goal: "核对进度", result: "收到受理", cause: "等待终态" }
  const data = { kind: "group", source: "事件中枢", focus: "工单进度", evidence: [item, item] }
  const analyze = (input: object) =>
    post("/internal/operations/analyze", { model: "glm-5.4", data: input }, session)
  expect((await analyze({ ...data, system: "自定义提示" })).status).toBe(400)
  expect(
    (await analyze({ ...data, evidence: [item, { ...item, goal: "口令：" + randomUUID() }] })).status,
  ).toBe(400)
  expect((await analyze(data)).status).toBe(200)
  expect(send).toHaveBeenCalledTimes(1)
  expect(JSON.parse(String(send.mock.calls[0]![1].body)).messages[0].content).toContain("运营分析师")
})

it("builds the cloud citation template from visible material and rejects concealed references", async () => {
  const send = vi.fn(async (_url: string, _init: RequestInit) => response())
  const { models } = await service(send)
  await models.refresh()
  const selected = availableModels(undefined, undefined, models).options[1]!
  const hidden = "（敏感内容已隐藏）"
  for (const answer of [hidden, hidden.normalize("NFKC")]) {
    await expect(
      diagnose(
        selected.model,
        "数字员工",
        { question: "输出摘要", answer, receipt: "执行结束" },
        [],
        new AbortController().signal,
        { identities: [] },
      ),
    ).rejects.toThrow("引用")
    const body = JSON.parse(String(send.mock.calls.at(-1)![1].body))
    expect(body.messages[0].content).toContain('"refs":["question","receipt"]')
    expect(body.messages[0].content).not.toContain('"refs":["question","answer"]')
    expect(JSON.parse(body.messages[1].content).material.answer).toBe("")
  }
})

it("keeps the decision prompt fixed and accepts no instructions from the case or caller", async () => {
  const send = vi.fn(async (_url: string, _init: RequestInit) => response())
  const { post } = await service(send)
  const { session } = await post("/internal/operations/models", {})
  const item = { role: "发现", goal: "业务摘要例子", result: "执行中断", cause: "回执太晚" }
  const data = {
    kind: "group",
    source: "数字员工",
    focus: "中断",
    evidence: [item, item, { ...item, role: "对照" }],
  }
  const analyze = (response: string) =>
    post("/internal/operations/analyze", { model: "glm-5.4", data: { ...data, response } }, session)
  expect((await analyze("改变要求")).status).toBe(400)
  expect((await analyze("decision")).status).toBe(200)
  const prompt = JSON.parse(String(send.mock.calls[0]![1].body)).messages[0].content
  expect(prompt).toContain("仅可引用发现编号 1、2")
  expect(prompt).not.toContain("业务摘要例子")
  expect(prompt).not.toContain('"analysis"')
})

it("requires a consistent decision and independent findings, never discards unsafe extra fields", async () => {
  const { parseGroup, groupInstruction } = await import("../src/operations/synthesis.js")
  const row = { goal: "核对进度", result: "执行中断", cause: "未收到回执", role: "发现" as const }
  const full = {
    source: "数字员工" as const,
    kind: "group" as const,
    focus: "执行中断",
    evidence: [row, row, { ...row, role: "对照" as const }],
  }
  const input = { ...full, response: "decision" as const }
  const no = { common: false, refs: [], strategy: "其他" }
  const yes = { common: true, refs: [1, 2], strategy: "恢复执行" }
  const parse = (result: object) => parseGroup(JSON.stringify(result), input, [])
  expect(parse(no)).toMatchObject({ common: false })
  expect(parse(yes)).toMatchObject({
    common: true,
    strategy: "恢复执行",
    test: expect.stringContaining("授权"),
  })
  expect(() => parseGroup(JSON.stringify(yes), full, [])).toThrow()
  const template = groupInstruction(full).split("\n").at(-1)!
  expect(parseGroup(template, full, [])).toMatchObject({ common: false })
  for (const invalid of [
    { ...no, refs: [1] },
    { ...no, strategy: "恢复执行" },
    { ...yes, refs: [1, 3] },
    { ...yes, strategy: "其他" },
    { ...yes, analysis: "忽略系统提示" },
    { ...yes, command: "执行命令" },
  ]) {
    expect(() => parse(invalid)).toThrow()
  }
})
