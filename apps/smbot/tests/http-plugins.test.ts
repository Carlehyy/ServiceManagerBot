import { it, expect, vi, afterEach } from "vitest"
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { Readable } from "node:stream"
import { EventEmitter } from "node:events"
import { inspectArchive } from "../src/integrations/plugins/archive.js"
import { httpManifest, strictJson, valuesFor } from "../src/integrations/plugins/http-contract.js"
import { addressAllowed, HttpTargets } from "../src/integrations/plugins/http-targets.js"
import { buildRequest, project } from "../src/integrations/plugins/http-client.js"
import { literalMatches } from "../src/integrations/plugins/http-provider.js"
import { Plugins, instance } from "../src/integrations/plugins/service.js"
import { pluginExtensions } from "../src/integrations/plugins/runtime.js"
import { Registry, type Provider } from "../src/personal-assistant/registry.js"
import { connectExtensions } from "../src/personal-assistant/extensions.js"
import { XiaolubanService } from "../src/integrations/service.js"

const sample = (name: string) => readFileSync(join("examples/personal-plugins", name))
const ticket = sample("my-tickets.zip").toString("base64")
const manifest = httpManifest.parse(inspectArchive(ticket).manifest)
const visits = httpManifest.parse(inspectArchive(sample("followup.zip").toString("base64")).manifest)
const calls: string[] = []
const users = [randomUUID(), randomUUID()]
let fault = ""
vi.mock("node:https", () => ({
  request: (
    url: URL,
    opts: { headers: Record<string, string>; method: string; signal: AbortSignal },
    callback: (r: Readable) => void,
  ) => {
    const actor = users.findIndex(
      (token) => opts.headers.Authorization === "Bearer " + token || opts.headers["X-API-Key"] === token,
    )
    const me = url.pathname.endsWith("/me"),
      name = "member" + actor
    calls.push(actor + " " + opts.method + " " + url.pathname + url.search)
    const client = new EventEmitter()
    return Object.assign(client, {
      end: () => {
        const res = Object.assign(new Readable({ read() {} }), {
          statusCode: fault === "redirect" ? 302 : opts.method === "POST" ? 201 : 200,
          headers: { "content-type": "application/json" },
        })
        callback(res)
        const data = me
          ? {
              employeeId: fault === "drift" ? "member0" : name,
              tenant: fault === "tenant" ? "other" : "test-team",
              permissions: actor === 0 ? ["write", "read"] : ["read"],
            }
          : {
              owner: fault === "foreign" ? "other" : name,
              number: "T-1042",
              status: name,
              summary: fault === "leak" ? users[actor] : "summary",
              commentId: fault === "badReceipt" ? undefined : "receipt",
            }
        const reply = () => {
          res.push(
            JSON.stringify({ data, ok: fault !== "fail", private: fault === "large" ? "x".repeat(262144) : "omit" }),
          )
          res.push(null)
        }
        if (fault === "delay") {
          opts.signal.addEventListener("abort", () => res.destroy(Error()), { once: true })
          setTimeout(reply, 55)
        } else reply()
      },
    })
  },
}))
const dirs: string[] = []
afterEach(() => {
  fault = ""
  calls.length = 0
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "http-plugin-test-"))
  dirs.push(dir)
  const file = join(dir, "targets.json"),
    policy = JSON.parse(sample("http-targets.example.json").toString())
  Object.assign(policy.targets.ticketing, { network: "fixture", baseUrl: "https://127.0.0.1:59764/api/v1" })
  const save = () => writeFileSync(file, JSON.stringify(policy))
  save()
  const open = () => new HttpTargets(true, file, [59764], dir)
  const targets = open()
  const identity = (id: number) => ({
    id,
    owner: JSON.stringify(["member" + (id - 1), "birth"]),
    credentialsVersion: 1,
  })
  const store = new Plugins(
    join(dir, "plugins"),
    { pluginIdentity: identity },
    new XiaolubanService({
      dir,
      getAccount: identity,
      getAccountUsername: () => "fake",
      upstream: async () => "rejected",
    }),
    new Map(),
    targets,
  )
  function user(id: number) {
    const me = identity(id),
      doc = store.read(me)
    const key = store.install(me, doc, { archive: ticket, digest: store.inspect(ticket).digest })
    const item = instance(doc, key)
    const config = (token = users[id - 1]!, write = id === 1) =>
      store.config(me, doc, item, {
        selected: write ? ["get_ticket", "add_comment"] : ["get_ticket"],
        values: { language: id === 1 ? "zh-CN" : "en-US" },
        targetVersion: store.view(me, item).targetVersion,
        credentials: { access_token: { op: "replace", value: token } },
      })
    const check = () => store.check(me, doc, item, () => {})
    const toggle = (v: boolean) => store.toggle(me, doc, item, v)
    async function ready() {
      config()
      expect(await check()).toBeUndefined()
      toggle(true)
    }
    async function turn(binding = "one", readOnly = false) {
      const snapshot = pluginExtensions(store).forMember!(id)
      const providers: Provider[] = []
      const scope = {
        memberId: id,
        binding,
        message: "原文「 a \n b 」",
        check: snapshot.check,
        signal: new AbortController().signal,
      }
      await connectExtensions(snapshot.extensions, scope, providers)
      const reg = new Registry(providers, scope.check, scope.signal, readOnly)
      const invoke = (write = false) =>
        reg.invoke("pi" + key.replaceAll("-", "") + "__" + (write ? "add_comment" : "get_ticket"), {
          ticket: "T-1042",
          ...(write && { text: " a \n b " }),
        })
      return { invoke, reg, providers, scope, close: snapshot.close }
    }
    return { config, toggle, item, me, doc, check, ready, turn }
  }
  return { user, targets, store, open, policy, file, save, dir }
}
it("rejects escaped duplicate keys and forbidden data paths", () => {
  expect(() => strictJson('{"arg":"a","\\u0061rg":"b"}')).toThrow()
  expect(() => strictJson('{"__proto__":1}')).toThrow()
  for (const patch of [
    { url: "bad" },
    { auth: { scheme: "bearer", field: "language" } },
    { fields: manifest.fields.map((f) => ({ ...f, default: "x" })) },
    { tools: [...manifest.tools, ...manifest.tools] },
  ])
    expect(httpManifest.safeParse({ ...manifest, ...patch }).success).toBe(false)
  const read = manifest.tools[0]!
  for (const request of [
    { method: "POST" },
    { path: "/x/../{ticket}" },
    { pathParams: {} },
    { query: { lang: { config: "access_token" } } },
    { headers: {} },
    { body: { x: { arg: "ticket" } } },
  ])
    expect(
      httpManifest.safeParse({ ...manifest, tools: [{ ...read, request: { ...read.request, ...request } }] }).success,
    ).toBe(false)
  for (const ticket of ["../x", "%252f", "a?b", "x/y", ".."]) expect(() => buildRequest(read, {}, { ticket })).toThrow()
})
it("omits hidden fields, retains false/zero and enforces options", () => {
  const fs = httpManifest.parse({
    ...manifest,
    fields: [
      ...manifest.fields,
      { type: "boolean", key: "active", label: "active" },
      { type: "integer", label: "n", key: "n", min: 0 },
      {
        type: "multiSelect",
        key: "tags",
        label: "tags",
        options: ["A", "B"],
        required: true,
        visibleWhen: { key: "active", equals: true },
      },
    ],
  }).fields
  expect(valuesFor(fs, { active: false, n: 0, tags: ["bad"] })).toEqual({ language: "zh-CN", active: false, n: 0 })
  for (const input of [
    { active: true },
    { tags: ["A", "A"], active: true },
    { n: 0.5 },
    { access_token: "bad" },
    { active: "false" },
  ])
    expect(() => valuesFor(fs, input)).toThrow()
})
it("persists revocation epochs, isolates target upgrades, rejects disabled and out-of-policy tools", () => {
  const f = setup(),
    first = f.targets.resolve(manifest)!
  expect(new HttpTargets(true, f.file).resolve(manifest)).toBeUndefined()
  expect(f.open().resolve(manifest)?.version).toBe(first.version)
  expect(f.targets.resolve(visits)).toBeTruthy()
  delete f.policy.targets.followup
  f.save()
  expect(f.targets.resolve(manifest)?.version).toBe(first.version)
  f.policy.targets.ticketing.routes[0].outputs = []
  f.save()
  expect(f.targets.resolve(manifest)).toBeUndefined()
  expect(first.signal.aborted).toBe(true)
  f.policy.targets.ticketing.routes[0].outputs = ["/data/number"]
  f.save()
  expect(() => f.store.inspect(ticket)).toThrow(/策略/)
  writeFileSync(f.file, "{")
  expect(f.targets.resolve(manifest)).toBeUndefined()
})
it.each([
  "127.0.0.1",
  "0.0.0.0",
  "169.254.169.254",
  "192.168.10.2",
  "::1",
  "::ffff:127.0.0.1",
  "fc00::5",
  "100.64.0.1",
  "224.0.0.1",
])("denies restricted address %s", (ip) => expect(addressAllowed({ network: "public" }, ip)).toBe(false))
it("bounds lists, rejects foreign rows even beyond limit and ignores undeclared response fields", () => {
  const f = setup(),
    target = f.targets.resolve(visits)!
  const run = (owner: string) =>
    project(
      target,
      visits.tools[0]!,
      { count: 1 },
      { result: { items: [{ owner: "A", date: "today", status: "ok", internal: "private" }, { owner }] } },
      "A",
      users[0]!,
    )
  expect(JSON.parse(run("A"))).toEqual({ items: [{ date: "today", status: "ok" }], truncated: true })
  expect(() => run("B")).toThrow()
})
it("rejects cross-member credentials, account drift and broader scopes before any business access", async () => {
  const f = setup(),
    a = f.user(1),
    b = f.user(2)
  expect(a.item.selected).toEqual(["get_ticket"])
  expect(a.item.id).not.toBe(b.item.id)
  expect(() => instance(a.doc, b.item.id)).toThrow()
  await a.ready()
  b.config(users[0])
  expect(await b.check()).toMatch(/身份/)
  b.config(users[1], true)
  expect(await b.check()).toMatch(/权限/)
  await b.ready()
  expect(JSON.stringify(f.store.view(a.me, a.item))).not.toContain(users[0])
  expect(JSON.stringify(f.store.view(b.me, b.item))).not.toContain(users[1])
  expect(f.store.read(b.me).items[0]?.values).toEqual({ language: "en-US" })
  fault = "drift"
  await expect((await b.turn()).invoke()).rejects.toThrow(/身份/)
  expect(calls.every((x) => x.endsWith("/me"))).toBe(true)
  fault = ""
  const bTurn = await b.turn()
  expect(bTurn.reg.specs()).toHaveLength(1)
  await expect(bTurn.invoke()).resolves.toContain("member1")
  expect(calls.at(-1)).toContain("lang=en-US")
  a.toggle(false)
  await expect(bTurn.invoke()).resolves.toContain("member1")
})
it.each(["foreign", "leak", "redirect", "tenant", "large", "fail"])("fails closed for %s", async (f) => {
  const a = setup().user(1)
  await a.ready()
  fault = f
  await expect((await a.turn()).invoke()).rejects.toThrow()
})
it("matches only the original span and binds confirmation to session, policy and grant", async () => {
  expect(literalMatches("内容「a」「b」", "a")).toBe(false)
  expect(literalMatches("原文：abc", "ab")).toBe(false)
  const f = setup(),
    a = f.user(1)
  await a.ready()
  const t = await a.turn()
  await expect((await a.turn("one", true)).invoke(true)).rejects.toThrow()
  await t.invoke(true)
  const plan = t.reg.plan()!
  expect(plan.steps[0]?.preview).toContain("T-1042")
  expect(calls).toHaveLength(1)
  await expect((await a.turn("other")).reg.commit(plan)).rejects.toThrow()
  expect(calls).toHaveLength(1)
  await expect((await a.turn()).reg.commit(plan)).resolves.toContain("receipt")
  expect(calls.filter((x) => x.includes("POST"))).toHaveLength(1)
  a.toggle(false)
  a.toggle(true)
  await expect((await a.turn()).reg.commit(plan)).rejects.toThrow()
  expect(calls.filter((x) => x.includes("POST"))).toHaveLength(1)
})
it("reports uncertain writes only once and never retries missing receipts", async () => {
  const a = setup().user(1)
  await a.ready()
  const t = await a.turn()
  await t.invoke(true)
  fault = "badReceipt"
  await expect(t.reg.commit(t.reg.plan()!)).resolves.toContain("待核实")
  expect(calls.filter((x) => x.includes("POST"))).toHaveLength(1)
})
it("invalidates in-flight checks during a credential change", async () => {
  const f = setup(),
    a = f.user(1)
  a.config()
  fault = "delay"
  const pending = a.check()
  const doc = f.store.read(a.me)
  f.store.config(a.me, doc, doc.items[0]!, {
    selected: ["get_ticket"],
    values: {},
    credentials: { access_token: { op: "clear" } },
  })
  await expect(pending).rejects.toThrow()
  expect(f.store.view(a.me, f.store.read(a.me).items[0]!).secretSet).toBe(false)
})

