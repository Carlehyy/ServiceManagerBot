import { HttpTargets } from "../src/integrations/plugins/http-targets.js"
import { pluginGroups } from "../src/integrations/plugins/groups.js"
import { releases } from "../src/integrations/plugins/octop.js"
import { expect, it, vi } from "vitest"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { randomUUID } from "node:crypto"
import { zipSync, unzipSync, strToU8 } from "fflate"
import Fastify from "fastify"
import { AuthService } from "../src/admin/auth.js"
import { Plugins, instance } from "../src/integrations/plugins/service.js"
import { registerPlugins } from "../src/integrations/plugins/routes.js"
import { inspectArchive } from "../src/integrations/plugins/archive.js"
import { pluginExtensions } from "../src/integrations/plugins/runtime.js"
import { XiaolubanService } from "../src/integrations/service.js"
import { respond } from "../src/personal-assistant/agent.js"
import { Registry, type Provider } from "../src/personal-assistant/registry.js"
import { connectExtensions, memberSkills } from "../src/personal-assistant/extensions.js"
import { previewNotes } from "./fixtures/plugin-notes.js"

const sample = (id: string) => readFileSync(join("examples", "personal-plugins", id + ".zip")).toString("base64")
const root = "/api/admin/integrations/plugins"
const pack = (files: Record<string, string>) =>
  Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)])))).toString("base64")
const skill = JSON.stringify(inspectArchive(sample("weekly-report")).manifest)

it.each(["weekly-report", "notes-read", "weekly-notes"])("reads the shipped %s archive", (name) => {
  expect(inspectArchive(sample(name)).manifest.id).toBe(name)
})
it.each<Record<string, string>>([
  { "../SKILL.md": "bad" },
  { "main.py": "bad" },
  { "SKILL.md": "x".repeat(66000) },
  { "SKILL.md": "x".repeat(4097) },
  { "SKILL.md": "ok", "plugin.json": skill.replace("weekly-report", "projects") },
  { "SKILL.md": "ok", "plugin.json": JSON.stringify({ ...JSON.parse(skill), url: "https://example.invalid" }) },
])("rejects invalid package contents %#", (extras) => {
  expect(() => inspectArchive(pack({ "plugin.json": skill, ...extras }))).toThrow()
})
it("rejects corrupted, duplicated and symlink entries", () => {
  const zip = Buffer.from(sample("weekly-report"), "base64")
  const offset = zip.indexOf(Buffer.from([80, 75, 1, 2]))
  const modified = Buffer.from(zip)
  modified.writeUInt16LE(0xa000, offset + 40)
  expect(() => inspectArchive(modified.toString("base64"))).toThrow()
  const damaged = Buffer.from(zip)
  damaged[54] = damaged[54]! ^ 1
  expect(() => inspectArchive(damaged.toString("base64"))).toThrow()
  const duplicate = Buffer.from(pack({ "plugin.json": skill, "second.json": skill }), "base64")
  while (duplicate.includes("second.json")) duplicate.write("plugin.json", duplicate.indexOf("second.json"))
  expect(() => inspectArchive(duplicate.toString("base64"))).toThrow()
})

it("validates optional groups on both archive versions without accepting provenance or grants", () => {
  const manifests = [inspectArchive(sample("notes-read")).manifest, inspectArchive(sample("my-tickets")).manifest]
  for (const m of manifests) {
    const inspect = (fields: object) =>
      inspectArchive(pack({ "plugin.json": JSON.stringify({ ...m, ...fields }) })).manifest
    expect(inspect({}).group).toBeUndefined()
    for (const group of pluginGroups) expect(inspect({ group })).toMatchObject({ id: m.id, kind: m.kind, group })
    for (const group of ["", "none", "工具", "__proto__", [], null, { id: "tools" }])
      expect(() => inspect({ group })).toThrow()
    for (const extra of [{ kind: "octop" }, { owner: 1 }, { enabled: true }, { grant: {} }, { source: "market" }])
      expect(() => inspect({ group: "tools", ...extra })).toThrow()
  }
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "plugin-check-"))
  const path = join(dir, "personal")
  const calls: string[] = []
  const notes = previewNotes()
  const identity = (id: number) => ({ id, credentialsVersion: 1, owner: "member-" + id })
  const xiao = new XiaolubanService({
    dir,
    getAccount: identity,
    getAccountUsername: () => "abc123",
    upstream: async (token, text, to) => {
      calls.push([token, text, to].join("/"))
      return "accepted"
    },
  })
  const create = () => new Plugins(path, { pluginIdentity: identity }, xiao, notes.catalog)
  const store = create()
  function install(id: number, name: string) {
    const me = identity(id),
      doc = store.read(me)
    const archive = name === "xiaoluban" ? "" : sample(name)
    const key = store.install(
      me,
      doc,
      archive ? { archive, digest: store.inspect(archive).digest } : { builtin: "xiaoluban" },
    )
    const item = instance(doc, key)
    const toggle = (value: boolean) => store.toggle(me, doc, item, value)
    async function configure(secret: string, selected = ["read", "save"]) {
      store.config(me, doc, item, { selected, credential: { replace: secret } })
      const result = await store.check(me, doc, item, () => {})
      expect(result).toBeUndefined()
      toggle(true)
    }
    return { item, me, doc, toggle, configure }
  }
  async function turn(id: number, readOnly = false, source = store, message = "", qrCode?: (value: string) => void) {
    const snapshot = pluginExtensions(source).forMember!(id)
    const providers: Provider[] = []
    const signal = new AbortController().signal
    await connectExtensions(
      snapshot.extensions,
      {
        memberId: id,
        signal,
        check: snapshot.check,
        ...(message ? { message, qrCode, binding: "room" + id, room: randomUUID(), requestId: randomUUID() } : {}),
      },
      providers,
    )
    const registry = new Registry(providers, snapshot.check, signal, readOnly)
    return {
      registry,
      providers,
      signal,
      check: snapshot.check,
      skills: registry.skills(memberSkills(snapshot.extensions, id)),
      close: async () => {
        snapshot.close()
        await Promise.all(providers.map((p) => p.close?.()))
      },
      key: (name: string) => registry.specs().find((t) => t.name.endsWith("__" + name))!.name,
    }
  }
  return {
    store,
    install,
    identity,
    create,
    xiao,
    path,
    dir,
    turn,
    calls,
    notes,
    close: () => rmSync(dir, { recursive: true, force: true }),
  }
}

