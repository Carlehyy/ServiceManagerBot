import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import Fastify, { type FastifyInstance } from "fastify"
import { expect, it, onTestFinished } from "vitest"
import { ADMIN_PASSWORD_ENV, AuthService, SESSION_COOKIE, USERS_FILE } from "../src/admin/auth.js"
import { ModelStorage } from "../src/model-config/storage.js"
import { runtimeDataPath, type DataMode } from "../src/paths.js"
import { assistantPolicy, createPilot, pilotFile, prepareWorkspaceRoot, readWorkspaceRuntime, recordPilotRuntime } from "../src/personal-assistant/folder-pilot.js"
import { registerAssistant } from "../src/personal-assistant/routes.js"
import { assistantPreviewFetch } from "./fixtures/assistant-model.js"

const url = "/api/personal-assistant"
const folders = url + "/folders"
type Member = { id: number; username: string; cookie: string }

function fixture(mode: DataMode) {
  const home = realpathSync.native(mkdtempSync(path.join(tmpdir(), "assistant-pilot-")))
  let server: FastifyInstance | undefined
  onTestFinished(async () => {
    try { await server?.close() } finally { rmSync(home, { recursive: true, force: true }) }
  })
  const baseDir = path.join(home, "platform")
  const root = path.join(home, "originals")
  const dir = path.join(baseDir, "eabot_config")
  mkdirSync(dir, { recursive: true })
  prepareWorkspaceRoot(root, true)
  const auth = new AuthService({ dir, env: { [ADMIN_PASSWORD_ENV]: randomUUID() } })
  function session({ id, username }: Pick<Member, "id" | "username">): Member {
    return { id, username, cookie: SESSION_COOKIE + "=" + auth.createSession(id).token }
  }
  function member(username: string) {
    const result = auth.createPlatformUser({ username, name: "合成成员", email: username + "@example.com" })
    if (!result.ok) throw Error(result.code)
    expect(auth.changePassword(result.user.id, result.initialPassword, randomUUID())).toBe("ok")
    return session(result.user)
  }
  const admin = session(auth.listPlatformAccounts().find(user => user.role === "admin")!)
  const other = member("t00900013")
  const a = member("t00900011")
  const b = member("t00900012")
  const file = pilotFile(baseDir)
  const pilot = createPilot(baseDir, mode, root, [a.username, b.username])
  writeFileSync(file, JSON.stringify(pilot))

  async function start(env: NodeJS.ProcessEnv = {}) {
    await server?.close()
    const app = server = Fastify()
    const { access, root } = assistantPolicy(baseDir, mode, env, auth)
    // Mirror the UI listener. Omitting the access argument would select preview defaults.
    if (!access) throw Error("Expected the assistant route to be available")
    app.addHook("onRequest", async req => {
      req.sessionToken = req.headers.cookie?.slice(SESSION_COOKIE.length + 1) ?? null
      req.authUser = auth.userBySession(req.sessionToken)
    })
    registerAssistant(app, baseDir, auth, assistantPreviewFetch, undefined, {}, undefined, undefined,
      access, undefined, undefined, root)
    const post = ({ username, cookie }: Member, endpoint: string, body: object) =>
      app.inject({ url: endpoint, method: "POST", headers: { cookie }, payload: { username, ...body } })
    const open = (user: Member) => post(user, url, { action: "open" })
    const list = (user: Member) => post(user, folders, { readOnly: true, op: "list", path: "" })
    const create = (user: Member, text: string) => post(user, folders, {
      op: "create", requestId: randomUUID(), readOnly: false, path: "试用.txt", text,
    })
    const download = ({ cookie }: Member, version: string) => app.inject({
      url: folders + "?" + new URLSearchParams({ path: "试用.txt", version, download: "1" }), headers: { cookie },
    })
    async function withoutFolders(user: Member) {
      const res = await open(user)
      expect(res.statusCode).toBe(200)
      expect(res.json().folders).toBe(false)
      expect(res.json()).not.toHaveProperty("folderPilot")
      expect((await list(user)).statusCode).toBe(403)
      expect((await create(user, "不可写")).statusCode).toBe(403)
    }
    return { open, list, create, download, withoutFolders }
  }
  return { a, b, other, admin, auth, baseDir, dir, root, file, pilot, start, member }
}

