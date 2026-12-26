import Fastify from "fastify"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { emptyAccessPolicy } from "../src/acl/access-policy.js"
import { AuthService, hashPassword, SESSION_COOKIE, USERS_FILE, type AuthUser } from "../src/admin/auth.js"
import { registerSharedAppRoutes } from "../src/admin/shared-apps.js"
import { validateSharedAppFields } from "../src/admin/shared-apps-validation.js"
import { SharedAppsStore } from "../src/admin/shared-apps-store.js"
import { registerAdminRoutes, type AdminDeps } from "../src/admin/routes.js"
import { MEMBER_ROUTE_TEMPLATES, routeAccessKind } from "../src/admin/platform-users.js"
import { ConfigLoader } from "../src/config/loader.js"
import { CONFIG_DIR_NAME } from "../src/paths.js"

const OWNER: AuthUser = { id: 11, username: "appowner11", role: "user", mustChangePassword: false, displayName: "创建成员" }
const OTHER: AuthUser = { id: 22, username: "appuser22", role: "user", mustChangePassword: false, displayName: "使用成员" }
const ADMIN: AuthUser = { id: 1, username: "admin", role: "admin", mustChangePassword: false, displayName: "管理员" }
const FIELDS = [
  { id: "field_1", label: "交接内容", type: "text", required: true },
  { id: "field_2", label: "优先级", type: "select", required: true, options: ["高", "普通"] },
]
const ROOT = "/api/admin/shared-apps"

function authUser(id: number): AuthUser {
  return id === OWNER.id ? OWNER : id === OTHER.id ? OTHER : ADMIN
}

const AUTH = {
  memberDisplayNames: (ids: Iterable<number>) => new Map([...ids].map(id => [id, authUser(id).displayName])),
}

async function start() {
  const app = Fastify({ logger: false })
  const store = new SharedAppsStore(null)
  app.addHook("onRequest", async req => {
    const id = Number(req.headers["x-test-user"] ?? OWNER.id)
    req.authUser = authUser(id)
  })
  registerSharedAppRoutes(app, {} as AdminDeps, { store, auth: AUTH })
  const close = async () => { await app.close(); store.close() }
  const request = (method: string, url: string, body?: unknown, id = OWNER.id) => app.inject({
    method, url, payload: body as object | undefined, headers: { "x-test-user": String(id) },
  })
  return { request, close, store }
}