it("isolates identical packages, skips writes in read-only mode and refuses stale operations after disable + re-enable", async () => {
  const f = setup()
  try {
    const a = f.install(1, "weekly-notes"),
      b = f.install(2, "weekly-notes")
    const credential = randomUUID()
    expect(a.item.id).not.toBe(b.item.id)
    expect(() => instance(b.doc, a.item.id)).toThrow()
    await Promise.all([a.configure(credential), b.configure(credential)])
    expect(f.notes.calls).toEqual([])
    expect(JSON.stringify(f.store.view(a.me, a.item))).not.toContain(credential)
    expect(readFileSync(join(f.path, "1.enc"), "utf8")).not.toContain(credential)
    const [one, two] = await Promise.all([f.turn(1), f.turn(2, true)])
    expect(two.registry.specs().map((s) => s.name)).toEqual([two.key("read")])
    expect(one.skills[0]?.name).toEqual("笔记周报")
    await expect(two.registry.invoke(one.key("read"), { title: "topic" })).rejects.toThrow()
    const args = { title: "topic", text: "private" }
    await one.registry.invoke(one.key("save"), args)
    const plan = one.registry.plan()!
    expect(f.notes.calls).toEqual([])
    await expect(two.registry.commit(plan)).rejects.toThrow()
    a.toggle(false)
    a.toggle(true)
    await expect(one.registry.commit(plan)).rejects.toThrow()
    await one.close()
    const next = await f.turn(1, false, f.create())
    await expect(next.registry.commit(plan)).rejects.toThrow()
    expect(f.notes.calls).toEqual([])
    await next.registry.invoke(next.key("save"), args)
    await next.registry.commit(next.registry.plan()!)
    expect(await next.registry.invoke(next.key("read"), { title: "topic" })).toBe("private")
    expect(await two.registry.invoke(two.key("read"), { title: "topic" })).toBe("没有找到该笔记")
    await two.close()
    await next.close()
    await a.configure(credential, ["save"])
    const saveOnly = await f.turn(1)
    expect(saveOnly.skills).toEqual([])
    await saveOnly.close()
  } finally {
    f.close()
  }
})

it("never sends without a live grant, keeps the exact request ID and invalidates previews after token rotation", async () => {
  const f = setup()
  try {
    const a = f.install(1, "xiaoluban")
    expect(() => a.toggle(true)).toThrow()
    const credential = randomUUID()
    f.xiao.save(a.me, credential)
    a.toggle(true)
    const sender = await f.turn(1)
    await sender.registry.invoke(sender.key("send_welink_message"), { text: "test" })
    const plan = sender.registry.plan()!
    expect(plan.steps[0]?.preview).toContain("abc123")
    expect(f.calls).toEqual([])
    const other = await f.turn(2)
    await expect(other.registry.commit(plan)).rejects.toThrow()
    expect(f.calls).toEqual([])
    await sender.registry.commit(plan)
    await sender.registry.commit(plan)
    expect(f.calls).toEqual([credential + "/test/abc123"])
    f.xiao.save(a.me, randomUUID())
    await expect(sender.registry.commit(plan)).rejects.toThrow()
    expect(f.store.view(a.me, a.item).enabled).toBe(false)
    a.toggle(true)
    const newSender = await f.turn(1)
    await expect(newSender.registry.commit(plan)).rejects.toThrow()
    expect(f.calls.length).toBe(1)
    await sender.close()
    await other.close()
    await newSender.close()
  } finally {
    f.close()
  }
})

it("prevents late probes, refuses endpoint changes and keeps a corrupted store closed", async () => {
  const f = setup()
  try {
    const { me, item, doc, configure } = f.install(1, "notes-read")
    await configure(randomUUID(), ["read"])
    const pending = f.store.check(me, f.store.read(me), item, () => {})
    f.store.toggle(me, doc, item, false)
    await expect(pending).rejects.toThrow()
    f.notes.catalog.get("notes")!.target = randomUUID()
    expect(() => f.store.toggle(me, doc, item, true)).toThrow()
    const file = join(f.path, "1.enc")
    writeFileSync(file, "bad")
    expect(() => f.store.read(me)).toThrow()
    const empty = await f.turn(1)
    expect(empty.registry.specs()).toEqual([])
    await empty.close()
    expect(readFileSync(file, "utf8")).toBe("bad")
  } finally {
    f.close()
  }
})

