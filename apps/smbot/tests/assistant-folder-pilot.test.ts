import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import Fastify, { type FastifyInstance } from "fastify"
import { expect, it, onTestFinished } from "vitest"
import { ADMIN_PASSWORD_ENV, AuthService, SESSION_COOKIE, USERS_FILE } from "../src/admin/auth.js"
import type { DataMode } from "../src/paths.js"
import { assistantPolicy, createPilot, pilotFile, readPilotRuntime, recordPilotRuntime } from "../src/personal-assistant/folder-pilot.js"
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
  mkdirSync(root)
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

it.each(["isolated", "shared"] as const)("only the two enrolled members get files in %s and rollback keeps existing access", async mode => {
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
  await app.withoutFolders(other)
  expect((await app.download(other, version)).statusCode).toBe(403)
  expect((await app.open(admin)).statusCode).toBe(403)
  expect((await app.list(admin)).statusCode).toBe(403)

  renameSync(file, file + ".disabled")
  const stale = await start({ ...env, SMBOT_ASSISTANT_WORKSPACE_ROOT: root })
  await stale.withoutFolders(other)
  const reverted = await start(env)
  await reverted.withoutFolders(other)
  for (const user of [a, b]) {
    if (mode === "isolated") await reverted.withoutFolders(user)
    else expect((await reverted.open(user)).statusCode).toBe(403)
  }
  expect((await reverted.download(a, version)).statusCode).toBe(403)
  renameSync(file + ".disabled", file)
  const resumed = await start(env)
  expect((await resumed.open(a)).json().folderPilot).toBe(pilot.id)
  expect((await resumed.download(a, version)).body).toBe("甲")
})

it("allows the shared pilot without a baseline list and rejects malformed baseline grants", async () => {
  const { baseDir, auth, a, b, other, pilot, file, start } = fixture("shared")
  const app = await start()
  for (const user of [a, b]) expect((await app.open(user)).json().folderPilot).toBe(pilot.id)
  expect((await app.open(other)).statusCode).toBe(403)
  expect((await app.list(other)).statusCode).toBe(403)
  const invalid = { SMBOT_PERSONAL_ASSISTANT_MEMBER_IDS: other.id + ",*" }
  expect(assistantPolicy(baseDir, "shared", invalid, auth).access).toBeUndefined()
  rmSync(file)
  expect(assistantPolicy(baseDir, "shared", {}, auth).access).toBeUndefined()
})

it.each(["isolated", "shared"] as const)("does not transfer %s enrollment when a username and numeric ID are reused", async mode => {
  const { start, b, dir, baseDir, auth, member } = fixture(mode)
  const app = await start()
  const oldOwner = auth.pluginIdentity(b.id)!.owner
  // Remove the last synthetic row so the actual account allocator reuses its ID.
  const users = path.join(dir, USERS_FILE)
  const data = JSON.parse(readFileSync(users, "utf8"))
  data.users = data.users.filter((row: { id: number }) => row.id !== b.id)
  writeFileSync(users, JSON.stringify(data))
  const replacement = member(b.username)
  expect(replacement.id).toBe(b.id)
  expect(auth.pluginIdentity(b.id)!.owner).not.toBe(oldOwner)
  if (mode === "isolated") await app.withoutFolders(replacement)
  else {
    expect((await app.open(replacement)).statusCode).toBe(403)
    expect((await app.list(replacement)).statusCode).toBe(403)
  }
  const restarted = assistantPolicy(baseDir, mode, {}, auth)
  expect(restarted.root).toBeUndefined()
  expect(restarted.access?.allows(replacement.id)).toBe(mode === "isolated" ? true : undefined)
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
  const running = assistantPolicy(baseDir, "shared", {}, auth).access!.folderPilot!
  expect(running.allows(a.id, auth.pluginIdentity(a.id)!.owner)).toBe(true)
  renameSync(root, root + "-original")
  mkdirSync(root)
  expect(running.allows(a.id, auth.pluginIdentity(a.id)!.owner)).toBe(false)
  expect(assistantPolicy(baseDir, "shared", {}, auth).access).toBeUndefined()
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
    expect((await app.open(a)).statusCode).toBe(403)
  }
})

const uiPort = 23111

it("records the snapshot used to register routes even if the pilot changes under the same ID before listening", () => {
  const { a, b, other, auth, baseDir, root, file, pilot } = fixture("shared")
  const { access } = assistantPolicy(baseDir, "shared", {}, auth)
  const changed = { ...createPilot(baseDir, "shared", root, [a.username, other.username]), id: pilot.id }
  writeFileSync(file, JSON.stringify(changed))
  const close = recordPilotRuntime(baseDir, uiPort, access)
  const receipt = readPilotRuntime(baseDir, pilot, uiPort)
  expect(receipt).toMatchObject({ pid: process.pid, port: uiPort })
  expect(() => readPilotRuntime(baseDir, changed, uiPort)).toThrow()
  const raw = readFileSync(file + ".runtime", "utf8")
  for (const privateValue of [a.username, b.username, other.username, root, ...pilot.members.map(m => m.owner)])
    expect(raw).not.toContain(JSON.stringify(privateValue).slice(1, -1))
  close!()
})

it("does not write a runtime receipt for the normal assistant or the global folder switch", () => {
  const { baseDir, auth, file, root, pilot } = fixture("isolated")
  rmSync(file)
  const { access } = assistantPolicy(baseDir, "isolated", { SMBOT_ASSISTANT_WORKSPACE_ROOT: root }, auth)
  expect(access).toBeDefined()
  expect(recordPilotRuntime(baseDir, uiPort, access)).toBeUndefined()
  expect(recordPilotRuntime(baseDir, uiPort)).toBeUndefined()
  expect(existsSync(file + ".runtime")).toBe(false)
  expect(() => readPilotRuntime(baseDir, pilot, uiPort)).toThrow()
})

it("keeps a newer receipt when the previous instance closes with the same PID, port and policy", () => {
  const { baseDir, auth, file, pilot } = fixture("shared")
  const { access } = assistantPolicy(baseDir, "shared", {}, auth)
  const closePrevious = recordPilotRuntime(baseDir, uiPort, access)
  const previous = readPilotRuntime(baseDir, pilot, uiPort)
  const closeCurrent = recordPilotRuntime(baseDir, uiPort, access)
  const current = readPilotRuntime(baseDir, pilot, uiPort)
  expect(current.run).not.toBe(previous.run)
  closePrevious!()
  expect(readPilotRuntime(baseDir, pilot, uiPort)).toEqual(current)
  closeCurrent!()
  expect(existsSync(file + ".runtime")).toBe(false)
})

it("rejects a stale pilot, wrong port, corrupt receipt or impossible recording time", () => {
  const { baseDir, auth, file, pilot } = fixture("isolated")
  const { access } = assistantPolicy(baseDir, "isolated", {}, auth)
  recordPilotRuntime(baseDir, uiPort, access)
  const read = () => readPilotRuntime(baseDir, pilot, uiPort)
  const receipt = read()
  expect(() => readPilotRuntime(baseDir, pilot, uiPort + 1)).toThrow()
  expect(() => readPilotRuntime(baseDir, { ...pilot, id: randomUUID() }, uiPort)).toThrow()
  for (const contents of ["{", JSON.stringify({ ...receipt, recordedAt: 0 }),
    JSON.stringify({ ...receipt, recordedAt: Number.MAX_SAFE_INTEGER }), JSON.stringify({ ...receipt, pid: -1 })]) {
    writeFileSync(file + ".runtime", contents)
    expect(read).toThrow()
  }
})