describe("shared-app route contracts", () => {
  let current: Awaited<ReturnType<typeof start>> | null = null
  afterEach(async () => { await current?.close(); current = null })

  it("旧版删除仅作者可恢复，新删除永久清除所有版本并防止过期操作", async () => {
    current = await start()
    const { request } = current
    const pkg = { format: "html", name: "工具", description: "", version: "1", releaseNotes: "",
      data: Buffer.from("<p>demo</p>").toString("base64") }
    const app = (await request("POST", ROOT + "/web", pkg)).json().app
    const url = ROOT + "/" + app.id
    await request("POST", url + "/publish", { revision: 1, published: true })
    const draft = (await request("POST", url + "/versions", { revision: 2, type: "upload", pkg: { ...pkg, version: "2" } })).json().app
    const change = (action: string, revision: number, user = OWNER.id) =>
      request("POST", url + "/trash", { action, revision }, user)
    expect((await change("purge", 3)).statusCode).toBe(404)
    // 旧客户端只确认过移入回收站，不能将此请求解释为永久删除。
    expect((await change("trash", 3)).statusCode).toBe(400)
    expect((await change("bad", 3)).statusCode).toBe(400)
    current.store.db.prepare("UPDATE shared_apps SET published=0,trash_until=?,revision=4 WHERE id=?")
      .run(Date.now()/1000 + 3600, app.id)
    expect((await request("GET", ROOT)).json().canRestore).toBe(true)
    expect((await request("GET", ROOT, undefined, OTHER.id)).json().canRestore).toBe(false)
    for (const user of [OWNER.id, OTHER.id]) {
      expect((await request("GET", ROOT, undefined, user)).json().apps).toEqual([])
      for (const path of ["", "/page", "/versions", "/page?draft=" + draft.web.draftId, "/download?versionId=" + draft.web.id]) {
        expect((await request("GET", url + path, undefined, user)).statusCode).toBe(404)
      }
    }
    expect((await request("POST", url + "/publish", { revision: 4, published: true })).statusCode).toBe(404)
    expect((await request("GET", ROOT + "/trash", undefined, OTHER.id)).json().items).toEqual([])
    const trash = (await request("GET", ROOT + "/trash")).json().items
    expect(trash).toEqual([{ id: app.id, name: app.name, kind: "web", revision: 4, expiresAt: expect.any(Number) }])
    expect((await change("restore", 4, OTHER.id)).statusCode).toBe(404)
    expect((await change("purge", 4, OTHER.id)).statusCode).toBe(404)
    expect((await change("restore", 3)).statusCode).toBe(409)
    expect((await change("restore", 4)).statusCode).toBe(200)
    expect((await request("GET", url)).json().app).toMatchObject({ revision: 5, published: false, web: draft.web })
    expect((await request("GET", url + "/page", undefined, OTHER.id)).statusCode).toBe(404)
    const remove = (revision: number, user = OWNER.id) => request("DELETE", url, { revision, permanent: true }, user)
    expect((await request("DELETE", url, { revision: 5 })).statusCode).toBe(400)
    expect((await remove(5, OTHER.id)).statusCode).toBe(404)
    expect((await remove(5, ADMIN.id)).statusCode).toBe(403)
    expect((await remove(4)).statusCode).toBe(409)
    expect((await remove(5.5)).statusCode).toBe(400)
    expect((await remove(5)).statusCode).toBe(200)
    expect((await remove(5)).statusCode).toBe(404)
    expect((await change("restore", 6)).statusCode).toBe(404)
    expect(current.store.web.list(app.id)).toEqual([])
    expect((await request("GET", ROOT)).json().canRestore).toBe(false)
    expect((await request("GET", ROOT + "/trash")).json().items).toEqual([])
  })

  it("已删除表单的旧链接失效，历史仅给提交人，作者无法用历史链接管理表单", async () => {
    current = await start()
    const { request } = current
    const app = (await request("POST", ROOT, { name: "记录", description: "", fields: FIELDS })).json().app
    const url = ROOT + "/" + app.id
    await request("POST", url + "/publish", { revision: 1, published: true })
    for (const id of [OWNER.id, OTHER.id]) {
      await request("POST", url + "/records", { revision: 2, values: { field_1: String(id), field_2: "高" } }, id)
    }
    expect((await request("DELETE", url, { revision: 2, permanent: true })).statusCode).toBe(200)
    for (const id of [OWNER.id, OTHER.id]) {
      expect((await request("GET", url + "/records", undefined, id)).statusCode).toBe(404)
      expect((await request("GET", url, undefined, id)).statusCode).toBe(404)
    }
    const history = (await request("GET", ROOT, undefined, OTHER.id)).json().apps[0]
    expect(history).toMatchObject({ hasMyRecord: true, published: false, ownedByMe: false })
    const link = ROOT + "/" + history.id
    expect((await request("GET", link)).statusCode).toBe(404)
    expect((await request("POST", link + "/publish", { revision: history.revision, published: true })).statusCode).toBe(404)
    expect((await request("POST", link + "/records", { revision: 1, values: {} }, OTHER.id)).statusCode).toBe(404)
    const records = (await request("GET", link + "/records", undefined, OTHER.id)).json()
    expect(records).toMatchObject({ total: 1, records: [{ mine: true, values: { field_1: "22" } }] })
    expect((await request("DELETE", link + "/records/" + records.records[0].id, undefined, OTHER.id)).statusCode).toBe(200)
    expect((await request("GET", ROOT, undefined, OTHER.id)).json().apps).toEqual([])
  })

  it("颜色只接受预设，修改需要作者和当前修订号，升级保留颜色并在市场同步", async () => {
    current = await start()
    const { request } = current
    const basics = { name: "日程", category: "tools", description: "" }
    for (const iconColor of ["invalid", "#abcdef", "", 2, ["blue"]]) {
      expect((await request("POST", ROOT + "/web", { ...basics, iconColor })).statusCode).toBe(400)
    }
    const item = (await request("POST", ROOT + "/web", { ...basics, iconColor: "blue" })).json().app
    expect(item.iconColor).toBe("blue")
    const url = ROOT + "/" + item.id
    const patch = { ...basics, revision: 1, appIcon: "calendar", iconColor: "violet" }
    expect((await request("PUT", url, patch, OTHER.id)).statusCode).toBe(404)
    expect((await request("PUT", url, { ...patch, iconColor: "invalid" })).statusCode).toBe(400)
    expect((await request("PUT", url, patch)).json().app).toMatchObject({ appIcon: "calendar", iconColor: "violet" })
    expect((await request("PUT", url, patch)).statusCode).toBe(409)
    const pkg = { format: "html", name: "日程", description: "", version: "1", releaseNotes: "",
      data: Buffer.from("<p>demo</p>").toString("base64") }
    await request("POST", url + "/versions", { revision: 2, type: "upload", pkg })
    await request("POST", url + "/publish", { revision: 3, published: true })
    const market = async () => (await request("GET", ROOT, undefined, OTHER.id)).json().apps[0]
    expect(await market()).toMatchObject({ iconColor: "violet", appIcon: "calendar" })
    expect((await request("PUT", url, { ...basics, revision: 4 })).json().app.iconColor).toBe("violet")
    await request("PUT", url, { ...basics, revision: 5, iconColor: null })
    expect((await market()).iconColor).toBeUndefined()
    expect((await market()).appIcon).toBe("calendar")
  })

  it("图标随基本信息保存，按权限读取且独立于版本，拒绝非法图标和过期覆盖", async () => {
    current = await start()
    const { request, store } = current
    const basics = { name: "工时", category: "ops", description: "" }
    const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
    for (const appIcon of ["unknown", "custom", "https://example.org", "data:image/png;base64,Zm9v", 5]) {
      expect((await request("POST", ROOT + "/web", { ...basics, appIcon })).statusCode).toBe(400)
    }
    expect(store.list(OWNER.id)).toEqual([])
    const item = (await request("POST", ROOT + "/web", { ...basics, appIcon: "clock" })).json().app
    expect(item.appIcon).toBe("clock")
    const url = ROOT + "/" + item.id
    const edit = (revision: number, appIcon: string | null, user = OWNER.id) =>
      request("PUT", url, { ...basics, revision, appIcon }, user)
    expect((await edit(1, png, OTHER.id)).statusCode).toBe(404)
    expect((await edit(1, png)).json().app.appIcon).toBe("custom")
    expect((await edit(1, null)).statusCode).toBe(409)
    expect((await edit(2, "data:image/png;base64,Zm9v")).statusCode).toBe(400)
    expect((await request("GET", url + "/icon", undefined, OTHER.id)).statusCode).toBe(404)
    expect((await request("GET", url + "/icon?source=package")).statusCode).toBe(404)
    expect((await request("GET", url + "/icon")).rawPayload).toEqual(Buffer.from(png.split(",")[1]!, "base64"))
    const pkg = { format: "html", name: "工时", description: "", version: "1", releaseNotes: "", data: Buffer.from("<p>demo</p>").toString("base64") }
    expect((await request("POST", url + "/versions", { revision: 2, type: "upload", pkg })).json().app.appIcon).toBe("custom")
    await request("POST", url + "/publish", { revision: 3, published: true })
    const market = await request("GET", ROOT, undefined, OTHER.id)
    expect(market.json().apps[0].appIcon).toBe("custom")
    expect(market.body).not.toContain("base64")
    expect((await request("GET", url + "/icon", undefined, OTHER.id)).statusCode).toBe(200)
    expect((await request("PUT", url, { ...basics, revision: 4 })).json().app.appIcon).toBe("custom")
    expect((await edit(5, null)).json().app.appIcon).toBeUndefined()
    expect((await request("GET", url + "/icon")).statusCode).toBe(404)
    expect((await edit(6, png)).statusCode).toBe(200)
    expect((await request("DELETE", url, { revision: 7, permanent: true })).statusCode).toBe(200)
    expect(store.db.prepare("SELECT * FROM shared_app_icons").all()).toEqual([])
  })

  it("只把精确的共享应用接口列为普通成员路由", () => {
    const templates = [
      ROOT, `${ROOT}/trash`, `${ROOT}/:id/trash`, `${ROOT}/web`, `${ROOT}/:id/versions`, `${ROOT}/:id/download`, `${ROOT}/:id/icon`, `${ROOT}/:id/page`, `${ROOT}/:id`, `${ROOT}/:id/publish`, `${ROOT}/:id/records`, `${ROOT}/:id/records/:recordId`,
    ]
    for (const template of templates) {
      expect(MEMBER_ROUTE_TEMPLATES).toContain(template)
      expect(routeAccessKind(template)).toBe("member")
    }
    expect(routeAccessKind(`${ROOT}/:id/arbitrary`)).toBe("platform")
  })

  it("先建空应用，基本信息与版本独立，只有本人能导出当前包或草稿", async () => {
    current = await start()
    const { request } = current
    const basics = { name: "交接", description: "说明", category: "ops" }
    for (const bad of [{ name: " " }, { category: "unknown" }, { description: "x".repeat(301) }, { published: true }]) {
      expect((await request("POST", ROOT + "/web", { ...basics, ...bad })).statusCode).toBe(400)
    }
    const app = (await request("POST", ROOT + "/web", basics)).json().app
    expect(app).toMatchObject({ ...basics, web: null, published: false })
    const url = ROOT + "/" + app.id
    expect((await request("GET", url + "/versions")).json().versions).toEqual([])
    expect((await request("GET", ROOT, undefined, OTHER.id)).json().apps).toEqual([])
    for (const path of ["/page", "/icon"]) expect((await request("GET", url + path)).statusCode).toBe(404)
    expect((await request("POST", url + "/publish", { revision: 1, published: true })).statusCode).toBe(400)
    const upload = (revision: number) => request("POST", url + "/versions", { revision, type: "upload",
      pkg: { format: "html", name: "模板", description: "", version: String(revision), releaseNotes: "",
        data: Buffer.from("<p>" + revision + "</p>").toString("base64") } })
    const first = (await upload(1)).json().app
    expect(first).toMatchObject(basics)
    await request("POST", url + "/publish", { revision: 2, published: true })
    const edit = { ...basics, name: "值班", category: "tools", revision: 3 }
    expect((await request("PUT", url, edit, OTHER.id)).statusCode).toBe(404)
    expect((await request("PUT", url, edit)).json().app.name).toBe("值班")
    expect((await request("PUT", url, edit)).statusCode).toBe(409)
    const next = (await upload(4)).json().app
    for (const [id, version] of [[first.web.id, "1"], [next.web.draftId, "4"]]) {
      const link = url + "/download?versionId=" + id
      expect((await request("GET", link, undefined, OTHER.id)).statusCode).toBe(404)
      const file = await request("GET", link)
      expect(file.json()).toMatchObject({ version, name: "值班", html: "<p>" + version + "</p>" })
      expect(file.headers["cache-control"]).toBe("no-store")
      expect(file.headers["x-content-type-options"]).toBe("nosniff")
    }
    expect((await request("GET", url + "/page", undefined, OTHER.id)).json()).toMatchObject({ name: "值班", html: "<p>1</p>" })
    await request("POST", url + "/versions", { revision: 5, type: "activate", versionId: next.web.draftId })
    expect((await request("GET", url + "/download?versionId=" + first.web.id)).statusCode).toBe(404)
    const rolled = await request("POST", url + "/versions", { revision: 6, type: "activate", versionId: first.web.id })
    expect(rolled.json().app).toMatchObject({ name: "值班", category: "tools", web: { version: "1" } })
  })

  it("网页仅按成员权限加载，草稿、发布、回退和撤权共用同一链接", async () => {
    current = await start()
    const { request } = current
    const html = (version: string) => ({
      format: "html", name: "计算器 " + version, description: "", version, releaseNotes: "",
      data: Buffer.from("<h1>private " + version + "</h1>").toString("base64"),
    })
    expect((await request("POST", ROOT, { kind: "web", name: "伪造", description: "", fields: [] })).statusCode).toBe(400)
    expect((await request("POST", ROOT + "/web", html("1"), ADMIN.id)).statusCode).toBe(403)
    const created = await request("POST", ROOT + "/web", html("1"))
    expect(created.statusCode, created.body).toBe(200)
    const { app } = created.json()
    const url = ROOT + "/" + app.id
    const content = url + "/page"
    const history = url + "/versions"
    expect(created.body).not.toContain("private")
    expect((await request("GET", content, undefined, OTHER.id)).statusCode).toBe(404)
    expect((await request("GET", content)).json().html).toContain("private 1")
    expect((await request("PUT", url, { revision: 1, name: "changed", description: "", fields: [] })).statusCode).toBe(400)
    const initialRelease = await request("POST", url + "/publish", { revision: 1, published: true })
    expect(initialRelease.statusCode).toBe(200)
    const upload = { revision: 2, type: "upload", pkg: html("2") }
    expect((await request("POST", history, upload, OTHER.id)).statusCode).toBe(404)
    expect((await request("POST", history, { ...upload, pkg: { format: "zip", data: "bad" } })).statusCode).toBe(400)
    const staged = (await request("POST", history, upload)).json().app
    expect((await request("POST", history, upload)).statusCode).toBe(409)
    const preview = content + "?draft=" + staged.web.draftId
    expect((await request("GET", preview)).json().html).toContain("private 2")
    for (const path of [preview, history]) expect((await request("GET", path, undefined, OTHER.id)).statusCode).toBe(404)
    const seen = await request("GET", ROOT, undefined, OTHER.id)
    expect(seen.body).not.toContain(staged.web.draftId)
    expect(seen.json().apps[0].name).toBe("计算器 1")
    expect(seen.json().apps[0].updatedAt).toBe(initialRelease.json().app.updatedAt)
    const original = await request("GET", content, undefined, OTHER.id)
    expect(original.headers["content-type"]).toContain("application/json")
    expect(original.headers["cache-control"]).toBe("no-store")
    expect(original.headers["x-content-type-options"]).toBe("nosniff")
    expect(original.json().html).toContain("private 1")
    for (const [revision, versionId, version] of [[3, staged.web.draftId, "2"], [4, app.web.id, "1"]]) {
      const body = { revision, versionId, type: "activate" }
      expect((await request("POST", history, body, OTHER.id)).statusCode).toBe(404)
      expect((await request("POST", history, body)).json().app.name).toBe("计算器 1")
      expect((await request("GET", content, undefined, OTHER.id)).json().html).toContain("private " + version)
    }
    expect((await request("POST", url + "/publish", { revision: 5, published: false })).statusCode).toBe(200)
    expect((await request("GET", content, undefined, OTHER.id)).statusCode).toBe(404)
    expect((await request("GET", content)).statusCode).toBe(200)
    expect((await request("POST", history, { revision: 6, type: "remove", versionId: app.web.id })).statusCode).toBe(404)
  })

  it("目录分类独立于运行方式和版本，只有作者可改且校验修订号", async () => {
    current = await start()
    const { request } = current
    const pkg = { format: "html", name: "巡检", description: "", version: "1", releaseNotes: "",
      data: Buffer.from("<p>ok</p>").toString("base64") }
    expect((await request("POST", ROOT + "/web", { ...pkg, category: "invalid" })).statusCode).toBe(400)
    const original = (await request("POST", ROOT + "/web", { ...pkg, category: "ops" })).json().app
    expect(original).toMatchObject({ kind: "web", category: "ops", revision: 1 })
    const url = ROOT + "/" + original.id
    const shared = (await request("POST", url + "/publish", { revision: 1, published: true })).json().app
    const edit = { revision: 2, category: "tools" }
    expect((await request("PUT", url, edit, OTHER.id)).statusCode).toBe(404)
    for (const invalid of [{ ...edit, category: "__proto__" }, { ...edit, name: "不能混改" }, { ...edit, revision: 0 }]) {
      expect((await request("PUT", url, invalid)).statusCode).toBe(400)
    }
    expect((await request("PUT", url, edit)).json().app).toMatchObject({
      revision: 3, category: "tools", updatedAt: shared.updatedAt, published: true, web: shared.web,
    })
    expect((await request("PUT", url, edit)).statusCode).toBe(409)
    expect((await request("GET", ROOT, undefined, OTHER.id)).json().apps[0]).toMatchObject({ category: "tools" })
    const hot = (await request("POST", ROOT, { kind: "aihot", name: "热点", description: "", fields: [] })).json().app
    expect(hot.category).toBe("news")
    const changed = await request("PUT", ROOT + "/" + hot.id, { revision: 1, category: "media" })
    expect(changed.json().app).toMatchObject({ category: "media", kind: "aihot" })
  })

  it("作者从目录修改旧表单和资讯的基本信息，保留字段、提交记录和共享状态", async () => {
    current = await start()
    const { request } = current
    for (const kind of ["form", "aihot"]) {
      const fields = kind === "form" ? FIELDS : []
      const { app } = (await request("POST", ROOT, { kind, name: "旧应用", description: "", fields })).json()
      const url = ROOT + "/" + app.id
      await request("POST", url + "/publish", { revision: 1, published: true })
      if (kind === "form") {
        const record = await request("POST", url + "/records", {
          revision: 2, values: { field_1: "原有记录", field_2: "高" },
        }, OTHER.id)
        expect(record.statusCode).toBe(200)
      }
      const edit = { revision: 2, name: "新名称", description: "新用途", category: "ops" }
      expect((await request("PUT", url, edit, OTHER.id)).statusCode).toBe(404)
      expect((await request("PUT", url, { ...edit, fields: [] })).statusCode).toBe(400)
      const response = await request("PUT", url, edit)
      expect(response.statusCode).toBe(200)
      expect(response.json().app).toMatchObject({ ...edit, kind, revision: 3, published: true, fields })
      expect((await request("PUT", url, edit)).statusCode).toBe(409)
      if (kind === "form") {
        const records = await request("GET", url + "/records", undefined, OTHER.id)
        expect(records.json().records).toMatchObject([{ mine: true, values: { field_1: "原有记录" } }])
      }
    }
  })

  it("创建者发布后其他成员可提交并查看；不能编辑他人应用或删除他人记录", async () => {
    current = await start()
    const { request } = current
    const created = await request("POST", ROOT, { name: "交接清单", description: "团队交接事项", fields: FIELDS })
    expect(created.statusCode).toBe(200)
    expect(created.json().app.owner).toEqual({ displayName: OWNER.displayName })
    const app = created.json().app as { id: string; revision: number; published: boolean }
    const hidden = await request("GET", `${ROOT}/${app.id}`, undefined, OTHER.id)
    expect(hidden.statusCode).toBe(404)
    expect(hidden.json()).toMatchObject({ code: "shared_app_not_found" })
    const published = await request("POST", `${ROOT}/${app.id}/publish`, { revision: app.revision, published: true })
    expect(published.statusCode).toBe(200)
    const shared = published.json().app as { revision: number; published: boolean }
    expect(shared.published).toBe(true)
    const seenByOther = await request("GET", `${ROOT}/${app.id}`, undefined, OTHER.id)
    expect(seenByOther.statusCode).toBe(200)
    expect(seenByOther.json().app.owner).toEqual({ displayName: OWNER.displayName })
    expect((await request("GET", ROOT, undefined, OTHER.id)).json().apps[0].owner).toEqual({ displayName: OWNER.displayName })

    const submitted = await request("POST", `${ROOT}/${app.id}/records`, {
      revision: shared.revision, values: { field_1: "盘点交接事项", field_2: "高" },
    }, OTHER.id)
    expect(submitted.statusCode).toBe(200)
    expect(submitted.json().record).toMatchObject({ mine: true, values: { field_1: "盘点交接事项" } })
    expect(submitted.json().record.ownerId).toBeUndefined()
    const listed = await request("GET", `${ROOT}/${app.id}/records`, undefined, OWNER.id)
    expect(listed.statusCode).toBe(200)
    expect(listed.json().records[0]).toMatchObject({ mine: false, values: { field_2: "高" } })
    expect(listed.json().records[0].ownerId).toBeUndefined()
    const recordId = submitted.json().record.id as string
    expect((await request("DELETE", `${ROOT}/${app.id}/records/${recordId}`, undefined, OWNER.id)).statusCode).toBe(404)
    expect((await request("PUT", `${ROOT}/${app.id}`, { revision: shared.revision, name: "伪改", description: "", fields: FIELDS }, OTHER.id)).statusCode).toBe(404)
    expect((await request("DELETE", `${ROOT}/${app.id}/records/${recordId}`, undefined, OTHER.id)).statusCode).toBe(200)
  })

  it("私人应用仅创建者可以记录，开启共享后其他成员才可查看和提交，关闭共享后创建者仍可使用", async () => {
    current = await start()
    const { request } = current
    const created = await request("POST", ROOT, { name: "私人清单", description: "", fields: FIELDS })
    const app = created.json().app as { id: string; revision: number; published: boolean }
    expect(app.published).toBe(false)
    const ownPrivate = await request("POST", `${ROOT}/${app.id}/records`, {
      revision: app.revision, values: { field_1: "私人记录", field_2: "普通" },
    }, OWNER.id)
    expect(ownPrivate.statusCode).toBe(200)
    expect((await request("POST", `${ROOT}/${app.id}/records`, {
      revision: app.revision, values: { field_1: "不应写入", field_2: "普通" },
    }, OTHER.id)).statusCode).toBe(404)
    expect((await request("GET", `${ROOT}/${app.id}/records`, undefined, OWNER.id)).json().total).toBe(1)
    expect((await request("GET", `${ROOT}/${app.id}/records`, undefined, OTHER.id)).statusCode).toBe(404)

    const published = await request("POST", `${ROOT}/${app.id}/publish`, { revision: app.revision, published: true })
    expect(published.statusCode).toBe(200)
    const shared = published.json().app as { revision: number }
    expect((await request("POST", `${ROOT}/${app.id}/records`, {
      revision: shared.revision, values: { field_1: "共享记录", field_2: "高" },
    }, OTHER.id)).statusCode).toBe(200)

    const stopped = await request("POST", `${ROOT}/${app.id}/publish`, { revision: shared.revision, published: false })
    expect(stopped.statusCode).toBe(200)
    const stoppedRevision = (stopped.json().app as { revision: number }).revision
    expect((await request("POST", `${ROOT}/${app.id}/records`, {
      revision: stoppedRevision, values: { field_1: "不应提交", field_2: "普通" },
    }, OTHER.id)).statusCode).toBe(404)
    expect((await request("POST", `${ROOT}/${app.id}/records`, {
      revision: stoppedRevision, values: { field_1: "创建者私人记录", field_2: "高" },
    }, OWNER.id)).statusCode).toBe(200)
    expect((await request("GET", `${ROOT}/${app.id}/records`, undefined, OTHER.id)).json().total).toBe(1)
  })

  it("AI Hot 热点资讯应用可共享查看，但不能读写记录，也不能修改应用类型", async () => {
    current = await start()
    const { request } = current
    const created = await request("POST", ROOT, { kind: "aihot", name: "AI 热点资讯", description: "最近 7 天热点", fields: [] })
    expect(created.statusCode).toBe(200)
    const app = created.json().app as { id: string; kind: string; revision: number; fields: unknown[] }
    expect(app).toMatchObject({ kind: "aihot", fields: [] })
    expect((await request("GET", `${ROOT}/${app.id}`, undefined, OTHER.id)).statusCode).toBe(404)

    const published = await request("POST", `${ROOT}/${app.id}/publish`, { revision: app.revision, published: true })
    expect(published.statusCode).toBe(200)
    const shared = published.json().app as { revision: number }
    const seen = await request("GET", `${ROOT}/${app.id}`, undefined, OTHER.id)
    expect(seen.statusCode).toBe(200)
    expect(seen.json().app).toMatchObject({ kind: "aihot", fields: [] })

    expect((await request("GET", `${ROOT}/${app.id}/records`, undefined, OTHER.id)).statusCode).toBe(400)
    expect((await request("POST", `${ROOT}/${app.id}/records`, { revision: shared.revision, values: {} }, OTHER.id)).statusCode).toBe(400)
    const recordId = "00000000-0000-4000-8000-000000000001"
    expect((await request("PUT", `${ROOT}/${app.id}/records/${recordId}`, { values: {} }, OTHER.id)).statusCode).toBe(400)
    expect((await request("DELETE", `${ROOT}/${app.id}/records/${recordId}`, undefined, OTHER.id)).statusCode).toBe(400)

    expect((await request("PUT", `${ROOT}/${app.id}`, {
      revision: shared.revision, name: "AI 热点", description: "新说明", fields: FIELDS,
    })).statusCode).toBe(400)
    expect((await request("PUT", `${ROOT}/${app.id}`, {
      revision: shared.revision, kind: "form", name: "改类型", description: "", fields: [],
    })).statusCode).toBe(400)
    const updated = await request("PUT", `${ROOT}/${app.id}`, {
      revision: shared.revision, name: "AI 热点", description: "新说明", fields: [],
    })
    expect(updated.statusCode).toBe(200)
    expect(updated.json().app).toMatchObject({ kind: "aihot", name: "AI 热点", fields: [] })
    const updatedRevision = updated.json().app.revision as number
    const stopped = await request("POST", `${ROOT}/${app.id}/publish`, { revision: updatedRevision, published: false })
    expect(stopped.statusCode).toBe(200)
    expect((await request("GET", `${ROOT}/${app.id}`, undefined, OTHER.id)).statusCode).toBe(404)
    expect((await request("GET", ROOT, undefined, OTHER.id)).json().apps).toEqual([])
    expect((await request("GET", `${ROOT}/${app.id}`, undefined, OWNER.id)).statusCode).toBe(200)

    expect((await request("POST", ROOT, { kind: "weird", name: "未知", description: "", fields: [] })).statusCode).toBe(400)
    const legacy = await request("POST", ROOT, { name: "旧客户端表单", description: "", fields: FIELDS })
    expect(legacy.statusCode).toBe(200)
    expect(legacy.json().app.kind).toBe("form")
  })

  it("校验结构、必填值、选项与过期 schema revision", async () => {
    current = await start()
    const { request } = current
    expect(validateSharedAppFields([{ id: "bad", label: "X", type: "text", required: true, extra: "no" }])).toBe(false)
    expect((await request("POST", ROOT, { name: "应用", description: "", fields: [{ id: "field_1", label: "X", type: "text", required: true, code: "alert(1)" }] })).statusCode).toBe(400)
    const created = await request("POST", ROOT, { name: "清单", description: "", fields: FIELDS })
    const app = created.json().app as { id: string; revision: number }
    const published = await request("POST", `${ROOT}/${app.id}/publish`, { revision: app.revision, published: true })
    const shared = published.json().app as { revision: number }
    expect((await request("POST", `${ROOT}/${app.id}/records`, { revision: shared.revision, values: { field_1: "", field_2: "高" } }, OTHER.id)).statusCode).toBe(400)
    expect((await request("POST", `${ROOT}/${app.id}/records`, { revision: shared.revision, values: { field_1: "事项", field_2: "未知" } }, OTHER.id)).statusCode).toBe(400)
    const changed = await request("PUT", `${ROOT}/${app.id}`, { revision: shared.revision, name: "新清单", description: "", fields: FIELDS })
    expect(changed.statusCode).toBe(200)
    const stale = await request("POST", `${ROOT}/${app.id}/records`, { revision: shared.revision, values: { field_1: "事项", field_2: "高" } }, OTHER.id)
    expect(stale.statusCode).toBe(409)
  })

  it("拒绝管理员、待改密账号与异常分页参数", async () => {
    current = await start()
    const { request } = current
    expect((await request("GET", ROOT, undefined, ADMIN.id)).statusCode).toBe(403)
    const pendingPassword: AuthUser = { ...OTHER, mustChangePassword: true }
    const app = Fastify({ logger: false })
    app.addHook("onRequest", async req => { req.authUser = pendingPassword })
    const store = new SharedAppsStore(null)
    registerSharedAppRoutes(app, {} as AdminDeps, { store, auth: AUTH })
    expect((await app.inject({ url: ROOT })).statusCode).toBe(403)
    const created = await request("POST", ROOT, { name: "清单", description: "", fields: FIELDS })
    const id = created.json().app.id as string
    expect((await request("GET", `${ROOT}/${id}/records?offset=-1`)).statusCode).toBe(400)
    await app.close()
    store.close()
  })

  it("账号展示名暂时取不到时列表仍可用，共享人回退为平台成员", async () => {
    const app = Fastify({ logger: false })
    const store = new SharedAppsStore(null)
    app.addHook("onRequest", async req => { req.authUser = OWNER })
    registerSharedAppRoutes(app, {} as AdminDeps, {
      store,
      auth: { memberDisplayNames: () => { throw new Error("账号存储不可用") } },
    })
    try {
      const created = await app.inject({ method: "POST", url: ROOT, payload: { name: "清单", description: "", fields: FIELDS } })
      expect(created.statusCode).toBe(200)
      expect(created.json().app.owner).toEqual({ displayName: "平台成员" })
      expect((await app.inject({ url: ROOT })).json().apps[0].owner).toEqual({ displayName: "平台成员" })
    } finally {
      await app.close()
      store.close()
    }
  })

  it("经完整管理路由装配：Bearer 不能替代个人 Cookie，普通成员可用，管理员拒绝，跨站写被拦截", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "smbot-shared-apps-admin-"))
    try {
      const configDir = path.join(base, CONFIG_DIR_NAME)
      mkdirSync(configDir, { recursive: true })
      writeFileSync(path.join(configDir, "config.json"), JSON.stringify({
        bot_display_name: "测试机器人", admin_acct: "t00900001", access_policy: emptyAccessPolicy(),
        dm_whitelist: [], dm_blacklist: [], sender_whitelist: [], sender_blacklist: [],
      }), "utf8")
      writeFileSync(path.join(configDir, "config.schema.json"), JSON.stringify({ properties: {} }))
      const at = new Date().toISOString()
      writeFileSync(path.join(configDir, USERS_FILE), JSON.stringify({
        users: [OWNER, OTHER, ADMIN].map(account => ({
          id: account.id, username: account.username, name: account.displayName, passwordHash: hashPassword(`pw-${account.id}`),
          role: account.role, enabled: true, mustChangePassword: false, createdAt: at, updatedAt: at,
        })),
      }, null, 2))
      const loader = new ConfigLoader(base)
      loader.load()
      const auth = new AuthService({ dir: configDir, env: {} })
      const store = new SharedAppsStore(null)
      const app = Fastify({ logger: false })
      await registerAdminRoutes(app, {
        baseDir: base, loader, token: "synthetic-shared-apps-bearer",
        ports: { host: "127.0.0.1", callback: 4181, admin: 4182, ui: 3111, connectGateway: false, wsUrl: "ws://127.0.0.1:4180" },
        hostDiagnostics: false, auth, env: {}, accessPolicy: () => loader.accessPolicy(), sharedApps: store,
        hotTopics: {
          list: async () => ({
            ok: true, page: 1, pageSize: 20, total: 0, totalExact: true, pageCount: 0,
            stale: false, fetchedAt: new Date().toISOString(), items: [],
          }),
        },
      })
      const login = async (account: AuthUser) => {
        const result = await app.inject({
          method: "POST", url: "/api/auth/login", payload: { username: account.username, password: `pw-${account.id}` },
        })
        expect(result.statusCode).toBe(200)
        const session = result.cookies.find(item => item.name === SESSION_COOKIE)
        expect(session).toBeDefined()
        return `${SESSION_COOKIE}=${session!.value}`
      }
      try {
        const bearer = { authorization: "Bearer synthetic-shared-apps-bearer" }
        const bearerOnly = await app.inject({ method: "GET", url: ROOT, headers: bearer })
        expect(bearerOnly.statusCode).toBe(403)
        expect(bearerOnly.json()).toMatchObject({ ok: false, code: "session_required" })

        const anonymous = await app.inject({ method: "GET", url: ROOT })
        expect(anonymous.statusCode).toBe(401)
        expect(anonymous.headers["cache-control"]).toBe("no-store")

        const ownerCookie = await login(OWNER)
        const otherCookie = await login(OTHER)
        const adminCookie = await login(ADMIN)

        const crossSite = await app.inject({
          method: "POST", url: ROOT, headers: { cookie: ownerCookie, origin: "http://evil.example" },
          payload: { name: "跨站写入", description: "", fields: FIELDS },
        })
        expect(crossSite.statusCode).toBe(403)
        expect(crossSite.json()).toMatchObject({ code: "origin_rejected" })

        const created = await app.inject({
          method: "POST", url: ROOT, headers: { cookie: ownerCookie },
          payload: { name: "清单", description: "", fields: FIELDS },
        })
        expect(created.statusCode).toBe(200)
        expect(created.headers["cache-control"]).toBe("no-store")
        expect(created.json().app.owner).toEqual({ displayName: OWNER.displayName, avatarRef: "self" })
        const appId = created.json().app.id as string
        const revision = created.json().app.revision as number
        const published = await app.inject({
          method: "POST", url: `${ROOT}/${appId}/publish`, headers: { cookie: ownerCookie },
          payload: { revision, published: true },
        })
        expect(published.statusCode).toBe(200)
        expect((await app.inject({ method: "GET", url: `${ROOT}/${appId}`, headers: { cookie: otherCookie } })).statusCode).toBe(200)
        expect((await app.inject({ method: "GET", url: ROOT, headers: { cookie: adminCookie } })).statusCode).toBe(403)
        expect((await app.inject({ method: "GET", url: `${ROOT}/${appId}`, headers: { cookie: ownerCookie } })).headers["cache-control"]).toBe("no-store")
        const hotTopics = await app.inject({ method: "GET", url: "/api/admin/community/hot-topics", headers: { cookie: otherCookie } })
        expect(hotTopics.statusCode).toBe(200)
        expect(hotTopics.headers["cache-control"]).toBe("no-store")
      } finally {
        store.close()
        await app.close()
      }
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})
