/**
 * 04 用户配置 — ACL 口径差异的 document-behavior 回归（t3 测试核验）。
 *
 * 背景（见 D:\h00914276\analysis\04-current-state.md §5-A7）：
 * 「用户配置」页的接入名单块在前端会拦 `group_ids ∩ group_blacklist`
 * （apps/web/src/pages/admin/users/AccessListCard.tsx:140-143 用
 * `listConflicts(gW.concat(legacy), gB)`），但当前后端保存校验
 * `validateAclValues`（apps/smbot/src/acl/index.ts:48-66）只查
 * group_whitelist vs group_blacklist，**不查兼容字段 group_ids 与群黑名单的组合**，
 * 因此该组合经 HTTP 写入会被接受。
 *
 * 这是既有设计口径、不是缺陷修复目标：运行时第一道闸对已拉黑的群直接 DENY_SILENT
 * （acl/index.ts:157-164，且白∩黑脏数据注释「以黑名单为准」L160-162），
 * 即「运行时黑名单优先」，写入该组合不会放开任何群。
 * 本用例锁定当前真实行为：若未来有人把这条组合加进 validateAclValues（收紧口径），
 * 或反过来让运行时白名单优先（放宽 fail-closed），本用例都会失败并强制说明变更理由。
 * 按任务约定不得为扩权修改 acl/**，故此处只做断言。
 */
import Fastify from "fastify"
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { registerAdminRoutes } from "../src/admin/routes.js"
import { ConfigLoader } from "../src/config/loader.js"
import { DEV_DEFAULT_PORTS } from "../src/config/ports.js"
import { DENY_SILENT, evaluateInbound, effectiveGroupWhitelist, validateAclValues } from "../src/acl/index.js"

const BLACK_GID = "716089821474505176"

async function appAt() {
  const base = mkdtempSync(path.join(tmpdir(), "smbot-aclcaliber-"))
  mkdirSync(path.join(base, "eabot_config"), { recursive: true })
  mkdirSync(path.join(base, "data"), { recursive: true })
  writeFileSync(path.join(base, "eabot_config", "config.json"), JSON.stringify({
    bot_display_name: "服务经理Bot",
    admin_acct: "h00914276",
    group_whitelist: ["490481024"],
    group_blacklist: [],
    // schema 之外的键会被 PUT /config 判为未知配置项，这里登记本用例用到的键（同 admin-roles.test.ts 做法）
  }, null, 2))
  writeFileSync(path.join(base, "eabot_config", "config.schema.json"), JSON.stringify({
    properties: {
      dm_whitelist: { type: "array", "x-layer": "L1", "x-hot-reload": true },
      dm_blacklist: { type: "array", "x-layer": "L1", "x-hot-reload": true },
      group_whitelist: { type: "array", "x-layer": "L1", "x-hot-reload": true },
      group_blacklist: { type: "array", "x-layer": "L1", "x-hot-reload": true },
      group_ids: { type: "array", "x-layer": "L1", "x-hot-reload": true },
      sender_whitelist: { type: "array", "x-layer": "L1", "x-hot-reload": true },
      sender_blacklist: { type: "array", "x-layer": "L1", "x-hot-reload": true },
    },
  }, null, 2))
  const loader = new ConfigLoader(base)
  loader.load()
  const app = Fastify()
  await registerAdminRoutes(app, {
    baseDir: base,
    loader,
    token: "caliber-token",
    ports: {
      host: "127.0.0.1",
      callback: DEV_DEFAULT_PORTS.callback,
      admin: DEV_DEFAULT_PORTS.admin,
      ui: DEV_DEFAULT_PORTS.ui,
      connectGateway: false,
      wsUrl: "ws://127.0.0.1:4180",
    },
  })
  const auth = { authorization: "Bearer caliber-token", "content-type": "application/json" }
  const put = (url: string, payload: object) => app.inject({ method: "PUT" as const, url, headers: auth, payload })
  return { app, base, put }
}

const cfgFileOf = (base: string): Record<string, unknown> =>
  JSON.parse(readFileSync(path.join(base, "eabot_config", "config.json"), "utf8")) as Record<string, unknown>

describe("口径差回归：group_ids ∩ group_blacklist 前端拦、后端当前不查（document-behavior）", () => {
  it("validateAclValues 只查 group_whitelist vs group_blacklist，不含兼容字段 group_ids", () => {
    // 真冲突：被拒（守住既有校验不被放宽）
    expect(validateAclValues({ group_whitelist: [BLACK_GID], group_blacklist: [BLACK_GID] })
      .some((e) => e.includes("群名单冲突"))).toBe(true)
    // 口径差：同一群只在 group_ids ∩ group_blacklist → 纯函数层当前放行
    expect(validateAclValues({ group_whitelist: [], group_ids: [BLACK_GID], group_blacklist: [BLACK_GID] })).toEqual([])
    // 而生效群白名单确实把它并进 allow 集合：判定完全依赖后续的黑名单静默闸
    expect([...effectiveGroupWhitelist([], [BLACK_GID])]).toEqual([BLACK_GID])
    expect(evaluateInbound({
      isPrivate: false, sender: "t00100001", groupId: BLACK_GID, adminAcct: "h00914276",
      groupWhitelist: [], groupIdsLegacy: [BLACK_GID], groupBlacklist: [BLACK_GID],
      dmWhitelist: [], dmBlacklist: [], memberWhitelistMap: {}, memberBlacklistMap: {},
    })).toBe(DENY_SILENT)
  })

  it("端到端：该组合经 PUT /api/admin/config 被接受（真实行为），写入后运行时仍该群静默不回", async () => {
    const { app, base, put } = await appAt()
    const r = await put("/api/admin/config", { values: { group_ids: [BLACK_GID], group_blacklist: [BLACK_GID] } })
    expect(r.statusCode).toBe(200)
    const cfg = cfgFileOf(base)
    expect(cfg.group_ids).toEqual([BLACK_GID])
    expect(cfg.group_blacklist).toEqual([BLACK_GID])
    // 新进程重读（热加载口径）后仍未放开该群：黑名单优先是既有运行时保证
    const fresh = new ConfigLoader(base).load()
    expect(evaluateInbound({
      isPrivate: false, sender: "t00100001", groupId: BLACK_GID, adminAcct: String(fresh.admin_acct),
      groupWhitelist: fresh.group_whitelist as string[],
      groupIdsLegacy: fresh.group_ids as string[],
      groupBlacklist: fresh.group_blacklist as string[],
      dmWhitelist: [], dmBlacklist: [], memberWhitelistMap: {}, memberBlacklistMap: {},
    })).toBe(DENY_SILENT)
    // 对照：同为保存校验盲区之外的真冲突组合必须仍被拒（fail-closed 不可放宽）
    const bad = await put("/api/admin/config", { values: { group_whitelist: [BLACK_GID], group_blacklist: [BLACK_GID] } })
    expect(bad.statusCode).toBe(400)
    expect(bad.json().error).toContain("名单冲突")
    await app.close()
  })
})