it.each(["isolated", "shared"] as const)("upgrades a %s trial in place without inheriting its two-member limit", async mode => {
  const { a, b, other, admin, root, file, pilot, start } = fixture(mode)
  const env = { SMBOT_PERSONAL_ASSISTANT_MEMBER_IDS: String(other.id) }
  const app = await start(env)
  expect(pilot.members.map(m => m.id)).toEqual([a.id, b.id])
  expect(JSON.stringify(pilot)).not.toContain(a.username)
  for (const user of [a, b]) {
    const res = await app.open(user)
    expect(res.json()).toMatchObject({ folders: true, folderPilot: pilot.id })
    expect(res.body).not.toContain(root)
    expect((await app.list(user)).json().entries).toEqual([])
  }
  const first = await app.create(a, "甲")
  const second = await app.create(b, "乙")
  expect(first.statusCode).toBe(200)
  expect(second.statusCode).toBe(200)
  const version = first.json().entry.version
  expect((await app.download(a, version)).body).toBe("甲")
  expect((await app.download(b, second.json().entry.version)).body).toBe("乙")
  expect((await app.download(b, version)).statusCode).toBe(409)
  expect((await app.open(other)).json().folders).toBe(true)
  expect((await app.list(other)).json().entries).toEqual([])
  expect((await app.download(other, version)).statusCode).toBe(409)
  expect((await app.create(other, "丙")).statusCode).toBe(200)
  expect((await app.open(admin)).statusCode).toBe(403)
  expect((await app.list(admin)).statusCode).toBe(403)
  const resumed = await start({ SMBOT_PERSONAL_ASSISTANT_MEMBER_IDS: other.id + ",*" })
  expect((await resumed.open(a)).json().folderPilot).toBe(pilot.id)
  expect((await resumed.download(a, version)).body).toBe("甲")
  expect((await resumed.list(other)).json().entries).toHaveLength(1)
  renameSync(file, file + ".disabled")
  // Do not silently relocate a previously active installation.
  await (await start(env)).withoutFolders(a)
})

it("leaves an already archived volume sealed and uses a separate default root", async () => {
  const { baseDir, a, other, file, root, start } = fixture("shared")
  renameSync(file, file + ".disabled")
  await (await start({ SMBOT_ASSISTANT_WORKSPACE_ROOT: root })).withoutFolders(other)
  const app = await start()
  for (const user of [a, other]) {
    expect((await app.open(user)).json().folders).toBe(true)
    expect((await app.list(user)).json().entries).toEqual([])
  }
  expect(existsSync(path.join(root, "shared"))).toBe(false)
  expect(existsSync(path.join(baseDir, "data", "assistant-workspaces", "shared", "index.sqlite"))).toBe(true)
})

it.each(["isolated", "shared"] as const)("does not transfer %s enrollment when a username and numeric ID are reused", async mode => {
  const { start, b, dir, auth, member } = fixture(mode)
  const app = await start()
  expect((await app.open(b)).json().folders).toBe(true)
  const created = await app.create(b, "原账号私密")
  expect(created.statusCode).toBe(200)
  const oldOwner = auth.pluginIdentity(b.id)!.owner
  // Remove the last synthetic row so the actual account allocator reuses its ID.
  const users = path.join(dir, USERS_FILE)
  const data = JSON.parse(readFileSync(users, "utf8"))
  data.users = data.users.filter((row: { id: number }) => row.id !== b.id)
  writeFileSync(users, JSON.stringify(data))
  const replacement = member(b.username)
  expect(replacement.id).toBe(b.id)
  expect(auth.pluginIdentity(b.id)!.owner).not.toBe(oldOwner)
  expect(auth.userBySession(b.cookie.slice(SESSION_COOKIE.length + 1))).toBeNull()
  for (const restart of [false, true]) {
    const target = restart ? await start() : app
    expect((await target.open(replacement)).statusCode).toBe(403)
    expect((await target.list(replacement)).statusCode).toBe(403)
    expect((await target.download(replacement, created.json().entry.version)).statusCode).toBe(403)
  }
})