it("rejects foreign instances on every route, stale revisions, wrong sessions, admins, Bearer and foreign origins", async () => {
  const f = setup(),
    app = Fastify()
  try {
    const auth = new AuthService({ dir: f.dir, env: {} })
    const seed = (username: string) => {
      const r = auth.createPlatformUser({ username, name: "测试成员", email: username + "@example.com" })
      if (!r.ok) throw Error(r.code)
      auth.changePassword(r.user.id, r.initialPassword, randomUUID())
      return auth.createSession(r.user.id).token
    }
    const a = seed("h00924001"),
      b = seed("h00924002")
    const admin = auth.createSession(auth.listPlatformAccounts().find((u) => u.role === "admin")!.id).token
    app.addHook("preHandler", async (req) => {
      req.sessionToken = req.headers.cookie ?? null
      req.authUser = auth.userBySession(req.sessionToken)
    })
    const plugins = new Plugins(f.path, auth, f.xiao, f.notes.catalog, new HttpTargets(true))
    registerPlugins(app, auth, f.dir, plugins)
    const call = (
      cookie: string,
      method: "GET" | "POST" | "PUT" | "DELETE" = "GET",
      path = "",
      payload?: object,
      headers: Record<string, string> = {},
    ) => app.inject({ url: root + path, method, headers: { cookie, ...headers }, payload })
    const first = (await call(a)).json()
    const other = (await call(b)).json()
    const payload = { page: first.page, revision: 0, data: { builtin: "xiaoluban" } }
    const result = await call(a, "POST", "", payload)
    expect(result.statusCode).toBe(200)
    const foreign = "/" + result.json().installed
    expect((await call(a, "POST", "", payload)).statusCode).toBe(409)
    expect((await call(b, "POST", "", payload)).statusCode).toBe(403)
    expect((await call(admin)).statusCode).toBe(403)
    expect((await call(a, "GET", "", undefined, { authorization: "Bearer " + randomUUID() })).statusCode).toBe(403)
    expect((await call(a, "GET", "", undefined, { origin: "https://other.invalid" })).statusCode).toBe(403)
    expect((await call(b, "GET", foreign)).statusCode).toBe(404)
    for (const [method, path] of [
      ["PUT", "/config"],
      ["POST", "/check"],
      ["PUT", "/enabled"],
      ["DELETE", ""],
    ] as const) {
      expect((await call(b, method, foreign + path, { page: other.page, revision: 0, data: true })).statusCode).toBe(
        404,
      )
    }
    expect((await call(b)).json().items).toEqual([])
    expect((await call(a)).json().items).toHaveLength(1)
    const market = (await call(a, "GET", "/market")).json()
    expect((await call(admin, "GET", "/market")).statusCode).toBe(403)
    expect((await call(b, "GET", "/market")).json().entries).toEqual(market.entries)
    expect((await call(a, "GET", foreign + "/download?version=1.0.0")).statusCode).toBe(404)
    for (const { manifest, digest } of releases) {
      const name = manifest.id + "-" + manifest.version + ".zip"
      const path = "/market/" + manifest.id + "/download?version=" + manifest.version
      const response = await call(b, "GET", path)
      expect(response.statusCode).toBe(200)
      expect(response.headers).toMatchObject({
        "content-disposition": 'attachment; filename="' + name + '"',
        "content-type": "application/zip",
        "cache-control": "no-store",
      })
      expect(plugins.inspect(response.rawPayload.toString("base64"))).toMatchObject({ manifest, digest })
    }
    const entry = market.entries.find((e: { id: string }) => e.id === "qrcode")
    const install = { page: market.page, revision: market.revision, data: { market: entry.id, digest: entry.digest } }
    expect((await call(b, "POST", "", install)).statusCode).toBe(403)
    const own = (await call(a, "POST", "", install)).json()
    expect(own.item.manifest).toMatchObject({ kind: "octop", group: "tools" })
    expect(own.item.enabled).toBe(false)
    expect((await call(b, "GET", "/" + own.installed)).statusCode).toBe(404)
    const second = (await call(b, "POST", "", { ...install, page: other.page, revision: 0 })).json()
    expect(second.item.enabled).toBe(false)
    expect(second.installed).not.toBe(own.installed)
    const custom = pack({
      "plugin.json": JSON.stringify({
        ...inspectArchive(sample("my-tickets")).manifest,
        group: "ops",
        name: "Private only",
      }),
    })
    const detail = (
      await call(a, "POST", "", {
        page: own.page,
        revision: own.revision,
        data: { archive: custom, digest: plugins.inspect(custom).digest },
      })
    ).json()
    const summary = detail.items.find((row: { id: string }) => row.id === detail.installed).manifest
    expect(summary.group).toBe("ops")
    expect(JSON.stringify(detail)).not.toContain(custom)
    const url = "/" + detail.installed + "/download?version=" + summary.version
    expect((await call(a, "GET", url)).rawPayload.toString("base64")).toBe(custom)
    expect((await call(b, "GET", url)).statusCode).toBe(404)
    for (const denied of [admin, ""]) expect((await call(denied, "GET", url)).statusCode).toBe(403)
    expect((await call(a, "GET", url, undefined, { "sec-fetch-site": "cross-site" })).statusCode).toBe(403)
    expect((await call(a, "GET", url + "&version=1.0.0")).statusCode).toBe(400)
    expect((await call(a, "GET", url + "%0d%0a")).statusCode).toBe(400)
    expect((await call(a, "GET", url + "5")).statusCode).toBe(404)
    expect(summary).not.toHaveProperty("fields")
    for (const member of [a, b]) {
      const publicItems = (await call(member, "GET", "/market")).json().entries
      expect(publicItems).toEqual(market.entries)
      expect(JSON.stringify(publicItems)).not.toContain("Private only")
    }
    expect((await call(b)).json().items).toHaveLength(1)
    expect((await call(b, "GET", "/" + detail.installed)).statusCode).toBe(404)
  } finally {
    await app.close()
    f.close()
  }
})

