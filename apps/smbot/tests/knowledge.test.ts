import { zipSync, strToU8 } from "fflate"
import Fastify, { type FastifyInstance } from "fastify"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { AuthService, SESSION_COOKIE } from "../src/admin/auth.js"
import { fitWorksheet, readKnowledgeUiOrigin, registerKnowledgeRoutes } from "../src/knowledge/routes.js"
import { KnowledgeService } from "../src/knowledge/service.js"
import { KnowledgeStore } from "../src/knowledge/store.js"
import { UpstreamError, type KnowledgeKind, type KnowledgeUpstream, type UpstreamDocument, type UpstreamHit } from "../src/knowledge/upstream.js"

const K = "/api/knowledge"
const A = "/api/admin/knowledge/libraries"
const ADMIN_TOKEN = "synthetic-admin-token"
const privateContent = "only the synthetic member can read this"
const forest = "shared synthetic forest playbook"
const contexts: Array<{ app: FastifyInstance; dir: string }> = []

afterEach(async () => {
  while (contexts.length) {
    const { app, dir } = contexts.pop()!
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

class FakeWeKnora implements KnowledgeUpstream {
  workspaceOrigin = "http://127.0.0.1:39101"
  readonly docs = new Map<string, Array<UpstreamDocument & { content: Buffer }>>()
  readonly calls: Array<{ op: string; kind: KnowledgeKind; id: string }> = []
  createFailure?: UpstreamError
  probeIds = { private: "1", shared: "2" }
  waitSearch?: Promise<void>
  foreignHit = false
  async probeWorkspace(kind: KnowledgeKind) { return this.probeIds[kind] }
  async createLibrary(kind: KnowledgeKind, name: string) {
    this.calls.push({ op: "create", kind, id: name })
    if (this.createFailure) throw this.createFailure
    const id = `upstream-${kind}-${this.docs.size + 1}`
    this.docs.set(id, [])
    return id
  }
  async deletePrivateLibrary(id: string, name: string) {
    this.calls.push({ op: "purge", kind: "private", id })
    expect(this.calls.some(c => c.op === "create" && c.id === name)).toBe(true)
    this.docs.delete(id)
  }
  async listDocuments(kind: KnowledgeKind, kbId: string) {
    this.calls.push({ op: "list", kind, id: kbId })
    return this.docs.get(kbId) ?? []
  }
  async uploadDocument(kind: KnowledgeKind, kbId: string, name: string, content: Buffer) {
    this.calls.push({ op: "upload", kind, id: kbId })
    const docs = this.docs.get(kbId)!
    if (docs.some((d) => d.content.equals(content))) throw new UpstreamError("duplicate_file")
    const id = `upstream-doc-${this.calls.length}`
    docs.push({ id, name, size: content.length, status: "completed", enabled: true, content })
  }
  async search(kind: KnowledgeKind, kbId: string, query: string): Promise<UpstreamHit[]> {
    this.calls.push({ op: "search", kind, id: kbId })
    if (this.waitSearch) await this.waitSearch
    if (this.foreignHit) return [{ documentId: "foreign", content: privateContent }]
    return this.docs.get(kbId)!.filter((d) => d.content.toString().includes(query))
      .map((d) => ({ documentId: d.id, content: d.content.toString() }))
  }
  async downloadDocument(kind: KnowledgeKind, documentId: string) {
    this.calls.push({ op: "download", kind, id: documentId })
    return this.document(documentId).content
  }
  async deleteDocument(kind: KnowledgeKind, documentId: string) {
    this.calls.push({ op: "delete", kind, id: documentId })
    this.document(documentId).status = "deleting"
  }
  private document(id: string) { return [...this.docs.values()].flat().find((d) => d.id === id)! }
}

async function setup({ httpsProxyIp, httpsProxyOrigin, upstream = new FakeWeKnora(), mode = "isolated", uiOrigin, consoleUrl, listenHost = "127.0.0.1" }: {
  httpsProxyIp?: string; httpsProxyOrigin?: string; upstream?: FakeWeKnora | null; mode?: "isolated" | "shared"; uiOrigin?: string; consoleUrl?: string; listenHost?: string
} = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "smbot-knowledge-test-"))
  let now = Date.now()
  const env = { SMBOT_ADMIN_PASSWORD: "synthetic-administrator-password" }
  const auth = new AuthService({ dir, now: () => now, env })
  const createMember = (username: string, firstLogin = false) => {
    const result = auth.createPlatformUser({ username, name: username, email: `${username}@example.invalid` })
    if (!result.ok) throw new Error(result.code)
    const login = `synthetic-login-${username}`
    if (!firstLogin) expect(auth.changePassword(result.user.id, result.initialPassword, login)).toBe("ok")
    const user = auth.verifyLogin(username, firstLogin ? result.initialPassword : login)!
    return { id: user.id, username, cookie: `${SESSION_COOKIE}=${auth.createSession(user.id).token}`, login }
  }
  const alice = createMember("wx990091")
  const bob = createMember("wx990092")
  const fresh = createMember("wx990093", true)
  const adminUser = auth.verifyLogin("admin", env.SMBOT_ADMIN_PASSWORD)!
  const admin = `${SESSION_COOKIE}=${auth.createSession(adminUser.id).token}`
  const file = path.join(dir, "knowledge.json")
  const service = new KnowledgeService({ store: new KnowledgeStore(file), upstream, auth, now: () => now })
  const app = Fastify({ logger: false })
  contexts.push({ app, dir })
  await registerKnowledgeRoutes(app, { service, auth, baseDir: dir, dataMode: mode, listenHost, uiOrigin, consoleUrl, httpsProxyIp, httpsProxyOrigin })
  const req = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, cookie?: string, payload?: object | Buffer, headers: Record<string, string> = {}) =>
    app.inject({ method, url, remoteAddress: "127.0.0.1", headers: { host: "127.0.0.1:31415", ...(cookie ? { cookie } : {}), ...headers }, payload })
  const upload = (lib: string, cookie: string, content: string | Buffer, filename = "排障.txt") => req("POST", `${K}/libraries/${lib}/documents`, cookie, Buffer.from(content), {
    "content-type": "application/octet-stream", "x-knowledge-filename": encodeURIComponent(filename),
  })
  const privateLibrary = async (cookie = alice.cookie) => {
    await req("POST", `${K}/libraries`, cookie, { name: "我的知识库", description: "" })
    const result = (await req("GET", `${K}/libraries`, cookie)).json()
    expect(result.private.state).toBe("ready")
    return result.private.library.id as string
  }
  const shared = async (grants: unknown[] = []) => {
    expect((await req("POST", A, admin, { name: "排障手册", description: "合成资料", grants })).statusCode).toBe(200)
    return (await req("GET", A, admin)).json().libraries[0] as { id: string; revision: number }
  }
  return { app, auth, service, upstream: upstream!, dir, file, alice, bob, fresh, admin, req, upload, privateLibrary, shared, tick: (ms: number) => { now += ms } }
}

