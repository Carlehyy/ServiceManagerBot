import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, onTestFinished } from "vitest"
import { ADMIN_PASSWORD_ENV, AuthService, SESSION_COOKIE } from "../src/admin/auth.js"
import { ConfigLoader } from "../src/config/loader.js"
import { startServers } from "../src/http/server.js"
import { CONFIG_DIR_NAME, type DataMode } from "../src/paths.js"

const host = "127.0.0.1"
const assistant = "/api/personal-assistant"
const folders = assistant + "/folders"
const accounts = "/api/admin/platform-users"
const file = "同名.txt"
type Session = { username: string; cookie: string }

function freePort() {
  return new Promise<number>((resolve, reject) => {
    const socket = createServer()
    socket.on("error", reject)
    socket.listen(0, host, () => {
      const { port } = socket.address() as AddressInfo
      socket.close(() => resolve(port))
    })
  })
}

async function serve(baseDir: string, dataMode: DataMode) {
  const loader = new ConfigLoader(baseDir)
  loader.load()
  const ports = { host, ui: await freePort(), admin: 0, callback: 0, connectGateway: false, wsUrl: "ws://127.0.0.1:0" }
  const origin = "http://" + host + ":" + ports.ui
  const server = await startServers({
    ports, callback: { disabled: true }, xiaolubanUpstream: null,
    admin: { baseDir, dataMode, ports, loader, token: randomUUID(), env: {}, hostDiagnostics: false, smartRouting: null },
  })
  async function request(endpoint: string, user?: Session, body?: object, status = 200, method = body ? "POST" : "GET") {
    const response = await fetch(origin + endpoint, {
      method, redirect: "error",
      headers: { origin, ...(user && { cookie: user.cookie }), ...(body && { "content-type": "application/json" }) },
      body: body && JSON.stringify(body),
    })
    const text = await response.text()
    expect(response.status, method + " " + endpoint.split("?")[0]).toBe(status)
    return { text, headers: response.headers, json: () => JSON.parse(text) }
  }
  async function login(username: string, password: string): Promise<Session> {
    const response = await request("/api/auth/login", undefined, { username, password })
    const cookie = response.headers.get("set-cookie")?.split(";")[0]
    if (!cookie?.startsWith(SESSION_COOKIE + "=")) throw Error("Login did not issue a session")
    return { username, cookie }
  }
  const open = (user: Session, status = 200) => request(assistant, user, { action: "open", username: user.username }, status)
  const call = (user: Session, command: object, status = 200) =>
    request(folders, user, { username: user.username, readOnly: false, ...command }, status)
  const download = (user: Session, version: string, status = 200) =>
    request(folders + "?" + new URLSearchParams({ path: file, version, download: "1" }), user, undefined, status)
  async function checkMember(user: Session) {
    // The sidebar checks the status endpoint before it offers the chat window.
    expect((await request(assistant, user)).json().username).toBe(user.username)
    const view = (await open(user)).json()
    expect(view.folders).toBe(true)
    expect(view).not.toHaveProperty("folderPilot")
  }
  return { server, request, login, open, call, download, checkMember }
}

it.each(["shared", "isolated"] as const)("enrolls existing and new members by default on the %s UI listener", async mode => {
  const baseDir = realpathSync.native(mkdtempSync(join(tmpdir(), "assistant-enrollment-")))
  let app: Awaited<ReturnType<typeof serve>> | undefined
  onTestFinished(async () => {
    try { await app?.server.close() } finally { rmSync(baseDir, { recursive: true, force: true, maxRetries: 3 }) }
  })
  const dir = join(baseDir, CONFIG_DIR_NAME)
  mkdirSync(dir)
  writeFileSync(join(dir, "config.json"), "{}")
  const password = randomUUID()
  const auth = new AuthService({ dir, env: { [ADMIN_PASSWORD_ENV]: password } })
  const existing = auth.createPlatformUser({ username: "t00900011", name: "合成甲", email: "a@example.com" })
  if (!existing.ok) throw Error(existing.code)
  expect(auth.changePassword(existing.user.id, existing.initialPassword, password)).toBe("ok")

  app = await serve(baseDir, mode)
  const a = await app.login(existing.user.username, password)
  await app.checkMember(a)
  const admin = await app.login("admin", password)
  const list = { op: "list", path: "" }
  await app.open(admin, 403)
  await app.call(admin, list, 403)
  const created = (await app.request(accounts, admin, {
    username: "t00900012", name: "合成乙", email: "b@example.com",
  }, 201)).json()
  const b = await app.login(created.user.username, created.initialPassword)
  await app.open(b, 403)
  await app.call(b, list, 403)
  await app.request("/api/auth/change-password", b, { currentPassword: created.initialPassword, newPassword: randomUUID() })
  await app.checkMember(b)
  const change = { op: "create", path: file, requestId: randomUUID() }
  const first = (await app.call(a, { ...change, text: "甲" })).json().entry
  expect((await app.call(b, list)).json().entries).toEqual([])
  const second = (await app.call(b, { ...change, text: "乙" })).json().entry
  expect(first.version).not.toBe(second.version)
  expect(existsSync(join(baseDir, "data", "assistant-workspaces", mode, "index.sqlite"))).toBe(true)
  await app.call(b, { ...list, username: a.username }, 403)
  await app.download(admin, first.version, 403)
  async function checkIsolation(client: Awaited<ReturnType<typeof serve>>) {
    expect((await client.download(a, first.version)).text).toBe("甲")
    expect((await client.download(b, second.version)).text).toBe("乙")
    await client.download(a, second.version, 409)
    await client.download(b, first.version, 409)
  }
  await checkIsolation(app)
  await app.server.close()
  app = undefined
  app = await serve(baseDir, mode)
  await app.checkMember(a)
  await app.checkMember(b)
  await checkIsolation(app)
  await app.request(accounts + "/" + created.user.id, admin, { enabled: false }, 200, "PATCH")
  await app.open(b, 401)
  await app.call(b, list, 401)
  await app.download(b, second.version, 401)
  expect((await app.download(a, first.version)).text).toBe("甲")
}, 90_000)