it("cannot install an unregistered service, override policies, widen tools, or transfer a preview to a replacement file", async () => {
  const f = setup()
  try {
    const archive = sample("notes-read")
    const inspected = f.store.inspect(archive)
    const member = f.identity(1)
    expect(() =>
      f.store.install(member, f.store.read(member), { archive: sample("weekly-notes"), digest: inspected.digest }),
    ).toThrow()
    for (const override of [{ service: "unknown" }, { tools: ["delete"] }, { effect: "read" }]) {
      const forged = pack({ "plugin.json": JSON.stringify({ ...inspected.manifest, ...override }) })
      expect(() => f.store.inspect(forged)).toThrow()
    }
    const { me, item, doc } = f.install(1, "notes-read")
    expect(() => f.store.config(me, doc, item, { selected: ["save"], credential: { replace: randomUUID() } })).toThrow()
    f.store.config(me, doc, item, { selected: ["read"], credential: { replace: "invalid" } })
    expect(await f.store.check(me, doc, item, () => {})).toContain("失败")
    expect(() => f.store.toggle(me, doc, item, true)).toThrow()
    expect(f.notes.calls).toEqual([])
  } finally {
    f.close()
  }
})

it("does not inject disabled skills, clears old grants after uninstall, preserves other members on cancellation", async () => {
  const f = setup()
  try {
    const a = f.install(1, "weekly-report"),
      b = f.install(2, "weekly-report")
    const empty = await f.turn(1)
    expect(empty.skills).toHaveLength(0)
    await empty.close()
    a.toggle(true)
    b.toggle(true)
    const [one, two] = await Promise.all([f.turn(1), f.turn(2)])
    expect(one.skills[0]?.instructions).toContain("所需支持")
    f.store.remove(a.me, a.doc, a.item)
    expect(f.store.read(a.me).items).toEqual([])
    expect(two.skills).toHaveLength(1)
    expect(f.store.view(b.me, b.item).enabled).toBe(true)
    const newItem = f.install(1, "weekly-report").item
    expect(newItem.id).not.toEqual(a.item.id)
    expect(newItem.grant).toBeUndefined()
    await one.close()
    await two.close()
  } finally {
    f.close()
  }
})

it("aborts an in-flight read when revoked and drops late results", async () => {
  const f = setup()
  try {
    const a = f.install(1, "notes-read")
    await a.configure(randomUUID(), ["read"])
    const opened = await f.turn(1)
    const pending = opened.registry.invoke(opened.key("read"), { title: "topic" })
    a.toggle(false)
    await expect(pending).rejects.toThrow()
    await opened.close()
  } finally {
    f.close()
  }
})

// Feed deliberately imperfect completions to the real worker and commit through the member registry.
async function chat(
  turn: Awaited<ReturnType<ReturnType<typeof setup>["turn"]>>,
  text: string,
  attempt?: Record<string, unknown>,
  readOnly = false,
  toolName = "save",
) {
  const exposed = new Set<string>()
  const projects: Provider = {
    id: "projects",
    version: "1",
    allowed: () => true,
    tools: [
      {
        name: "list_projects",
        description: "查询项目",
        parameters: { type: "object" },
        effect: "read",
        execute: async () => {
          throw Error("unrelated tool invoked")
        },
      },
    ],
  }
  let count = 0
  let observed = ""
  const result = await respond({
    text,
    readOnly,
    signal: turn.signal,
    check: turn.check,
    providers: [...turn.providers, projects],
    skills: turn.skills,
    summary: "",
    memory: "",
    history: [],
    delegates: [],
    model: {
      id: "chat",
      label: "fixture",
      preferred: true,
      m: { slot: "chat", name: "fixture", preferred: true },
      p: {
        id: randomUUID(),
        name: "test",
        endpoint: "https://offline.invalid",
        protocol: "openai",
        kind: "chat",
        enabled: true,
        apiKey: "",
        engineId: "",
        models: [],
      },
    },
    previewFetch: async (_, init) => {
      const request = JSON.parse(String(init?.body))
      if (request.messages.at(-1)?.role === "tool") observed = request.messages.at(-1).content
      for (const tool of request.tools ?? []) exposed.add(tool.function.name)
      const invoked = [...exposed].find((name) => name.endsWith("__" + toolName))
      const call = attempt && count++ === 0 && invoked
      const delta = call
        ? {
            role: "assistant",
            tool_calls: [
              { index: 0, type: "function", id: "t1", function: { name: invoked, arguments: JSON.stringify(attempt) } },
            ],
          }
        : { role: "assistant", content: "请回复确认，我再保存。" }
      const chunk = {
        id: "fixture",
        object: "chat.completion.chunk",
        model: "fixture",
        choices: [{ index: 0, delta, finish_reason: call ? "tool_calls" : "stop" }],
      }
      return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: [DONE]\n\n")
    },
  })
  return { ...result, exposed, observed }
}

it("turns a literal save request into a confirmation even when the model only drafts text", async () => {
  const f = setup()
  try {
    const a = f.install(1, "weekly-notes")
    await a.configure(randomUUID())
    const t = await f.turn(1)
    try {
      const reply = await chat(t, "请新建一条个人笔记，题目叫「本周」，正文只写「原文」，请先让我核对。")
      expect(reply.plan?.steps[0]?.args).toEqual({ title: "本周", text: "原文" })
      expect(reply.text).toContain("确认前不会写入")
      expect(reply.exposed.has("list_projects")).toBe(false)
      expect(f.notes.calls).toEqual([])
      a.toggle(false)
      await expect(t.registry.commit(reply.plan!)).rejects.toThrow()
      expect(f.notes.calls).toEqual([])
    } finally {
      await t.close()
    }
  } finally {
    f.close()
  }
})

