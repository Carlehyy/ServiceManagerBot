import Fastify from "fastify"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { registerAdminRoutes } from "../src/admin/routes.js"
import { ConfigLoader } from "../src/config/loader.js"
import { DEV_DEFAULT_PORTS } from "../src/config/ports.js"

/** 与 admin.test.ts 的 appAt 相同模式：临时 baseDir + ConfigLoader + registerAdminRoutes；未传 env → dataMode 默认 isolated。 */
async function appAt() {
  const base = mkdtempSync(path.join(tmpdir(), "smbot-admin-faq-"))
  mkdirSync(path.join(base, "eabot_config"), { recursive: true })
  mkdirSync(path.join(base, "data"), { recursive: true })
  writeFileSync(path.join(base, "eabot_config", "config.json"), JSON.stringify({
    bot_display_name: "服务经理Bot",
    admin_acct: "h00914276",
    group_whitelist: ["1022664912033419453"],
    group_blacklist: [],
  }, null, 2))
  const loader = new ConfigLoader(base)
  loader.load()
  const app = Fastify()
  await registerAdminRoutes(app, {
    baseDir: base,
    loader,
    token: "test-token-value",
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

const AUTH = { authorization: "Bearer test-token-value", "content-type": "application/json" }

describe("admin faq api", () => {
  it("requires auth (401 without bearer token)", async () => {
    const { app } = await appAt()
    const g = await app.inject({ method: "GET", url: "/api/admin/faq" })
    expect(g.statusCode).toBe(401)
    const p = await app.inject({ method: "PUT", url: "/api/admin/faq", payload: { faq: "# x" } })
    expect(p.statusCode).toBe(401)
    await app.close()
  })

  it("GET returns { ok, mode, paths, faq, pending, review } shape with empty fallbacks", async () => {
    const { app, base } = await appAt()
    const r = await app.inject({ method: "GET", url: "/api/admin/faq", headers: AUTH })
    expect(r.statusCode).toBe(200)
    const j = r.json()
    expect(j.ok).toBe(true)
    expect(j.mode).toBe("isolated") // appAt 未传 env → 默认隔离模式
    expect(j.paths).toEqual({
      faq: path.join(base, "data", "smbot-dev", "FAQ.md"),
      pending: path.join(base, "data", "smbot-dev", "FAQ_pending.md"),
      review: path.join(base, "data", "smbot-dev", "FAQ_review.json"),
    })
    expect(j.faq).toBe("")
    expect(j.pending).toBe("")
    expect(j.review).toEqual([])
    await app.close()
  })

  it("GET falls back to production FAQ (read-only) when isolated copy is missing; pending/review do not fall back", async () => {
    const { app, base } = await appAt()
    const prod = path.join(base, "data", "FAQ.md")
    writeFileSync(prod, "# 现网 FAQ\n\n### Q1: 装不上\n\n- **解答**：重装。\n", "utf8")
    writeFileSync(path.join(base, "data", "FAQ_review.json"), JSON.stringify([
      { no: 1, question: "q", answer: "a", section: 7, suggest: "keep", origin: "q" },
    ]), "utf8")
    const r = await app.inject({ method: "GET", url: "/api/admin/faq", headers: AUTH })
    const j = r.json()
    expect(j.faq).toContain("现网 FAQ")
    expect(j.pending).toBe("") // 现网 FAQ_pending.md 即使存在也不回退
    expect(j.review).toEqual([]) // 副本缺失 → 空数组，不回退现网
    expect(existsSync(path.join(base, "data", "smbot-dev", "FAQ.md"))).toBe(false) // 只读回退，不复制
    await app.close()
  })

  it("PUT writes faq/pending atomically, returns written, and never touches production files (isolated)", async () => {
    const { app, base } = await appAt()
    const prodFaq = path.join(base, "data", "FAQ.md")
    const prodPending = path.join(base, "data", "FAQ_pending.md")
    const prodText = "# 现网 FAQ\n"
    const prodPendingText = "# 现网 pending\n"
    writeFileSync(prodFaq, prodText, "utf8")
    writeFileSync(prodPending, prodPendingText, "utf8")

    const faqNew = "# 新 FAQ\n"
    const r1 = await app.inject({ method: "PUT", url: "/api/admin/faq", headers: AUTH, payload: { faq: faqNew } })
    expect(r1.statusCode).toBe(200)
    expect(r1.json()).toEqual({ ok: true, written: ["faq"] })
    const r2 = await app.inject({ method: "PUT", url: "/api/admin/faq", headers: AUTH, payload: { faq: faqNew, pending: "# 新 pending\n" } })
    expect(r2.json()).toEqual({ ok: true, written: ["faq", "pending"] })

    // 现网位保持不变；隔离副本为新内容
    expect(readFileSync(prodFaq, "utf8")).toBe(prodText)
    expect(readFileSync(prodPending, "utf8")).toBe(prodPendingText)
    expect(readFileSync(path.join(base, "data", "smbot-dev", "FAQ.md"), "utf8")).toBe(faqNew)
    expect(readFileSync(path.join(base, "data", "smbot-dev", "FAQ_pending.md"), "utf8")).toBe("# 新 pending\n")

    // 写入后的 GET 读副本内容（不再回退现网）
    const g = await app.inject({ method: "GET", url: "/api/admin/faq", headers: AUTH })
    expect(g.json().faq).toBe(faqNew)
    await app.close()
  })

  it("PUT returns 400 when no string field provided", async () => {
    const { app } = await appAt()
    const none = await app.inject({ method: "PUT", url: "/api/admin/faq", headers: AUTH, payload: {} })
    expect(none.statusCode).toBe(400)
    expect(none.json().ok).toBe(false)
    const nonString = await app.inject({ method: "PUT", url: "/api/admin/faq", headers: AUTH, payload: { faq: 123 } })
    expect(nonString.statusCode).toBe(400)
    const review = await app.inject({ method: "PUT", url: "/api/admin/faq", headers: AUTH, payload: { review: [] } })
    expect(review.statusCode).toBe(400) // review 不是可写字段
    await app.close()
  })
})
