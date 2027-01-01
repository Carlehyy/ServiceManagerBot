import Fastify from "fastify"
import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { expect, it } from "vitest"
import { ADMIN_PASSWORD_ENV, AuthService } from "../src/admin/auth.js"
import { registerAdminRoutes } from "../src/admin/routes.js"
import { ConfigLoader } from "../src/config/loader.js"
import { DEV_DEFAULT_PORTS } from "../src/config/ports.js"
import { runtimeDataPath } from "../src/paths.js"

it("团队配置隔离身份，原子发布，拒绝过期、非法和损坏的数据", async () => {
  const baseDir = mkdtempSync(path.join(tmpdir(), "team-test-"))
  const app = Fastify()
  const password = randomUUID()
  const token = randomUUID()
  const env = { [ADMIN_PASSWORD_ENV]: password }
  const auth = new AuthService({ dir: path.join(baseDir, "eabot_config"), env })
  try {
    await registerAdminRoutes(app, {
      baseDir, loader: new ConfigLoader(baseDir), token, auth, env, dataMode: "isolated", hostDiagnostics: false,
      ports: { ...DEV_DEFAULT_PORTS, host: "127.0.0.1", connectGateway: false, wsUrl: "ws://127.0.0.1:4180" },
    })
    const login = async (username: string, value: string) => {
      const res = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username, password: value } })
      expect(res.statusCode).toBe(200)
      return { cookie: String(res.headers["set-cookie"]).split(";")[0]! }
    }
    const admin = await login("admin", password)
    const user = auth.createPlatformUser({ username: "wx200001", name: "测试成员", email: "test@example.com" })
    if (!user.ok) throw new Error(user.code)
    const member = await login(user.user.username, user.initialPassword)
    const url = "/api/admin/team"
    const name = "/api/auth/team-name"
    const readMap = "/api/team/map"
    const patch = (headers: Record<string, string | undefined>, payload: object) => app.inject({ method: "PATCH", url, headers, payload })
    const change = { name: "示例团队", revision: 0 }
    expect((await app.inject(name)).json()).toEqual({ name: "企业智能协作平台" })
    const file = runtimeDataPath(baseDir, "team", "isolated")
    mkdirSync(path.dirname(file), { recursive: true })
    const legacy = JSON.stringify({ revision: 0, name: "服务经理智能团队", map: null })
    writeFileSync(file, legacy)
    expect((await app.inject(name)).json()).toEqual({ name: "企业智能协作平台" })
    expect((await app.inject({ url, headers: admin })).json()).toEqual({ revision: 0, name: "企业智能协作平台", map: null })
    expect(readFileSync(file, "utf8")).toBe(legacy)
    expect((await app.inject(readMap)).statusCode).toBe(401)
    expect((await app.inject({ url: readMap, headers: { authorization: "Bearer " + token } })).statusCode).toBe(403)
    expect((await app.inject({ url: readMap, headers: member })).statusCode).toBe(403)
    expect((await app.inject({ method: "POST", url: "/api/auth/change-password", headers: member,
      payload: { currentPassword: user.initialPassword, newPassword: randomUUID() } })).statusCode).toBe(200)
    expect((await app.inject({ url, headers: member })).statusCode).toBe(403)
    for (const headers of [member, { authorization: "Bearer " + token }, { ...admin, origin: "https://example.org" }]) {
      expect((await patch(headers, change)).statusCode).toBe(403)
    }
    expect((await patch(admin, { ...change, name: " " })).statusCode).toBe(400)
    const results = await Promise.all([patch(admin, change), patch(admin, change)])
    expect(results.map(r => r.statusCode).sort()).toEqual([200, 409])
    const tile = { id: "topic", label: "手册", description: "介绍", links: [{ label: "示例", url: "/knowledge" }], keepDetails: false }
    const map = [{ id: "area", label: "分区", modules: [{ id: "module", note: "", label: "模块", tiles: [tile] }] }]
    for (const bad of ["javascript:alert(1)", "//example.com", "https://a:b@example.com", "/\\example.org"]) {
      const invalid = structuredClone(map)
      invalid[0]!.modules[0]!.tiles[0]!.links[0]!.url = bad
      expect((await patch(admin, { map: invalid, revision: 1 })).statusCode).toBe(400)
    }
    expect((await patch(admin, { revision: 1, map })).statusCode).toBe(200)
    expect((await app.inject(name)).json()).toEqual({ name: change.name })
    expect((await app.inject({ url: readMap, headers: member })).json()).toEqual({ map })
    expect((await patch(admin, { name: "再改名", revision: 2 })).json()).toEqual({ map, revision: 3, name: "再改名" })
    expect((await app.inject(name)).json()).toEqual({ name: "再改名" })
    writeFileSync(file, "{")
    expect((await app.inject(name)).statusCode).toBe(503)
    expect((await app.inject({ url: readMap, headers: member })).statusCode).toBe(503)
    expect((await patch(admin, change)).statusCode).toBe(503)
    expect(readFileSync(file, "utf8")).toBe("{")
  } finally {
    await app.close()
    rmSync(baseDir, { recursive: true, force: true })
  }
})