it("binds the exact quoted note body including newlines and spaces to preview and confirmed MCP write", async () => {
  const f = setup()
  try {
    await f.install(1, "weekly-notes").configure(randomUUID())
    const t = await f.turn(1)
    try {
      const body = "  紫竹项目\n还需安排两次复核  "
      const reply = await chat(t, "把“" + body + "”记到我的笔记里，题目就用“回访”。", {
        title: "回访。",
        text: body.trim() + "。",
      })
      expect(reply.plan?.steps[0]?.args).toEqual({ title: "回访", text: body })
      expect(reply.text.endsWith("「回访」\n" + body)).toBe(true)
      expect(f.notes.calls).toEqual([])
      await t.registry.commit(reply.plan!)
      expect(await t.registry.invoke(t.key("read"), { title: "回访" })).toBe(body)
    } finally {
      await t.close()
    }
  } finally {
    f.close()
  }
})

it("never offers project substitutes for disabled notes, or a save for drafts and read-only turns", async () => {
  const f = setup()
  try {
    await f.install(2, "weekly-notes").configure(randomUUID())
    const off = await f.turn(1),
      on = await f.turn(2)
    try {
      const disabled = await chat(off, "请查询我题为「客户回访」的笔记，回复完整原文。")
      expect(disabled.exposed.size).toBe(0)
      expect(disabled.text).toContain("笔记")
      const args = { title: "回访", text: "已完成" }
      for (const [question, readOnly] of [
        ["请保存笔记，标题是「回访」，正文是「已完成」", true],
        ["先不要保存笔记，只起草，标题是「回访」，正文是「已完成」", false],
      ] as const) {
        const out = await chat(on, question, args, readOnly)
        expect(out.plan).toBeUndefined()
        expect(out.exposed.has(on.key("save"))).toBe(false)
      }
      const other = await chat(off, "查询我的项目中标题为「采购笔记本电脑」的任务")
      expect(other.exposed.has("list_projects")).toBe(true)
      expect(f.notes.calls).toEqual([])
    } finally {
      await off.close()
      await on.close()
    }
  } finally {
    f.close()
  }
})

it("keeps an unquoted verbatim value and does not guess on conditional, ambiguous or unauthorized saves", async () => {
  const f = setup()
  try {
    await f.install(1, "weekly-notes").configure(randomUUID())
    await f.install(2, "notes-read").configure(randomUUID(), ["read"])
    const one = await f.turn(1),
      two = await f.turn(2)
    try {
      const question = "帮我把 QA123 原样存进我的笔记里，标题用“回访”。不要把引号带进去。"
      const out = await chat(one, question, { title: "回访", text: "QA123。" })
      expect(out.plan?.steps[0]?.args).toEqual({ title: "回访", text: "QA123" })
      const other = await chat(two, question)
      expect(other.plan).toBeUndefined()
      expect(other.calls).toEqual([])
      const conditional = await chat(one, "如果我要保存笔记，标题为「测试」，正文是「示例」，需要怎么操作？")
      expect(conditional.plan).toBeUndefined()
      expect(f.notes.calls).toEqual([])
    } finally {
      await one.close()
      await two.close()
    }
  } finally {
    f.close()
  }
})