describe("knowledge governance on the platform session boundary", () => {
  it("keeps catalog preferences per account across sessions and enforces grants and revisions", async () => {
    const { alice, bob, admin, req, auth, shared, privateLibrary, file } = await setup()
    const owned = await privateLibrary()
    const team = await shared([{ userId: alice.id, access: "read" }])
    const url = K + "/catalog-preferences"
    const get = async (cookie: string) => (await req("GET", K + "/libraries", cookie)).json().preferences
    const initial = await get(alice.cookie)
    expect(initial).toEqual({ accountId: alice.id, revision: 0, starred: [], query: "", sort: "最近更新" })
    const next = { ...initial, starred: [owned, team.id], query: "目录筛选样例", sort: "文档数量" }
    expect((await req("PUT", url, admin, next)).statusCode).toBe(403)
    expect((await req("PUT", url, bob.cookie, next)).statusCode).toBe(403)
    expect((await req("PUT", url, bob.cookie, { ...next, accountId: bob.id })).statusCode).toBe(404)
    expect((await req("PUT", url, alice.cookie, next)).statusCode).toBe(200)
    expect((await req("PUT", url, alice.cookie, next)).statusCode).toBe(409)
    const session = SESSION_COOKIE + "=" + auth.createSession(alice.id).token
    expect(await get(session)).toEqual({ ...next, revision: 1 })
    expect(await get(bob.cookie)).toEqual({ ...initial, accountId: bob.id })
    expect(readFileSync(file, "utf8")).not.toContain(next.query)
    expect((await req("PUT", A + "/" + team.id + "/grants", admin, { revision: team.revision, grants: [] })).statusCode).toBe(200)
    expect((await get(session)).starred).toEqual([owned])
    expect((await req("PUT", url, session, { ...initial, revision: 1 })).statusCode).toBe(200)
    expect(await get(session)).toEqual({ ...initial, revision: 2 })
  })

  it("rejects malformed preferences and isolates damaged preferences from the library list", async () => {
    const { alice, req, file, privateLibrary } = await setup()
    const id = await privateLibrary()
    const put = (patch: object) => req("PUT", K + "/catalog-preferences", alice.cookie, {
      accountId: alice.id, revision: 0, starred: [], query: "", sort: "名称升序", ...patch,
    })
    for (const patch of [{ starred: [id, id] }, { starred: ["other"] }, { query: "x".repeat(241) },
      { revision: -1 }, { sort: "unknown" }, { scope: "个人" }]) expect((await put(patch)).statusCode).toBe(400)
    expect((await put({})).statusCode).toBe(200)
    const storage = path.join(file + ".preferences", alice.id + ".json")
    writeFileSync(storage, "broken")
    const result = (await req("GET", K + "/libraries", alice.cookie)).json()
    expect(result.owned[0].id).toBe(id)
    expect(result.preferences).toBeNull()
    expect((await put({ revision: 1 })).statusCode).toBe(503)
    expect(readFileSync(storage, "utf8")).toBe("broken")
  })

  it("creates each member's private library and keeps it outside peer and administrator views", async () => {
    const { auth, alice, bob, admin, req, upload, privateLibrary, file, upstream } = await setup()
    const lib = await privateLibrary()
    expect((await upload(lib, alice.cookie, privateContent)).statusCode).toBe(200)
    const listed = (await req("GET", `${K}/libraries/${lib}/documents`, alice.cookie)).json().documents
    const id = listed[0].id as string
    expect(JSON.stringify(listed)).not.toContain("upstream-")
    const hit = (await req("POST", `${K}/libraries/${lib}/search`, alice.cookie, { query: "synthetic member" })).json()
    expect(hit.results).toEqual([{ documentId: id, documentName: "排障.txt", excerpt: privateContent }])
    const resource = `${K}/libraries/${lib}/documents/${id}/download`
    const downloaded = await req("GET", resource, alice.cookie)
    expect(downloaded.body).toBe(privateContent)
    expect(downloaded.headers["content-disposition"]).toMatch(/^attachment;/)
    expect(downloaded.headers["cache-control"]).toContain("no-store")
    const before = upstream.calls.length
    expect((await req("GET", A, admin)).json().libraries).toEqual([])
    const bobList = (await req("GET", `${K}/libraries`, bob.cookie)).json()
    expect(bobList.owned).toEqual([])
    expect(bobList.shared).toEqual([])
    for (const [cookie, status] of [[bob.cookie, 404], [admin, 403]] as const) {
      expect((await req("GET", resource, cookie)).statusCode).toBe(status)
      expect((await req("POST", `${K}/libraries/${lib}/search`, cookie, { query: "synthetic member" })).statusCode).toBe(status)
    }
    expect(upstream.calls).toHaveLength(before)
    const reset = auth.resetPlatformPassword(alice.id)
    expect(reset.ok).toBe(true)
    if (!reset.ok) throw new Error(reset.code)
    const taken = auth.createSession(alice.id).token
    auth.changePassword(alice.id, reset.initialPassword, "synthetic-new-login-secret", taken)
    const resetCookie = `${SESSION_COOKIE}=${taken}`
    expect((await req("GET", resource, alice.cookie)).statusCode).toBe(401)
    // 去掉独立口令后的边界：重置登录密码并以该账号登录，可以直接使用他的私人库。
    expect((await req("GET", `${K}/libraries`, resetCookie)).json().private).toMatchObject({ state: "ready", library: { id: lib } })
    expect((await req("GET", resource, resetCookie)).body).toBe(privateContent)
    const disk = readFileSync(file, "utf8")
    for (const secret of [privateContent, "排障.txt", "synthetic member"]) expect(disk).not.toContain(secret)
    expect(disk).not.toContain("passphraseHash")
    expect(upstream.calls[0]!.id).not.toContain(alice.username)
  })

  it("supports delegated maintenance without delegating ACLs; rejects stale revisions and revoked queued reads", async () => {
    const { alice, bob, auth, admin, req, upload, shared, upstream } = await setup()
    const lib = await shared([{ userId: alice.id, access: "manage" }, { userId: bob.id, access: "read" }])
    const documents = `${K}/libraries/${lib.id}/documents`
    const search = `${K}/libraries/${lib.id}/search`
    const grants = `${A}/${lib.id}/grants`
    expect((await upload(lib.id, alice.cookie, forest)).statusCode).toBe(200)
    expect((await upload(lib.id, alice.cookie, forest)).json().code).toBe("duplicate_file")
    expect((await upload(lib.id, bob.cookie, "should not enter the library")).statusCode).toBe(404)
    expect((await req("GET", documents, bob.cookie)).json().documents[0].status).toBe("completed")
    expect((await req("POST", search, bob.cookie, { query: "forest" })).json().results[0].excerpt).toBe(forest)
    expect((await req("POST", search, bob.cookie, { query: "forest", knowledge_base_ids: ["other"] })).statusCode).toBe(400)
    expect((await req("PUT", grants, alice.cookie, { revision: lib.revision, grants: [] })).statusCode).toBe(403)
    expect((await req("GET", documents, admin)).statusCode).toBe(403)
    auth.setPlatformUserEnabled(bob.id, false, 1)
    expect((await req("GET", documents, bob.cookie)).statusCode).toBe(401)
    expect((await req("PUT", grants, admin, { revision: lib.revision, grants: [{ userId: bob.id, access: "read" }] })).statusCode).toBe(400)
    let release!: () => void
    upstream.waitSearch = new Promise((resolve) => { release = resolve })
    const before = upstream.calls.length
    const inflight = Promise.resolve(req("POST", search, alice.cookie, { query: "forest" }))
    await vi.waitFor(() => expect(upstream.calls.slice(before).some((call) => call.op === "search")).toBe(true))
    expect((await req("PUT", grants, admin, { revision: lib.revision, grants: [] })).statusCode).toBe(200)
    release()
    expect((await inflight).statusCode).toBe(404)
    expect((await req("PUT", grants, admin, { revision: lib.revision, grants: [] })).json().code).toBe("revision_conflict")
    expect((await req("GET", `${K}/libraries`, alice.cookie)).json().shared).toEqual([])
  })

  it("discards an upload admitted before shared access was revoked and re-granted", async () => {
    const { alice, auth, admin, req, shared, service, upstream } = await setup()
    const grants = [{ userId: alice.id, access: "manage" }]
    const lib = await shared(grants)
    const session = alice.cookie.slice(SESSION_COOKIE.length + 1)
    const submit = service.prepareUpload({ user: auth.userBySession(session)!, session }, lib.id)
    const url = `${A}/${lib.id}/grants`
    expect((await req("PUT", url, admin, { revision: lib.revision, grants: [] })).statusCode).toBe(200)
    expect((await req("PUT", url, admin, { revision: lib.revision + 1, grants })).statusCode).toBe(200)
    await expect(submit("old.txt", Buffer.from(forest))).rejects.toMatchObject({ code: "not_found" })
    expect(upstream.calls.some((item) => item.op === "upload")).toBe(false)
  })

  it("validates the five categories before upstream creation and keeps old clients compatible", async () => {
    const { req, alice, upstream } = await setup()
    const url = K + "/libraries"
    for (const category of ["", null, ["专业知识"], "未定义", 1]) {
      expect((await req("POST", url, alice.cookie, { name: "无效", description: "", category })).statusCode).toBe(400)
    }
    expect(upstream.calls).toHaveLength(0)
    const categories = ["专业知识", "制度规范", "操作流程", "实践案例", "通用资料"]
    for (const category of categories) {
      expect((await req("POST", url, alice.cookie, { name: category, description: "", category })).statusCode).toBe(200)
    }
    expect((await req("POST", url, alice.cookie, { name: "旧客户端", description: "" })).statusCode).toBe(200)
    expect((await req("GET", url, alice.cookie)).json().owned.map((l: { category: string }) => l.category))
      .toEqual([...categories, "通用资料"])
  })

  it("lets an editor leave only their own grant, clears their star and rejects stale requests after re-sharing", async () => {
    const { alice, bob, req, privateLibrary, upload, admin } = await setup()
    const root = K + "/libraries"
    const list = async (cookie: string) => (await req("GET", root, cookie)).json()
    const id = await privateLibrary()
    const other = await privateLibrary(bob.cookie)
    const url = root + "/" + id
    const grants = [{ userId: bob.id, access: "manage" }]
    await req("PUT", url + "/sharing", alice.cookie, { revision: 1, grants })
    await upload(id, bob.cookie, privateContent)
    const docs = (await req("GET", url + "/documents", bob.cookie)).json().documents
    expect(docs).toHaveLength(1)
    const catalog = await list(bob.cookie)
    const prefs = { ...catalog.preferences, starred: [other, id], query: "交接", sort: "名称升序" }
    expect((await req("PUT", K + "/catalog-preferences", bob.cookie, prefs)).statusCode).toBe(200)
    const input = { revision: catalog.shared[0].leaveRevision }
    const leave = url + "/leave"
    expect((await req("POST", leave, undefined, input)).statusCode).toBe(401)
    expect((await req("POST", leave, admin, input)).statusCode).toBe(403)
    expect((await req("POST", leave, alice.cookie, input)).statusCode).toBe(404)
    expect((await req("POST", leave, bob.cookie, { ...input, userId: alice.id })).statusCode).toBe(400)
    expect((await req("POST", leave, bob.cookie, { revision: "bad" })).statusCode).toBe(400)
    expect((await req("POST", leave, bob.cookie, input)).statusCode).toBe(200)
    expect(await list(bob.cookie)).toMatchObject({ shared: [], trash: [], preferences: { starred: [other], query: prefs.query, sort: prefs.sort } })
    expect(await list(alice.cookie)).toMatchObject({ owned: [{ id, sharedCount: 0 }], trash: [] })
    expect((await req("GET", url + "/documents", alice.cookie)).json().documents).toEqual(docs)
    expect((await req("GET", url + "/documents", bob.cookie)).statusCode).toBe(404)
    expect((await upload(id, bob.cookie, "no")).statusCode).toBe(404)
    expect((await req("POST", leave, bob.cookie, input)).statusCode).toBe(404)
    expect((await req("PUT", url + "/sharing", alice.cookie, { revision: 2, grants })).statusCode).toBe(409)
    expect((await req("PUT", url + "/sharing", alice.cookie, { revision: 3, grants })).statusCode).toBe(200)
    expect((await req("POST", leave, bob.cookie, input)).statusCode).toBe(409)
    expect(await list(bob.cookie)).toMatchObject({ shared: [{ id }], preferences: { starred: [other] } })
    expect((await req("GET", url + "/documents", bob.cookie)).json().documents).toEqual(docs)
  })

  it("lets a reader leave a team library without changing another member's access", async () => {
    const { alice, bob, req, shared, admin } = await setup()
    const editor = { userId: bob.id, access: "manage" }
    const team = await shared([{ userId: alice.id, access: "read" }, editor])
    const root = K + "/libraries"
    const url = root + "/" + team.id
    const input = { revision: (await req("GET", root, alice.cookie)).json().shared[0].leaveRevision }
    expect((await req("POST", url + "/leave", bob.cookie, input)).statusCode).toBe(409)
    expect((await req("POST", url + "/leave", alice.cookie, input)).statusCode).toBe(200)
    expect((await req("GET", url + "/documents", alice.cookie)).statusCode).toBe(404)
    expect((await req("GET", root, bob.cookie)).json().shared).toMatchObject([{ id: team.id, canManage: true }])
    expect((await req("GET", A, admin)).json().libraries[0]).toMatchObject({ grants: [editor], revision: team.revision + 1 })
  })

  it("restricts trash to the owner, closes every access path and restores the original documents and grants", async () => {
    const { alice, bob, req, privateLibrary, upload, admin, shared, upstream } = await setup()
    const id = await privateLibrary()
    const root = K + "/libraries"
    const url = root + "/" + id
    const list = async (cookie = alice.cookie) => (await req("GET", root, cookie)).json()
    const before = (await list()).owned[0]
    await upload(id, alice.cookie, privateContent)
    const grants = [{ userId: bob.id, access: "manage" }]
    await req("PUT", url + "/sharing", alice.cookie, { revision: 1, grants })
    const docs = (await req("GET", url + "/documents", bob.cookie)).json().documents
    expect(docs).toHaveLength(1)
    const input = { revision: (await list()).owned[0].trashRevision }
    const trash = url + "/trash"
    expect((await req("POST", trash, undefined, input)).statusCode).toBe(401)
    expect((await req("POST", trash, admin, input)).statusCode).toBe(403)
    expect((await req("POST", trash, bob.cookie, input)).statusCode).toBe(404)
    expect((await req("POST", trash, alice.cookie, { ...input, deletedAt: 1 })).statusCode).toBe(400)
    expect((await req("POST", trash, alice.cookie, { revision: before.trashRevision })).statusCode).toBe(409)
    const team = await shared()
    expect((await req("POST", root + "/" + team.id + "/trash", alice.cookie, input)).statusCode).toBe(404)
    expect((await req("POST", trash, alice.cookie, input)).statusCode).toBe(200)
    const deleted = await list()
    expect(deleted).toMatchObject({ private: { state: "unavailable" }, owned: [], trash: [{ id, remainingDays: 30, sharedCount: 1 }] })
    expect(await list(bob.cookie)).toMatchObject({ shared: [], trash: [] })
    expect((await req("GET", url + "/sharing", alice.cookie)).statusCode).toBe(404)
    expect((await req("PUT", url, alice.cookie, { revision: before.infoRevision, name: "X", category: "操作流程", description: "" })).statusCode).toBe(404)
    for (const user of [alice, bob]) {
      expect((await req("GET", url + "/documents", user.cookie)).statusCode).toBe(404)
      expect((await upload(id, user.cookie, "no")).statusCode).toBe(404)
    }
    const restore = { revision: deleted.trash[0].trashRevision }
    expect((await req("POST", url + "/restore", bob.cookie, restore)).statusCode).toBe(404)
    expect((await req("POST", url + "/restore", alice.cookie, restore)).statusCode).toBe(200)
    expect((await req("POST", trash, alice.cookie, input)).statusCode).toBe(409)
    expect((await list()).trash).toEqual([])
    expect((await list(bob.cookie)).shared).toMatchObject([{ id, canManage: true }])
    expect((await req("GET", url + "/documents", bob.cookie)).json().documents).toEqual(docs)
    expect(upstream.calls.some(c => c.op === "purge")).toBe(false)
  })

  it("rejects an admitted upload after a trash and restore cycle and fails closed on invalid deletion times", async () => {
    const { alice, auth, req, service, privateLibrary, file } = await setup()
    const id = await privateLibrary()
    const session = auth.createSession(alice.id).token
    const upload = service.prepareUpload({ session, user: auth.userBySession(session)! }, id)
    const root = K + "/libraries"
    for (const [action, section] of [["trash", "owned"], ["restore", "trash"]] as const) {
      const revision = (await req("GET", root, alice.cookie)).json()[section][0].trashRevision
      expect((await req("POST", root + "/" + id + "/" + action, alice.cookie, { revision })).statusCode).toBe(200)
    }
    await expect(upload("old.txt", Buffer.from("old"))).rejects.toThrow("not_found")
    const state = JSON.parse(readFileSync(file, "utf8"))
    for (const deletedAt of [0, -1, null, "yesterday", true]) {
      state.libraries[0].deletedAt = deletedAt
      writeFileSync(file, JSON.stringify(state))
      expect((await req("GET", root, alice.cookie)).statusCode).toBe(503)
      await expect(service.purgeExpired()).rejects.toThrow("knowledge_unavailable")
    }
  })

  it("retains trash for 30 days, blocks duplicate restores and retries cleanup after outages and restarts", async () => {
    const { alice, req, privateLibrary, auth, file, tick, upstream, service } = await setup()
    const id = await privateLibrary()
    const root = K + "/libraries"
    const list = async () => (await req("GET", root, alice.cookie)).json()
    const url = root + "/" + id
    const revision = (await list()).owned[0].trashRevision
    await req("POST", url + "/trash", alice.cookie, { revision })
    const restore = { revision: (await list()).trash[0].trashRevision }
    const next = await privateLibrary()
    expect((await req("POST", url + "/restore", alice.cookie, restore)).json().code).toBe("library_exists")
    tick(30 * 86400000 - 1)
    await service.purgeExpired()
    expect(upstream.docs.size).toBe(2)
    alice.cookie = SESSION_COOKIE + "=" + auth.createSession(alice.id).token
    expect((await list()).trash[0].remainingDays).toBe(1)
    tick(1)
    expect((await req("POST", url + "/restore", alice.cookie, restore)).statusCode).toBe(404)
    expect((await list()).trash).toEqual([])
    upstream.probeIds.private = "3"
    await expect(service.purgeExpired()).rejects.toThrow()
    expect(upstream.calls.some(c => c.op === "purge")).toBe(false)
    upstream.probeIds.private = "1"
    vi.spyOn(upstream, "deletePrivateLibrary").mockRejectedValueOnce(new Error("timeout"))
    await expect(service.purgeExpired()).rejects.toThrow()
    const store = new KnowledgeStore(file)
    expect(store.read().find(row => row.id === id)).toMatchObject({ purging: true })
    const restart = new KnowledgeService({ auth, upstream, store, now: () => Date.now() + 31 * 86400000 })
    await restart.purgeExpired()
    await restart.purgeExpired()
    expect(store.read().map(row => row.id)).toEqual([next])
    expect([...upstream.docs.keys()]).toEqual(["upstream-private-2"])
  })

  it("edits a legacy personal library in place without changing documents, grants or stars", async () => {
    const { alice, bob, req, privateLibrary, upload, upstream, file } = await setup()
    const id = await privateLibrary()
    const root = K + "/libraries"
    const url = root + "/" + id
    const catalog = async () => (await req("GET", root, alice.cookie)).json()
    const before = await catalog()
    const revision = before.owned[0].infoRevision
    expect(revision).toMatch(/^[a-f0-9]{64}$/)
    expect(before.owned[0].category).toBe("通用资料")
    expect((await upload(id, alice.cookie, privateContent)).statusCode).toBe(200)
    const documents = (await req("GET", url + "/documents", alice.cookie)).json().documents
    expect(documents).toHaveLength(1)
    expect((await req("PUT", K + "/catalog-preferences", alice.cookie, { ...before.preferences, starred: [id] })).statusCode).toBe(200)
    const grants = [{ userId: bob.id, access: "manage" }]
    expect((await req("PUT", url + "/sharing", alice.cookie, { revision: 1, grants })).statusCode).toBe(200)
    const original = new KnowledgeStore(file).read()[0]
    const calls = upstream.calls.length
    const fields = { name: "值班手册", description: "日常交接", category: "操作流程" }
    const save = (changes: object) => req("PUT", url, alice.cookie, { ...fields, revision, ...changes })
    expect((await save({ name: " 值班手册 ", description: " 日常交接 " })).statusCode).toBe(200)
    expect(upstream.calls).toHaveLength(calls)
    expect(new KnowledgeStore(file).read()).toEqual([{ ...original, ...fields }])
    expect((await save({ name: "过期修改" })).json().code).toBe("revision_conflict")
    const updated = await catalog()
    expect(updated.owned).toMatchObject([{ id, ...fields, sharedCount: 1 }])
    expect(updated.owned[0].infoRevision).not.toBe(revision)
    expect(updated.preferences.starred).toEqual([id])
    const shared = (await req("GET", root, bob.cookie)).json().shared
    expect(shared).toMatchObject([{ id, ...fields, canManage: true }])
    expect(shared[0]).not.toHaveProperty("infoRevision")
    expect((await req("GET", url + "/documents", bob.cookie)).json().documents).toEqual(documents)
    expect((await save({ revision: updated.owned[0].infoRevision, description: "" })).statusCode).toBe(200)
    expect((await catalog()).owned[0].description).toBe("")
  })

  it("refuses metadata edits by collaborators and invalid or duplicate edits without writing", async () => {
    const { alice, bob, admin, req, privateLibrary, shared, file } = await setup()
    const root = K + "/libraries"
    const id = await privateLibrary()
    const url = root + "/" + id
    const team = await shared([{ userId: alice.id, access: "manage" }])
    const revision = (await req("GET", root, alice.cookie)).json().owned[0].infoRevision
    const input = { revision, name: "交接", description: "", category: "制度规范" }
    expect((await req("PUT", url, undefined, input)).statusCode).toBe(401)
    expect((await req("PUT", url, admin, input)).statusCode).toBe(403)
    expect((await req("PUT", root + "/" + team.id, alice.cookie, input)).statusCode).toBe(404)
    for (const [index, access] of ["read", "manage"].entries()) {
      const grants = [{ userId: bob.id, access }]
      expect((await req("PUT", url + "/sharing", alice.cookie, { revision: index + 1, grants })).statusCode).toBe(200)
      expect((await req("PUT", url, bob.cookie, input)).statusCode).toBe(404)
    }
    expect((await req("POST", root, alice.cookie, { name: "FAQ", description: "" })).statusCode).toBe(200)
    const before = readFileSync(file, "utf8")
    for (const invalid of [{ name: " " }, { name: "长".repeat(81) }, { description: "长".repeat(241) },
      { category: "其他" }, { category: null }, { grants: [] }, { ownerId: bob.id }, { revision: 1 }, { revision: undefined }]) {
      expect((await req("PUT", url, alice.cookie, { ...input, ...invalid })).statusCode).toBe(400)
    }
    expect((await req("PUT", url, alice.cookie, { ...input, name: " faq " })).json().code).toBe("library_exists")
    expect(readFileSync(file, "utf8")).toBe(before)
  })

  it("opens without writing, shares one of several libraries and rejects stale or delegated grants", async () => {
    const { alice, bob, req, upload, upstream, admin } = await setup()
    const url = K + "/libraries"
    expect((await req("GET", url, alice.cookie)).json().owned).toEqual([])
    expect(upstream.calls).toHaveLength(0)
    const create = (name: string) => req("POST", url, alice.cookie, { name, description: "" })
    const one = (await create("一")).json().id
    const two = (await req("POST", url, alice.cookie, { name: "二", description: "", category: "操作流程" })).json().id
    expect((await create("一")).statusCode).toBe(409)
    expect((await req("GET", url, alice.cookie)).json().owned).toHaveLength(2)
    const acl = url + "/" + two + "/sharing"
    const share = (revision: number, access?: string) => req("PUT", acl, alice.cookie,
      { revision, grants: access ? [{ userId: bob.id, access }] : [] })
    expect((await share(1, "read")).statusCode).toBe(200)
    expect((await req("GET", url, bob.cookie)).json().shared).toMatchObject([{ id: two, canManage: false, category: "操作流程" }])
    expect((await req("GET", url, alice.cookie)).json().owned[1]).toMatchObject({ category: "操作流程", sharedCount: 1 })
    expect((await upload(two, bob.cookie, privateContent)).statusCode).toBe(404)
    expect((await share(1, "manage")).statusCode).toBe(409)
    expect((await share(2, "manage")).statusCode).toBe(200)
    expect((await upload(two, bob.cookie, privateContent)).statusCode).toBe(200)
    expect((await upload(one, bob.cookie, privateContent)).statusCode).toBe(404)
    expect((await req("PUT", acl, bob.cookie, { revision: 3, grants: [] })).statusCode).toBe(404)
    expect((await req("GET", "/api/admin/knowledge/overview", admin)).json()).toMatchObject({ total: 2, shared: 1, personal: 1 })
    expect((await share(3)).statusCode).toBe(200)
    expect((await req("GET", url, bob.cookie)).json().shared).toEqual([])
    expect((await req("GET", url, alice.cookie)).json().owned[1]).toMatchObject({ category: "操作流程", sharedCount: 0 })
    expect((await req("GET", url + "/" + two + "/documents", bob.cookie)).statusCode).toBe(404)
    expect(upstream.calls.filter(call => call.op === "create")).toHaveLength(2)
  })

  it("reports actual bindings without model-list access and only accepts a safe configuration link", async () => {
    const consoleUrl = "http://127.0.0.1:8081/platform/settings?section=models"
    const { req, upstream, admin, privateLibrary, alice } = await setup({ consoleUrl })
    await privateLibrary()
    Object.assign(upstream, {
      models: async () => { throw new Error("denied") },
      stats: async () => new Map([[upstream.docs.keys().next().value!, { count: 3, updated: "2026-12-21", embeddingBound: true, generationBound: false }]]),
    })
    const overview = "/api/admin/knowledge/overview"
    const status = (await req("GET", overview, admin)).json()
    expect(status).toMatchObject({ connected: true, consoleUrl, documents: 3, bindings: { embedding: true, generation: false } })
    expect(status.models).toBeUndefined()
    expect((await req("GET", K + "/libraries", alice.cookie)).body).not.toContain("Bound")
    for (const bad of [consoleUrl, "https://example.invalid/settings?token=example"]) {
      const other = await setup({ consoleUrl: bad, mode: "shared", uiOrigin: "https://example.invalid" })
      const r = await other.req("GET", overview, other.admin, undefined, { host: "example.invalid", "x-forwarded-proto": "https" })
      expect(r.statusCode).toBe(200)
      expect(r.json().consoleUrl).toBeUndefined()
    }
  })

  it("keeps Wiki progress optional, scoped and independent from document availability", async () => {
    const { alice, bob, req, upstream, privateLibrary, tick } = await setup()
    const id = await privateLibrary()
    const docs = upstream.docs.values().next().value!
    for (const enabled of [true, false]) docs.push({ id: "doc-" + docs.length, name: "资料", size: 4,
      content: Buffer.from("test"), enabled, status: "finalizing" })
    const timeline = vi.fn(async () => ({ wikiProgress: "running" }))
    Object.assign(upstream, { timeline })
    const url = K + "/libraries/" + id + "/documents"
    const list = async () => (await req("GET", url, alice.cookie)).json().documents
    expect((await req("GET", url, bob.cookie)).statusCode).not.toBe(200)
    expect(timeline).not.toHaveBeenCalled()
    await list()
    const result = await list()
    expect(result[0]).toMatchObject({ searchable: true, status: "finalizing", wikiProgress: "running" })
    expect(result[1].searchable).toBe(false)
    expect(result[1].wikiProgress).toBeUndefined()
    expect(timeline).toHaveBeenCalledTimes(1)
    timeline.mockRejectedValue(new Error("offline"))
    tick(70_000)
    await list()
    expect((await list())[0].wikiProgress).toBeUndefined()
    docs[0]!.status = "completed"
    expect((await list())[0]).toMatchObject({ searchable: true, status: "completed" })
    expect(timeline).toHaveBeenCalledTimes(2)
  })

  it("does not wait for slow Wiki traces or let them overwrite completed documents", async () => {
    const { alice, req, upstream, privateLibrary } = await setup()
    const id = await privateLibrary()
    const docs = upstream.docs.values().next().value!
    for (let i = 0; i < 5; i++) docs.push({ id: "doc-" + i, name: "资料", size: 4,
      content: Buffer.from("test"), enabled: true, status: "finalizing" })
    let finish!: () => void
    const wait = new Promise<void>(resolve => { finish = resolve })
    const timeline = vi.fn(async () => { await wait; return { wikiProgress: "running" } })
    Object.assign(upstream, { timeline })
    const list = async () => (await req("GET", K + "/libraries/" + id + "/documents", alice.cookie)).json().documents
    expect(await list()).toHaveLength(5)
    expect(await list()).toHaveLength(5)
    expect(timeline).toHaveBeenCalledTimes(3)
    docs[0]!.status = "completed"
    await list()
    finish()
    await new Promise(resolve => setImmediate(resolve))
    const updated = await list()
    expect(updated[0].wikiProgress).toBeUndefined()
    expect(updated[1].wikiProgress).toBe("running")
    expect(timeline).toHaveBeenCalledTimes(5)
  })

  it("returns enabled hits during Wiki enrichment and prioritizes literal matches within the authorized results", async () => {
    const { alice, req, upstream, privateLibrary } = await setup()
    const id = await privateLibrary()
    const docs = upstream.docs.values().next().value!
    const examples = [
      { status: "completed", name: "语义相关", enabled: true },
      { status: "finalizing", name: "青竹记录簿", enabled: true },
      { status: "finalizing", name: "已禁用", enabled: false },
      { status: "processing", name: "处理中", enabled: true },
      { status: "completed", name: "停用", enabled: false },
    ] as const
    for (const [i, entry] of examples.entries()) docs.push({ ...entry, id: "doc-" + i, size: 4, content: Buffer.from(entry.name) })
    upstream.search = async () => docs.map(d => ({ documentId: d.id, content: d.name }))
    const results = (await req("POST", K + "/libraries/" + id + "/search", alice.cookie, { query: "青竹" })).json().results
    expect(results.map((hit: { excerpt: string }) => hit.excerpt)).toEqual(["青竹记录簿", "语义相关"])
  })

  it("fits a short worksheet but respects hidden sheets, print settings and long tables", () => {
    const fit = (book: string, dimension = "A1:C3", setup = "") => fitWorksheet(Buffer.from(zipSync({
      "xl/workbook.xml": strToU8(book),
      "xl/worksheets/sheet1.xml": strToU8('<dimension ref="' + dimension + '"/>' + setup),
    })))
    expect(fit('<sheet name="计划"/>', "A1:C3", "<pageSetUpPr/>")).toBe(true)
    expect(fit('<sheet state="veryHidden"/>')).toBe(false)
    expect(fit('<sheet name="计划"/>', "A1:B220")).toBe(false)
    expect(fit('<sheet name="计划"/>', "A1:C3", "<pageSetup/>")).toBe(false)
  })

  it("accepts matching Office packages and excludes linked data and masquerading macros", async () => {
    const { alice, upload, privateLibrary } = await setup()
    const id = await privateLibrary()
    const send = (file: string, part: string, extra = {}) => upload(id, alice.cookie, Buffer.from(zipSync({
      "[Content_Types].xml": strToU8("<Types/>"), [part]: strToU8("<main/>"), ...extra,
    })), file)
    expect((await send("sample.xlsx", "word/document.xml")).statusCode).toBe(400)
    expect((await send("sample.xlsx", "xl/workbook.xml", { "xl/vbaProject.bin": strToU8("test") })).statusCode).toBe(400)
    expect((await send("sample.docx", "word/document.xml", {
      "word/_rels/document.xml.rels": strToU8('<Relationship Type="image" TargetMode="External"/>'),
    })).statusCode).toBe(400)
    expect((await send("sample.xlsx", "xl/workbook.xml")).statusCode).toBe(200)
    expect((await send("sample.pptx", "ppt/presentation.xml")).statusCode).toBe(200)
  })

  it("checks identifiers against scoped source text when vectors return a neighbouring code", async () => {
    const { alice, req, upstream, privateLibrary, upload } = await setup()
    const id = await privateLibrary()
    await upload(id, alice.cookie, "demo")
    const doc = upstream.docs.values().next().value![0]!
    upstream.search = async () => [{ documentId: doc.id, content: "QZ-536B Batch 22" }]
    Object.assign(upstream, { chunks: async () => ({ content: "交接 XZ7426，Batch 24，Batch 02" }) })
    const search = async (query: string) => (await req("POST", K + "/libraries/" + id + "/search", alice.cookie, { query })).json().results
    expect(await search("QZ-536A")).toEqual([])
    expect(await search("XZ7426")).toMatchObject([{ excerpt: expect.stringContaining("XZ7426") }])
    for (const q of ["Ｂａｔｃｈ　２４", "Batch 2"]) expect((await search(q))[0].excerpt).toContain("Batch 24")
    expect(await search("Batch 4")).toEqual([])
  })

  it("guards metadata, summary, cancellation and timeline by document, role and version", async () => {
    const { alice, bob, req, upstream, shared, upload } = await setup()
    const lib = await shared([{ userId: alice.id, access: "manage" }, { userId: bob.id, access: "read" }])
    await upload(lib.id, alice.cookie, "demo")
    const root = K + "/libraries/" + lib.id + "/documents"
    const get = async (cookie = alice.cookie) => (await req("GET", root, cookie)).json().documents[0]
    const doc = upstream.docs.values().next().value![0]!
    const quality = vi.fn(async (_kind, _kb, _id, command) => { if (command.action === "metadata") doc.meta = command.value })
    const timeline = vi.fn(async () => ({ attempt: 1, latest: 2 }))
    Object.assign(upstream, { quality, timeline })
    const { id, qualityRevision: revision } = await get()
    const path = root + "/" + id
    expect(revision).toMatch(/^[a-f0-9]{64}$/)
    const value = { 部门: "交付", 批次: 10, 复核: false, 备注: null }
    const input = { action: "metadata", revision, value }
    const put = (data: object) => req("PUT", path + "/quality", alice.cookie, data)
    expect((await req("PUT", path + "/quality", bob.cookie, input)).statusCode).toBe(404)
    for (const invalid of [{ x: [] }, { x: "测".repeat(334) }, { " a": 1 }, { constructor: true }])
      expect((await put({ ...input, value: invalid })).statusCode).toBe(400)
    expect((await put(input)).statusCode).toBe(200)
    expect(await get(bob.cookie)).toMatchObject({ meta: value })
    expect((await get(bob.cookie)).qualityRevision).toBeUndefined()
    expect((await put(input)).statusCode).toBe(409)
    const update = async (action: string, value?: string) => put({ action, value, revision: (await get()).qualityRevision })
    expect((await update("cancel")).statusCode).toBe(409)
    expect((await update("summary", "新摘要")).statusCode).toBe(200)
    expect((await update("regenerate")).statusCode).toBe(200)
    doc.status = "processing"
    expect((await update("summary", "覆盖")).statusCode).toBe(409)
    expect((await update("cancel")).statusCode).toBe(200)
    expect(quality).toHaveBeenCalledTimes(4)
    expect((await req("GET", path + "/timeline?attempt=1", bob.cookie)).json()).toMatchObject({ latest: 2 })
    expect(timeline).toHaveBeenCalledWith("shared", expect.any(String), doc.id, 1)
    expect((await req("GET", path + "/timeline?attempt=-1", bob.cookie)).statusCode).toBe(400)
    doc.name = "source.pdf"
    doc.content = Buffer.from("%PDF-1.7 test")
    expect((await req("GET", path + "/preview", bob.cookie)).body).toBe("%PDF-1.7 test")
    doc.name = "spoof.docx"
    expect((await req("GET", path + "/preview", bob.cookie)).statusCode).toBe(400)
  })

  it("prefers the actual OCR batch to a summary range and isolates the matching image", async () => {
    const { alice, req, upstream, privateLibrary, upload } = await setup()
    const id = await privateLibrary()
    await upload(id, alice.cookie, "demo")
    const doc = upstream.docs.values().next().value![0]!
    doc.name = "演练.docx"
    doc.summary = "涵盖 Batch 01 至 Batch 24"
    const blocks = ["Batch 01 18", "Batch 02 12", "Batch 24 19"].map(text => ({ text, kind: "ocr" }))
    Object.assign(upstream, { chunks: async () => ({ content: blocks.map(b => b.text).join(" "), blocks }) })
    const find = async (query: string) => (await req("POST", K + "/libraries/" + id + "/search", alice.cookie, { query })).json().results
    expect(await find("Batch 2")).toMatchObject([{ excerpt: "Batch 02 12" }])
    expect(await find("Ｂａｔｃｈ　２４")).toMatchObject([{ excerpt: "Batch 24 19" }])
  })

  it("fills a semantic miss from an authorised OCR hit without leaking image handles or disabled results", async () => {
    const { alice, req, upstream, privateLibrary, upload } = await setup()
    const id = await privateLibrary()
    await upload(id, alice.cookie, "demo")
    const doc = upstream.docs.values().next().value![0]!
    doc.name = "演练.docx"
    const image = { document: doc.id, url: "resource://private", ocr: "Batch 24", enabled: true, caption: "图表", id: "internal" }
    const gallery = vi.fn(async () => ({ total: 1, images: [image] }))
    Object.assign(upstream, { gallery })
    upstream.search = async () => Array.from({ length: 12 }, (_, i) => ({ documentId: doc.id, content: "similar " + i }))
    const search = () => req("POST", K + "/libraries/" + id + "/search", alice.cookie, { query: "batch 24" })
    const response = await search()
    expect(response.json().results).toHaveLength(1)
    expect(response.json().results[0].excerpt).toContain("Batch 24")
    expect(response.body).not.toContain(image.url)
    image.enabled = false
    expect((await search()).json().results).toEqual([])
    image.document = "foreign"
    image.enabled = true
    expect((await search()).statusCode).toBe(503)
  })

  it("finds literal text independently of retrieval, paginates and excludes unavailable sources", async () => {
    const { alice, bob, req, upstream, privateLibrary } = await setup()
    const id = await privateLibrary()
    const url = K + "/libraries/" + id + "/literal"
    const docs = upstream.docs.values().next().value!
    for (const name of ["关闭", "资料", "手册"]) docs.push({
      name, id: "doc-" + docs.length, size: 8, status: "finalizing", content: Buffer.from("demo"),
      enabled: name !== "关闭", manual: name === "手册",
    })
    Object.assign(upstream, {
      search: async () => { throw Error("unavailable") },
      chunks: async (_: string, kb: string, doc: string, page: number) => {
        expect(doc).toBe("doc-1")
        return { content: page === 7 ? "编号 ABC-7" : "无", more: page < 7 }
      },
      article: async () => ({ content: "abc-7 手册", revision: 1 }),
    })
    const query = "abc-7"
    expect((await req("POST", url, bob.cookie, { query })).statusCode).toBe(404)
    expect((await req("POST", url, alice.cookie, { query, page: -1 })).statusCode).toBe(400)
    const first = (await req("POST", url, alice.cookie, { query })).json()
    expect(first).toMatchObject({ results: [], total: 2, checked: 0, next: { page: 7 } })
    const last = (await req("POST", url, alice.cookie, { query, ...first.next })).json()
    expect(last).toMatchObject({ checked: 2, next: null, results: [
      { documentName: "资料", excerpt: "编号 ABC-7", part: 7 }, { documentName: "手册", excerpt: "abc-7 手册" },
    ] })
    expect(JSON.stringify(last)).not.toContain("doc-1")
    docs.pop()
    expect((await req("POST", url, alice.cookie, { query, ...first.next })).statusCode).toBe(409)
  })

  it("serves only inline figures from the selected document page, without exposing storage handles", async () => {
    const { alice, bob, req, upstream, shared, upload } = await setup()
    const lib = await shared([{ userId: alice.id, access: "manage" }])
    await upload(lib.id, alice.cookie, "manual")
    const doc = upstream.docs.values().next().value![0]!
    doc.name = "图册.docx"
    doc.updated = "2026-12-26T13:00:00Z"
    const ref = "resource://" + "a".repeat(22)
    const image = vi.fn(async () => ({ body: Buffer.from("chart"), mime: "image/png" }))
    const chunks = vi.fn(async (_k: string, _b: string, _d: string, page: number) =>
      ({ content: page === 1 ? "第一组\n![](" + ref + ")" : "第二组", more: page === 1 }))
    Object.assign(upstream, { image, chunks })
    const root = K + "/libraries/" + lib.id + "/documents"
    const url = root + "/" + (await req("GET", root, alice.cookie)).json().documents[0].id
    const article = await req("GET", url + "/article", alice.cookie)
    expect(article.body).not.toContain(ref)
    const key = /figure:([a-f0-9]{64})/.exec(article.json().content)![1]
    const read = (page: number, figure = key, user = alice) => req("POST", url + "/figure", user.cookie, { page, figure })
    expect((await read(1, ref)).statusCode).toBe(404)
    expect((await read(1, key, bob)).statusCode).toBe(404)
    expect((await read(2)).statusCode).toBe(409)
    expect((await read(1)).body).toBe("chart")
    expect(chunks).toHaveBeenCalledTimes(2)
    doc.updated = "2026-12-26T13:01:00Z"
    chunks.mockResolvedValueOnce({ content: "new version", more: false })
    expect((await read(1)).statusCode).toBe(409)
    doc.status = "deleting"
    expect((await read(1)).statusCode).toBe(404)
    expect(image).toHaveBeenCalledExactlyOnceWith("shared", [...upstream.docs.keys()][0], ref)
  })

  it("requires a current revision to rebuild completed knowledge and rejects stale or in-flight requests", async () => {
    const { alice, bob, req, upstream, shared, upload } = await setup()
    const lib = await shared([{ userId: alice.id, access: "manage" }, { userId: bob.id, access: "read" }])
    await upload(lib.id, alice.cookie, "sample")
    const root = K + "/libraries/" + lib.id + "/documents"
    const read = async () => (await req("GET", root, alice.cookie)).json().documents[0]
    const { id, rebuildRevision } = await read()
    expect(rebuildRevision).toMatch(/^[0-9a-f]{64}$/)
    const send = (revision: string, user = alice) => req("POST", root + "/" + id + "/reparse", user.cookie, { revision })
    const doc = upstream.docs.values().next().value![0]!
    const reparse = vi.fn(async () => { doc.status = "processing" })
    Object.assign(upstream, { reparse })
    expect((await send(rebuildRevision, bob)).statusCode).toBe(404)
    doc.updated = "2026-12-26T12:00:00Z"
    expect((await send(rebuildRevision)).statusCode).toBe(409)
    const fresh = (await read()).rebuildRevision
    expect((await send(fresh)).statusCode).toBe(200)
    expect((await send(fresh)).statusCode).toBe(409)
    expect((await read()).rebuildRevision).toBeUndefined()
    expect(reparse).toHaveBeenCalledOnce()
  })

  it("only editors can reparse a failed document and the current state is checked on every request", async () => {
    const { alice, bob, req, upstream, shared, upload } = await setup()
    const lib = await shared([{ userId: alice.id, access: "manage" }, { userId: bob.id, access: "read" }])
    await upload(lib.id, alice.cookie, "sample content")
    const root = K + "/libraries/" + lib.id + "/documents"
    const endpoint = root + "/" + (await req("GET", root, alice.cookie)).json().documents[0].id + "/reparse"
    const doc = upstream.docs.values().next().value![0]!
    doc.status = "failed"
    Object.assign(upstream, { reparse: async () => { doc.status = "processing" } })
    expect((await req("POST", endpoint, bob.cookie, {})).statusCode).toBe(404)
    expect((await req("POST", endpoint, alice.cookie, {})).statusCode).toBe(200)
    expect((await req("POST", endpoint, alice.cookie, {})).statusCode).toBe(409)
  })

  it("requires an explicit, authorised image reparse on an idle uploaded file", async () => {
    const { alice, bob, req, upstream, shared, upload } = await setup()
    const lib = await shared([{ userId: alice.id, access: "manage" }, { userId: bob.id, access: "read" }])
    await upload(lib.id, alice.cookie, "sample")
    const doc = upstream.docs.values().next().value![0]!
    const reparse = vi.fn(async () => { doc.status = "processing" })
    Object.assign(upstream, { reparse, imageModelAvailable: () => true })
    const root = K + "/libraries/" + lib.id + "/documents"
    const url = root + "/" + (await req("GET", root, alice.cookie)).json().documents[0].id + "/reparse"
    const send = (payload: object) => req("POST", url, alice.cookie, payload)
    expect((await send({ images: true })).statusCode).toBe(409)
    doc.name = "手册.docx"
    expect((await req("POST", url, bob.cookie, { images: true })).statusCode).toBe(404)
    expect((await send({ images: true, model: "other" })).statusCode).toBe(400)
    expect((await send({ images: "true" })).statusCode).toBe(400)
    expect((await send({})).statusCode).toBe(409)
    doc.status = "finalizing"
    expect((await send({ images: true })).statusCode).toBe(409)
    doc.status = "completed"
    expect((await send({ images: true })).statusCode).toBe(200)
    expect((await send({ images: true })).statusCode).toBe(409)
    expect(reparse).toHaveBeenCalledExactlyOnceWith("shared", [...upstream.docs.keys()][0], doc.id, true)
  })

  it("checks web and folder import permissions, invalid inputs and partial success", async () => {
    const { alice, bob, req, upstream, privateLibrary } = await setup()
    const base = K + "/libraries/" + await privateLibrary()
    const url = "https://example.org/page"
    const imported: string[] = []
    Object.assign(upstream, {
      importWeb: async (_k: string, _id: string, value: string) => { imported.push(value); return "created" },
      move: async () => { throw Error("temporary outage") },
    })
    expect((await req("POST", base + "/web", bob.cookie, { url })).statusCode).toBe(404)
    for (const address of ["file:///demo", "http://localhost/", "http://127.0.0.1/", "https://a@example.org", "http://[::1]/"]) {
      expect((await req("POST", base + "/web", alice.cookie, { url: address })).statusCode).toBe(400)
    }
    for (const folder of ["../team", "a//b", "a\\b", "a/./b", "a\r\nb"]) {
      const headers = { "content-type": "application/octet-stream", "x-knowledge-filename": "test.txt", "x-knowledge-folder": encodeURIComponent(folder) }
      expect((await req("POST", base + "/documents", alice.cookie, Buffer.from("body"), headers)).statusCode).toBe(400)
    }
    expect((await req("POST", base + "/web", alice.cookie, { url, folder: "运营/交接" })).json()).toEqual({ ok: true, unfiled: true })
    expect(imported).toEqual([url])
  })

  it("waits for indexing before moving an article and rechecks its folder after waiting", async () => {
    const { alice, req, upstream, privateLibrary } = await setup()
    const id = await privateLibrary()
    const root = K + "/libraries/" + id
    const doc = { id: "doc", name: "手册", size: 4, content: Buffer.from("demo"), status: "finalizing" as const, manual: true, enabled: true }
    upstream.docs.values().next().value!.push(doc)
    const docId = (await req("GET", root + "/documents", alice.cookie)).json().documents[0].id
    const list = vi.spyOn(upstream, "listDocuments")
    const move = vi.fn(async () => {})
    Object.assign(upstream, { move })
    const request = () => req("PUT", root + "/documents/" + docId + "/folder", alice.cookie, { previous: "", folder: "交付" })
    list.mockResolvedValueOnce([{ ...doc, status: "processing" }])
      .mockResolvedValueOnce([{ ...doc, folder: "已由他人移动" }])
    expect((await request()).json().code).toBe("revision_conflict")
    expect(move).not.toHaveBeenCalled()
    list.mockResolvedValueOnce([{ ...doc, status: "pending" }])
    expect((await request()).statusCode).toBe(200)
    expect(list).toHaveBeenCalledTimes(4)
    expect(move).toHaveBeenCalledTimes(1)
  })

  it("guards online edits and folder changes against concurrent changes, and restricts diagnostics", async () => {
    const { alice, bob, req, upstream, privateLibrary } = await setup()
    const id = await privateLibrary()
    const root = K + "/libraries/" + id
    const doc = { id: "doc", name: "手册", size: 4, content: Buffer.from("demo"), status: "completed" as const, manual: true, enabled: true }
    upstream.docs.values().next().value!.push(doc)
    let version = 1
    Object.assign(upstream, {
      article: async () => ({ content: "demo", revision: version }),
      publish: async () => { version++ },
      move: async () => { Object.assign(doc, { folder: "团队" }) },
    })
    const docId = (await req("GET", root + "/documents", alice.cookie)).json().documents[0].id
    const article = { id: docId, revision: 1, title: "手册", content: "更新" }
    expect((await req("POST", root + "/articles", bob.cookie, article)).statusCode).toBe(404)
    expect((await req("POST", root + "/articles", alice.cookie, article)).statusCode).toBe(200)
    expect((await req("POST", root + "/articles", alice.cookie, article)).statusCode).toBe(409)
    expect(version).toBe(2)
    const move = (folder: string) => req("PUT", root + "/documents/" + docId + "/folder", alice.cookie, { previous: "", folder })
    expect((await move("../目录")).statusCode).toBe(400)
    expect((await move("团队")).statusCode).toBe(200)
    expect((await move("其他")).statusCode).toBe(409)
    expect((await req("POST", root + "/wiki", alice.cookie, { page: 1, slug: "../demo" })).statusCode).toBe(400)
    expect((await req("GET", "/api/admin/knowledge/overview", alice.cookie)).statusCode).toBe(403)
  })

  it("fails closed before sending an upstream request for foreign files, invalid uploads, wrong identity, or broken state", async () => {
    const { alice, admin, fresh, req, upload, privateLibrary, shared, upstream, file } = await setup()
    expect((await req("GET", `${K}/libraries`)).statusCode).toBe(401)
    expect((await req("GET", A, admin, undefined, { authorization: `Bearer ${ADMIN_TOKEN}` })).statusCode).toBe(403)
    expect((await req("GET", `${K}/libraries`, fresh.cookie)).json().code).toBe("password_change_required")
    expect((await req("GET", `${K}/libraries`, alice.cookie, undefined, { origin: "https://elsewhere.invalid" })).statusCode).toBe(403)
    const lib = await privateLibrary()
    const team = await shared([{ userId: alice.id, access: "manage" }])
    expect((await upload(lib, alice.cookie, privateContent)).statusCode).toBe(200)
    expect((await upload(lib, alice.cookie, "fake pdf", "fake.pdf")).json().code).toBe("invalid_file")
    expect((await upload(lib, alice.cookie, "binary\u0000data")).json().code).toBe("invalid_file")
    expect((await upload(lib, alice.cookie, "fake archive", "fake.docx")).json().code).toBe("invalid_file")
    expect((await upload(lib, alice.cookie, "outside", "../cross.txt")).json().code).toBe("invalid_file")
    const tooBig = await req("POST", `${K}/libraries/${lib}/documents`, alice.cookie, Buffer.alloc(10 * 1024 * 1024 + 1), {
      "content-type": "application/octet-stream", "x-knowledge-filename": "a.txt",
    })
    expect(tooBig.statusCode).toBe(413)
    const ownDoc = (await req("GET", `${K}/libraries/${lib}/documents`, alice.cookie)).json().documents[0]
    expect((await req("GET", `${K}/libraries/${team.id}/documents/${ownDoc.id}/download`, alice.cookie)).statusCode).toBe(404)
    expect(upstream.calls.some((item) => item.op === "download")).toBe(false)
    upstream.foreignHit = true
    const result = await req("POST", `${K}/libraries/${lib}/search`, alice.cookie, { query: "foreign" })
    expect(result.statusCode).toBe(503)
    expect(result.body).not.toContain(privateContent)
    expect((await req("DELETE", `${K}/libraries/${lib}/documents/${ownDoc.id}`, alice.cookie)).statusCode).toBe(200)
    expect((await req("GET", `${K}/libraries/${lib}/documents`, alice.cookie)).json().documents[0].status).toBe("deleting")
    expect((await req("GET", `${K}/libraries/${lib}/documents/${ownDoc.id}/download`, alice.cookie)).statusCode).toBe(404)
    writeFileSync(file, '{"version":1,"libraries":[{"kind":"shared"}]}')
    const before = upstream.calls.length
    expect((await req("GET", A, admin)).statusCode).toBe(503)
    expect((await req("POST", `${K}/libraries/${lib}/search`, alice.cookie, { query: "synthetic" })).statusCode).toBe(503)
    expect(upstream.calls).toHaveLength(before)
    expect(readFileSync(file, "utf8")).toContain('"kind":"shared"')
  })

  it("blocks shared creation before reserving a library when its generation model is missing", async () => {
    const upstream = Object.assign(new FakeWeKnora(), { missingSharedModel: true })
    const { admin, req } = await setup({ upstream })
    expect((await req("POST", A, admin, { name: "团队沙盒", description: "", grants: [] })).statusCode).toBe(503)
    expect(upstream.calls).toHaveLength(0)
    expect((await req("GET", A, admin)).json().libraries).toEqual([])
  })

  it("requires two different upstream workspaces and does not retry an uncertain create", async () => {
    const { admin, req, upstream } = await setup()
    const body = { name: "团队沙盒", description: "", grants: [] }
    upstream.probeIds.shared = "1"
    expect((await req("POST", A, admin, body)).statusCode).toBe(503)
    expect(upstream.calls).toHaveLength(0)
    upstream.probeIds.shared = "2"
    upstream.createFailure = new UpstreamError("creation_rejected")
    expect((await req("POST", A, admin, body)).statusCode).toBe(503)
    expect((await req("GET", A, admin)).json().libraries).toEqual([])
    upstream.createFailure = new UpstreamError("knowledge_unavailable")
    expect((await req("POST", A, admin, body)).json().code).toBe("library_pending")
    expect((await req("GET", A, admin)).json().libraries[0].state).toBe("pending")
    expect((await req("POST", A, admin, body)).json().code).toBe("library_pending")
    expect(upstream.calls.filter((c) => c.op === "create")).toHaveLength(2)
  })

  it("rejects an otherwise valid registry with a missing or changed workspace binding", async () => {
    const { file, admin, req, upstream, shared, auth } = await setup()
    await shared()
    const state = JSON.parse(readFileSync(file, "utf8"))
    const before = upstream.calls.length
    for (const workspaceBinding of [undefined, "a".repeat(64)]) {
      writeFileSync(file, JSON.stringify({ ...state, workspaceBinding }))
      expect((await req("GET", A, admin)).statusCode).toBe(503)
    }
    writeFileSync(file, JSON.stringify(state))
    const wrongWorkspace = new FakeWeKnora()
    wrongWorkspace.workspaceOrigin = "http://127.0.0.1:39102"
    const restarted = new KnowledgeService({ store: new KnowledgeStore(file), upstream: wrongWorkspace, auth })
    const session = admin.slice(SESSION_COOKIE.length + 1)
    await expect(restarted.createShared({ user: auth.userBySession(session)!, session }, "备用资料", "", []))
      .rejects.toMatchObject({ code: "knowledge_unavailable" })
    expect(wrongWorkspace.calls).toEqual([])
    expect(upstream.calls).toHaveLength(before)
    expect(readFileSync(file, "utf8")).toBe(JSON.stringify(state))
  })

  it("requires the configured HTTPS proxy peer and exact public origin on the Docker listener", async () => {
    const origin = "https://desk.example.invalid"
    const ip = "192.0.2.1"
    const { app, alice, req } = await setup({ listenHost: "0.0.0.0", httpsProxyIp: ip, httpsProxyOrigin: origin })
    const url = K + "/libraries"
    const get = (remoteAddress: string, extra: Record<string, string> = {}) => app.inject({
      url, remoteAddress, headers: { cookie: alice.cookie, host: "desk.example.invalid", origin,
        "x-forwarded-proto": "https", ...extra },
    })
    expect((await get(ip)).statusCode).toBe(200)
    expect((await get("192.0.2.2", { "x-forwarded-for": ip })).statusCode).toBe(403)
    expect((await get(ip, { origin: "https://other.invalid" })).statusCode).toBe(403)
    expect((await get(ip, { host: "other.invalid", origin: "https://other.invalid" })).statusCode).toBe(403)
    expect((await get(ip, { "x-forwarded-proto": "http" })).statusCode).toBe(403)
    expect((await get(ip, { "sec-fetch-site": "cross-site" })).statusCode).toBe(403)
    expect((await req("GET", url, alice.cookie, undefined, { "x-forwarded-proto": "http" })).statusCode).toBe(200)
  })

  it("accepts the cloud HTTP proxy and direct HTTP while enforcing session, role and origin", async () => {
    const { req, alice, admin } = await setup({ listenHost: "0.0.0.0" })
    const headers = { host: "portal.example.invalid:8311", "x-forwarded-proto": "http", origin: "http://portal.example.invalid:8311" }
    const url = `${K}/libraries`
    expect((await req("GET", url, alice.cookie, undefined, headers)).statusCode).toBe(200)
    expect((await req("GET", url, alice.cookie, undefined, { host: headers.host })).statusCode).toBe(200)
    for (const [cookie, code] of [[undefined, "login_required"], [admin, "role_required"]] as const)
      expect((await req("GET", url, cookie, undefined, headers)).json().code).toBe(code)
    expect((await req("GET", url, alice.cookie, undefined, { ...headers, origin: "http://other.invalid" })).json().code).toBe("origin_rejected")
    expect((await req("GET", url, alice.cookie, undefined, { ...headers, host: "invalid/path" })).json().code).toBe("secure_transport_required")
    expect(readKnowledgeUiOrigin("https://portal.invalid/path")).toBeNull()
    expect(readKnowledgeUiOrigin(headers.origin)).toBe(headers.origin)
    const pinned = await setup({ mode: "shared", uiOrigin: readKnowledgeUiOrigin(headers.origin)! })
    expect((await pinned.req("GET", url, pinned.alice.cookie, undefined, headers)).statusCode).toBe(200)
    expect((await pinned.req("GET", url, pinned.alice.cookie)).statusCode).toBe(403)
  })

  it("keeps an explicitly configured HTTPS origin pinned to trusted ingress", async () => {
    const disabled = await setup({ upstream: null })
    expect((await disabled.req("GET", `${K}/libraries`, disabled.alice.cookie)).json().code).toBe("knowledge_unavailable")
    const { app, alice, req } = await setup({ mode: "shared", uiOrigin: "https://knowledge.example.invalid" })
    expect((await req("GET", `${K}/libraries`, alice.cookie)).json().code).toBe("secure_transport_required")
    const headers = { host: "knowledge.example.invalid", "x-forwarded-proto": "https", cookie: alice.cookie }
    expect((await app.inject({ url: `${K}/libraries`, headers, remoteAddress: "192.0.2.1" })).statusCode).toBe(403)
    expect((await app.inject({ url: `${K}/libraries`, headers, remoteAddress: "::ffff:127.0.0.1" })).statusCode).toBe(200)
    const wildcard = await setup({ mode: "shared", uiOrigin: "https://knowledge.example.invalid", listenHost: "0.0.0.0" })
    const rejected = await wildcard.req("GET", `${K}/libraries`, wildcard.alice.cookie, undefined, {
      host: headers.host, "x-forwarded-proto": headers["x-forwarded-proto"],
    })
    expect(rejected.json().code).toBe("secure_transport_required")
  })
})

