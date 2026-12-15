import Fastify from "fastify"
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { registerAdminRoutes } from "../src/admin/routes.js"
import { ConfigLoader } from "../src/config/loader.js"
import { DEV_DEFAULT_PORTS } from "../src/config/ports.js"

async function appAt() {
  const base = mkdtempSync(path.join(tmpdir(), "smbot-admin-"))
  mkdirSync(path.join(base, "eabot_config"), { recursive: true })
  mkdirSync(path.join(base, "data"), { recursive: true })
  writeFileSync(path.join(base, "eabot_config", "config.json"), JSON.stringify({
    bot_display_name: "服务经理Bot",
    admin_acct: "h00914276",
    group_whitelist: ["1022664912033419453"],
    group_blacklist: [],
    // 名单冲突校验仍覆盖这两份旧名单键（本夹具未注入 accessPolicy，治理键不拒）
    admins: [],
    team_members: [],
  }, null, 2))
  const loader = new ConfigLoader(base)
  loader.load()
  const app = Fastify()
  await registerAdminRoutes(app, {
    baseDir: base,
    loader,
    token: "test-token-value",
    hostDiagnostics: false,
    ports: {
      host: "127.0.0.1",
      callback: DEV_DEFAULT_PORTS.callback,
      admin: DEV_DEFAULT_PORTS.admin,
      ui: DEV_DEFAULT_PORTS.ui,
      connectGateway: false,
      wsUrl: "ws://127.0.0.1:4180",
    },
  })
  return { app, base }
}

describe("admin api", () => {
  it("health is public, others need bearer", async () => {
    const { app } = await appAt()
    const h = await app.inject({ method: "GET", url: "/api/admin/health" })
    expect(h.statusCode).toBe(200)
    expect(h.json().service).toBe("smbot-admin")
    const s = await app.inject({ method: "GET", url: "/api/admin/status" })
    expect(s.statusCode).toBe(401)
    const ok = await app.inject({ method: "GET", url: "/api/admin/status", headers: { authorization: "Bearer test-token-value" } })
    expect(ok.statusCode).toBe(200)
    expect(ok.json().pm2Note).toContain("weitsmbot")
    expect(ok.json()).toMatchObject({ pm2: null, pm2Error: "隔离环境未启用本机诊断", ports: {} })
    expect(ok.json().bot.displayName).toBe("服务经理Bot")
    await app.close()
  })

  it("rejects acl conflicts, retired group list keys and pm2 denylist", async () => {
    const { app } = await appAt()
    const auth = { authorization: "Bearer test-token-value" }
    const bad = await app.inject({
      method: "PUT", url: "/api/admin/config", headers: { ...auth, "content-type": "application/json" },
      payload: { values: { admins: ["t00100001"], team_members: ["t00100001"] } },
    })
    expect(bad.statusCode).toBe(400)
    expect(bad.json().error).toContain("名单冲突")

    // 旧群门禁已下线：群白/黑名单与群内成员名单不再接受编辑，磁盘旧值只读保留
    const retired = await app.inject({
      method: "PUT", url: "/api/admin/config", headers: { ...auth, "content-type": "application/json" },
      payload: { values: { group_whitelist: ["1"], group_blacklist: ["2"] } },
    })
    expect(retired.statusCode).toBe(400)
    expect(retired.json().error).toContain("已退役")
    expect(retired.json().retired).toEqual(["group_whitelist", "group_blacklist"])

    const pm2 = await app.inject({
      method: "POST", url: "/api/admin/pm2", headers: { ...auth, "content-type": "application/json" },
      payload: { action: "restart", confirm: true, name: "weitsmbot" },
    })
    expect(pm2.statusCode).toBe(403)
    expect(pm2.json().error).toContain("weitsmbot")
    await app.close()
  })
})
