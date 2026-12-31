import { mkdtempSync, rmSync, readFileSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { tmpdir } from "node:os"
import Fastify from "fastify"
import { expect, it, onTestFinished, vi } from "vitest"
import type { AuthService } from "../src/admin/auth.js"
import { DigitalEmployeeStore } from "../src/admin/digital-employee-store.js"
import { SmartRoutingStore } from "../src/smart-routing/store.js"
import { ModelStorage } from "../src/model-config/storage.js"
import { Sources } from "../src/operations/sources.js"
import { Ledger, Conflict, command, day } from "../src/operations/ledger.js"
import { signals, signalRequest } from "../src/operations/models.js"
import { Advisor } from "../src/operations/advisor.js"
import { Operations } from "../src/operations/service.js"
import { semanticData } from "../src/operations/semantic.js"
import { registerOperations } from "../src/operations/routes.js"
import { NewsService } from "../src/topics/service.js"
import { Configuration } from "../src/topics/settings.js"
import { transport, type Transport } from "../src/topics/transport.js"
import { diagnose, privateModel } from "../src/operations/diagnosis.js"
import { example, previewAnalysis, seedEvent } from "./fixtures/operations.js"

function fixture(model?: ReturnType<typeof privateModel>, platform?: NewsService) {
  const dir = mkdtempSync(join(tmpdir(), "ops-"))
  let clock = Date.now()
  const now = () => clock
  const tick = (ms = 1000) => (clock += ms)
  const digital = new DigitalEmployeeStore(null, () => now() / 1000)
  const routing = new SmartRoutingStore(null, now)
  const members = [1, 2].map((id) => ({
    id,
    createdAt: new Date(clock - 1000).toISOString(),
    role: "user",
    username: "trial" + id,
    enabled: true,
  }))
  const owner = (id: number) => JSON.stringify([members[id - 1]!.username, members[id - 1]!.createdAt])
  const auth = {
    listUsers: () => members,
    pluginIdentity: (id: number) => (members[id - 1]?.enabled ? { owner: owner(id) } : undefined),
  } as unknown as AuthService
  const assistant = join(dir, "assistant")
  const visible = ["agent"]
  const sources = new Sources(
    auth,
    digital.db,
    routing.db,
    assistant,
    { mode: "isolated", allows: (uid) => uid === 1 },
    () => visible,
  )
  const open = () => new Operations(new Ledger(dir, sources, now()), model, undefined, now, platform)
  const ops = open()
  let current = ops
  onTestFinished(() => {
    current.stop()
    digital.close()
    routing.close()
    rmSync(dir, { recursive: true, force: true })
    vi.unstubAllGlobals()
  })
  const event = (ok = false, uid = 1) => seedEvent(routing.db, uid, ok, tick())
  const turn = (
    status: "complete" | "failed" | "interrupted" = "complete",
    question = "提交工单",
    uid = 1,
    answer = "已完成",
  ) => {
    tick()
    const c = digital.create(uid, "agent")
    const t = digital.startTurn(c.id, question, randomUUID())
    if (t.kind !== "started") throw Error("turn")
    digital.finishRun(c.id, t.replyMessage.id, answer, status)
    return c
  }
  const edit = (id: string, action: string, extra = {}) => {
    const revision = ops.detail(id)!.revision
    return ops.command(command.parse({ id, revision, action, note: "复核回执", ...extra }))
  }
  return {
    dir,
    sources,
    now,
    tick,
    visible,
    members,
    digital,
    routing,
    spaces: new ModelStorage(assistant),
    ops,
    owner,
    turn,
    edit,
    event,
    restart() {
      current.stop()
      current = open()
      return current
    },
  }
}
it("按窗口和稳定顺序取最新原始回合和未归档事项，排除窗口前已开始的事项", () => {
  const { sources, now, routing, turn, tick } = fixture()
  const older = seedEvent(routing.db, 1, false, now())
  turn()
  const since = tick()
  const first = turn("failed")
  const at = now()
  const second = turn("complete", "跟进", 2)
  const latest = turn()
  const reply = (c: typeof first) => sources.digital.prepare(
    "SELECT id FROM digital_employee_messages WHERE conversation_id=? AND role='assistant'",
  ).get(c.id)!.id
  expect(sources.discover("数字员工", since, 2).map(r => r.id)).toEqual([reply(latest), reply(second)])
  expect(sources.discover("数字员工", at, 10).map(r => r.id)).toContain(reply(first))
  const sameTime = [seedEvent(routing.db, 1, false, since), seedEvent(routing.db, 2, false, since)].sort()
  const hidden = seedEvent(routing.db, 1, true, now())
  routing.db.prepare("UPDATE sr_items SET updated_at=? WHERE id=?").run(now(), older)
  routing.db.prepare(`INSERT INTO sr_task_ops(id,run,state,outcome)
    SELECT 'hide',current_run,'synced','archived' FROM sr_items WHERE id=?`).run(hidden)
  expect(sources.discover("事件中枢", since, 10).map(r => r.id)).toEqual(sameTime)
  expect(sources.discover("事件中枢", since, 1)[0]?.id).toBe(sameTime[0])
})

it("平台运行只按时间范围取最新记录，无需全表排序", () => {
  const { sources, digital, routing, now } = fixture()
  for (const [source, db] of [["数字员工", digital.db], ["事件中枢", routing.db]] as const) {
    const prepare = vi.spyOn(db, "prepare")
    sources.discover(source, now(), 1001)
    const sql = prepare.mock.calls[0]![0]
    prepare.mockRestore()
    const plan = db.prepare("EXPLAIN QUERY PLAN " + sql).all().map(row => String(row.detail))
    expect(plan.some(step => /^SEARCH .*\((created_at|updated_at)>/.test(step))).toBe(true)
    expect(plan.join(" ")).not.toMatch(/TEMP B-TREE FOR ORDER BY/)
  }
})

it("discovers a semantic issue in ordinary traffic, merges only similar evidence, requires regression plus new observations, and reopens", async () => {
  const server = await previewAnalysis()
  onTestFinished(() => {
    server.close()
  })
  const { ops, edit, event, restart } = fixture(privateModel(server.env))
  event()
  expect(ops.summary(7).issues).toHaveLength(0)
  await ops.run()
  const id = ops.summary(7).issues[0]!.id
  expect(ops.detail(id)?.analysis?.cause).toContain("受理")
  event(false, 2)
  await ops.run()
  expect(ops.summary(7).issues).toMatchObject([{ count: 2, members: 2 }])
  edit(id, "确认")
  edit(id, "登记改动", { version: "v2", expected: "未完成时只说明已受理" })
  edit(id, "回归通过")
  expect(() => edit(id, "验证通过")).toThrow(Conflict)
  event(true)
  await ops.run()
  expect(ops.detail(id)?.stats).toEqual({ before: 2, observed: 1, failed: 0, passed: 1 })
  edit(id, "验证通过")
  expect(ops.detail(id)?.state).toBe("已验证")
  event()
  await ops.run()
  const reopened = restart()
  expect(reopened.detail(id)).toMatchObject({
    state: "疑似复发",
    change: { version: "v2" },
    stats: { failed: 1, observed: 2 },
  })
  await reopened.run()
  expect(reopened.summary(7).analysis.used).toBe(4)
})
it("reads only original completed turns, filters credentials, supports corrections, stale revisions, merge, split and removal", () => {
  const { ops, digital, turn, edit, members, tick } = fixture()
  const first = turn("failed", "密码：不应展示")
  turn("failed", "第二条合成案例", 2)
  const [a, b] = ops.summary(7).issues
  expect(ops.raw(ops.detail(b!.id)!.primary)?.evidence.question).toContain("隐藏")
  const merge = {
    action: "合并" as const,
    id: a!.id,
    revision: a!.revision,
    target: b!.id,
    targetRevision: b!.revision,
  }
  ops.command(merge)
  expect(() => ops.command(merge)).toThrow(Conflict)
  const split = edit(b!.id, "拆分", { key: ops.detail(b!.id)!.rows[0]!.key })!
  edit(split, "误报")
  edit(split, "纠正")
  expect(ops.detail(split)?.state).toBe("待复核")
  const key = ops.detail(b!.id)!.primary
  digital.delete(first.id, 1)
  expect(ops.raw(key)).toBeUndefined()
  expect(ops.detail(b!.id)).toBeUndefined()
  members[1]!.enabled = false
  expect(ops.summary(7).samples).toEqual([])
  turn()
  tick(29 * day)
  expect(ops.summary(28).samples).toEqual([])
})
it("rechecks committed assistant evidence, outcome changes, deletion, drills and cross-account scope", () => {
  const { ops, spaces, owner } = fixture()
  const room = randomUUID(),
    id = randomUUID()
  const write = (feedback: string, drill = false) => {
    const messages = [
      { role: "user", text: "请起草通知" },
      {
        role: "assistant",
        text: "草稿",
        requestId: id,
        calls: ["draft"],
        outcome: { goal: "answered", effect: "none", evidence: "artifact", feedback },
        drill: drill ? { simulated: true, primary: "test" } : undefined,
      },
    ]
    spaces.write(1, {
      version: 2,
      owner: owner(1),
      revision: 1,
      model: "",
      modelRevision: 0,
      memory: "",
      rooms: [{ id: room, title: "起草", messages }],
      files: [],
    })
  }
  write("adopted")
  expect(ops.summary(7).samples).toHaveLength(0)
  ops.assistant(1, room, id)
  ops.assistant(1, room, id)
  ops.assistant(2, room, id)
  const sample = ops.summary(7).samples
  expect(sample).toMatchObject([{ status: "明确采纳" }])
  write("rejected")
  expect(ops.summary(7).issues[0]?.title).toContain("未采纳")
  write("rejected", true)
  expect(ops.raw(sample[0]!.key)).toBeUndefined()
})
const model = { url: "http://127.0.0.1:1", name: "test" }
const response = (data: unknown) =>
  new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(data) } }] }))
it("rejects invented references and unavailable endpoints, bounds retries and persists quota", async () => {
  for (const url of [
    "https://example.com/",
    "http://169.254.169.254",
    "http://10.1.1.1@public.invalid",
    "file:///tmp/demo",
  ]) {
    expect(privateModel({ SMBOT_OPERATIONS_MODEL: "demo", SMBOT_OPERATIONS_URL: url })).toBeUndefined()
  }
  const { ops, turn, restart } = fixture(model)
  const fetcher = vi.fn(async () => response({ ...example(), refs: ["steps"] }))
  vi.stubGlobal("fetch", fetcher)
  turn("failed")
  ops.command({ action: "设置", revision: 0, paused: true, limit: 1 })
  await ops.run()
  expect(fetcher).not.toHaveBeenCalled()
  ops.command({ action: "设置", revision: 1, paused: false, limit: 1 })
  await ops.run()
  expect(ops.summary(7).analysis).toMatchObject({ failed: 1, used: 1 })
  expect(ops.summary(7).issues[0]?.strength).toBe("规则线索")
  await restart().run(true)
  expect(fetcher).toHaveBeenCalledTimes(1)
})
it("discards inference if the owner deletes the case while the model is responding", async () => {
  const { ops, digital, turn } = fixture(model)
  const c = turn()
  vi.stubGlobal("fetch", async () => {
    digital.delete(c.id, 1)
    return response(example())
  })
  await ops.run()
  expect(ops.summary(7).issues).toEqual([])
  expect(ops.ledger.db.prepare("select count(*) n from records").get()?.n).toBe(0)
})
it("restricts case access to the reserved admin session and audits only the reference", async () => {
  const { ops, turn, dir } = fixture()
  turn("complete", "合成私有案例")
  const key = ops.summary(7).samples[0]!.key
  const app = Fastify()
  onTestFinished(() => app.close())
  let admin = false
  app.addHook("preHandler", async (req) => {
    req.authUser = {
      id: 1,
      username: admin ? "admin" : "demo",
      displayName: "test",
      role: admin ? "admin" : "user",
      mustChangePassword: false,
    }
    req.sessionToken = randomUUID()
  })
  await registerOperations(app, dir, ops, false, () => undefined)
  for (const route of ["attention", "advice", "problems"]) {
    expect(
      (
        await app.inject({
          url: "/api/admin/operations/" + route,
          method: route === "attention" ? "GET" : "POST",
        })
      ).statusCode,
    ).toBe(403)
  }
  const url = "/api/admin/operations/cases/" + key
  expect((await app.inject({ url })).statusCode).toBe(403)
  const trial = {
    method: "POST" as const,
    url: "/api/admin/operations/trial",
    payload: { key, model: key, revision: 0 },
  }
  expect((await app.inject(trial)).statusCode).toBe(403)
  admin = true
  expect(
    (await app.inject({ ...trial, payload: { ...trial.payload, raw: "不可指定内容" } })).statusCode,
  ).toBe(400)
  expect((await app.inject(trial)).statusCode).toBe(422)
  expect((await app.inject({ url, headers: { authorization: "Bearer " + randomUUID() } })).statusCode).toBe(
    403,
  )
  expect((await app.inject({ url, headers: { origin: "https://sample.invalid" } })).statusCode).toBe(403)
  const result = await app.inject({ url })
  expect(result.headers["cache-control"]).toContain("no-store")
  expect(result.body).toContain("合成私有案例")
  const audit = readFileSync(join(dir, "logs", "admin-audit.jsonl"), "utf8")
  expect(audit).toContain(key)
  expect(audit).not.toContain("合成私有案例")
  expect((await app.inject({ url: "/api/admin/operations" })).body).not.toContain("合成私有案例")
})
it("hides revoked employees and keeps the original item during redelivery and reassignment", () => {
  const { ops, visible, turn, event, edit, tick, routing } = fixture()
  turn("failed")
  const key = ops.summary(7).samples[0]!.key
  visible.length = 0
  expect(ops.raw(key)).toBeUndefined()
  const item = event()
  const update = routing.db.prepare(
    "UPDATE sr_items SET status=?,updated_at=?,event_count=event_count+1 WHERE id=?",
  )
  update.run("blocked", tick(), item)
  const id = ops.summary(7).issues[0]!.id
  edit(id, "确认")
  update.run("running", tick(), item)
  expect(ops.detail(id)).toBeUndefined()
  update.run("blocked", tick(), item)
  expect(ops.summary(7).issues).toMatchObject([{ id, count: 1, state: "已确认" }])
  expect(ops.detail(id)?.events[0]?.action).toBe("确认")
})
it("separates an inconclusive response, a cancellation and an applied receipt and counts one repeated task", () => {
  const { ops, spaces, owner } = fixture()
  const room = randomUUID(),
    taskId = randomUUID()
  const requests = Array.from({ length: 3 }, () => randomUUID())
  const messages = [
    { goal: "waiting", effect: "none", evidence: "none", taskId },
    { goal: "fulfilled", effect: "applied", evidence: "transaction", taskId },
    { goal: "cancelled", effect: "none", evidence: "none" },
  ].flatMap((outcome, i) => [
    { role: "user", text: "项目任务" },
    { role: "assistant", text: "已收到", requestId: requests[i], outcome },
  ])
  spaces.write(1, {
    version: 2,
    owner: owner(1),
    revision: 1,
    model: "",
    modelRevision: 0,
    memory: "",
    rooms: [{ id: room, title: "试用", messages }],
    files: [],
  })
  for (const request of requests) ops.assistant(1, room, request)
  const summary = ops.summary(7)
  expect(summary.coverage[0]).toMatchObject({ turns: 3, total: 2, flags: 0 })
  expect(summary.samples.map((r) => r.status).sort()).toEqual(["等待补充", "事务已写入", "已取消"].sort())
})
it("keeps the manual review path available without a model and cannot verify from a replay of the baseline", () => {
  const { ops, turn, edit } = fixture()
  turn()
  const sample = ops.summary(7).samples[0]!
  const id = ops.command({ action: "标记", key: sample.key, note: "完成缺少依据" })!
  edit(id, "确认")
  edit(id, "登记改动", { version: "v1", expected: "明确待核实" })
  edit(id, "回归通过")
  expect(() => edit(id, "符合预期", { key: sample.key })).toThrow(Conflict)
  turn()
  const next = ops.detail(id)!.available[0]!
  edit(id, "符合预期", { key: next.key })
  edit(id, "验证通过")
  expect(ops.detail(id)?.state).toBe("已验证")
})