it("installs reviewed Octop adapters privately, binds requests to the current message and confirms one write", async () => {
  const f = setup()
  const request = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw Error("unexpected request")
  })
  const a = f.identity(1),
    b = f.identity(2)
  const doc = f.store.read(a)
  const sessions: Awaited<ReturnType<typeof f.turn>>[] = []
  let qr = ""
  async function connect(message: string, who = 1, readOnly = false) {
    const t = await f.turn(who, readOnly, f.store, message, (s) => {
      qr = s
    })
    sessions.push(t)
    return t
  }
  try {
    expect(doc.items).toEqual([])
    for (const { manifest, digest } of releases) {
      const market = manifest.id
      expect(() => f.store.install(a, doc, { market, digest: "0".repeat(64) })).toThrow()
      const id = f.store.install(a, doc, { market, digest })
      const item = instance(doc, id)
      expect(f.store.view(a, item)).toMatchObject({
        enabled: false,
        canEnable: true,
        manifest: { kind: "octop", id: market },
      })
      expect(() => f.store.install(a, doc, { market, digest })).toThrow()
      expect(() =>
        f.store.config(a, doc, item, { selected: item.selected, credential: { replace: "unwanted" } }),
      ).toThrow()
    }
    expect((await connect("热榜")).providers).toHaveLength(0)
    for (const item of doc.items) f.store.toggle(a, doc, item, true)
    expect(f.create().read(a).items).toHaveLength(11)
    expect(f.store.read(b).items).toEqual([])
    const other = await connect("热榜", 2)
    const one = await connect("生成二维码：private-qr")
    expect(one.providers).toHaveLength(11)
    const key = one.key("make_qrcode")
    await expect(other.registry.invoke(key, { content: "private-qr" })).rejects.toThrow()
    await one.registry.invoke(key, { content: "private-qr" })
    expect(qr).toBe("private-qr")
    await expect(one.registry.invoke(one.key("get_hot_topics"), {})).rejects.toThrow()
    await expect((await connect("生成二维码")).registry.invoke(key, { content: "private-qr" })).rejects.toThrow()
    const url = "https://example.org/user-document"
    const message = "生成短链接 " + url
    const write = await connect(message)
    const short = write.key("make_short_link")
    expect((await connect(message, 1, true)).registry.specs().some((t) => t.name === short)).toBe(false)
    for (const bad of [
      "http://127.0.0.1/test",
      "https://example.org/?foo=1&code=123",
      "https://example.org/?access_token=x",
    ]) {
      await expect((await connect("生成短链接 " + bad)).registry.invoke(short, { url: bad })).rejects.toThrow()
    }
    await expect((await connect(message + "?token=hidden")).registry.invoke(short, { url })).rejects.toThrow()
    await write.registry.invoke(short, { url })
    const plan = write.registry.plan()!
    expect(plan.steps[0]?.preview).toContain(url)
    await expect(other.registry.commit(plan)).rejects.toThrow()
    expect(request).not.toHaveBeenCalled()
    request.mockResolvedValueOnce(Response.json({ shorturl: "https://is.gd/test" }))
    await expect(write.registry.commit(plan)).resolves.toContain("https://is.gd/test")
    await expect(write.registry.commit(plan)).rejects.toThrow()
    expect(request).toHaveBeenCalledTimes(1)
    expect(new URL(String(request.mock.calls[0]![0])).hostname).toBe("is.gd")
    request.mockResolvedValueOnce(Response.json({ data: [{ word: "测试热榜" }] }))
    await expect((await connect("微博热榜")).registry.invoke(one.key("get_hot_topics"), {})).resolves.toContain(
      "测试热榜",
    )
    request.mockResolvedValueOnce(
      Response.json({
        data: [
          {
            target: {
              id: 1234567890123456800,
              title: "精确编号",
              url: "https://api.zhihu.com/questions/1234567890123456789",
            },
          },
        ],
      }),
    )
    await expect(
      (await connect("知乎热榜")).registry.invoke(one.key("get_hot_topics"), { source: "zhihu" }),
    ).resolves.toContain("question/1234567890123456789")
    request.mockResolvedValueOnce(
      Response.json({
        items: [
          {
            full_name: "foo/bar",
            private: false,
            description: "project",
            language: "Go",
            stargazers_count: 100,
            ignored: "not-for-model",
          },
        ],
      }),
    )
    const git = await connect("GitHub 趋势 Go")
    const repos = await git.registry.invoke(one.key("github_trending"), { language: "Go" })
    expect(repos).toContain("github.com/foo/bar")
    expect(repos).not.toContain("not-for-model")
    request.mockResolvedValueOnce(
      new Response("<feed><entry><title>Paper</title><id>http://arxiv.org/abs/2101.12345</id></entry></feed>"),
    )
    await expect(
      (await connect("arXiv Paper")).registry.invoke(one.key("search_arxiv"), { query: "Paper" }),
    ).resolves.toContain("https://arxiv.org/abs/2101.12345")
    expect(request).toHaveBeenCalledTimes(5)
    for (const [, opts] of request.mock.calls) expect(opts).toMatchObject({ redirect: "error", credentials: "omit" })
    expect(f.store.calls.read(b).rows).toEqual([])
    const journal = JSON.stringify(f.store.calls.read(a).rows)
    expect(journal).toContain("make_short_link")
    expect(journal).not.toMatch(/private-qr|user-document/)
    const stale = await connect("生成二维码：private-qr")
    f.store.toggle(a, doc, doc.items.find((i) => i.manifest === "qrcode")!, false)
    await expect(stale.registry.invoke(key, { content: "private-qr" })).rejects.toThrow()
  } finally {
    request.mockRestore()
    for (const t of sessions) await t.close()
    f.close()
  }
})

it("routes each public example through the worker to one member tool, never another member's grants or history", async () => {
  const f = setup()
  const web = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw Error("unplanned request")
  })
  const a = f.identity(1),
    b = f.identity(2)
  const doc = f.store.read(a)
  try {
    for (const { manifest, digest } of releases) {
      const id = f.store.install(a, doc, { market: manifest.id, digest })
      f.store.toggle(a, doc, instance(doc, id), true)
    }
    const examples: [string, Record<string, unknown>, string, unknown[]][] = [
      [
        "weather",
        { city: "北京", days: 1 },
        "forecast",
        [
          { results: [{ name: "北京", latitude: 39, longitude: 116 }] },
          {
            timezone: "Asia/Shanghai",
            current: { time: "2026-12-25T12:00", temperature_2m: 4, weather_code: 1 },
            daily: {
              time: ["2026-12-25"],
              weather_code: [1],
              temperature_2m_max: [6],
              temperature_2m_min: [0],
              precipitation_probability_max: [10],
            },
          },
        ],
      ],
      [
        "market-quotes",
        { kind: "forex", base: "USD", quote: "CNY" },
        "Frankfurter",
        [{ base: "USD", date: "2026-12-25", rates: { CNY: 7 } }],
      ],
      ["movie-search", { query: "千与千寻" }, "bgm.tv/subject/42", [{ list: [{ type: 2, id: 42, name: "千与千寻" }] }]],
      [
        "ip-lookup",
        { ip: "8.8.8.8" },
        "isp-demo",
        [{ success: true, ip: "8.8.8.8", country: "测试", connection: { isp: "isp-demo" } }],
      ],
      ["unit-convert", { value: 10, from_unit: "mi", to_unit: "km" }, "16.09344", []],
      ["daily-english", {}, "phonetic", []],
    ]
    for (const [market, args, expected, responses] of examples) {
      const { manifest } = releases.find((r) => r.manifest.id === market)!
      const message = manifest.example
      const [alice, bob] = await Promise.all([f.turn(1, true, f.store, message), f.turn(2, true, f.store, message)])
      try {
        for (const response of responses) web.mockResolvedValueOnce(Response.json(response))
        const name = manifest.tools[0]
        const result = await chat(alice, message, args, true, name)
        expect([...result.exposed], market).toEqual([alice.key(name)])
        expect(result.calls).toEqual([alice.key(name)])
        expect(result.observed).toContain(expected)
        expect(result.plan).toBeUndefined()
        await expect(bob.registry.invoke(alice.key(name), args)).rejects.toThrow()
      } finally {
        await alice.close()
        await bob.close()
      }
    }
    expect(web).toHaveBeenCalledTimes(5)
    expect(f.store.calls.read(a).rows).toHaveLength(6)
    expect(f.store.calls.read(b).rows).toHaveLength(0)
    const title = "搜索电影《天气之子》"
    const turn = await f.turn(1, true, f.store, title)
    try {
      const result = await chat(turn, title)
      expect([...result.exposed]).toEqual([turn.key("search_movie")])
    } finally {
      await turn.close()
    }
  } finally {
    web.mockRestore()
    f.close()
  }
})