it("keeps serving other members when an original participant is disabled and rejects an unowned chat", async () => {
  const { start, a, b, admin, auth, baseDir } = fixture("shared")
  const app = await start()
  await app.open(a)
  await app.open(b)
  const created = await app.create(b, "本人")
  expect(auth.setPlatformUserEnabled(a.id, false, admin.id).ok).toBe(true)
  const resumed = await start()
  expect((await resumed.open(a)).statusCode).toBe(403)
  expect((await resumed.download(b, created.json().entry.version)).body).toBe("本人")
  const storage = new ModelStorage(runtimeDataPath(baseDir, "personalAssistant", "shared"))
  const doc = storage.read(b.id) as { owner?: string }
  delete doc.owner
  storage.write(b.id, doc)
  expect((await resumed.open(b)).statusCode).toBe(403)
  expect((await resumed.list(b)).statusCode).toBe(403)
  expect(storage.read(b.id)).not.toHaveProperty("owner")
})

it("rejects an ambiguous account even with a freshly issued session", async () => {
  const { a, dir, auth, start } = fixture("shared")
  const file = path.join(dir, USERS_FILE)
  const data = JSON.parse(readFileSync(file, "utf8"))
  data.users.find((row: { id: number }) => row.id === a.id).createdAt = ""
  writeFileSync(file, JSON.stringify(data))
  const fresh = { ...a, cookie: SESSION_COOKIE + "=" + auth.createSession(a.id).token }
  const app = await start()
  expect((await app.open(fresh)).statusCode).toBe(403)
  expect((await app.list(fresh)).statusCode).toBe(403)
})

it("requires two distinct eligible members and a separate, existing root whose identity survives restart", () => {
  const { baseDir, auth, admin, a, b, root } = fixture("shared")
  const enroll = (names: string[], location = root) => createPilot(baseDir, "shared", location, names)
  for (const names of [[a.username], [a.username, a.username], [a.username, admin.username], [a.username, "t00900099"]])
    expect(() => enroll(names)).toThrow()
  expect(() => enroll([a.username, b.username], baseDir)).toThrow()
  expect(() => enroll([a.username, b.username], path.join(root, "missing"))).toThrow()
  const pending = auth.createPlatformUser({ username: "t00900014", name: "待改密", email: "pending@example.com" })
  if (!pending.ok) throw Error(pending.code)
  expect(() => enroll([a.username, pending.user.username])).toThrow()
  const running = assistantPolicy(baseDir, "shared", {}, auth).access!.workspace!
  expect(running.allows(a.id, auth.pluginIdentity(a.id)!.owner)).toBe(true)
  renameSync(root, root + "-original")
  prepareWorkspaceRoot(root, true)
  expect(running.allows(a.id, auth.pluginIdentity(a.id)!.owner)).toBe(false)
  expect(assistantPolicy(baseDir, "shared", {}, auth).root).toBeUndefined()
  expect(auth.setPlatformUserEnabled(b.id, false, admin.id).ok).toBe(true)
  expect(() => enroll([a.username, b.username])).toThrow()
})

it("fails closed for damaged, mismatched and conflicting pilots without removing prior assistant access", async () => {
  const { a, other, file, pilot, root, start } = fixture("shared")
  const baseline = { SMBOT_PERSONAL_ASSISTANT_MEMBER_IDS: String(other.id) }
  for (const [contents, env] of [
    ["{", baseline],
    [JSON.stringify({ ...pilot, mode: "isolated" }), baseline],
    [JSON.stringify({ ...pilot, members: [pilot.members[0], pilot.members[0]] }), baseline],
    [JSON.stringify(pilot), { ...baseline, SMBOT_ASSISTANT_WORKSPACE_ROOT: root }],
  ] as const) {
    writeFileSync(file, contents)
    const app = await start(env)
    await app.withoutFolders(other)
    await app.withoutFolders(a)
  }
})

const uiPort = 23111