describe("member library detail", () => {
  it("resolves only local document and tag handles, preserves other tags and rejects stale writes", async () => {
    const { alice, bob, req, shared, upstream, upload } = await setup()
    const { id } = await shared([{ userId: alice.id, access: "manage" }, { userId: bob.id, access: "read" }])
    const base = K + "/libraries/" + id
    await upload(id, alice.cookie, "sample")
    const doc = upstream.docs.values().next().value![0]!
    const tags = [{ id: "tag-old", name: "原有", used: true }, { id: "tag-new", name: "新增", used: false }]
    doc.tags = [tags[0]!]
    doc.folder = "A/B"
    const assigned = vi.fn(async () => { doc.tags = [...tags] })
    const renamed = vi.fn(async () => 1)
    const edit = vi.fn(async () => tags[1])
    Object.assign(upstream, { tags: async () => tags, assignTags: assigned, renameFolder: renamed, changeTag: edit })
    const list = (await req("GET", base + "/tags", bob.cookie)).json().tags
    const d = (await req("GET", base + "/documents", alice.cookie)).json().documents[0]
    expect(d.tags[0].id).toBe(list[0].id)
    expect(JSON.stringify([d, list])).not.toContain("tag-old")
    const payload = { documents: [{ id: d.id, revision: d.tagRevision }], tags: [list[1].id], mode: "add" }
    const save = (who: string, patch = {}) => req("PUT", base + "/tags", who, { ...payload, ...patch })
    expect((await save(bob.cookie)).statusCode).toBe(404)
    expect((await save(alice.cookie, { tags: ["f".repeat(64)] })).statusCode).toBe(409)
    expect((await save(alice.cookie, { tags: ["tag-new"] })).statusCode).toBe(404)
    expect((await save(alice.cookie, { documents: [] })).statusCode).toBe(400)
    expect((await save(alice.cookie)).statusCode).toBe(200)
    expect(assigned).toHaveBeenCalledWith("shared", { [doc.id]: ["tag-old", "tag-new"] })
    expect((await save(alice.cookie, { mode: "replace", tags: [] })).statusCode).toBe(409)
    expect(assigned).toHaveBeenCalledTimes(1)
    expect((await req("POST", base + "/tags", alice.cookie, { id: list[0].id, previous: "原有", name: "" })).statusCode).toBe(409)
    expect(edit).not.toHaveBeenCalled()
    const rename = (to: string, count = 1) => req("PUT", base + "/folders", alice.cookie, { from: "A/B", to, count })
    expect((await rename("C/B")).statusCode).toBe(400)
    expect((await rename("A/D", 2)).statusCode).toBe(409)
    expect((await rename("A/D")).statusCode).toBe(200)
    expect(renamed).toHaveBeenCalledTimes(1)
  })

  it("restricts wiki management and historical content to editors and validates the action", async () => {
    const { alice, bob, req, shared, upstream } = await setup()
    const lib = await shared([{ userId: alice.id, access: "manage" }, { userId: bob.id, access: "read" }])
    const run = (cookie: string, data: object) => req("POST", K + "/libraries/" + lib.id + "/wiki/manage", cookie, data)
    const wikiAction = vi.fn(async () => ({}))
    Object.assign(upstream, { wikiAction })
    const cmd = { action: "edit", slug: "concept/demo", version: 1, title: "Title", content: "Line 1\nLine 2" }
    expect((await run(bob.cookie, cmd)).statusCode).toBe(404)
    expect((await run(bob.cookie, { action: "history", slug: cmd.slug, page: 1 })).statusCode).toBe(404)
    for (const change of [{ version: 0 }, { slug: "../demo" }, { action: "unknown" }, { status: "draft" }])
      expect((await run(alice.cookie, { ...cmd, ...change })).statusCode).toBe(400)
    expect(wikiAction).not.toHaveBeenCalled()
    expect((await run(alice.cookie, cmd)).statusCode).toBe(200)
    expect((await run(bob.cookie, { action: "folders" })).statusCode).toBe(200)
    expect(wikiAction).toHaveBeenCalledTimes(2)
  })

  it("paginates scoped embedded figures without a vision index and rechecks their source before streaming", async () => {
    const { alice, bob, req, shared, upstream, upload } = await setup()
    const lib = await shared([{ userId: alice.id, access: "manage" }, { userId: bob.id, access: "read" }])
    await upload(lib.id, alice.cookie, "sample")
    const doc = upstream.docs.values().next().value![0]!
    doc.name = "报告.docx"
    doc.status = "finalizing"
    const refs = Array.from({ length: 25 }, (_, i) => "![](resource://" + String(i).padStart(22, "0") + ")")
    const chunks = vi.fn(async (_kind, _kb, _doc, page) => page === 1
      ? { content: refs.slice(0, 24).join("\n"), more: true }
      : { content: [refs[0], refs[24], "![](https://example.invalid)", "![](resource://../../path)", "![](local://private)"].join("\n"), more: false })
    const image = vi.fn(async () => ({ body: Buffer.from("figure"), mime: "image/png" }))
    const gallery = vi.fn(async () => ({ total: 0, images: [] }))
    Object.assign(upstream, { gallery, chunks, image })
    const read = (extra = {}) => req("POST", K + "/libraries/" + lib.id + "/gallery", bob.cookie, { page: 1, order: "asc", ...extra })
    const first = await read()
    expect(first.json().total).toBe(25)
    expect(first.json().images).toHaveLength(24)
    expect(first.body).not.toContain("resource://")
    const { document } = first.json().images[0]
    const last = (await read({ page: 2, document, keyword: "报告" })).json().images
    expect(last).toHaveLength(1)
    expect((await read({ order: "desc" })).json().images[0].id).toBe(last[0].id)
    expect((await read({ enabled: false })).json().total).toBe(0)
    expect((await read({ page: 2, image: last[0].id })).body).toBe("figure")
    expect(image).toHaveBeenCalledWith("shared", [...upstream.docs.keys()][0], "resource://" + "24".padStart(22, "0"))
    expect(chunks).toHaveBeenCalledTimes(2)
    gallery.mockRejectedValueOnce(new UpstreamError("knowledge_unavailable"))
    expect((await read()).statusCode).toBe(503)
    gallery.mockResolvedValueOnce({ total: 0, images: [] }).mockResolvedValueOnce({ total: 1, images: [] })
    expect((await read({ keyword: "报告" })).json().total).toBe(0)
    doc.manual = true
    expect((await read({ page: 2, image: last[0].id })).statusCode).toBe(409)
    expect(image).toHaveBeenCalledTimes(1)
  })

  it("rejects foreign image sources and discards image and graph responses after revocation", async () => {
    const { alice, bob, admin, req, shared, upstream, upload } = await setup()
    const lib = await shared([{ userId: alice.id, access: "manage" }, { userId: bob.id, access: "read" }])
    await upload(lib.id, alice.cookie, "data")
    const base = K + "/libraries/" + lib.id
    const doc = upstream.docs.values().next().value![0]!
    const asset = { id: "image-private", document: "other", url: "local://hidden", caption: "图表", ocr: "", enabled: true }
    let finish!: () => void
    const pending = new Promise<void>(resolve => { finish = resolve })
    const image = vi.fn(async () => { await pending; return { body: Buffer.from("private"), mime: "image/png" } })
    const graph = vi.fn(async () => { await pending; return { nodes: [], edges: [], total: 0 } })
    Object.assign(upstream, { gallery: async () => ({ images: [asset], total: 1 }), image, graph })
    const gallery = (extra = {}) => req("POST", base + "/gallery", bob.cookie, { page: 1, ...extra })
    expect((await gallery()).statusCode).toBe(503)
    expect((await gallery({ url: "https://example.invalid/" })).statusCode).toBe(400)
    asset.document = doc.id
    expect((await gallery({ sort: "unknown" })).statusCode).toBe(400)
    const result = await gallery()
    for (const sensitive of [doc.id, asset.id, asset.url]) expect(result.body).not.toContain(sensitive)
    expect((await gallery({ image: "f".repeat(64) })).statusCode).toBe(409)
    expect(image).not.toHaveBeenCalled()
    expect((await req("POST", base + "/graph", bob.cookie, { center: "../other" })).statusCode).toBe(400)
    expect((await req("POST", base + "/graph", bob.cookie, { depth: 9 })).statusCode).toBe(400)
    const reads = Promise.all([gallery({ image: result.json().images[0].id }), req("POST", base + "/graph", bob.cookie, {})])
    await vi.waitFor(() => { expect(image).toHaveBeenCalledOnce(); expect(graph).toHaveBeenCalledOnce() })
    expect((await req("PUT", A + "/" + lib.id + "/grants", admin, { revision: lib.revision, grants: [] })).statusCode).toBe(200)
    finish()
    for (const response of await reads) {
      expect(response.statusCode).toBe(404)
      expect(response.body).not.toContain("private")
    }
    expect((await req("GET", base + "/tags", bob.cookie)).statusCode).toBe(404)
  })
})