function nextPackage(name: string, version: string) {
  const original = inspectArchive(sample(name))
  const archive = pack({
    "plugin.json": JSON.stringify({ ...original.manifest, version }),
    "SKILL.md": "synthetic revision " + version,
  })
  return { archive, digest: inspectArchive(archive).digest }
}

it("stages private versions by numeric order, revokes active tools and never restores credentials on rollback", async () => {
  const f = setup()
  try {
    const { me, doc, item, configure } = f.install(1, "weekly-notes")
    await configure(randomUUID())
    const active = await f.turn(1)
    try {
      const second = nextPackage("weekly-notes", "1.2.0")
      const upload = (input: typeof second) => f.store.addVersion(me, doc, item, input)
      expect(() => upload({ ...second, digest: "0".repeat(64) })).toThrow()
      expect(() => upload(nextPackage("weekly-report", "1.2.0"))).toThrow()
      upload(second)
      expect(() => upload(second)).toThrow()
      upload(nextPackage("weekly-notes", "1.10.0"))
      expect(f.store.versions(item)).toEqual(["1.10.0", "1.2.0", "1.0.0"])
      expect(f.store.view(me, item).enabled).toBe(true)
      expect(f.store.read(f.identity(2)).items).toEqual([])
      expect(f.store.market.list()).toHaveLength(11)
      expect(() => f.store.switchVersion(me, doc, item, "9.9.9")).toThrow()
      f.store.switchVersion(me, doc, item, "1.10.0")
      expect(active.check).toThrow()
      const restarted = f.create()
      const saved = restarted.read(me)
      const upgraded = instance(saved, item.id)
      expect(restarted.view(me, upgraded)).toMatchObject({
        enabled: false,
        secretSet: false,
        status: "待配置",
        instructions: "synthetic revision 1.10.0",
      })
      expect(restarted.download(upgraded, "1.0.0").toString("base64")).toBe(sample("weekly-notes"))
      expect(restarted.download(upgraded, "1.2.0").toString("base64")).toBe(second.archive)
      expect(restarted.view(me, upgraded)).not.toHaveProperty("archive")
      expect(upgraded.history?.every((r) => !("secret" in r || "grant" in r))).toBe(true)
      restarted.switchVersion(me, saved, upgraded, "1.0.0")
      expect(restarted.view(me, instance(restarted.read(me), item.id))).toMatchObject({
        enabled: false,
        secretSet: false,
        instructions: item.instructions,
      })
    } finally {
      await active.close()
    }
  } finally {
    f.close()
  }
})

it("rebuilds old packages from the manifest and skill only and rejects damaged originals", async () => {
  const f = setup()
  try {
    for (const name of ["weekly-notes", "notes-read"]) {
      const { item, configure } = f.install(1, name)
      await configure(randomUUID(), ["read"])
      const original = inspectArchive(sample(name))
      expect(() => f.store.download({ ...item, archive: sample("weekly-report") }, original.manifest.version)).toThrow(/校验/)
      const legacy = { ...item, archive: undefined, digest: undefined, source: undefined }
      const bytes = f.store.download(legacy, original.manifest.version)
      expect(Object.keys(unzipSync(bytes)).sort()).toEqual(original.instructions ? ["SKILL.md", "plugin.json"] : ["plugin.json"])
      expect(inspectArchive(bytes.toString("base64"))).toMatchObject({
        manifest: original.manifest, instructions: original.instructions,
      })
    }
  } finally {
    f.close()
  }
})

