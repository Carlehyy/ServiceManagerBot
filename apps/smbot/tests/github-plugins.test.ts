import { it, expect, vi, afterEach } from "vitest"
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { EventEmitter } from "node:events"
import { Readable } from "node:stream"
import Fastify from "fastify"
import { AuthService } from "../src/admin/auth.js"
import { XiaolubanService } from "../src/integrations/service.js"
import { HttpTargets, policySchema } from "../src/integrations/plugins/http-targets.js"
import { Plugins, instance } from "../src/integrations/plugins/service.js"
import { registerPlugins } from "../src/integrations/plugins/routes.js"
import { pluginExtensions } from "../src/integrations/plugins/runtime.js"
import { connectExtensions } from "../src/personal-assistant/extensions.js"
import { Registry, type Provider } from "../src/personal-assistant/registry.js"

const zip = readFileSync("examples/personal-plugins/github-personal.zip").toString("base64")
const sample = () => JSON.parse(readFileSync("examples/personal-plugins/github-targets.example.json", "utf8"))
const actors = [0, 1].map((i) => ({ id: 10 + i, login: "actor-" + i, token: randomUUID(), marker: randomUUID() }))
const sent: string[] = []
let fault = ""
vi.mock("node:https", () => ({
  request: (url: URL, opts: { headers: Record<string, string>; method: string }, cb: (res: Readable) => void) => {
    const i = actors.findIndex((a) => opts.headers.Authorization === "Bearer " + a.token)
    const { id, login, marker } = actors[i]!
    const user = { id, login }
    const write = opts.method === "POST",
      path = url.pathname
    sent.push(i + " " + opts.method + " " + path + url.search)
    const root = "/repos/" + login + "/demo.private"
    const repo = {
      id: fault === "replaced" ? 1234 : id + 100,
      name: "demo.private",
      private: fault !== "public",
      archived: fault === "archive",
      owner: fault === "moved" ? { ...user, id: 44 } : user,
      updated_at: "now",
    }
    const issue = {
      number: 1,
      id: 101,
      repository_url: "https://api.github.com" + root,
      title: marker,
      state: "open",
      updated_at: "now",
      body: "not requested",
      user,
    }
    const pr = { ...issue, title: "other", pull_request: {} }
    const response =
      path === "/user"
        ? user
        : path === root
          ? repo
          : path === "/user/repos"
            ? [repo, { ...repo, id: 500, name: "elsewhere" }]
            : path === root + "/pulls"
              ? [{ ...pr, base: { repo } }]
              : path === root + "/issues/1"
                ? fault === "pr"
                  ? pr
                  : issue
                : path === root + "/issues/1/comments"
                  ? { user, id: 2, issue_url: issue.repository_url + "/issues/1" }
                  : write
                    ? fault === "bad"
                      ? {}
                      : issue
                    : [pr, issue]
    return Object.assign(new EventEmitter(), {
      end() {
        const statusCode = Number(fault) || (write ? 201 : 200)
        const stream = Object.assign(Readable.from([Buffer.from(JSON.stringify(response))]), {
          statusCode,
          headers: {
            "content-type": "application/json",
            link: '<https://invalid.invalid/>; rel="next"',
            "retry-after": fault === "429" ? "2" : undefined,
          },
        })
        cb(stream)
      },
    })
  },
}))
const dirs: string[] = []
afterEach(() => {
  fault = ""
  sent.length = 0
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "plugin-github-"))
  dirs.push(dir)
  const auth = new AuthService({ dir, env: {} })
  const users = actors.map((a, i) => {
    const username = "h0092400" + i
    const r = auth.createPlatformUser({ username, name: "测试成员", email: username + "@example.com" })
    if (!r.ok) throw Error(r.code)
    auth.changePassword(r.user.id, r.initialPassword, randomUUID())
    const member = auth.pluginIdentity(r.user.id)!
    return {
      member,
      cookie: auth.createSession(member.id).token,
      entry: {
        username,
        createdAt: JSON.parse(member.owner)[1],
        subject: String(a.id),
        login: a.login,
        repositories: [{ name: "demo.private", id: String(a.id + 100), write: i === 0 }],
      },
    }
  })
  const file = join(dir, "policy.json"),
    policy = sample()
  Object.assign(policy.targets.github, {
    baseUrl: "https://127.0.0.1:55001",
    network: "fixture",
    identity: { match: "github", allowWrites: true, directory: users.map((u) => u.entry) },
  })
  const save = () => writeFileSync(file, JSON.stringify(policy))
  save()
  const reopen = () => new HttpTargets(true, file, [55001], dir)
  const store = new Plugins(
    join(dir, "plugins"),
    auth,
    new XiaolubanService({
      dir,
      getAccount: (id) => auth.pluginIdentity(id),
      getAccountUsername: () => "fake",
      upstream: async () => "rejected",
    }),
    new Map(),
    reopen(),
  )
  const extensions = pluginExtensions(store)
  function install(i: number) {
    const { member: m, cookie } = users[i]!,
      doc = store.read(m)
    const id = store.install(m, doc, { archive: zip, digest: store.inspect(zip).digest })
    const item = instance(doc, id)
    const config = (actor = i, write = i === 0) =>
      store.config(m, doc, item, {
        selected: store
          .view(m, item)
          .capabilities.filter((t) => write || t.effect === "read")
          .map((t) => t.name),
        values: { repository: "demo.private", limit: 5 },
        targetVersion: store.view(m, item).targetVersion,
        credentials: { access_token: { op: "replace", value: actors[actor]!.token } },
      })
    const check = () => store.check(m, doc, item, () => {})
    async function ready() {
      config()
      expect(await check()).toBeUndefined()
      store.toggle(m, doc, item, true)
    }
    async function registry(message = "") {
      const ext = extensions.forMember!(m.id, id),
        providers: Provider[] = []
      const scope = {
        signal: new AbortController().signal,
        memberId: m.id,
        room: randomUUID(),
        requestId: randomUUID(),
        binding: "test",
        message,
        check: ext.check,
      }
      await connectExtensions(ext.extensions, scope, providers)
      const reg = new Registry(providers, ext.check, scope.signal)
      return {
        reg,
        invoke: (n: string, args: object = {}) => reg.invoke(providers[0]!.id + "__" + n, args),
        close: ext.close,
      }
    }
    return { m, id, cookie, doc, item, config, ready, check, registry }
  }
  return { auth, dir, store, install, extensions, policy, save, reopen }
}
it("separates same-name private repos by immutable IDs, filters PRs, null fields and pagination links", async () => {
  const { install, extensions, store } = setup(),
    a = install(0),
    b = install(1)
  expect(a.id).not.toBe(b.id)
  expect(() => b.config(1, true)).toThrow(/仅允许查询/)
  b.config(0)
  expect(await b.check()).toBeTruthy()
  expect(sent).toEqual(["0 GET /user"])
  await a.ready()
  await b.ready()
  expect(() => extensions.forMember!(b.m.id, a.id)).toThrow()
  for (const [i, u] of [a, b].entries()) {
    const { invoke, close } = await u.registry()
    const result = JSON.parse(await invoke("get_issue", { number: 1 }))
    expect(result).toEqual({ number: 1, state: "open", title: actors[i]!.marker, body: null })
    const list = JSON.parse(await invoke("list_issues", { page: 2 }))
    expect(list.items).toHaveLength(1)
    expect(list.hasNext).toBe(true)
    expect(sent.at(-1)).toContain("page=2")
    expect(JSON.parse(await invoke("list_pull_requests")).items[0].title).toBe("other")
    expect(JSON.parse(await invoke("list_repositories")).items).toHaveLength(1)
    const before = sent.length
    await expect(invoke("get_issue", { number: 1, owner: "other" })).rejects.toThrow()
    expect(sent).toHaveLength(before)
    if (i === 0) await expect(invoke("create_issue", { title: "无授权" })).rejects.toThrow(/不能直接触发/)
    const audit = JSON.stringify(store.calls.read(u.m))
    for (const actor of actors) {
      expect(audit).not.toContain(actor.marker)
      expect(audit).not.toContain(actor.token)
    }
    close()
  }
})
it("denies changed ownership, PR comments and modified literals before writes, never retries uncertain receipts", async () => {
  const { install, store } = setup(),
    a = install(0)
  await a.ready()
  const { invoke } = await a.registry()
  for (const f of ["replaced", "public", "moved", "pr", "404", "403", "401", "422", "429"]) {
    fault = f
    await expect(invoke("get_issue", { number: 1 })).rejects.toThrow(f === "429" ? /2 秒/ : /./)
  }
  fault = ""
  const invalid = await a.registry("创建 Issue，标题是「一」，正文是「二」")
  await expect(invalid.invoke("create_issue", { title: "二", body: "一" })).rejects.toThrow(/逐字/)
  const { reg, invoke: create } = await a.registry("创建 Issue，标题是「一」，正文是「二」")
  await create("create_issue", { title: "一", body: "二" })
  expect(sent.some((x) => x.includes("POST"))).toBe(false)
  fault = "bad"
  expect(await reg.commit(reg.plan()!)).toContain("待核实")
  const records = store.calls.read(a.m)
  expect(records.rows[0]!.status).toBe("unknown")
  store.calls.clear(a.m, records.revision)
  await expect(reg.commit(reg.plan()!)).rejects.toThrow()
  expect(sent.filter((s) => s.includes(" POST "))).toHaveLength(1)
  for (const f of ["pr", "archive"]) {
    fault = f
    const c = await a.registry("原文是「确认」")
    await c.invoke("add_issue_comment", { number: 1, body: "确认" })
    await expect(c.reg.commit(c.reg.plan()!)).rejects.toThrow()
  }
  expect(sent.filter((s) => s.includes(" POST "))).toHaveLength(1)
})
it("isolates directory revisions, including removal then re-addition across restart", async () => {
  const { store, policy, save, reopen, install } = setup()
  const a = install(0),
    b = install(1)
  await a.ready()
  await b.ready()
  const directory = policy.targets.github.identity.directory
  const first = directory.shift()
  save()
  expect(store.state(a.m, a.item).enabled).toBe(false)
  expect(store.state(b.m, b.item).enabled).toBe(true)
  directory.push(first)
  save()
  const m = a.item.manifest
  if (typeof m === "string" || !("target" in m)) throw Error()
  expect(reopen().resolve(m, a.m.owner)?.endpoint).not.toEqual(a.item.endpoint)
  expect(store.state(a.m, a.item).enabled).toBe(false)
  expect(store.state(b.m, b.item).enabled).toBe(true)
  first.subject = directory[0].subject
  expect(policySchema.safeParse(policy).success).toBe(false)
})
it("binds debug decisions to page, session, revision and owner, rejects replays, isolates history and clearing", async () => {
  const { store, auth, dir, install } = setup(),
    a = install(0),
    b = install(1)
  await a.ready()
  await b.ready()
  const app = Fastify()
  app.addHook("preHandler", async (req) => {
    req.sessionToken = req.headers.cookie ?? null
    req.authUser = auth.userBySession(req.sessionToken)
  })
  registerPlugins(app, auth, dir, store)
  const session = randomUUID()
  const call = (u: typeof a, path = "", data?: object, method: "GET" | "POST" | "DELETE" = data ? "POST" : "GET") =>
    app.inject({ method, url: "/api/admin/integrations/plugins" + path, headers: { cookie: u.cookie }, payload: data })
  try {
    const page = (await call(a)).json().page
    const debug = (action: string, data: object) =>
      call(a, "/" + a.id + "/debug/" + action, { revision: a.doc.revision, page, data: { session, ...data } })
    const preview = () => debug("preview", { tool: "create_issue", args: { title: "private-body" } })
    const confirmationId = (await preview()).json().confirmationId
    expect(confirmationId).toBeTruthy()
    const accept = { confirmationId, accept: true }
    expect((await debug("decision", { ...accept, session: randomUUID() })).statusCode).toBe(404)
    expect((await debug("decision", { ...accept, args: {} })).statusCode).toBe(400)
    expect(
      (
        await call(b, "/" + a.id + "/debug/decision", {
          page: (await call(b)).json().page,
          revision: b.doc.revision,
          data: { ...accept, session },
        })
      ).statusCode,
    ).toBe(404)
    expect((await call(b, "/calls/" + confirmationId)).statusCode).toBe(404)
    expect(sent.some((s) => s.includes(" POST "))).toBe(false)
    const replies = await Promise.all([debug("decision", accept), debug("decision", accept)])
    expect(replies.map((r) => r.statusCode).sort()).toEqual([200, 404])
    expect(sent.filter((s) => s.includes(" POST "))).toHaveLength(1)
    const history = await call(a, "/calls?source=debug")
    expect(history.body).not.toContain("private-body")
    expect(history.json().rows[0].status).toBe("ok")
    const clear = { page, revision: a.doc.revision, data: { callRevision: history.json().callRevision } }
    expect((await call(a, "/calls", clear, "DELETE")).statusCode).toBe(200)
    expect((await call(a, "/calls", clear, "DELETE")).statusCode).toBe(409)
    expect((await call(b, "/calls")).json().rows).toHaveLength(1)
    const stale = (await preview()).json().confirmationId
    store.toggle(a.m, a.doc, a.item, false)
    expect((await preview()).json().preview).toContain("未发送")
    store.toggle(a.m, a.doc, a.item, true)
    expect((await debug("decision", { confirmationId: stale, accept: true })).statusCode).toBe(404)
    expect(sent.filter((s) => s.includes(" POST "))).toHaveLength(1)
  } finally {
    await app.close()
  }
})