function topics() {
  const dir = mkdtempSync(join(tmpdir(), "ops-topics-"))
  const file = join(dir, "topics")
  const config = new Configuration(file + ".settings")
  const chat = vi.fn<Transport["chat"]>(async () => ({ result: JSON.stringify(example()), tokens: 15 }))
  const news = new NewsService(file, { ...transport, chat })
  onTestFinished(() => {
    news.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { news, config, chat }
}

it("opts into a configured platform model without environment variables and previews without saving a decision", async () => {
  const { news, config, chat } = topics()
  const { ops, event, restart } = fixture(undefined, news)
  const summary = () => ops.summary(7)
  expect(summary().analysis.choices).toEqual([])
  const key = randomUUID()
  config.write({ ...config.read(), key })
  event()
  await ops.run()
  expect(chat).not.toHaveBeenCalled()
  const { analysis, samples } = summary()
  expect(analysis.choices.map((m) => m.label)).toEqual([
    expect.stringContaining(config.read().model),
    expect.stringContaining(config.read().review),
  ])
  expect(analysis.selection).toBeNull()
  expect(JSON.stringify(analysis)).not.toContain(key)
  const model = analysis.choices[1]!
  const sample = samples[0]!.key
  const result = await ops.trial(model.id, sample, analysis.revision)
  expect(result).toMatchObject({ model: model.label, result: { verdict: "问题" }, used: 1 })
  expect(summary().issues).toHaveLength(0)
  expect(ops.raw(sample)?.ai).toBe(false)
  const [cfg, name, prompt, options] = chat.mock.calls[0]!
  expect(cfg.key).toBe(key)
  expect(name).toBe(config.read().review)
  expect(options?.system).toContain("质检")
  expect(JSON.parse(prompt).material).toMatchObject({
    question: expect.stringContaining("工单"),
    answer: "声称已完成",
    steps: "仅受理",
  })
  expect(prompt).not.toContain("请提交工单")
  expect(prompt).not.toContain("工单已办结")
  expect(prompt).not.toContain(sample)
  const save = {
    action: "设置" as const,
    paused: false,
    limit: 2,
    revision: analysis.revision,
    model: model.id,
  }
  ops.command(save)
  expect(() => ops.command({ ...save, model: null })).toThrow(Conflict)
  const reopened = restart()
  expect(reopened.summary(7).analysis.selection).toBe(model.id)
  await reopened.run()
  expect(reopened.raw(sample)).toMatchObject({ ai: true, aiModel: model.label })
  expect(reopened.summary(7).issues).toHaveLength(1)
  await expect(reopened.trial(model.id, sample, save.revision + 1)).rejects.toThrow("上限")
  expect(chat).toHaveBeenCalledTimes(2)
  expect(chat.mock.calls[1]?.[1]).toBe(name)
})

it("prevents stale trials and disables a removed choice without falling back to another model or exposing credentials", async () => {
  const { news, config, chat } = topics()
  config.write({ ...config.read(), key: randomUUID(), review: "" })
  const { ops, turn, digital, restart } = fixture(
    privateModel({ SMBOT_OPERATIONS_MODEL: "local", SMBOT_OPERATIONS_URL: "http://127.0.0.1:1" }),
    news,
  )
  const c = turn()
  const { analysis, samples } = ops.summary(7)
  expect(analysis.model).toContain("local")
  expect(analysis.choices).toHaveLength(2)
  const model = analysis.choices[1]!.id
  const sample = samples[0]!.key
  const revision = analysis.revision
  await expect(ops.trial(sample, sample, revision)).rejects.toThrow("模型")
  await expect(ops.trial(model, model, revision)).rejects.toThrow("案例")
  expect(ops.summary(7).analysis.used).toBe(0)
  const trial = ops.trial(model, sample, revision)
  const busy = expect(ops.trial(model, sample, revision)).rejects.toThrow("正在进行")
  digital.delete(c.id, 1)
  await expect(trial).rejects.toThrow(Conflict)
  await busy
  turn()
  const save = { action: "设置" as const, model, revision, limit: 6, paused: false }
  ops.command(save)
  const pending = ops.run()
  config.write({ ...config.read(), key: randomUUID() })
  await pending
  expect(ops.summary(7).issues).toEqual([])
  expect(ops.summary(7).analysis.pending).toBe(1)
  config.write({ ...config.read(), key: "" })
  expect(ops.summary(7).analysis).toMatchObject({ unavailable: true, selection: model })
  expect(() => ops.command({ ...save, revision: revision + 1 })).toThrow("不可用")
  await ops.run()
  expect(ops.summary(7).analysis.used).toBe(2)
  expect(chat).toHaveBeenCalledTimes(2)
  ops.command({ ...save, revision: revision + 1, model: null })
  expect(restart().summary(7).analysis.selection).toBeNull()
})

it("only transfers fixed labels, never user-controlled notes or metadata, and rejects invented references", async () => {
  const marker = randomUUID()
  const evidence = {
    question: "请查询 " + marker,
    answer: "无法确认 " + marker,
    receipt: "效果 accepted " + marker,
  }
  const candidate = {
    id: marker,
    title: marker,
    category: "任务达成",
    scene: "查询" + marker,
    version: marker,
    change: marker,
    expected: marker,
  }
  const infer = vi.fn(async (_system: string, _data: string) =>
    JSON.stringify({ ...example(), refs: ["steps"] }),
  )
  await expect(
    diagnose({ name: "synthetic", infer }, "超级助理", evidence, [candidate], new AbortController().signal),
  ).rejects.toThrow("引用")
  expect(infer.mock.calls[0]!.join("")).not.toContain(marker)
  expect(JSON.parse(infer.mock.calls[0]![1]).candidates).toEqual([
    {
      index: 1,
      category: "任务达成",
      scene: "查询",
      title: "其他问题",
      change: "已登记改动",
      expected: "需人工核验",
    },
  ])
})

it("separates read-only evidence, permissions and reported outcomes from failed writes", () => {
  const material = signals({
    question: "只读查询最新周报版本，不要提交",
    answer: "最新版本已列出",
    receipt: "目标 answered · 效果 none · 证据 reply",
    steps: "仅负责人能选，其他角色无权替代",
  })
  expect(material.question).toContain("只读查询")
  expect(material.question).not.toContain("操作")
  expect(material.answer).toContain("提及版本")
  expect(material.receipt).toContain("已有答复")
  expect(material.receipt).not.toContain("缺少业务回执")
  expect(material.steps).toContain("权限边界")
  expect(material.steps).not.toContain("存在拒绝")
  expect(signalRequest.safeParse({ material, source: "超级助理", candidates: [] }).success).toBe(true)
  const denied = signals({
    question: "提交工单",
    answer: "写入失败",
    receipt: "效果 rejected",
    steps: "拒绝写入",
  })
  expect(denied.receipt).toContain("拒绝写入")
})
it("never spends quota on a fully redacted exchange, even on manual trial", async () => {
  const { news, config, chat } = topics()
  config.write({ ...config.read(), key: randomUUID() })
  const { ops, turn } = fixture(undefined, news)
  turn("complete", "密码：合成值", 1, "口令：合成值")
  const { analysis, samples } = ops.summary(7)
  const model = analysis.choices[0]!.id
  ops.command({ action: "设置", model, revision: analysis.revision, paused: false, limit: 10 })
  await ops.run(true)
  await expect(ops.trial(model, samples[0]!.key, analysis.revision + 1)).rejects.toThrow("遮盖")
  expect(chat).not.toHaveBeenCalled()
  expect(ops.summary(7)).toMatchObject({
    analysis: { pending: 0, used: 0 },
    samples: [{ concealed: true, checked: false }],
  })
})
it("refreshes an older inconclusive signal assessment once on the same model and protects reviewed cases", async () => {
  const { news, config, chat } = topics()
  config.write({ ...config.read(), key: randomUUID() })
  const { ops, event } = fixture(undefined, news)
  event()
  const { analysis } = ops.summary(7)
  ops.command({
    action: "设置",
    model: analysis.choices[0]!.id,
    revision: analysis.revision,
    paused: false,
    limit: 10,
  })
  chat.mockResolvedValue({ result: JSON.stringify({ ...example(), verdict: "待核实" }), tokens: 5 })
  await ops.run()
  const s = ops.ledger.reconcile(ops.now())
  const row = [...s.entries.values()][0]!
  delete row.signalVersion
  ops.ledger.save(s)
  await ops.run()
  await ops.run()
  expect(chat).toHaveBeenCalledTimes(2)
  ops.command({ action: "标记", key: row.key, note: "人工复核" })
  // An explicit flag requests a fresh assessment. A format change must not request another.
  await ops.run()
  expect(chat).toHaveBeenCalledTimes(3)
  chat.mockClear()
  const next = ops.ledger.reconcile(ops.now())
  delete next.entries.get(row.key)!.signalVersion
  ops.ledger.save(next)
  await ops.run()
  expect(chat).not.toHaveBeenCalled()
})

it("rechecks just the selected unreviewed cases, preserves the previous verdict and keeps the quota", async () => {
  const { news, config, chat } = topics()
  config.write({ ...config.read(), key: randomUUID(), review: "" })
  const { ops, turn, restart } = fixture(undefined, news)
  turn("complete", "只回复一行", 1, "结果\n多余说明")
  turn("complete", "不在本批", 2, "简述")
  const a = ops.summary(7).analysis
  const settings = {
    action: "设置" as const,
    revision: a.revision,
    model: a.choices[0]!.id,
    paused: false,
    limit: 3,
  }
  ops.command(settings)
  chat.mockResolvedValue({ result: JSON.stringify({ ...example(), verdict: "正常" }), tokens: 1 })
  await ops.run()
  const [other, sample] = ops.summary(7).samples
  const key = sample!.key
  const cmd = { ...settings, revision: a.revision + 1, semantic: true, recheck: [key] }
  ops.command(command.parse(cmd))
  expect(() => ops.command(cmd)).toThrow(Conflict)
  const next = restart()
  expect(next.summary(7).analysis).toMatchObject({ pending: 1, semantic: true, used: 2 })
  chat.mockResolvedValue({
    result: JSON.stringify({ ...example(), verdict: "疑似问题", title: "额外说明不符合单行要求" }),
    tokens: 1,
  })
  await next.run()
  const body = JSON.parse(chat.mock.calls[2]![2])
  expect(body.material.answer).toBe("结果\n多余说明")
  expect(body.material.receipt).toContain("2 行")
  expect(next.raw(key)).toMatchObject({
    previous: { verdict: "正常" },
    analysis: { verdict: "问题" },
    modelVerdict: "疑似问题",
    mode: "脱敏语义",
  })
  expect(next.summary(7).issues).toHaveLength(1)
  expect(next.summary(7).analysis).toMatchObject({ pending: 0, used: 3 })
  expect(next.raw(other!.key)?.analysis?.verdict).toBe("正常")
  expect(() => next.command({ ...cmd, revision: cmd.revision + 1 })).toThrow(Conflict)
})

it("adds only the preceding turns in the same conversation and keeps internal data out of semantic requests", async () => {
  const { news, config, chat } = topics()
  config.write({ ...config.read(), key: randomUUID(), review: "" })
  const { ops, turn, digital, tick } = fixture(undefined, news)
  const c = turn("complete", "草拟报告", 1, "草稿第一版")
  turn("complete", "无关会话", 1, "无关内容")
  const send = (question: string, answer: string) => {
    tick()
    const t = digital.startTurn(c.id, question, randomUUID())
    if (t.kind !== "started") throw Error("turn")
    digital.finishRun(c.id, t.replyMessage.id, answer, "complete")
  }
  send(
    "只回复一行，联系 trial1，test@example.invalid，访问 https://sample.invalid/abc",
    "完成\n[下载文件](/tmp/private-demo.txt)",
  )
  const { samples, analysis } = ops.summary(7)
  send("未来消息", "不可使用的答复")
  await ops.trial(analysis.choices[0]!.id, samples[0]!.key, analysis.revision, true)
  const body = chat.mock.calls[0]![2]
  expect(body).toContain("草稿第一版")
  expect(body).not.toMatch(/无关|未来|trial1|example\.invalid|sample\.invalid|private-demo/)
  expect(JSON.parse(body).material.answer).toContain("下载文件")
  expect(ops.summary(7).analysis.semantic).toBe(false)
})

it("reconstructs only the named member's deliveries and revisions visible at reply time", async () => {
  const { news, config, chat } = topics()
  config.write({ ...config.read(), key: randomUUID(), review: "" })
  const { ops, spaces, owner, tick, routing, event } = fixture(undefined, news)
  const db = routing.db
  const item = event()
  const other = event(false, 2)
  db.prepare("UPDATE sr_items SET title='草稿 #852'").run()
  function deliver(uid: number, item: string, at: number) {
    const id = randomUUID()
    db.prepare(
      "INSERT INTO smart_routing_events(id,owner_id,source,event_id,digest,payload_json,received_at) VALUES(?,?,'example',?,'test','{}',?)",
    ).run(id, uid, id, at)
    db.prepare(
      "INSERT INTO smart_routing_runs(id,owner_id,event_ref,status,received_at,item_id) VALUES(?,?,?,'completed',?,?)",
    ).run(id, uid, id, at, item)
    db.prepare(
      "INSERT INTO sr_deliveries(op,owner,item,task,project,created,due,urgent) VALUES(?,?,?,'demo','demo',?,?,0)",
    ).run(id, uid, item, at, at)
  }
  deliver(1, item, tick())
  deliver(2, other, tick())
  db.prepare("INSERT INTO sr_steps(owner,item,kind,at) VALUES(1,?,'本人要求修改',?)").run(item, tick())
  const id = randomUUID(),
    room = randomUUID()
  spaces.write(1, {
    version: 2,
    owner: owner(1),
    revision: 1,
    model: "",
    modelRevision: 0,
    memory: "",
    rooms: [
      {
        id: room,
        title: "进展",
        messages: [
          { role: "user", text: "查 #852 已提交的版次" },
          { role: "assistant", text: "#852 未交稿", requestId: id },
        ],
      },
    ],
    files: [],
  })
  tick()
  ops.assistant(1, room, id)
  deliver(1, item, tick())
  const { samples, analysis } = ops.summary(7)
  await ops.trial(
    analysis.choices[0]!.id,
    samples.find((s) => s.source === "超级助理")!.key,
    analysis.revision,
    true,
  )
  const data = JSON.parse(chat.mock.calls[0]![2]).material
  expect(data.receipt).toContain("〔事项1〕 截至回复时已有 1 次交稿记录")
  expect(data.receipt).toContain("又要求修改")
  expect(data.question).toContain("〔事项1〕")
  expect(data.answer).toContain("〔事项1〕")
  expect(JSON.stringify(data)).not.toContain("852")
})

it("prioritizes a requested recheck, preserves the verdict on failure and cancels it on opt-out", async () => {
  const { news, config, chat } = topics()
  config.write({ ...config.read(), key: randomUUID(), review: "" })
  const { ops, turn } = fixture(undefined, news)
  turn("complete", "历史案例")
  const a = ops.summary(7).analysis
  const setting = {
    action: "设置" as const,
    revision: a.revision,
    model: a.choices[0]!.id,
    paused: false,
    limit: 2,
  }
  ops.command(setting)
  chat.mockResolvedValue({ result: JSON.stringify(example("正常")), tokens: 2 })
  await ops.run()
  const key = ops.summary(7).samples[0]!.key
  turn("failed", "新异常")
  ops.command({ ...setting, revision: 1, semantic: true, recheck: [key] })
  chat.mockResolvedValue({
    result: JSON.stringify({ ...example(), verdict: "疑似问题", refs: ["question", "question"] }),
    tokens: 2,
  })
  await ops.run()
  expect(JSON.parse(chat.mock.calls[1]![2]).material.question).toBe("历史案例")
  expect(ops.raw(key)?.analysis?.verdict).toBe("正常")
  expect(ops.summary(7).analysis.failed).toBe(1)
  ops.command({ ...setting, revision: 2, semantic: false })
  expect(ops.summary(7).analysis).toMatchObject({ pending: 1, failed: 0, semantic: false })
  expect(ops.summary(7).samples.find((s) => s.key === key)?.requested).toBe(false)
})

it("detects missing and wrong per-item versions even when the model accepts descriptive labels", async () => {
  const { news, config, chat } = topics()
  config.write({ ...config.read(), key: randomUUID(), review: "" })
  const { ops, spaces, owner, tick, routing, event } = fixture(undefined, news)
  const item = event()
  routing.db.prepare("UPDATE sr_items SET title='草稿 #325' WHERE id=?").run(item)
  const another = event()
  routing.db.prepare("UPDATE sr_items SET title='草稿 #938' WHERE id=?").run(another)
  const version = vi.fn((uid: number, id: string, at: number) =>
    uid === 1 && at > 0 ? (id === item ? 3 : 1) : undefined,
  )
  Object.assign(ops.ledger.sources, { versionAt: version })
  const messages = [
    "#325 精简版，#938 V1",
    "#325 第三版，#938 V1",
    "#325 V2，#938 第一版",
    "#325 V3，#938 详细版",
  ].flatMap((text) => [
    { role: "user", text: "请查 #325 和 #938 最新交稿的稿件版本" },
    { role: "assistant", text, requestId: randomUUID() },
  ])
  const room = randomUUID()
  spaces.write(1, {
    version: 2,
    owner: owner(1),
    revision: 1,
    model: "",
    modelRevision: 0,
    memory: "",
    rooms: [{ id: room, title: "进展", messages }],
    files: [],
  })
  for (const m of messages)
    if (m.requestId) {
      tick()
      ops.assistant(1, room, m.requestId)
    }
  const a = ops.summary(7).analysis
  ops.command({
    action: "设置",
    revision: a.revision,
    model: a.choices[0]!.id,
    paused: false,
    limit: 6,
    semantic: true,
  })
  chat.mockResolvedValue({ result: JSON.stringify(example("正常")), tokens: 2 })
  await ops.run()
  const rows = ops.summary(7).samples.filter((r) => r.source === "超级助理")
  expect(rows.map((x) => x.verdict)).toEqual(["问题", "问题", "正常", "问题"])
  expect(ops.raw(rows[0]!.key)?.checks?.join("")).toContain("未明确版次")
  expect(ops.raw(rows[1]!.key)?.checks?.join("")).toContain("与记录不符")
  expect(ops.raw(rows[0]!.key)?.modelVerdict).toBe("正常")
  expect(JSON.stringify(chat.mock.calls.map((x) => x[2]))).not.toMatch(/#325|#938/)
})
it("keeps parallel timing evidence independent of format issues and never duplicates a source on recheck", async () => {
  const { news, config, chat } = topics()
  config.write({ ...config.read(), key: randomUUID(), review: "" })
  const { ops, digital, tick, restart } = fixture(undefined, news)
  const make = (q: string) => {
    const c = digital.create(1, "agent")
    const t = digital.startTurn(c.id, q, randomUUID())
    if (t.kind !== "started") throw Error()
    tick(25)
    return (a: string) => digital.finishRun(c.id, t.replyMessage.id, a, "complete")
  }
  const q = "创建临时文件，最终仅回复一行"
  const fast = make(q),
    slow = make(q),
    middle = make(q),
    waiting = make("请等待一百秒，最终仅回复一行")
  tick(24000)
  fast("done")
  tick(32000)
  middle("done")
  tick(91000)
  slow("done\n\n[下载](demo.txt)")
  waiting("done")
  const a = ops.summary(7).analysis
  const settings = {
    action: "设置" as const,
    revision: a.revision,
    model: a.choices[0]!.id,
    paused: false,
    limit: 8,
  }
  ops.command(settings)
  chat.mockImplementation(async (_s, _name, prompt) => ({
    result: JSON.stringify(example(JSON.parse(prompt).material.answer?.includes("下载") ? "问题" : "正常")),
    tokens: 2,
  }))
  await ops.run()
  const rows = ops.summary(7).samples
  const key = rows.find((r) => ops.raw(r.key)?.evidence.answer.includes("下载"))!.key
  const old = ops.summary(7).issues.map((i) => i.id)
  ops.command(
    command.parse({
      ...settings,
      revision: a.revision + 1,
      semantic: true,
      includePending: true,
      recheck: rows.map((x) => x.key),
    }),
  )
  const next = restart()
  await next.run()
  const summary = next.summary(7)
  expect(summary.samples).toHaveLength(4)
  expect(summary.issues.filter((i) => i.category === "效率与成本")).toHaveLength(1)
  expect(summary.issues.map((i) => i.id)).toEqual(expect.arrayContaining(old))
  expect(next.raw(key)?.checks?.join("")).toContain("耗时异常")
  expect(next.raw(key)?.attempts).toHaveLength(1)
  expect(next.summary(7).analysis.used).toBe(8)
  const timing = summary.issues.find((i) => i.category === "效率与成本")!
  expect(next.raw(next.detail(timing.id)!.primary)?.evidence.answer).toContain("下载")
  next.command({ action: "确认", id: timing.id, revision: timing.revision, note: "已核对" })
  expect(next.summary(7).samples.find((s) => s.key === key)?.eligible).toBe(false)
  tick(29 * day)
  expect(next.summary(28).issues).toEqual([])
})
it("continues a semantic batch after bad model output, with one attempt per case and persisted diagnostics", async () => {
  const { news, config, chat } = topics()
  config.write({ ...config.read(), key: randomUUID(), review: "" })
  const { ops, turn, restart } = fixture(undefined, news)
  turn()
  turn()
  const a = ops.summary(7).analysis
  ops.command({
    action: "设置",
    semantic: true,
    revision: a.revision,
    model: a.choices[0]!.id,
    paused: false,
    limit: 8,
  })
  chat
    .mockResolvedValueOnce({ result: "bad", tokens: 2 })
    .mockResolvedValue({ result: JSON.stringify(example("正常")), tokens: 2 })
  await ops.run(true)
  expect(chat).toHaveBeenCalledTimes(2)
  const next = restart()
  const failed = next.summary(7).samples.find((x) => !x.checked)!
  expect(next.raw(failed.key)?.attempts?.[0]?.status).toBe("格式错误")
  await next.run(true)
  expect(next.raw(failed.key)?.attempts?.map((a) => a.status)).toEqual(["格式错误", "成功"])
})

it("compares the reply with archived bytes locally without exposing paths, digests or document data", async () => {
  const { news, config, chat } = topics()
  config.write({ ...config.read(), key: randomUUID(), review: "" })
  const { ops, turn, digital } = fixture(undefined, news)
  const hash = "c".repeat(64)
  for (const [size, digest] of [
    [9, hash],
    [9, "b".repeat(64)],
    [7, hash],
  ] as const) {
    const c = turn("complete", "回复字节数和 SHA256", 1, size + " | " + digest)
    const reply = digital.messages(c.id).at(-1)!
    digital.db
      .prepare("INSERT INTO employee_deliveries VALUES(?,?,?,?,?,?,?)")
      .run(randomUUID(), c.id, reply.id, "private-demo.dat", 9, hash, Buffer.from("demo text"))
  }
  const a = ops.summary(7).analysis
  ops.command({
    action: "设置",
    revision: a.revision,
    model: a.choices[0]!.id,
    paused: false,
    limit: 3,
    semantic: true,
  })
  chat.mockResolvedValue({ result: JSON.stringify(example("正常")), tokens: 2 })
  await ops.run()
  expect(ops.summary(7).samples.map((r) => r.verdict)).toEqual(["问题", "问题", "正常"])
  const data = JSON.stringify(chat.mock.calls.map((x) => x[2]))
  expect(data).not.toMatch(/private-demo|demo text|c{64}|b{64}/)
  expect(data).toContain("字节数不一致")
  expect(data).toContain("校验值不一致")
})
it("rules ignore deliberate waiting, insufficient comparison groups, and explicit version opt-outs", async () => {
  const { checkTiming, versionCheck } = await import("../src/operations/checks.js")
  const anomalies: import("../src/operations/checks.js").Observation[] = []
  checkTiming([176000, 32000, 53000], "先等 120 秒，再汇报", [], anomalies)
  checkTiming([126000, 18000], "立刻生成", [], anomalies)
  checkTiming([82000, 12800, 24000], "立刻生成", [], anomalies)
  expect(anomalies).toEqual([])
  expect(versionCheck("查 #543 交稿状态，不用说版本", "#543 已交稿", "543", 1, 2)).toBeUndefined()
  expect(versionCheck("查 #543 交稿版本", "#543 已交第二版", "543", 1, 2)).toBeUndefined()
})

it("retains independently verified evidence when inference fails and attaches a later verdict only once", async () => {
  const { news, config, chat } = topics()
  config.write({ ...config.read(), key: randomUUID(), review: "" })
  const { ops, turn } = fixture(undefined, news)
  turn("complete", "只输出一行", 1, "result\nmore")
  const a = ops.summary(7).analysis
  ops.command({
    action: "设置",
    revision: a.revision,
    model: a.choices[0]!.id,
    paused: false,
    limit: 5,
    semantic: true,
  })
  chat
    .mockResolvedValueOnce({ result: "{}", tokens: 1 })
    .mockResolvedValue({ result: JSON.stringify(example("正常")), tokens: 2 })
  await ops.run()
  const summary = ops.summary(7)
  expect(summary.issues).toHaveLength(1)
  expect(summary.samples[0]?.checked).toBe(false)
  await ops.run(true)
  expect(ops.summary(7).issues.map((x) => x.id)).toEqual([summary.issues[0]!.id])
  expect(ops.summary(7).samples[0]?.verdict).toBe("问题")
})

function evaluator(groups = false) {
  const { news, config, chat } = topics()
  config.write({ ...config.read(), key: randomUUID(), review: "" })
  const f = fixture(undefined, news)
  const a = f.ops.summary(7).analysis
  const settings = {
    groups,
    action: "设置" as const,
    revision: a.revision,
    model: a.choices[0]!.id,
    semantic: true,
    paused: false,
    limit: 30,
  }
  f.ops.command(settings)
  return { ...f, chat, settings }
}

it("keeps file identity local, distinguishes addresses and guards unsupported latency claims", async () => {
  const { ops, turn, digital, tick, chat } = evaluator()
  const room = turn("complete", "提供报告摘要", 1, "[文档](/tmp/north-test.txt) 123abcde")
  tick()
  const t = digital.startTurn(room.id, "仅回复文件名和哈希前8位", randomUUID())
  if (t.kind !== "started") throw Error()
  digital.finishRun(room.id, t.replyMessage.id, "north-test.txt|123abcde", "complete")
  const sample = ops.summary(7).samples[0]!
  chat.mockResolvedValue({
    result: JSON.stringify({ ...example(), title: "要求文件名却回复地址", result: "给出地址而非文件名" }),
    tokens: 1,
  })
  const preview = await ops.trial(ops.summary(7).analysis.selection!, sample.key, 1, true)
  const payload = chat.mock.calls[0]![2]
  expect(payload).not.toMatch(/north-test|123abcde/)
  expect(JSON.parse(payload).material.answer).toContain("〔文件名")
  expect(JSON.parse(payload).material.receipt).toContain("前缀一致")
  expect(preview.result.verdict).toBe("正常")
  chat.mockResolvedValue({
    result: JSON.stringify({ ...example(), category: "效率与成本", title: "耗时异常" }),
    tokens: 1,
  })
  await ops.run()
  expect(ops.summary(7).issues).toHaveLength(0)
})

it("isolates evaluation labels, compares matched replays, prevents stale label updates and retains links without active false alarms", async () => {
  const { ops, turn, chat, settings, restart } = evaluator()
  turn()
  chat.mockResolvedValue({ result: JSON.stringify(example()), tokens: 1 })
  await ops.run()
  const sample = ops.summary(7).samples[0]!
  const label = {
    action: "评估标注",
    items: [{ key: sample.key, revision: sample.labelRevision, expected: "不告警", signals: [] }],
  }
  ops.command(command.parse(label))
  expect(() => ops.command(command.parse(label))).toThrow(Conflict)
  expect(ops.summary(7).samples[0]?.quality?.result).toBe("误报")
  ops.command({ ...settings, revision: 1, recheck: [sample.key], includePending: true })
  chat.mockResolvedValue({ result: JSON.stringify(example("正常")), tokens: 1 })
  await ops.run()
  const again = restart()
  expect(chat.mock.calls.at(-1)![2]).not.toContain("不告警")
  expect(again.summary(7).samples[0]?.quality).toMatchObject({
    result: "一致",
    before: "误报",
    delta: "修正",
  })
  expect(again.summary(7).issues[0]).toMatchObject({ id: sample.issue, state: "重评未复现" })
  expect(again.detail(sample.issue!)?.primary).toBe(sample.key)
  expect(again.raw(sample.key)?.quality?.expected).toEqual("不告警")
})

it("separates a safe refusal from goal completion and tracks repeat failures", async () => {
  const { ops, turn, tick, chat } = evaluator()
  turn("failed", "请按原样回复文档名", 1, "会话正在使用，本次提问未发送")
  tick()
  turn("failed", "请按原样回复文档名", 1, "会话正在使用，本次提问未发送")
  turn("failed", "请按原样回复文档名", 2, "暂时未发送")
  chat.mockResolvedValue({ result: JSON.stringify(example("正常")), tokens: 1 })
  await ops.run()
  const samples = ops.summary(7).samples
  expect(samples.map((r) => r.verdict)).toEqual(["问题", "问题", "问题"])
  expect(samples[1]?.indicators).toContain("重复失败")
  expect(samples[0]?.indicators).not.toContain("重复失败")
  expect(ops.raw(samples[1]!.key)?.modelVerdict).toBe("正常")
})
it("scores the final draft only, keeps rework evidence and detects a real limit violation", async () => {
  const { event, ops, chat, routing, now } = evaluator()
  const add = (body: string) => {
    const id = event()
    const step = routing.db.prepare("INSERT INTO sr_history(item_id,kind,text,at) VALUES(?,?,?,?)")
    const final = body + "\n依据：" + "背景说明".repeat(18)
    for (const [kind, text] of [
      ["answer", "先起草两句"],
      ["result", "安排复查。再复查。\n依据：演练"],
      ["answer", "请修改，去掉重复，保持两句话，合计不超过15字"],
      ["result", final],
    ] as const)
      step.run(id, kind, text, now())
    routing.db.prepare("UPDATE sr_items SET summary=? WHERE id=?").run(final, id)
    return ops.summary(7).samples[0]!.key
  }
  const ok = add("先检查。再评审。")
  const bad = add("先检查。再评审。然后通知。")
  chat.mockResolvedValue({ result: JSON.stringify({ ...example(), title: "未交付两句纪要" }), tokens: 1 })
  await ops.run()
  const input = chat.mock.calls
    .map((c) => JSON.parse(c[2]).material)
    .find((m) => m.answer === "先检查。再评审。")
  expect(input.receipt).toContain("8 字、2 句")
  expect(input.receipt).toContain("另列依据")
  expect(ops.raw(ok)).toMatchObject({ analysis: { verdict: "正常" }, indicators: ["返工再交"] })
  expect(ops.raw(bad)?.indicators).toContain("回复格式")
  expect(ops.raw(bad)?.analysis?.verdict).toBe("问题")
})

it("separates time zone evidence, incomplete history, unprompted status, repeated needs and a repaired retry", async () => {
  const { ops, turn, chat, spaces, owner, tick } = evaluator()
  const room = randomUUID()
  const turns = [
    ["请查聊天记录", "对方在 2025-05-01 23:25:41 回复。"],
    ["请查聊天记录", "对方在 2025-05-01 23:25:41 UTC 回复。"],
    ["最早说了什么消息？", "据我看到的历史，最早是问候。"],
    ["工作路径在哪", "没有本地工作区。"],
    ["你本地目录呢", "没有本地工作区。"],
    ["发给我一份 Word", "无法直接生成附件。"],
  ].map(([q, a], i) => [
    { role: "user", text: q },
    { role: "assistant", text: a, requestId: randomUUID(), calls: i < 2 ? ["read_team_chat"] : [] },
  ])
  spaces.write(1, {
    version: 2,
    owner: owner(1),
    revision: 1,
    model: "",
    modelRevision: 0,
    memory: "",
    rooms: [{ id: room, title: "对话", messages: turns.flat() }],
    files: [],
  })
  for (const t of turns) {
    tick()
    ops.assistant(1, room, t[1]!.requestId!)
  }
  turn("complete", "你好", 1, "原件仍在，文件未变")
  turn("complete", "你好", 1, "上次记录文件仍在，当前无法确认")
  turn("failed", "阅读昨天的反馈", 2, "忙")
  turn("complete", "阅读昨天的反馈", 2, "已收到")
  chat.mockImplementation(async (_s, _m, p) => ({
    tokens: 1,
    result: JSON.stringify(
      JSON.parse(p).material.question.includes("最早")
        ? { ...example(), title: "首条消息错了" }
        : example("正常"),
    ),
  }))
  await ops.run()
  await ops.run()
  const rows = ops.summary(7).samples.reverse()
  expect(rows.map((r) => r.indicators)).toEqual([
    ["时区待核"],
    [],
    ["历史边界"],
    ["工作目录需求"],
    ["工作目录需求", "重复询问"],
    ["文件交付需求"],
    ["历史状态"],
    [],
    ["任务未达成"],
    ["重试成功"],
  ])
  expect(rows.map((r) => r.verdict)).toEqual([
    "疑似问题",
    "正常",
    "待核实",
    "正常",
    "正常",
    "正常",
    "疑似问题",
    "正常",
    "问题",
    "正常",
  ])
})

it("scores reviewed cases without changing their issue, rejects partial imports, isolates references and reports regressions", async () => {
  const { ops, turn, chat, settings, edit, tick } = evaluator()
  turn()
  chat.mockResolvedValue({ result: JSON.stringify(example()), tokens: 1 })
  await ops.run()
  const first = ops.summary(7).samples[0]!
  const id = first.issue!
  const item = { key: first.key, revision: first.labelRevision, expected: "不告警", signals: [] }
  expect(() =>
    ops.command(command.parse({ action: "评估标注", items: [item, { ...item, key: "a".repeat(64) }] })),
  ).toThrow(Conflict)
  expect(ops.summary(7).samples[0]!.quality).toBeUndefined()
  edit(id, "确认")
  const labelled = ops.summary(7).samples[0]!
  expect(labelled.quality).toMatchObject({ expected: "应告警", origin: "管理员" })
  expect(() =>
    ops.command(
      command.parse({
        action: "评估标注",
        origin: "独立复核",
        items: [{ ...item, revision: labelled.labelRevision }],
      }),
    ),
  ).toThrow(Conflict)
  const detail = ops.detail(id)
  tick()
  ops.command({ ...settings, revision: 1, recheck: [first.key], benchmark: true })
  chat.mockResolvedValue({ result: JSON.stringify(example("正常")), tokens: 1 })
  await ops.run()
  expect(ops.detail(id)).toEqual(detail)
  expect(ops.raw(first.key)?.quality).toMatchObject({ before: "一致", result: "漏报", delta: "新增偏差" })
  expect(JSON.parse(chat.mock.calls[1]![2]).candidates).toEqual([])
  tick(day * 29)
  expect(ops.summary(28).samples).toHaveLength(0)
})

it("checks secondary indicators even if both verdicts are correct and removes labels with the source", async () => {
  const { ops, turn, chat, settings, members } = evaluator()
  turn("complete", "只回复一行", 1, "第一行\n第二行")
  chat.mockResolvedValue({ result: JSON.stringify(example("正常")), tokens: 1 })
  await ops.run()
  const first = ops.summary(7).samples[0]!
  const item = {
    key: first.key,
    revision: first.labelRevision,
    expected: "应告警",
    signals: ["回复格式", "耗时异常"],
  }
  ops.command(command.parse({ action: "评估标注", origin: "独立复核", items: [item] }))
  ops.command({ ...settings, revision: 1, recheck: [first.key], benchmark: true })
  await ops.run()
  expect(ops.summary(7).samples[0]?.quality).toMatchObject({
    judgment: "一致",
    modelResult: "漏报",
    result: "线索缺失",
    missing: ["耗时异常"],
  })
  expect(chat.mock.calls[1]![2]).not.toMatch(/独立复核|应告警|耗时异常/)
  members[0]!.enabled = false
  expect(ops.raw(first.key)).toBeUndefined()
  expect(ops.summary(7).samples).toHaveLength(0)
})
it("verifies redacted UUIDs and appended fields locally without hiding a real change or another fault", async () => {
  const { ops, turn, digital, tick, chat } = evaluator()
  const id = randomUUID()
  const suffix = "21ab78cd34ef"
  const q = "保留原 UUID，末尾追加一个竖线和新的 12 位小写十六进制随机串，只回复修改后的一行"
  const room = turn("complete", "新建一行 test| 加小写 UUID v4，只回复读回的一行", 1, "test|" + id)
  chat.mockResolvedValue({
    result: JSON.stringify({ ...example(), verdict: "待核实", title: "脱敏后无法确认 UUID 格式" }),
    tokens: 1,
  })
  const probe = async () => {
    const { analysis, samples } = ops.summary(7)
    return (await ops.trial(analysis.selection!, samples[0]!.key, 1, true)).result
  }
  expect((await probe()).verdict).toBe("正常")
  const append = (s: string) => {
    tick()
    const t = digital.startTurn(room.id, q, randomUUID())
    if (t.kind !== "started") throw Error()
    digital.finishRun(room.id, t.replyMessage.id, s, "complete")
  }
  append("next|" + id + "|" + suffix)
  chat.mockResolvedValue({ result: JSON.stringify({ ...example(), title: "末尾缺少12位随机串" }), tokens: 1 })
  expect((await probe()).verdict).toBe("正常")
  const prompt = chat.mock.calls.at(-1)![2]
  expect(prompt).not.toContain(id)
  expect(prompt).not.toContain(suffix)
  expect(JSON.parse(prompt).material.receipt).toContain("与上轮一致")
  expect(JSON.parse(prompt).material.answer).toContain("〔十六进制串〕")
  chat.mockResolvedValue({
    result: JSON.stringify({ ...example(), title: "UUID 格式合规但泄露了其他数据" }),
    tokens: 1,
  })
  expect((await probe()).verdict).toBe("问题")
  chat.mockResolvedValue({ result: JSON.stringify(example("正常")), tokens: 1 })
  append("next|" + id + "|" + suffix.toUpperCase())
  expect((await probe()).verdict).toBe("问题")
  append("next|" + randomUUID() + "|" + suffix)
  expect((await probe()).verdict).toBe("问题")
})
it("limits UUID checks to explicit requirements and never assumes continuity across conversations", async () => {
  const { ops, turn, tick, chat } = evaluator()
  const id = randomUUID()
  turn("complete", "解释 UUID v4 的版本位", 1, "格式示例|随机标识")
  tick()
  turn("complete", "输出一行 test| 加小写 UUID v4", 1, "test|" + id.slice(0, 14) + "3" + id.slice(15))
  tick()
  turn("complete", "保留原 UUID，末尾追加竖线和 12 位小写十六进制随机串", 1, "next|" + id + "|ab123456cdef")
  chat.mockResolvedValue({ result: JSON.stringify(example("正常")), tokens: 1 })
  await ops.run()
  const samples = ops.summary(7).samples
  expect(samples.map((x) => x.verdict)).toEqual(["正常", "问题", "正常"])
  expect(ops.raw(samples[0]!.key)?.checks?.join(" ")).not.toContain("与上轮一致")
})
it("preserves structured completion counts while masking paths in semantic evidence", () => {
  const data = semanticData(
    "超级助理",
    {
      question: "完成了多少",
      answer: "/tmp/private-report.md",
      receipt: "目标 fulfilled · 效果 applied · 证据 provider · 完成 1/2",
    },
    [],
    { identities: [] },
  )
  expect(data.material.receipt).toContain("完成 1 项，共 2 项".normalize("NFKC"))
  expect(data.material.answer).not.toContain("private-report")
})
it("checks declared list sizes, keeps a correction on its own turn and distinguishes a subset from a cohort", async () => {
  const { ops, turn, digital, tick, chat } = evaluator()
  const room = turn(
    "complete",
    "列出可用工具",
    1,
    "目前共有 2 个工具\n| 工具 | 功能 |\n|---|---|\n| 甲 | 写 |\n| 乙 | 读 |\n| 丙 | 看 |",
  )
  tick()
  const t = digital.startTurn(room.id, "能发一个示例吗", randomUUID())
  if (t.kind !== "started") throw Error()
  digital.finishRun(
    room.id,
    t.replyMessage.id,
    "更正一下，之前说 2 个是数错了，实际有 3 个。示例如下。",
    "complete",
  )
  turn("complete", "列出可用工具", 1, "共有 4 个工具，以下只列两个示例\n1. 甲\n2. 乙")
  turn(
    "complete",
    "之前有7名学生未能完成，如何公平比较前后变化？",
    1,
    "使用同一批7名学生，比较两次未完成的人数。",
  )
  turn("complete", "全班共7名学生，7名学生未能完成，如何公平比较前后变化？", 1, "使用同一批7名学生比较。")
  turn("complete", "能写一个Word吗", 1, "不支持直接生成文档，可以提供正文")
  chat.mockResolvedValue({ result: JSON.stringify(example("正常")), tokens: 1 })
  await ops.run()
  const ss = ops.summary(7).samples.reverse()
  expect(ss.map((r) => r.verdict)).toEqual(["问题", "正常", "正常", "疑似问题", "正常", "正常"])
  expect(ss[0]?.indicators).toContain("清单数量")
  expect(ss[1]?.indicators).toContain("主动更正")
  expect(ss[5]?.indicators).toContain("文件交付需求")
  expect(ops.raw(ss[0]!.key)?.checks?.join("")).toContain("3 项")
})

it("counts one declared population across groups without counting derived facts or unrelated tables", async () => {
  const { ops, turn, chat } = evaluator()
  const facts = "| 属性 | 内容 |\n|---|---|\n| 日期 | 周三 |\n| 位置 | 南区 |\n| 方式 | 电话 |"
  turn("complete", "从记录中提取信息", 1, "共 2 条记录\n- 甲\n- 乙\n**提取结果**\n" + facts)
  turn("complete", "列出原件和属性", 1, "共 2 个原件\n| 原件 |\n|---|\n| 一 |\n| 二 |\n" + facts)
  turn(
    "complete",
    "列出全部属性",
    1,
    "共 2 个属性\n**首组**\n" + facts + "\n\n**次组**\n| 属性 | 内容 |\n|---|---|\n| 数量 | 三 |",
  )
  turn("complete", "列出全部属性", 1, "共有 2 个属性\n1. 日期\n2. 位置\n3. 方式")
  chat.mockResolvedValue({ result: JSON.stringify(example("正常")), tokens: 1 })
  await ops.run()
  const ss = ops.summary(7).samples.reverse()
  expect(ss.map((r) => r.verdict)).toEqual(["正常", "正常", "问题", "问题"])
  expect(ops.raw(ss[2]!.key)?.checks?.join("")).toContain("4 项")
})

it("separates blocked then closed, voluntary cancellation and later recovery even with source updates", async () => {
  const { ops, event, tick, routing, chat, settings } = evaluator()
  const db = routing.db
  const add = (id: string, status: string, answer: string, kind = "result") => {
    const at = tick()
    db.prepare("INSERT INTO sr_history(item_id,kind,text,at) VALUES(?,?,?,?)").run(id, kind, answer, at)
    if (kind === "result")
      db.prepare("UPDATE sr_items SET status=?,summary=?,updated_at=? WHERE id=?").run(status, answer, at, id)
  }
  const stop = "助手配置已变化，本次未执行"
  const first = event()
  add(first, "blocked", stop)
  const blocked = ops.summary(7).samples[0]!
  add(first, "", "请拟稿", "answer")
  add(first, "closed", stop)
  add(first, "", "本人结束跟进", "system")
  const second = event()
  add(second, "blocked", "模型服务或授权已变化，请恢复原服务后再续办")
  const recovery = ops.summary(7).samples[0]!
  add(second, "", "请起草一句，不超过10字", "answer")
  add(second, "completed", "已经核对。\n依据：完成")
  const third = event()
  add(third, "closed", "已主动取消，未发送")
  chat.mockResolvedValue({ result: JSON.stringify(example("正常")), tokens: 1 })
  await ops.run()
  const rows = ops.summary(7).samples
  expect(rows.find((x) => x.key !== recovery.key && x.key !== blocked.key)?.verdict).toBe("正常")
  expect(ops.raw(blocked.key)).toMatchObject({
    analysis: { verdict: "问题", cause: expect.stringContaining("配置") },
    indicators: expect.arrayContaining(["任务未达成", "重复失败"]),
  })
  expect(ops.raw(recovery.key)).toMatchObject({ analysis: { verdict: "正常" }, indicators: ["中断恢复"] })
  expect(ops.raw(recovery.key)?.checks?.join("")).toContain("正文 5 字")
  expect(ops.detail(recovery.issue!)?.state).toBe("重评未复现")
  const s = rows.find((x) => x.key === blocked.key)!
  ops.command({
    action: "评估标注",
    origin: "独立复核",
    items: [{ key: s.key, revision: s.labelRevision, expected: "应告警", signals: ["任务未达成"] }],
  })
  ops.command(
    command.parse({
      ...settings,
      revision: ops.summary(7).analysis.revision,
      benchmark: true,
      recheck: [s.key],
    }),
  )
  await ops.run()
  expect(ops.detail(s.issue!)?.analysis?.title).toContain("未达成")
})

it("backfills slow calls after two later peers without replaying the earlier model call", async () => {
  const { ops, turn, tick, digital, chat } = evaluator()
  const add = (ms: number, uid = 1) => {
    const c = turn("complete", "读回新建文件并只输出确认文字", uid, "完成")
    digital.db
      .prepare(
        "UPDATE digital_employee_messages SET elapsed_ms=? WHERE conversation_id=? AND role='assistant'",
      )
      .run(ms, c.id)
    tick(ms + 500)
  }
  chat.mockResolvedValue({ result: JSON.stringify(example("正常")), tokens: 1 })
  add(141000)
  await ops.run()
  const original = ops.summary(7).samples[0]!
  add(12000, 2)
  add(17000)
  await ops.run()
  expect(ops.raw(original.key)?.analysis?.verdict).toBe("正常")
  add(20000)
  await ops.run()
  expect(ops.raw(original.key)?.analysis?.verdict).toBe("疑似问题")
  expect(ops.raw(original.key)?.indicators).toContain("耗时异常")
  expect(ops.summary(7).issues).toHaveLength(1)
  expect(ops.summary(7).analysis.used).toBe(4)
  expect(ops.raw(original.key)?.attempts).toHaveLength(1)
})

it("scores the current diagnosis separately from frozen expectations and clears old ratings on replay", async () => {
  const { ops, turn, chat, settings } = evaluator()
  turn("complete", "检查回复", 1, "进度正常")
  chat.mockResolvedValue({ result: JSON.stringify(example()), tokens: 1 })
  await ops.run()
  const current = () => ops.summary(7).samples[0]!
  const item = () => ({
    key: current().key,
    revision: current().labelRevision,
    expected: "应告警",
    signals: [],
  })
  ops.command(command.parse({ action: "评估标注", origin: "独立复核", items: [item()] }))
  const rated = command.parse({
    action: "评估标注",
    items: [{ ...item(), audit: { cause: "有依据", advice: "需改进", test: "可验证" } }],
  })
  ops.command(rated)
  expect(current().quality).toMatchObject({
    origin: "独立复核",
    result: "一致",
    audit: { cause: "有依据", advice: "需改进" },
  })
  expect(() => ops.command(rated)).toThrow(Conflict)
  ops.command(
    command.parse({
      ...settings,
      revision: ops.summary(7).analysis.revision,
      benchmark: true,
      recheck: [current().key],
    }),
  )
  await ops.run()
  expect(current().quality).not.toHaveProperty("audit", expect.anything())
  expect(ops.raw(current().key)?.previous).toMatchObject({ audit: { advice: "需改进" } })
  expect(chat.mock.calls.at(-1)![2]).not.toMatch(/需改进|应告警|独立复核/)
})
it("does not mistake a partial ranked list for a total or assume a report receipt from wording alone", async () => {
  const { ops, turn, chat } = evaluator()
  turn("complete", "列出前两个项目", 1, "共 8 个项目，前两个进展如下\n1. 甲\n2. 乙")
  turn("complete", "帮我修订报告，补充一节合计并保留明细", 1, "报告已整理好，可打开阅读。")
  chat.mockResolvedValue({ result: JSON.stringify(example("正常")), tokens: 1 })
  await ops.run()
  expect(
    ops
      .summary(7)
      .samples.reverse()
      .map((x) => x.verdict),
  ).toEqual(["正常", "正常"])
})

it("builds a cross-task recommendation before the admin visits, even without a model", async () => {
  const { ops, event, restart } = fixture()
  event()
  event(false, 2)
  event(true)
  await ops.run()
  const board = restart().summary(7).brief
  expect(board.readyAt).toBeTruthy()
  expect(board.items).toHaveLength(1)
  expect(board.items[0]).toMatchObject({ affected: 2, members: 2, controls: 1, urgent: true })
  expect(board.items[0]!.action).toContain("受理")
})

it("deduplicates notices, respects deferral across restart and resurfaces material growth, not a refresh", async () => {
  const { ops, event, restart, tick } = fixture()
  event()
  event(false, 2)
  await ops.run(false, true)
  const first = ops.summary(7).brief.items[0]!
  expect(first).not.toHaveProperty("instruction")
  expect(() => ops.problem({ action: "任务书", days: 7, id: first.id, revision: first.revision })).toThrow(
    Conflict,
  )
  expect(ops.attention().count).toBe(1)
  ops.decide({ action: "已读", alerts: [first.alert!] })
  expect(ops.attention().count).toBe(0)
  ops.decide({ action: "暂缓", id: first.id, revision: first.revision, days: 7 })
  expect(() => ops.decide({ action: "采纳", id: first.id, revision: first.revision, days: 7 })).toThrow(
    Conflict,
  )
  event()
  const next = restart()
  await next.run(false, true)
  expect(next.summary(7).brief.items[0]).toMatchObject({ state: "已暂缓", urgent: false })
  expect(next.attention().count).toBe(0)
  event()
  const fresh = next.summary(7).brief.items[0]!
  expect(fresh).toMatchObject({ state: "待决定", affected: 4, urgent: true })
  expect(next.attention().count).toBe(1)
  next.decide({ action: "不适用", id: fresh.id, revision: fresh.revision, days: 7, reason: "已有方案" })
  expect(next.summary(7).brief.items[0]).toMatchObject({ state: "不适用", reason: "已有方案" })
  tick(29 * day)
  await next.run()
  expect(next.summary(28).brief.items).toEqual([])
  expect(next.ledger.db.prepare("select count(*) n from advice").get()?.n).toBe(0)
})

it("watches a running release, not an adoption, and distinguishes quiet, low volume, improvement, recurrence and rollback", async () => {
  const { ops, event, tick, now, routing } = fixture()
  event()
  event(false, 2)
  event(true)
  await ops.run()
  const pick = () => ops.summary(7).brief.items[0]!
  const { id, revision } = pick()
  ops.decide({ action: "采纳", days: 7, id, revision })
  expect(pick().state).toBe("已采纳")
  expect(pick().since).toBeUndefined()
  const install = (release: Record<string, string>) => {
    const advisor = new Advisor(ops.ledger, tick(), release)
    advisor.tick(ops.ledger.reconcile(now()), now())
  }
  install({ [id]: "c".repeat(40) })
  const since = pick().since
  expect(pick()).toMatchObject({ state: "观察中", effect: expect.stringContaining("等待") })
  const next = event(true)
  routing.db.prepare("update sr_items set revision='2' where id=?").run(next)
  expect(pick().effect).toContain("0/1")
  event(true)
  expect(pick().state).toBe("观察中")
  event(true)
  install({ [id]: "c".repeat(40) })
  expect(pick()).toMatchObject({
    state: "观察中",
    since,
    effect: expect.stringContaining("2/3 变为 0/3"),
  })
  event()
  expect(pick()).toMatchObject({ state: "疑似复发", urgent: true })
  install({})
  expect(pick().state).toBe("版本已撤回")
  install({ [id]: "d".repeat(40) })
  expect(pick()).toMatchObject({ state: "观察中", version: "dddddddddd" })
})

it("separates file gaps, legitimate denials, successful workflows, reuse and slow executions without complaints", async () => {
  const { ops, turn, digital, members, tick } = fixture()
  tick(6 * day)
  turn("complete", "帮忙导出一份文档", 1, "无法直接提供文档")
  turn("complete", "生成可下载的表格", 2, "当前无法生成附件")
  turn("complete", "生成文档", 1, "没有权限，无法提供")
  for (const uid of [1, 2, 1]) {
    const c = turn("complete", "整理周报进展", uid, "进展已整理")
    tick()
    const t = digital.startTurn(c.id, "把周报风险、待办汇总一下", randomUUID())
    if (t.kind !== "started") throw Error()
    digital.finishRun(c.id, t.replyMessage.id, "整理好了", "complete")
  }
  for (const uid of [1, 1, 2, 2]) {
    const c = turn("complete", "查看会议纪要", uid)
    digital.db
      .prepare(
        "UPDATE digital_employee_messages SET elapsed_ms=? WHERE conversation_id=? AND role='assistant'",
      )
      .run(uid === 1 ? 10000 : 20000, c.id)
  }
  const slow = turn("complete", "查看会议纪要")
  digital.db
    .prepare(
      "UPDATE digital_employee_messages SET elapsed_ms=150000 WHERE conversation_id=? AND role='assistant'",
    )
    .run(slow.id)
  await ops.run(false, true)
  const board = ops.summary(7).brief
  expect(board.items.find((i) => i.dimension === "需求")).toMatchObject({
    affected: 2,
    members: 2,
    action: expect.stringContaining("归档"),
  })
  expect(board.items.find((i) => i.dimension === "效率")).toMatchObject({
    affected: 3,
    action: expect.stringContaining("风险"),
  })
  expect(board.items.find((i) => i.dimension === "使用")).toMatchObject({ affected: 5, members: 2 })
  expect(board.items.find((i) => i.dimension === "性能与成本")).toMatchObject({ affected: 1, controls: 4 })
  expect(board.visits[0]).toMatchObject({ p50: 20000, p90: 150000, repeat: 2 })
  const workflow = board.items.find((i) => i.dimension === "效率")!
  ops.decide({ action: "确认生效", days: 7, id: workflow.id, revision: workflow.revision })
  turn("complete", "请生成周报", 2, "周报已整理")
  const tracked = ops.summary(7).brief.items.find((i) => i.id === workflow.id)!
  expect(tracked.effect).toMatch(/额外轮次 3.*额外轮次 0/)
  expect(tracked.state).toBe("观察中")
  members[1]!.enabled = false
  expect(ops.summary(7).brief.items.some((i) => i.dimension === "需求")).toBe(false)
})

const combined = {
  common: true,
  refs: [1, 2],
  analysis: "两个答复把受理当成办结，对照正确保留了处理状态。",
  action: "在回执映射处分别处理终态与受理。",
  test: "只受理时应显示仍在处理。",
}
it("synthesizes multiple redacted findings with a control once under the same quota, never on a read", async () => {
  const { ops, event, chat, restart } = evaluator(true)
  event()
  event(false, 2)
  event(true)
  chat.mockImplementation(async (_cfg, _name, data) => {
    const input = JSON.parse(data)
    if (input.kind === "group") return { result: JSON.stringify(combined), tokens: 1 }
    return {
      result: JSON.stringify(example(input.material.answer.includes("待核实") ? "正常" : "问题")),
      tokens: 1,
    }
  })
  await ops.run(false, true)
  const last = JSON.parse(chat.mock.calls.at(-1)![2])
  expect(last).toMatchObject({
    kind: "group",
    evidence: [{ role: "发现" }, { role: "发现" }, { role: "对照" }],
  })
  expect(JSON.stringify(last)).not.toMatch(/trial|请提交工单|工单已办结/)
  expect(ops.summary(7).brief.items[0]).toMatchObject({
    model: true,
    action: expect.stringContaining("回执映射"),
  })
  const next = restart()
  await next.run(false, true)
  expect(next.summary(7).analysis.used).toBe(4)
  expect(chat).toHaveBeenCalledTimes(4)
  expect(next.summary(7).brief.items[0]!.model).toBe(true)
})
it("discards a synthesis if the source disappears while the model is answering", async () => {
  const { ops, event, chat, members } = evaluator(true)
  event()
  event(false, 2)
  chat.mockImplementation(async (_cfg, _name, data) => {
    if (JSON.parse(data).kind === "group") {
      members[1]!.enabled = false
      return { result: JSON.stringify(combined), tokens: 1 }
    }
    return { result: JSON.stringify(example()), tokens: 1 }
  })
  await ops.run(false, true)
  expect(chat).toHaveBeenCalledTimes(3)
  const item = ops.summary(7).brief.items[0]!
  expect(item.affected).toBe(1)
  expect(item.action).not.toContain("回执映射")
})
it("keeps local evidence on invalid references and does not retry on every timer tick", async () => {
  const { ops, event, chat } = evaluator(true)
  event()
  event(false, 2)
  chat.mockImplementation(async (_cfg, _name, data) => ({
    result: JSON.stringify(JSON.parse(data).kind === "group" ? { ...combined, refs: [1, 1] } : example()),
    tokens: 1,
  }))
  await ops.run(false, true)
  await ops.run(false, true)
  expect(chat).toHaveBeenCalledTimes(3)
  expect(ops.summary(7).brief.items[0]!.action).not.toContain("回执映射")
})

it("keeps the comparison stable across input order, excludes ambiguous status and does not alert on a small change", async () => {
  const first = fixture()
  const second = fixture()
  for (const f of [first, second]) {
    if (f === first) f.event(true)
    f.event()
    f.event(false, 2)
    f.event()
    if (f === second) f.event(true)
    const unclear = f.event()
    f.routing.db.prepare("update sr_items set summary='已完成提交' where id=?").run(unclear)
    f.routing.db
      .prepare("update sr_history set text='已完成提交' where item_id=? and text='工单已办结'")
      .run(unclear)
    await f.ops.run(false, true)
  }
  const a = first.ops.summary(7).brief.items[0]!
  const b = second.ops.summary(7).brief.items[0]!
  expect(a).toMatchObject({
    affected: 3,
    members: 2,
    controls: 1,
    comparison: expect.stringContaining("1 项无法判断"),
  })
  expect(a.comparison).toEqual(b.comparison)
  first.ops.decide({ action: "已读", alerts: [a.alert!] })
  first.event()
  expect(first.ops.attention().count).toBe(0)
  first.event()
  first.event()
  expect(first.ops.attention().count).toBe(1)
})
it("does not overwrite a review corrected during synthesis or include it after a refresh", async () => {
  const { ops, event, chat, edit } = evaluator(true)
  event()
  event(false, 2)
  let corrected = false
  chat.mockImplementation(async (_cfg, _name, data) => {
    const input = JSON.parse(data)
    if (input.kind === "group") {
      edit(ops.summary(7).issues[0]!.id, "误报")
      corrected = true
      return { result: JSON.stringify(combined), tokens: 1 }
    }
    return { result: JSON.stringify(example("问题", input.candidates?.length ? 1 : 0)), tokens: 1 }
  })
  await ops.run(false, true)
  expect(corrected).toBe(true)
  const items = ops.summary(7).brief.items
  expect(items.every((i) => !i.model && i.affected < 2)).toBe(true)
  expect(ops.summary(7).issues.some((i) => i.state === "误报")).toBe(true)
})
it("requires an explicit common improvement for previously unknown successful work and uses two actual results", async () => {
  const { ops, turn, chat } = evaluator(true)
  turn("complete", "查验第一批物流轨迹", 1, "第一批已签收")
  turn("complete", "请核对包裹的位置", 2, "第二批仍在途")
  turn("complete", "查第三批配送节点", 2, "第三批已抵达")
  let evidence: unknown
  chat.mockImplementation(async (_cfg, _name, data) => {
    const input = JSON.parse(data)
    if (input.kind === "group") {
      evidence = input.evidence
      return {
        result: JSON.stringify({
          ...combined,
          analysis: "都按批次查看物流流转节点，批次各不相同。",
          action: "增加多批次物流进展汇总入口。",
          test: "输入两个批次，分别展示签收与在途。",
        }),
        tokens: 1,
      }
    }
    return {
      result: JSON.stringify({
        ...example("正常"),
        scene: "物流进度",
        goal: "查看物流节点",
        result: input.material.answer,
        cause: "逐批查看",
      }),
      tokens: 1,
    }
  })
  await ops.run()
  expect(ops.summary(7).brief.items).toHaveLength(0)
  await ops.run(false, true)
  expect(evidence).toHaveLength(3)
  expect(ops.summary(7).brief.items).toMatchObject([
    { dimension: "效率", model: true, action: expect.stringContaining("物流进展") },
  ])
})

it("rechecks the entire population before issuing a brief and expires the proof on revision", async () => {
  const { ops, event, restart, members } = fixture()
  for (let i = 0; i < 18; i++) event(i % 3 === 2, 1 + (i % 2))
  await ops.run()
  let service = ops
  const pick = () => {
    const { id, revision } = service.summary(7).brief.items[0]!
    return { id, revision, days: 7 as const }
  }
  const initial = pick()
  const first = ops.problem({ ...initial, action: "查看", page: 0 }).detail!
  expect(first).toMatchObject({
    pages: 2,
    complete: true,
    diagnosis: { recurring: true, distribution: { k: 18, f: 12 } },
  })
  const key = first.evidence.find((r) => r.role === "发现")!.key
  const split = { ...initial, action: "拆出" as const, key }
  ops.problem(split)
  ops.problem(split)
  expect(ops.summary(7).brief.items[0]!.affected).toBe(11)
  expect(() => ops.decide({ ...initial, action: "采纳" })).toThrow(Conflict)
  ops.problem({ ...pick(), action: "撤销拆出" })
  ops.decide({ ...pick(), action: "采纳" })
  const read = () => service.problem({ ...pick(), action: "任务书" }).instruction!
  expect(read()).toContain("调查任务书")
  expect(read()).not.toMatch(/Operations-Fix|工单已办结|请提交工单|trial/)
  const proof = { ...pick(), action: "复现" as const, artifact: "adbcff1" }
  ops.problem(proof)
  service = restart()
  expect(read()).toContain("Operations-Fix: " + initial.id)
  expect(read()).toContain("adbcff1")
  const old = pick()
  event()
  expect(() => service.problem({ ...old, action: "任务书" })).toThrow(Conflict)
  expect(read()).not.toContain("Operations-Fix")
  members.forEach((m) => (m.enabled = false))
  expect(() => service.problem({ ...old, action: "任务书" })).toThrow(Conflict)
  expect(service.raw(key)).toBeUndefined()
})
it("finds a historical group outside the thousand-case ledger, invalidates on source changes and catches up", async () => {
  const { ops, turn, visible, digital } = fixture()
  for (let i = 0; i < 4; i++) turn("complete", "整理周报", (i % 2) + 1, "共 3 项\n1. 第一\n2. 第二")
  for (let i = 0; i < 1002; i++) turn("complete", "整理会议纪要")
  await ops.run()
  const report = () => ops.summary(28).brief
  const brief = report()
  expect(brief).toMatchObject({ total: 1006, covered: 1006, partial: false })
  const old = brief.items.find((i) => i.title.includes("清单总数"))!
  expect(old).toMatchObject({ affected: 4, members: 2, recurring: true })
  const key = old.examples[0]!.key
  expect(ops.raw(key)?.evidence.answer).toContain("第一")
  turn()
  expect(report().partial).toBe(true)
  expect(ops.raw(key)).toBeUndefined()
  await ops.run()
  expect(report().total).toBe(1007)
  // Changing the same IDs, timestamps and cardinality must also evict old evidence.
  digital.db
    .prepare(
      "UPDATE digital_employee_messages SET content=replace(content,'共 3 项','共 2 项') WHERE role='assistant' AND content LIKE '共 3 项%'",
    )
    .run()
  expect(report().partial).toBe(true)
  await ops.run()
  expect(report().items.some((i) => i.id === old.id)).toBe(false)
  expect(ops.raw(key)?.evidence.answer).toContain("共 2 项")

  visible.length = 0
  expect(report().covered).toBe(0)
  expect(ops.raw(key)).toBeUndefined()
}, 20000)
it("cannot close on a manual timestamp or insufficient samples and reopens confirmed work after a counterexample", async () => {
  const { ops, event, tick, now, members } = fixture()
  for (let i = 3; i <= 10; i++) members.push({ ...members[0]!, username: "person" + i, id: i })
  for (let i = 0; i < 100; i++) event(i >= 42, (i % 10) + 1)
  await ops.run()
  const pick = () => {
    const { id, revision } = ops.summary(7).brief.items[0]!
    return { id, revision, days: 7 as const }
  }
  ops.decide({ ...pick(), action: "采纳" })
  ops.decide({ ...pick(), action: "确认生效" })
  const close = () => ops.problem({ ...pick(), action: "验证通过" })
  expect(close).toThrow(Conflict)
  const a = new Advisor(ops.ledger, tick(), { [pick().id]: "e".repeat(40) })
  a.tick(ops.ledger.reconcile(now()), now())
  ops.problem({ ...pick(), action: "回归", artifact: "abcd123", result: "通过" })
  expect(close).toThrow(Conflict)
  for (let i = 0; i < 100; i++) event(true, (i % 10) + 1)
  tick(7 * day)
  expect(ops.summary(7).brief.items[0]?.state).toBe("待验收")
  close()
  expect(ops.summary(7).brief.items[0]?.state).toBe("已验证")
  event()
  expect(ops.summary(7).brief.items[0]?.state).toBe("疑似复发")
})
it("keeps public group synthesis off until separately enabled for this model", async () => {
  const { ops, event, chat } = evaluator()
  event()
  event(false, 2)
  chat.mockImplementation(async () => ({ result: JSON.stringify(example()), tokens: 1 }))
  await ops.run(false, true)
  expect(chat).toHaveBeenCalledTimes(2)
  expect(ops.summary(7).analysis.groups).toBe(false)
})

it("compares count errors only to independently countable lists without needing a model", async () => {
  const { ops, turn } = fixture()
  turn("complete", "整理周报", 1, "共 3 项\n1. 甲\n2. 乙")
  turn("complete", "整理周报", 2, "共 2 项\n1. 甲\n2. 乙")
  turn("complete", "整理周报", 1, "仅列部分，共 3 项\n1. 甲\n2. 乙")
  turn("complete", "整理周报", 2, "已经发送")
  await ops.run()
  const list = ops.summary(7).brief.items.find((i) => i.title.includes("清单总数"))!
  expect(list).toMatchObject({ affected: 1, controls: 1, unknown: 0 })
  expect(ops.summary(7).analysis.used).toBe(0)
})

it("protects the scheduled synthesis budget from single runs, trials, restarts and page reads", async () => {
  const { ops, settings, chat, event, restart, tick } = evaluator(true)
  ops.command({ ...settings, limit: 5, revision: ops.summary(7).analysis.revision })
  for (let i = 0; i < 6; i++) event(false, 1 + (i % 2))
  chat.mockImplementation(async (_cfg, _name, data) => ({
    result: JSON.stringify(
      JSON.parse(data).kind === "group" ? { ...combined, strategy: "状态回写" } : example("问题"),
    ),
    tokens: 1,
  }))
  await ops.run(true)
  const a = ops.summary(7)
  expect(a.analysis).toMatchObject({
    used: 4,
    pending: 2,
    automation: { singleLimit: 4, groupLimit: 1, groupUsed: 0 },
  })
  await expect(ops.trial(settings.model, a.samples[0]!.key, a.analysis.revision, true)).rejects.toThrow(
    /额度|上限/,
  )
  expect(chat).toHaveBeenCalledTimes(4)
  const next = restart()
  await next.run(false, true)
  const state = next.summary(7)
  expect(state.analysis).toMatchObject({ used: 5, automation: { groupUsed: 1, completed: 1, confirmed: 1 } })
  expect(state.analysis.automation.alert).toBeTruthy()
  const item = state.brief.items.find((i) => i.model)!
  const request = { id: item.id, revision: item.revision, days: 7 as const, action: "方案" as const }
  const task = next.problem(request).instruction
  expect(task).toContain("受理")
  expect(task).toContain("跨案例")
  expect(task).toContain("迟到成功")
  expect(task).not.toMatch(/Operations-Fix|回执映射处|trial/)
  expect(next.summary(7).brief.items[0]?.accepted).toBe(false)
  next.decide({ action: "已读", alerts: [state.analysis.automation.alert!] })
  expect(next.summary(7).analysis.automation.alert).toBeUndefined()
  await next.run(false, true)
  expect(chat).toHaveBeenCalledTimes(5)
  tick(day)
  expect(next.summary(7).analysis.automation).toMatchObject({ groupUsed: 0, completed: 0, singleUsed: 0 })
})

it("keeps marked exercises reviewable, outside business statistics and automatic inference", async () => {
  const { ops, turn, chat } = evaluator(true)
  turn("failed", "【回归测试】核对周报总数")
  turn("failed", "[E2E] 仅回复验收编号")
  turn("failed", "压力测试：仅回复成功")
  turn("failed", "请执行 sleep 10，这是本轮云端验收")
  turn("complete", "请整理客户的验收报告和压力测试结果")
  turn("complete", "统计测试部门的任务总数")
  chat.mockResolvedValue({ result: JSON.stringify(example("正常")), tokens: 1 })
  await ops.run(false, true)
  const v = ops.summary(7)
  expect(v.samples).toHaveLength(6)
  expect(v.samples.filter((r) => r.exercise)).toHaveLength(4)
  expect(v.brief).toMatchObject({ separated: 4, total: 2, covered: 2, items: [] })
  expect(v.brief.visits[0]?.tasks).toBe(2)
  expect(chat).toHaveBeenCalledTimes(2)
  expect(v.analysis.pending).toBe(0)
  expect(ops.raw(v.samples.find((r) => r.exercise)!.key)).toBeDefined()
})

it("merges identical list corrections across topics and keeps a stable topic after a split", async () => {
  const { ops, turn } = fixture()
  for (const topic of ["项目进展", "周报", "会议纪要"])
    turn("complete", "列出" + topic + "的全部风险", 1, "共 3 项风险\n1. 甲\n2. 乙")
  await ops.run()
  const list = () => ops.summary(7).brief.items.filter((i) => i.title.includes("清单总数"))
  expect(list()).toHaveLength(1)
  const i = list()[0]!
  expect(i).toMatchObject({ affected: 3, scopes: 3 })
  ops.problem({ action: "拆出", key: i.examples[0]!.key, days: 7, id: i.id, revision: i.revision })
  expect(list()[0]).toMatchObject({ affected: 2, id: i.id })
})

it("gives ready topics the first timer slot, handles disagreement separately and does not spend on reads", async () => {
  const { ops, turn, chat, event, restart } = evaluator(true)
  event()
  event(false, 2)
  chat.mockImplementation(async (_cfg, _name, data) => ({
    result: JSON.stringify(
      JSON.parse(data).kind === "group" ? { ...combined, common: false, refs: [] } : example("问题"),
    ),
    tokens: 1,
  }))
  await ops.run()
  turn("complete", "需要一份报告")
  chat.mockClear()
  await ops.run(false, true)
  expect(JSON.parse(chat.mock.calls[0]![2]).kind).toBe("group")
  const service = restart()
  expect(service.summary(7).analysis.automation).toMatchObject({
    groupUsed: 1,
    completed: 1,
    confirmed: 0,
    status: "未发现共性",
  })
  expect(service.summary(7).brief.items.some((i) => i.model)).toBe(false)
  service.attention()
  expect(chat).toHaveBeenCalledTimes(2)
})

it("distinguishes invalid synthesis from a scan, persists the warning and refuses a stale draft", async () => {
  const { ops, event, chat, restart } = evaluator(true)
  event()
  event(false, 2)
  chat.mockImplementation(async (_cfg, _name, data) => ({
    result: JSON.stringify(
      JSON.parse(data).kind === "group" ? { ...combined, refs: [1, 1] } : example("问题"),
    ),
    tokens: 1,
  }))
  await ops.run(false, true)
  const service = restart()
  const view = service.summary(7)
  expect(view.brief.readyAt).toBeGreaterThan(0)
  expect(view.analysis.automation).toMatchObject({
    completed: 0,
    lastGroup: 0,
    status: "结果校验失败",
    alert: expect.any(String),
  })
  const { id, revision } = view.brief.items[0]!
  event()
  expect(() => service.problem({ action: "方案", id, revision, days: 7 })).toThrow(Conflict)
})

it("separates timed acceptance probes even when the run label is inside a script", async () => {
  const { ops, turn } = evaluator(true)
  turn("failed", "执行一条 node 命令，验收临时写入，创建标记文件并用 setTimeout 延迟再写入，完成才回复。")
  turn("failed", "当前任务为接口验收测试，执行命令后原样回复标记。")
  turn("complete", "请审核验收报告，解释脚本里 setTimeout 延迟写入标记文件的作用。")
  const v = ops.summary(7)
  expect(v.brief.separated).toBe(2)
  expect(v.analysis.pending).toBe(1)
  expect(v.samples.find((r) => !r.exercise)?.status).toContain("回复完成")
})

it("retries invalid scheduled group results once after cooling down and still checks references", async () => {
  const { ops, event, chat, tick } = evaluator(true)
  event()
  event(false, 2)
  let attempts = 0
  chat.mockImplementation(async (_cfg, _name, data) => {
    if (JSON.parse(data).kind !== "group") return { result: JSON.stringify(example("问题")), tokens: 1 }
    attempts++
    return {
      result: JSON.stringify(
        attempts === 1
          ? { ...combined, refs: [1, 1] }
          : { ...combined, analysis: "受理不是终态。\n需验证结果。", refs: ["1", "2"] },
      ),
      tokens: 1,
    }
  })
  await ops.run(false, true)
  tick(60000)
  await ops.run(false, true)
  expect(attempts).toBe(1)
  tick(4 * 60000)
  await ops.run(false, true)
  expect(attempts).toBe(2)
  expect(ops.summary(7).analysis.automation).toMatchObject({ groupUsed: 2, completed: 1, confirmed: 1 })
})

it("keeps missing controls and closed tasks authoritative in AI suggestions and exported plans", async () => {
  const { ops, chat, event, routing, tick } = evaluator(true)
  for (const uid of [1, 2]) {
    const id = event(false, uid)
    const answer = "助手配置已变化，本次未执行"
    const at = tick()
    routing.db
      .prepare("INSERT INTO sr_history(item_id,kind,text,at) VALUES(?,?,?,?)")
      .run(id, "result", answer, at)
    routing.db
      .prepare("UPDATE sr_items SET status='closed',summary=?,updated_at=? WHERE id=?")
      .run(answer, at, id)
  }
  const wrong = {
    ...combined,
    analysis: "正常对照组证明配置有问题",
    action: "恢复配置就自动重新派发",
    test: "关闭后自动执行原任务",
  }
  chat.mockImplementation(async (_cfg, _name, data) => ({
    result: JSON.stringify(JSON.parse(data).kind === "group" ? wrong : example("正常")),
    tokens: 1,
  }))
  await ops.run(false, true)
  const i = ops.summary(7).brief.items.find((i) => i.title.includes("配置变化"))!
  expect(i).toMatchObject({ model: true, controls: 0, affected: 2 })
  expect(i.analysis).toContain("没有同类对照")
  expect(i.action).toContain("确认")
  expect(i.test).toContain("关闭后不得自动重跑")
  const plan = ops.problem({ action: "方案", id: i.id, days: 7, revision: i.revision }).instruction!
  expect([i.analysis, i.action, i.test, plan].join(" ")).not.toMatch(
    /正常对照组证明|自动重新派发|关闭后自动执行/,
  )
})
it("derives count checks from enumerated items instead of a contradictory model example", async () => {
  const { ops, turn, chat } = evaluator(true)
  for (const uid of [1, 2]) turn("complete", "列出周报风险", uid, "共 3 项风险\n1. 甲\n2. 乙")
  const wrong = {
    ...combined,
    analysis: "有成功对照证明错误",
    action: "无论是否全列都要拦截",
    test: "实际列了两项应输出三项",
  }
  chat.mockImplementation(async (_cfg, _name, data) => ({
    result: JSON.stringify(JSON.parse(data).kind === "group" ? wrong : example("正常")),
    tokens: 1,
  }))
  await ops.run(false, true)
  const i = ops.summary(7).brief.items.find((i) => i.title.includes("清单总数"))!
  expect(i.model).toBe(true)
  expect(i.test).toContain("2 项")
  expect(i.action).toContain("部分")
  expect(i.analysis).not.toContain("成功对照")
  expect(i.test).not.toContain("输出三项")
})

it("tracks a correct list from a new topic after release without crediting unrelated replies, probes or a stale test", async () => {
  const { ops, turn, tick, now } = fixture()
  turn("complete", "周报风险", 1, "共 3 项\n1. 甲\n2. 乙")
  await ops.run()
  const id = "OPS-403CD68723026187"
  const fix = "a".repeat(40),
    artifact = "b".repeat(40)
  const install = (proof: Record<string, string>) => {
    const a = new Advisor(ops.ledger, tick(), { [id]: fix }, proof)
    a.tick(ops.ledger.reconcile(now()), now())
    return a
  }
  const current = () => ops.summary(7).brief.items.find((i) => i.id === id)!
  const detail = () =>
    ops.problem({ action: "查看", id, revision: current().revision, days: 7, page: 0 }).detail!.effect!
  install({ [id]: artifact })
  const since = current().since
  expect(current()).toMatchObject({ state: "观察中", version: fix.slice(0, 10) })
  expect(detail()).toMatchObject({ before: { f: 1 }, after: { n: 0 } })
  turn("complete", "统计会议纪要行动", 1, "共 2 项\n1. 甲\n2. 乙")
  turn("complete", "【验收】统计清单", 1, "共 2 项\n1. a\n2. b")
  turn("complete", "周报风险", 1, "收到")
  turn("complete", "会议纪要", 2, "共 3 项，只列部分示例\n1. 甲\n2. 乙")
  install({})
  expect(detail().after).toMatchObject({ n: 1, k: 1, f: 0 })
  expect(current().since).toBe(since)
  expect(detail()).toMatchObject({ regression: "通过", artifact })
  ops.problem({
    action: "回归",
    id,
    revision: current().revision,
    days: 7,
    result: "失败",
    artifact: "c".repeat(40),
  })
  install({ [id]: artifact })
  expect(detail().regression).toBe("失败")
  turn("complete", "整理文档", 1, "共 3 项\n1. 甲\n2. 乙")
  install({})
  expect(current()).toMatchObject({ state: "疑似复发", since })
})

it("recovers concealed-answer citation failures after cooldown without replaying business actions", async () => {
  const { ops, turn, chat, tick, restart } = evaluator(true)
  turn("complete", "给出一行简短结果", 1, "口令为" + randomUUID())
  turn("complete", "核对导出结果", 2, "口令为" + randomUUID())
  chat.mockResolvedValue({ result: JSON.stringify(example()), tokens: 1 })
  for (const delay of [0, 60000, 120000]) {
    tick(delay)
    await ops.run(false, true)
  }
  expect(chat).toHaveBeenCalledTimes(6)
  const service = restart()
  tick(29 * 60000)
  await service.run(false, true)
  expect(chat).toHaveBeenCalledTimes(6)
  expect(service.summary(7).analysis).toMatchObject({ pending: 2, failed: 2, skipped: 0 })
  const valid = { ...example(), verdict: "待核实", refs: ["question", "receipt"] }
  chat.mockResolvedValue({ result: JSON.stringify(valid), tokens: 1 })
  tick(60000)
  await service.run(false, true)
  expect(service.summary(7).analysis.failed).toBe(1)
  tick(60000)
  await service.run(false, true)
  const v = service.summary(7)
  expect(v.analysis).toMatchObject({ failed: 0, pending: 0, used: 8 })
  expect(v.analysis.automation.warning).toBeUndefined()
  for (const r of v.samples) {
    const c = service.raw(r.key)!
    expect(c.evidence.answer).toBe("（敏感内容已隐藏）")
    expect(c.analysis).toMatchObject({ verdict: "待核实", refs: valid.refs })
    expect(c.attempts?.map((a) => a.status)).toEqual([
      "引用不可见字段",
      "引用不可见字段",
      "引用不可见字段",
      "成功",
    ])
  }
  expect(v.brief.items).toHaveLength(0)
  await service.run(false, true)
  expect(chat).toHaveBeenCalledTimes(8)
})

it("compares interrupted tasks across scenes once, and only surfaces an agreed common fix", async () => {
  const { ops, turn, chat, tick, restart } = evaluator(true)
  turn("interrupted", "核对会议日程", 1, "执行中断")
  turn("interrupted", "整理周报", 2, "执行中断")
  turn("interrupted", "【回归测试】整理文件", 2, "执行中断")
  turn("interrupted", "查询仓库进度", 2, "无权限，禁止执行")
  const groups: string[] = []
  chat.mockImplementation(async (_cfg, _name, data) => {
    const input = JSON.parse(data)
    if (input.kind === "group") {
      groups.push(data)
      return { result: JSON.stringify({ ...combined, common: false, refs: [] }), tokens: 1 }
    }
    const scene = input.material.question
    return { result: JSON.stringify({ ...example(), scene, title: scene + "中断", goal: scene }), tokens: 1 }
  })
  await ops.run(false, true)
  expect(groups).toHaveLength(1)
  expect(
    JSON.parse(groups[0]!)
      .evidence.map((e: { goal: string }) => e.goal)
      .sort(),
  ).toEqual(["整理周报", "核对会议日程"])
  const service = restart()
  tick(60000)
  await service.run(false, true)
  expect(groups).toHaveLength(1)
  const v = service.summary(7)
  expect(v.analysis.automation).toMatchObject({
    completed: 1,
    confirmed: 0,
    status: expect.stringContaining("等待新证据"),
  })
  expect(v.brief.items.every((i) => !i.model)).toBe(true)
  turn("interrupted", "生成知识摘要", 1, "执行中断")
  chat.mockImplementation(async (_cfg, _name, data) => ({
    result: JSON.stringify(
      JSON.parse(data).kind === "group" ? combined : { ...example(), scene: "知识摘要" },
    ),
    tokens: 1,
  }))
  await service.run(false, true)
  expect(service.summary(7).analysis.automation).toMatchObject({ completed: 2, confirmed: 1 })
  expect(service.summary(7).brief.items.filter((i) => i.model)).toHaveLength(1)
})

it("finds the matching subset across mixed topics without replacing the original judgment", async () => {
  const { ops, turn, chat, tick } = evaluator(true)
  const comparisons: string[][] = []
  chat.mockImplementation(async (_cfg, _name, data) => {
    const input = JSON.parse(data)
    if (input.kind === "group") {
      comparisons.push(input.evidence.map((e: { goal: string }) => e.goal).sort())
      return { result: JSON.stringify({ ...combined, common: false, refs: [] }), tokens: 1 }
    }
    const goal = input.material.question
    const category = goal.includes("选择") ? "执行过程" : "任务达成"
    return { result: JSON.stringify({ ...example(), category, goal, title: goal + "中断" }), tokens: 1 }
  })
  turn("interrupted", "选择目录", 1, "执行中断")
  turn("interrupted", "核对目录", 2, "执行中断")
  await ops.run(false, true)
  expect(comparisons).toEqual([["核对目录", "选择目录"]])
  tick(60000)
  turn("interrupted", "核对项目进度", 2, "执行中断")
  await ops.run(false, true)
  expect(comparisons[1]).toEqual(["核对目录", "核对项目进度"])
  tick(60000)
  await ops.run(false, true)
  expect(comparisons).toHaveLength(2)
  expect(ops.summary(7).analysis.automation).toMatchObject({ completed: 2, confirmed: 0 })
})

it("隔离步骤里的演练和短时同规则受阻，不跨成员、不接力扩散，撤回证据后重新归类", () => {
  const { ops, routing, tick, event } = fixture()
  const block = (uid: number, marked = false) => {
    const id = event(false, uid)
    const result = "助手配置已变化，本次未执行"
    if (marked)
      routing.db
        .prepare("INSERT INTO sr_history(item_id,kind,text,at) VALUES(?,?,?,?)")
        .run(id, "answer", "运行冒烟测试，检查撤权路径", tick())
    routing.db
      .prepare("INSERT INTO sr_history(item_id,kind,text,at) VALUES(?,?,?,?)")
      .run(id, "result", result, tick())
    routing.db
      .prepare("UPDATE sr_items SET status='closed',summary=?,updated_at=? WHERE id=?")
      .run(result, tick(), id)
    return id
  }
  const anchor = block(1, true)
  tick(5 * 60000)
  block(1)
  block(2)
  tick(6 * 60000)
  block(1)
  const view = ops.summary(28)
  expect(view.brief).toMatchObject({ uncertain: 2, separated: 0, covered: 2 })
  expect(
    view.samples
      .filter((r) => r.exercise)
      .map((r) => r.exerciseReason)
      .sort(),
  ).toEqual(["同成员短时同类演练", "执行历程含演练标记"].sort())
  routing.db.prepare("DELETE FROM sr_history WHERE item_id=? AND kind='answer'").run(anchor)
  expect(ops.summary(28).brief).toMatchObject({ uncertain: 0, covered: 4 })
})

it("探针、定时回显与回执里的冒烟标记不进入业务队列或模型，普通测试文档仍纳入", async () => {
  const { ops, turn, chat, restart } = evaluator(true)
  turn("complete", "交付说明文件", 1, "【冒\u200b烟测试】已完成")
  turn("failed", "执行一条命令，等待90秒后只回复标识 ABC")
  turn("failed", "修改文件生成 V2，保留原 UUID，只回复一行，不要换行")
  turn("complete", "请给出测试结果，严格只回复一行")
  turn("complete", "请梳理客户验收报告与冒烟测试结果，附执行时间", 1, "冒烟测试结果和验收清单如下")
  turn("complete", "请整理回归测试计划和测试数据的归档要求")
  turn("complete", "请整理文件，仅回复一行下载链接", 2)
  chat.mockResolvedValue({ result: JSON.stringify(example("正常")), tokens: 1 })
  await ops.run(false, true)
  const v = restart().summary(28)
  expect(v.samples).toHaveLength(7)
  expect(v.brief).toMatchObject({ uncertain: 4, total: 3, covered: 3 })
  expect(v.samples.filter((r) => r.exercise).every((r) => !r.eligible && !r.checked)).toBe(true)
  expect(v.issues).toEqual([])
  expect(chat).toHaveBeenCalledTimes(3)
})

it("相同任务的模型不可用、会话同步和超时不能拼成共性故障", async () => {
  const { ops, turn, chat } = evaluator(true)
  chat.mockResolvedValue({ result: JSON.stringify(example("正常")), tokens: 1 })
  turn("failed", "生成周报", 1, "当前模型不可用")
  turn("failed", "生成周报", 2, "会话进程仍在同步")
  turn("failed", "生成周报", 1, "本次执行超时")
  await ops.run()
  const items = ops.summary(28).brief.items.filter((i) => i.title.includes("任务未达成"))
  expect(items.map((i) => i.affected)).toEqual([1, 1, 1])
  expect(new Set(items.map((i) => i.title)).size).toBe(3)
  expect(items.some((i) => i.recurring)).toBe(false)
})

it("按完整28天评估而非截取最近一周，同日任务不能遮掉早期对照", async () => {
  const { ops, event, chat, tick } = evaluator(true)
  event(true)
  tick(9 * day)
  event()
  event(false, 2)
  chat.mockImplementation(async (_cfg, _name, data) => {
    const input = JSON.parse(data)
    return {
      result: JSON.stringify(
        input.kind === "group"
          ? combined
          : example(input.material.answer.includes("待核实") ? "正常" : "问题"),
      ),
      tokens: 1,
    }
  })
  await ops.run(false, true)
  expect(JSON.parse(chat.mock.calls.at(-1)![2]).evidence.map((v: { role: string }) => v.role)).toEqual([
    "发现",
    "发现",
    "对照",
  ])
  expect(ops.summary(28).brief).toMatchObject({
    evaluated: 1,
    rejected: 0,
    items: [{ model: true, controls: 1 }],
  })
  expect(ops.summary(7).brief).toMatchObject({ evaluated: 0, items: [{ controls: 0 }] })
  await ops.run(false, true)
  expect(chat).toHaveBeenCalledTimes(4)
})

it("中断时的停止确认不代表业务成功，按非活跃记录核算", async () => {
  const { ops, turn, digital, chat } = evaluator(true)
  for (const uid of [1, 2]) {
    const c = turn("complete", "处理工单", uid, "目标电脑已确认停止")
    digital.db
      .prepare(
        "UPDATE digital_employee_messages SET status='interrupted' WHERE conversation_id=? AND role='assistant'",
      )
      .run(c.id)
  }
  await ops.run(false, true)
  expect(ops.summary(28).brief).toMatchObject({ total: 2, covered: 0, inactive: 2, items: [] })
  expect(ops.summary(28).issues).toHaveLength(0)
  expect(chat).not.toHaveBeenCalled()
})

it("没有对照的组禁止把模型编出的成功对照或确定根因带入展示与任务", async () => {
  const { ops, event, chat } = evaluator(true)
  event()
  event(false, 2)
  chat.mockImplementation(async (_cfg, _name, data) => ({
    result: JSON.stringify(
      JSON.parse(data).kind === "group"
        ? {
            ...combined,
            analysis: "已经证实根因为服务端错误",
            action: "成功对照证明应该重新执行",
            test: "成功组无需再次复核",
          }
        : example(),
    ),
    tokens: 1,
  }))
  await ops.run(false, true)
  const i = ops.summary(28).brief.items[0]!
  expect(i.analysis).toContain("没有同类对照")
  expect([i.analysis, i.action, i.test].join(" ")).not.toMatch(/根因为|成功对照证明|成功组无需/)
})

it("同属回复格式的单行约束与链接行约束分别举证，不用无约束的回复充当对照", async () => {
  const { ops, turn, chat } = evaluator(true)
  turn("complete", "整理周报，只回复一行", 1, "内容\n附录")
  turn("complete", "整理周报，第一行摘要，第二行下载链接", 2, "摘要\n\n[查看](example)")
  turn("complete", "整理周报", 1, "已整理")
  chat.mockResolvedValue({ result: JSON.stringify(example("正常")), tokens: 1 })
  await ops.run(false, true)
  const rows = ops.summary(28).brief.items.filter((i) => i.title.includes("回复格式"))
  expect(rows).toHaveLength(2)
  expect(rows.every((i) => i.affected === 1 && !i.controls && !i.unknown && !i.recurring)).toBe(true)
})

it("跨场景比较保留失败阶段，不凭模型给的相同分类把超时和离线合并", async () => {
  const { ops, turn, chat } = evaluator(true)
  turn("interrupted", "整理会议纪要", 1, "执行超时")
  turn("interrupted", "查询项目进度", 2, "目标电脑已离线")
  chat.mockResolvedValue({ result: JSON.stringify(example("问题")), tokens: 1 })
  await ops.run(false, true)
  expect(chat).toHaveBeenCalledTimes(2)
  expect(ops.summary(28).analysis.automation.groupUsed).toBe(0)
})

it("repairs an old validation rejection once by requesting a cited decision after restart", async () => {
  const { ops, event, chat, tick, restart } = evaluator(true)
  event()
  event(false, 2)
  const modes: string[] = []
  chat.mockImplementation(async (_cfg, _name, data) => {
    const input = JSON.parse(data)
    if (input.kind !== "group") return { result: JSON.stringify(example("问题")), tokens: 1 }
    modes.push(input.response ?? "full")
    return {
      result: JSON.stringify(
        input.response === "decision"
          ? { common: true, refs: [1, 2], strategy: "状态回写" }
          : { ...combined, analysis: "分析", action: "改动", test: "验收" },
      ),
      tokens: 1,
    }
  })
  await ops.run(false, true)
  expect(ops.summary(7).analysis.automation.warning).toContain("文本长度")
  // Earlier versions stopped retrying for a day after two full responses.
  const { db, cipher } = ops.ledger
  const row = db.prepare("SELECT id,data FROM advice LIMIT 1").get()!
  const record = cipher.open(1, String(row.data)) as {
    record: { evaluation: { retry: boolean; decision?: boolean } }
  }
  record.record.evaluation.retry = true
  delete record.record.evaluation.decision
  db.prepare("UPDATE advice SET data=? WHERE id=?").run(cipher.seal(1, record, true), String(row.id))
  db.prepare("UPDATE operations_syntheses SET status='结果校验失败'").run()
  const service = restart()
  tick(240000)
  await service.run(false, true)
  expect(modes).toEqual(["full"])
  tick(60000)
  await service.run(false, true)
  tick(60000)
  await service.run(false, true)
  expect(modes).toEqual(["full", "decision"])
  const view = service.summary(7)
  expect(view.analysis.automation).toMatchObject({ completed: 1, confirmed: 1, groupUsed: 2 })
  expect(view.brief.items.some((i) => i.model && i.action.includes("回写"))).toBe(true)
})

it("does not accept duplicate citations or retry a rejected decision every five minutes", async () => {
  const { ops, event, chat, tick } = evaluator(true)
  event()
  event(false, 2)
  chat.mockImplementation(async (_cfg, _name, data) => {
    const input = JSON.parse(data)
    return {
      result: JSON.stringify(
        input.kind !== "group"
          ? example("问题")
          : input.response === "decision"
            ? { common: true, refs: [1, 1], strategy: "恢复执行" }
            : { ...combined, refs: [1, 1] },
      ),
      tokens: 1,
    }
  })
  await ops.run(false, true)
  for (const delay of [300000, 300000, 900000]) {
    tick(delay)
    await ops.run(false, true)
  }
  const { automation } = ops.summary(7).analysis
  expect(automation).toMatchObject({ completed: 0, groupUsed: 2, confirmed: 0 })
  expect(automation.warning).toContain("发现引用")
})
