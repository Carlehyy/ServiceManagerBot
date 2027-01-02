import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import Fastify from "fastify"
import { zipSync } from "fflate"
import { expect, it, onTestFinished, vi } from "vitest"
import { ADMIN_PASSWORD_ENV, AuthService, SESSION_COOKIE } from "../src/admin/auth.js"
import { OfficePreview } from "../src/admin/employee-preview.js"
import { ModelStorage } from "../src/model-config/storage.js"
import * as attachments from "../src/personal-assistant/attachments.js"
import { assistantPolicy } from "../src/personal-assistant/folder-pilot.js"
import { FolderStore } from "../src/personal-assistant/folder-store.js"
import { registerAssistant } from "../src/personal-assistant/routes.js"
import { assistantPreviewFetch } from "./fixtures/assistant-model.js"

const assistant = "/api/personal-assistant"
const folders = assistant + "/folders"

async function fixture() {
  const baseDir = realpathSync.native(mkdtempSync(join(tmpdir(), "assistant-folder-http-")))
  const app = Fastify()
  onTestFinished(async () => {
    vi.restoreAllMocks()
    try { await app.close() } finally { rmSync(baseDir, { recursive: true, force: true }) }
  })
  const dir = join(baseDir, "eabot_config")
  mkdirSync(dir)
  const auth = new AuthService({ dir, env: { [ADMIN_PASSWORD_ENV]: randomUUID() } })
  const username = "t00900172"
  const account = auth.createPlatformUser({ username, name: "合成成员", email: username + "@example.com" })
  if (!account.ok) throw Error(account.code)
  const { id } = account.user
  expect(auth.changePassword(id, account.initialPassword, randomUUID())).toBe("ok")
  const { access, root } = assistantPolicy(baseDir, "isolated", {}, auth)
  if (!access?.workspace || !root) throw Error("Expected isolated storage")
  const login = () => auth.createSession(id).token
  let session = login()
  app.addHook("preHandler", async req => {
    req.sessionToken = req.headers.cookie?.slice(SESSION_COOKIE.length + 1) ?? null
    req.authUser = auth.userBySession(req.sessionToken)
  })
  registerAssistant(app, baseDir, auth, assistantPreviewFetch, undefined, {}, undefined, undefined,
    access, undefined, undefined, root)
  const headers = () => ({ cookie: SESSION_COOKIE + "=" + session })
  const open = await app.inject({ url: assistant, method: "POST", headers: headers(), payload: { username, action: "open" } })
  expect(open.statusCode, open.body).toBe(200)
  const call = (payload: object) => app.inject({ method: "POST", url: folders, headers: headers(),
    payload: { username, readOnly: false, ...payload } })
  const preview = ({ path, version }: { path: string; version: string }) => app.inject({
    url: folders + "?" + new URLSearchParams({ path, version, preview: "1" }), headers: headers(),
  })
  return { auth, workspace: access.workspace, call, preview, revoke: () => auth.destroySession(session),
    relogin: () => { session = login() } }
}

it("bounds synchronous folder I/O per request and honors revocation on the next request", async () => {
  const { auth, workspace, call, preview, revoke } = await fixture()
  // Each of these lookups loads the account file. Include the Fastify session hook in the budget.
  const userBySession = auth.userBySession.bind(auth)
  const session = vi.spyOn(auth, "userBySession")
  const accounts = [session, vi.spyOn(auth, "pluginIdentity"), vi.spyOn(auth, "workspaceIdentity")]
  const volume = vi.spyOn(workspace, "allows")
  const space = vi.spyOn(ModelStorage.prototype, "read")
  const contents = vi.spyOn(FolderStore.prototype, "read")
  function checkBudget(op: string) {
    expect.soft(accounts.reduce((sum, spy) => sum + spy.mock.calls.length, 0), op).toBeLessThanOrEqual(5)
    expect.soft(volume, op).toHaveBeenCalledTimes(1)
    expect.soft(space, op).toHaveBeenCalledTimes(1)
    for (const spy of [...accounts, volume, space]) spy.mockClear()
  }
  const path = "笔记.txt"
  const created = await call({ op: "create", path, requestId: randomUUID(), text: "原文" })
  expect(created.statusCode, created.body).toBe(200)
  checkBudget("create")
  const { entry } = created.json()
  const list = { op: "list", path: "", search: "笔记" }
  expect((await call(list)).json().entries).toEqual([entry])
  checkBudget("search")
  expect((await call({ op: "versions", path })).json().entry).toEqual(entry)
  checkBudget("versions")
  expect((await preview(entry)).body).toBe("原文")
  checkBudget("preview")
  expect(contents).toHaveBeenCalledTimes(1)
  // The preHandler succeeded, then another request logged the member out.
  session.mockImplementationOnce(token => {
    const user = userBySession(token)
    revoke()
    return user
  })
  expect((await call(list)).statusCode).toBe(403)
})

it("checks the bound volume immediately before opening storage, even if it changed during space loading", async () => {
  const { workspace, call } = await fixture()
  const read = ModelStorage.prototype.read
  vi.spyOn(ModelStorage.prototype, "read").mockImplementationOnce(function (this: ModelStorage, id) {
    const space = read.call(this, id)
    vi.spyOn(workspace, "allows").mockReturnValue(false)
    return space
  })
  const request = { op: "create", path: "草稿.txt", requestId: randomUUID(), text: "草稿" }
  expect((await call(request)).statusCode).toBe(403)
  vi.restoreAllMocks()
  expect((await call({ op: "list", path: "" })).json().entries).toEqual([])
})

it("rechecks the session after decoding media before publishing an upload", async () => {
  const { call, revoke, relogin } = await fixture()
  const decode = attachments.decodeMedia
  vi.spyOn(attachments, "decodeMedia").mockImplementationOnce(async (...args) => {
    const bytes = await decode(...args)
    revoke()
    return bytes
  })
  const data = Buffer.from("%PDF-1.5\nexample\n%%EOF").toString("base64")
  const result = await call({ op: "upload", requestId: randomUUID(), path: "文档.pdf", data })
  expect(result.statusCode).toBe(403)
  relogin()
  expect((await call({ op: "list", path: "" })).json().entries).toEqual([])
})

it("rechecks volume access and the original after asynchronous conversion before returning bytes", async () => {
  const { workspace, call, preview } = await fixture()
  const data = Buffer.from(zipSync({ "[Content_Types].xml": Buffer.from("<a/>"), "word/document.xml": Buffer.from("<b/>") })).toString("base64")
  const path = "报告.docx"
  const uploaded = await call({ op: "upload", requestId: randomUUID(), path, data })
  expect(uploaded.statusCode, uploaded.body).toBe(200)
  const { entry } = uploaded.json()
  const volume = vi.spyOn(workspace, "allows")
  const convert = vi.spyOn(OfficePreview.prototype, "convert")
  convert.mockImplementationOnce(async () => {
    volume.mockReturnValueOnce(false)
    return Buffer.from("private")
  })
  expect((await preview(entry)).statusCode).toBe(403)
  // Ordinary edits and trash leave the requested historic version readable.
  // Simulate storage returning different bytes for that same version.
  const read = vi.spyOn(FolderStore.prototype, "read")
  convert.mockImplementationOnce(async () => {
    read.mockReturnValueOnce(Buffer.from("changed"))
    return Buffer.from("private")
  })
  const stale = await preview(entry)
  expect(stale.statusCode).toBe(409)
  expect(stale.body).not.toContain("private")
})
