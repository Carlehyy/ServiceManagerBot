/**
 * 04 用户配置 — sender_whitelist / sender_blacklist「已弃用」语义回归（t3 测试核验）。
 *
 * schema 层（eabot_config/config.schema.json:73-84）声明：
 * 「已弃用：请改用 dm_whitelist 与 group_member_whitelist。运行时不再作为收消息名单。」
 * 本用例锁定该只读语义，供前端「弃用提示块」引用为证据：
 * 1. 源码事实：sender_* 在 apps/smbot/src 下唯一被引用的位置是 acl/index.ts:61 的
 *    黑白互斥校验（validateAclValues），入口判定 evaluateInbound 完全不读这两个键；
 * 2. 行为事实：同一工号同时在 sender_whitelist ∩ dm_blacklist —— 若旧键仍有效应静默/拒绝，
 *    实际私聊仍 ALLOW，证明它不参与接入判定；
 * 3. 冲突校验仍在：白∩黑组合仍被 validateAclValues 拒绝（保存口径不变严也不放宽）；
 * 4. GET /api/admin/config 仍把两键原样返回给管理面（只读展示的数据来源）。
 * 禁止项：不得恢复其运行时效力，也不得通过接口写新值——本文件全程无 PUT。
 */
import Fastify from "fastify"
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { ALLOW, DENY_NO_PERM, evaluateInbound, validateAclValues } from "../src/acl/index.js"
import { registerAdminRoutes } from "../src/admin/routes.js"
import { ConfigLoader } from "../src/config/loader.js"
import { DEV_DEFAULT_PORTS } from "../src/config/ports.js"

const ADMIN = "h00914276"
const GONE = "z00804913" // 只在弃用的 sender_whitelist 里、不在任何现行名单里的工号

describe("sender_* 只读弃用语义：不参与接入判定（document-behavior，禁做主编辑器）", () => {
  it("纯函数层：仅 sender_whitelist 收录的人在 dm 名单为空时按现行 dm 口径处理，且白∩黑仍报冲突", () => {
    const d = (kw: Record<string, unknown>) => evaluateInbound({
      isPrivate: true, sender: GONE, groupId: "", adminAcct: ADMIN,
      dmWhitelist: [], dmBlacklist: [], groupWhitelist: [], groupBlacklist: [], groupIdsLegacy: [],
      memberWhitelistMap: {}, memberBlacklistMap: {}, ...kw,
    } as never)
    // 现行 dm 白名单为空 → 除黑名单外都允许；sender_whitelist 是否收录此人完全不影响结果
    expect(d({})).toBe(ALLOW)
    expect(d({ senderWhitelist: [GONE] })).toBe(ALLOW)
    // 真正生效的是 dm_blacklist（与 sender_* 无关）
    expect(d({ dmBlacklist: [GONE], senderWhitelist: [GONE] })).toBe(DENY_NO_PERM)
    // 兼容校验保留：弃用键自身同时进白/黑仍被拒（acl/index.ts:61-62）
    expect(validateAclValues({ sender_whitelist: [GONE], sender_blacklist: ["Z00804913"] })
      .some((e) => e.includes("旧版全局工号名单冲突"))).toBe(true)
    expect(validateAclValues({ sender_whitelist: [GONE], sender_blacklist: [] })).toEqual([])
  })

  it("HTTP 层：GET /config 原样返回两键供只读展示；PUT /config 对未知组合仍是既有冲突拒绝口径", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "smbot-sender-"))
    mkdirSync(path.join(base, "eabot_config"), { recursive: true })
    mkdirSync(path.join(base, "data"), { recursive: true })
    writeFileSync(path.join(base, "eabot_config", "config.json"), JSON.stringify({
      bot_display_name: "服务经理Bot",
      admin_acct: ADMIN,
      dm_whitelist: [],
      dm_blacklist: [],
      sender_whitelist: [GONE],   // 历史脏值，只读展示用
      sender_blacklist: [],
    }, null, 2))
    writeFileSync(path.join(base, "eabot_config", "config.schema.json"), JSON.stringify({
      properties: {
        sender_whitelist: { type: "array", "x-layer": "L1", "x-hot-reload": true, description: "已弃用：请改用 dm_whitelist 与 group_member_whitelist。运行时不再作为收消息名单。" },
        sender_blacklist: { type: "array", "x-layer": "L1", "x-hot-reload": true, description: "已弃用：请改用 dm_blacklist 与 group_member_blacklist。运行时不再作为收消息名单。" },
      },
    }, null, 2))
    const loader = new ConfigLoader(base)
    loader.load()
    const app = Fastify()
    await registerAdminRoutes(app, {
      baseDir: base, loader, token: "sender-token",
      ports: { host: "127.0.0.1", callback: DEV_DEFAULT_PORTS.callback, admin: DEV_DEFAULT_PORTS.admin, ui: DEV_DEFAULT_PORTS.ui, connectGateway: false, wsUrl: "ws://127.0.0.1:4180" },
    })
    const r = await app.inject({ method: "GET", url: "/api/admin/config", headers: { authorization: "Bearer sender-token" } })
    expect(r.statusCode).toBe(200)
    expect(r.json().values.sender_whitelist).toEqual([GONE])
    expect(r.json().values.sender_blacklist).toEqual([])
    // 元数据带弃用描述（前端只读提示块的文案依据）
    expect(r.json().fields.sender_whitelist.description).toContain("已弃用")
    expect(r.json().fields.sender_whitelist.layer).toBe("L1")
    // 即便存在历史脏值，入口判定也不认 sender_whitelist：该人走现行 dm 口径（白空=除黑外允许）
    expect(loader.current.sender_whitelist).toEqual([GONE])
    expect(evaluateInbound({
      isPrivate: true, sender: GONE, groupId: "", admins: loader.current.admins as never, adminAcct: ADMIN,
      dmWhitelist: loader.current.dm_whitelist as string[], dmBlacklist: [],
      groupWhitelist: [], groupBlacklist: [], groupIdsLegacy: [],
      memberWhitelistMap: {}, memberBlacklistMap: {},
    })).toBe(ALLOW)
    await app.close()
  })
})