it("checks the physical root, mode and saved scope against the running snapshot", () => {
  const { a, b, other, auth, baseDir, root, file, pilot, dir } = fixture("shared")
  const { access } = assistantPolicy(baseDir, "shared", {}, auth)
  const close = recordPilotRuntime(baseDir, uiPort, access)
  const receipt = readWorkspaceRuntime(baseDir, uiPort)
  expect(receipt).toMatchObject({ pid: process.pid, port: uiPort, scope: { root, mode: "shared" } })
  const raw = readFileSync(file + ".runtime", "utf8")
  for (const privateValue of [a.username, b.username, other.username, root, ...pilot.members.map(m => m.owner)])
    expect(raw).not.toContain(JSON.stringify(privateValue).slice(1, -1))
  const scopeFile = path.join(dir, "assistant-workspace.shared.json")
  const saved = readFileSync(scopeFile, "utf8")
  writeFileSync(scopeFile, saved.replace(pilot.id, randomUUID()))
  expect(() => readWorkspaceRuntime(baseDir, uiPort)).toThrow()
  writeFileSync(scopeFile, saved)
  const modeDir = path.join(root, "shared")
  renameSync(modeDir, modeDir + "-old")
  mkdirSync(modeDir)
  expect(access!.workspace!.allows(a.id, auth.pluginIdentity(a.id)!.owner)).toBe(false)
  expect(() => readWorkspaceRuntime(baseDir, uiPort)).toThrow()
  expect(assistantPolicy(baseDir, "shared", {}, auth).root).toBeUndefined()
  close!()
})

it("refuses to rebuild a previously used volume emptied in place, even after restart", async () => {
  const { a, other, start, root } = fixture("shared")
  const app = await start()
  await app.open(a)
  expect((await app.create(a, "原始数据")).statusCode).toBe(200)
  const modeDir = path.join(root, "shared")
  for (const name of ["originals", "versions", "staging", "trash", "index.sqlite"])
    rmSync(path.join(modeDir, name), { recursive: true })
  await app.withoutFolders(other)
  const restarted = await start()
  await restarted.withoutFolders(a)
  expect(existsSync(path.join(modeDir, "index.sqlite"))).toBe(false)
})

it("keeps a custom volume and rejects conflicts, invalid paths and credential stores", () => {
  const { baseDir, auth, file, root, dir } = fixture("isolated")
  rmSync(file)
  const policy = (value: string) => assistantPolicy(baseDir, "isolated", { SMBOT_ASSISTANT_WORKSPACE_ROOT: value }, auth)
  for (const path of ["relative", baseDir, dir, root + " "]) expect(policy(path).root).toBeUndefined()
  expect(policy(root).root).toBe(root)
  expect(assistantPolicy(baseDir, "isolated", {}, auth).root).toBeUndefined()
  expect(recordPilotRuntime(baseDir, uiPort)).toBeUndefined()
  expect(existsSync(file + ".runtime")).toBe(false)
})

it("keeps a newer receipt when the previous instance closes with the same PID, port and policy", () => {
  const { baseDir, auth, file } = fixture("shared")
  const { access } = assistantPolicy(baseDir, "shared", {}, auth)
  const closePrevious = recordPilotRuntime(baseDir, uiPort, access)
  const previous = readWorkspaceRuntime(baseDir, uiPort)
  const closeCurrent = recordPilotRuntime(baseDir, uiPort, access)
  const current = readWorkspaceRuntime(baseDir, uiPort)
  expect(current.run).not.toBe(previous.run)
  closePrevious!()
  expect(readWorkspaceRuntime(baseDir, uiPort)).toEqual(current)
  closeCurrent!()
  expect(existsSync(file + ".runtime")).toBe(false)
})

it("rejects a stale pilot, wrong port, corrupt receipt or impossible recording time", () => {
  const { baseDir, auth, file } = fixture("isolated")
  const { access } = assistantPolicy(baseDir, "isolated", {}, auth)
  recordPilotRuntime(baseDir, uiPort, access)
  const read = () => readWorkspaceRuntime(baseDir, uiPort)
  const { scope, ...receipt } = read()
  expect(scope.mode).toBe("isolated")
  expect(() => readWorkspaceRuntime(baseDir, uiPort + 1)).toThrow()

  for (const contents of ["{", JSON.stringify({ ...receipt, liveCheck: 1 }), JSON.stringify({ ...receipt, recordedAt: 0 }),
    JSON.stringify({ ...receipt, recordedAt: Number.MAX_SAFE_INTEGER }), JSON.stringify({ ...receipt, pid: -1 })]) {
    writeFileSync(file + ".runtime", contents)
    expect(read).toThrow()
  }
})