it("allows only admin browser sessions to publish and list versions without changing members' installs", async () => {
  const f = setup(),
    app = Fastify()
  try {
    const auth = new AuthService({ dir: f.dir, env: { SMBOT_ADMIN_PASSWORD: randomUUID() } })
    const admin = auth.createSession(auth.listPlatformAccounts().find((u) => u.role === "admin")!.id).token
    const seed = (username: string) => {
      const result = auth.createPlatformUser({ username, name: "测试成员", email: username + "@example.com" })
      if (!result.ok) throw Error(result.code)
      auth.changePassword(result.user.id, result.initialPassword, randomUUID())
      return auth.createSession(result.user.id).token
    }
    const a = seed("h00924001"),
      b = seed("h00924002")
    app.addHook("preHandler", async (req) => {
      req.sessionToken = req.headers.cookie ?? null
      req.authUser = auth.userBySession(req.sessionToken)
    })
    registerPlugins(app, auth, f.dir, new Plugins(f.path, auth, f.xiao, f.notes.catalog))
    const call = (
      cookie: string,
      path: string,
      method: "GET" | "POST" | "PUT" = "GET",
      payload?: object,
      headers: Record<string, string> = {},
    ) => app.inject({ url: root + path, method, headers: { cookie, ...headers }, payload })
    const manage = "/management"
    const { page, revision, entries } = (await call(admin, manage)).json()
    expect(entries).toHaveLength(11)
    const data = nextPackage("weekly-report", "1.0.0")
    const publish = { page, revision, data }
    for (const user of [a, b]) {
      expect((await call(user, manage)).statusCode).toBe(403)
      expect((await call(user, manage, "POST", publish)).statusCode).toBe(403)
      expect((await call(user, manage, "PUT", publish)).statusCode).toBe(403)
      expect((await call(user, manage + "/inspect", "POST", publish)).statusCode).toBe(403)
    }
    for (const headers of [{ authorization: "Bearer " + randomUUID() }, { origin: "https://other.invalid" }] as Record<
      string,
      string
    >[])
      expect((await call(admin, manage, "POST", publish, headers)).statusCode).toBe(403)
    expect((await call(admin, manage, "POST", { ...publish, page: "stale" })).statusCode).toBe(403)
    expect((await call(admin, manage, "POST", publish)).statusCode).toBe(200)
    const id = "weekly-report"
    const hide = { page, revision, data: { id, listed: false } }
    expect((await call(admin, manage, "PUT", hide)).statusCode).toBe(409)
    expect((await call(admin, manage, "POST", { ...publish, revision: 1 })).statusCode).toBe(409)
    const market = async (cookie: string) => (await call(cookie, "/market")).json()
    const first = await market(a)
    expect(first.entries[0]).toMatchObject({ id, version: "1.0.0", group: "skill" })
    expect(JSON.stringify(first.entries)).not.toContain("synthetic revision")
    const install = { page: first.page, revision: 0, data: { market: id, digest: data.digest } }
    const own = (await call(a, "", "POST", install)).json()
    expect(own.item).toMatchObject({ source: "market", enabled: false, versions: ["1.0.0"] })
    const newer = nextPackage(id, "2.0.0")
    expect((await call(admin, manage, "POST", { page, revision: 1, data: newer })).statusCode).toBe(200)
    const path = "/" + own.installed
    const old = "/" + id + "/download?version=1.0.0"
    const latest = "/" + id + "/download?version=2.0.0"
    expect((await call(b, "/market" + old)).rawPayload.toString("base64")).toBe(data.archive)
    expect((await call(b, "/market" + latest)).rawPayload.toString("base64")).toBe(newer.archive)
    expect((await call(b, manage + old)).statusCode).toBe(403)
    expect((await call(admin, manage)).body).not.toContain(newer.archive)
    expect((await call(a, path + "/download?version=2.0.0")).rawPayload.toString("base64")).toBe(newer.archive)
    const detail = (await call(a, path)).json()
    expect(detail.item).toMatchObject({ manifest: { version: "1.0.0" }, versions: ["2.0.0", "1.0.0"] })
    const change = { page: first.page, revision: 1, data: "2.0.0" }
    expect((await call(a, path + "/versions", "PUT", { ...change, data: newer })).statusCode).toBe(403)
    const second = await market(b)
    expect((await call(b, "", "POST", { ...install, page: second.page })).statusCode).toBe(409)
    expect((await call(b, path + "/version", "PUT", { ...change, page: second.page, revision: 0 })).statusCode).toBe(
      404,
    )
    expect((await call(a, path + "/version", "PUT", change)).json().item.manifest.version).toBe("2.0.0")
    expect(
      (await call(a, path + "/version", "PUT", { ...change, revision: 2, data: "1.0.0" })).json().item.manifest.version,
    ).toBe("1.0.0")
    expect((await call(admin, manage, "PUT", { ...hide, revision: 2 })).statusCode).toBe(200)
    expect((await market(b)).entries).toHaveLength(11)
    expect((await call(a, "/market" + old)).statusCode).toBe(404)
    expect((await call(a, path + "/download?version=1.0.0")).statusCode).toBe(404)
    expect((await call(a, "")).json().items[0].canDownload).toBe(false)
    expect((await call(admin, manage + old)).rawPayload.toString("base64")).toBe(data.archive)
    expect((await call(admin, manage + latest)).rawPayload.toString("base64")).toBe(newer.archive)
    expect(
      (await call(b, "", "POST", { page: second.page, revision: 0, data: { market: id, digest: newer.digest } }))
        .statusCode,
    ).toBe(404)
    expect((await call(a, path)).json().item.manifest.version).toBe("1.0.0")
    expect((await call(admin, manage, "PUT", { page, revision: 3, data: { id, listed: true } })).statusCode).toBe(200)
    expect(f.create().market.list()[0]?.version).toBe("2.0.0")
    writeFileSync(join(f.path + "-market", "1.enc"), "broken")
    expect((await call(a, "/market")).statusCode).toBe(503)
    expect((await call(a, path + "/download?version=1.0.0")).statusCode).toBe(503)
    expect((await call(a, "")).json().items[0].canDownload).toBe(false)
    expect((await call(admin, manage, "PUT", { ...hide, revision: 4 })).statusCode).toBe(503)
    expect((await call(a, "")).json().items).toHaveLength(1)
    expect((await call(a, path)).json().item.versions).toEqual(["1.0.0"])
  } finally {
    await app.close()
    f.close()
  }
})
