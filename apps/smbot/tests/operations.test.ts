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
import { Operations } from "../src/operations/service.js"
import { registerOperations } from "../src/operations/routes.js"
import { privateModel } from "../src/operations/diagnosis.js"
import { example, previewAnalysis, seedEvent } from "./fixtures/operations.js"

function fixture(model?: ReturnType<typeof privateModel>) {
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
  const open = () => new Operations(new Ledger(dir, sources, now()), model, undefined, now)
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
  const turn = (status: "complete" | "failed" = "complete", question = "提交工单", uid = 1) => {
    tick()
    const c = digital.create(uid, "agent")
    const t = digital.startTurn(c.id, question, randomUUID())
    if (t.kind !== "started") throw Error("turn")
    digital.finishRun(c.id, t.replyMessage.id, "已完成", status)
    return c
  }
  const edit = (id: string, action: string, extra = {}) => {
    const revision = ops.detail(id)!.revision
    return ops.command(command.parse({ id, revision, action, note: "复核回执", ...extra }))
  }
  return {
    dir,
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
  const url = "/api/admin/operations/cases/" + key
  expect((await app.inject({ url })).statusCode).toBe(403)
  admin = true
  expect((await app.inject({ url, headers: { authorization: "Bearer " + randomUUID() } })).statusCode).toBe(403)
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
  const update = routing.db.prepare("UPDATE sr_items SET status=?,updated_at=?,event_count=event_count+1 WHERE id=?")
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
