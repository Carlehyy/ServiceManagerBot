import Fastify, { type FastifyInstance } from "fastify"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { AuthService, SESSION_COOKIE } from "../src/admin/auth.js"
import { readKnowledgeUiOrigin, registerKnowledgeRoutes } from "../src/knowledge/routes.js"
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
  async listDocuments(kind: KnowledgeKind, kbId: string) {
    this.calls.push({ op: "list", kind, id: kbId })
    return this.docs.get(kbId) ?? []
  }
  async uploadDocument(kind: KnowledgeKind, kbId: string, name: string, content: Buffer) {
    this.calls.push({ op: "upload", kind, id: kbId })
    const docs = this.docs.get(kbId)!
    if (docs.some((d) => d.content.equals(content))) throw new UpstreamError("duplicate_file")
    const id = `upstream-doc-${this.calls.length}`
    docs.push({ id, name, size: content.length, status: "completed", content })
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

async function setup({ upstream = new FakeWeKnora(), mode = "isolated", uiOrigin, listenHost = "127.0.0.1" }: {
  upstream?: FakeWeKnora | null; mode?: "isolated" | "shared"; uiOrigin?: string; listenHost?: string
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
  await registerKnowledgeRoutes(app, { service, auth, baseDir: dir, dataMode: mode, listenHost, uiOrigin })
  const req = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, cookie?: string, payload?: object | Buffer, headers: Record<string, string> = {}) =>
    app.inject({ method, url, remoteAddress: "127.0.0.1", headers: { host: "127.0.0.1:31415", ...(cookie ? { cookie } : {}), ...headers }, payload })
  const upload = (lib: string, cookie: string, content: string, filename = "排障.txt") => req("POST", `${K}/libraries/${lib}/documents`, cookie, Buffer.from(content), {
    "content-type": "application/octet-stream", "x-knowledge-filename": encodeURIComponent(filename),
  })
  const privateLibrary = async (cookie = alice.cookie) => {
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
  it("auto-creates each member's private library and keeps it outside peer and administrator views", async () => {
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
    expect(bobList.private.state).toBe("ready")
    expect(bobList.private.library.id).not.toBe(lib)
    expect(bobList.private.library.name).toBe("我的知识库")
    expect(bobList.shared).toEqual([])
    for (const [cookie, status] of [[bob.cookie, 404], [admin, 403]] as const) {
      expect((await req("GET", resource, cookie)).statusCode).toBe(status)
      expect((await req("POST", `${K}/libraries/${lib}/search`, cookie, { query: "synthetic member" })).statusCode).toBe(status)
    }
    expect(upstream.calls).toHaveLength(before + 1)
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

  it("auto-creates exactly one private library on first listing, even under concurrent requests, with no passphrase step", async () => {
    const { alice, bob, req, upload, upstream } = await setup()
    expect(upstream.calls.filter((call) => call.op === "create")).toHaveLength(0)
    const [first, second] = await Promise.all([
      req("GET", `${K}/libraries`, alice.cookie),
      req("GET", `${K}/libraries`, alice.cookie),
    ])
    expect(first.statusCode).toBe(200)
    expect(second.statusCode).toBe(200)
    const personal = first.json().private
    expect(personal).toMatchObject({ state: "ready", library: { kind: "private", name: "我的知识库", canManage: true } })
    expect(second.json().private.library.id).toBe(personal.library.id)
    expect(upstream.calls.filter((call) => call.op === "create")).toHaveLength(1)
    const again = (await req("GET", `${K}/libraries`, alice.cookie)).json().private
    expect(again.library.id).toBe(personal.library.id)
    expect(upstream.calls.filter((call) => call.op === "create")).toHaveLength(1)
    // 另一个成员得到自己的私人库；只有本人能访问。
    const other = (await req("GET", `${K}/libraries`, bob.cookie)).json().private
    expect(other.library.id).not.toBe(personal.library.id)
    expect((await req("GET", `${K}/libraries/${personal.library.id}/documents`, bob.cookie)).statusCode).toBe(404)
    expect((await upload(personal.library.id, alice.cookie, privateContent)).statusCode).toBe(200)
    expect((await req("GET", `${K}/libraries/${personal.library.id}/documents`, alice.cookie)).statusCode).toBe(200)
    // 旧的口令接口已经移除。
    expect((await req("POST", `${K}/private/open`, alice.cookie, { passphrase: "synthetic-passphrase" })).statusCode).toBe(404)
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