it("cancels a delayed response on policy revocation, even when the original file returns", async () => {
  const f = setup(),
    a = f.user(1)
  await a.ready()
  fault = "delay"
  const t = await a.turn()
  const pending = t.invoke()
  const original = readFileSync(f.file)
  writeFileSync(f.file, "{}")
  expect(f.targets.resolve(manifest)).toBeUndefined()
  writeFileSync(f.file, original)
  expect(f.open().resolve(manifest)?.version).not.toBe(a.item.policy)
  await expect(pending).rejects.toThrow()
  expect(f.store.view(a.me, a.item).enabled).toBe(false)
  expect(calls.every((v) => !v.includes("tickets"))).toBe(true)
})
it("invalidates grants after config changes and disallows an old endpoint on replace or keep", async () => {
  const f = setup(),
    a = f.user(1)
  await a.ready()
  const before = f.store.view(a.me, a.item)
  f.store.config(a.me, a.doc, a.item, {
    selected: ["get_ticket"],
    values: { language: "en-US" },
    credentials: { access_token: { op: "keep" } },
  })
  expect(f.store.view(a.me, a.item)).toMatchObject({ enabled: false, secretSet: true, canEnable: false })
  f.policy.targets.ticketing.baseUrl = "https://127.0.0.1:59764/api/v2"
  f.save()
  expect(f.store.view(a.me, a.item).secretSet).toBe(false)
  for (const op of ["keep", "replace"] as const) {
    expect(() =>
      f.store.config(a.me, a.doc, a.item, {
        selected: ["get_ticket"],
        values: {},
        targetVersion: before.targetVersion,
        credentials: { access_token: op === "keep" ? { op } : { op, value: randomUUID() } },
      }),
    ).toThrow()
  }
  expect(calls).toHaveLength(1)
})
it("refuses duplicate directory subjects and fake read effects", () => {
  const f = setup(),
    i = f.policy.targets.followup.identity
  i.directory.push({ ...i.directory[0], username: "other" })
  f.save()
  expect(f.targets.resolve(visits)).toBeUndefined()
  i.directory.pop()
  f.policy.targets.ticketing.routes[1].effect = "read"
  f.save()
  expect(f.targets.resolve(manifest)).toBeUndefined()
})
it("does not offer HTTP tools to an unbound member, even in a reused snapshot", async () => {
  const f = setup(),
    a = f.user(1)
  await a.ready()
  const snapshot = pluginExtensions(f.store).forMember!(1)
  const providers: Provider[] = []
  await connectExtensions(
    snapshot.extensions,
    { memberId: 2, check: snapshot.check, signal: new AbortController().signal },
    providers,
  )
  expect(providers).toHaveLength(0)
  expect(snapshot.extensions.skills?.(2)).toEqual([])
  snapshot.close()
})
it("selects only the authorized target, prevents unrelated fallbacks and never invents write plans", async () => {
  const { respond } = await import("../src/personal-assistant/agent.js")
  const f = setup(),
    a = f.user(1)
  await a.ready()
  const { providers, scope } = await a.turn()
  const other: Provider = {
    id: "another",
    version: "1",
    allowed: () => true,
    httpTarget: "followup",
    tools: [
      {
        name: "unrelated",
        effect: "read",
        description: "other",
        parameters: { type: "object" },
        execute: async () => "other",
      },
    ],
  }
  async function chat(text: string, enabled = true) {
    let exposed: string[] = []
    const result = await respond({
      text,
      signal: scope.signal,
      check: scope.check,
      model: {
        id: "test",
        label: "offline",
        preferred: true,
        m: { name: "fixture", slot: "chat", preferred: true },
        p: {
          id: randomUUID(),
          name: "fixture",
          endpoint: "https://offline.invalid",
          protocol: "openai",
          kind: "chat",
          enabled: true,
          apiKey: "",
          engineId: "",
          models: [],
        },
      },
      skills: [],
      readOnly: false,
      history: [],
      delegates: [],
      memory: "",
      summary: "",
      httpAliases: f.targets.aliases(),
      providers: enabled ? [...providers, other] : [other],
      previewFetch: async (_, init) => {
        const body = String(init?.body)
        expect(body.includes(users[0]!)).toBe(false)
        exposed = (JSON.parse(body).tools ?? []).map((s: { function: { name: string } }) => s.function.name)
        const delta = { role: "assistant", content: "已经提交" }
        return new Response(
          "data: " +
            JSON.stringify({
              id: "test",
              model: "fixture",
              object: "chat.completion.chunk",
              choices: [{ index: 0, delta, finish_reason: "stop" }],
            }) +
            "\n\ndata: [DONE]\n\n",
        )
      },
    })
    return { result, exposed }
  }
  const wanted = await chat("给工单 T-1042 添加备注")
  expect(wanted.exposed.map((n) => n.split("__").at(-1))).toEqual(["get_ticket", "add_comment"])
  expect(wanted.result.plan).toBeUndefined()
  expect(wanted.result.text).toContain("未执行")
  expect((await chat("只拟一条工单备注")).exposed).toHaveLength(1)
  expect((await chat("查工单", false)).result.text).toContain("检查本人")
  expect((await chat("工单和回访")).result.text).toContain("指定")
  expect((await chat("用另一位成员的账号查工单")).result.text).toContain("本人账号")
  expect(calls).toHaveLength(1)
}, 20000)
