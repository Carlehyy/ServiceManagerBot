/**
 * 04 消息路由 — 旧群名单键退役的回归（document-behavior）。
 *
 * 背景：群聊与私聊统一按 access_policy 的工号黑白名单管控后，旧群门禁
 * （group_whitelist / group_blacklist / group_member_whitelist / group_member_blacklist）
 * 从后台通用配置接口退役。本用例锁定当前真实行为：
 * - 退役键经 PUT /api/admin/config 一律 400「已退役的配置键」，整次写入不落盘；
 * - group_ids 仍可编辑（MR 进度摘要仍消费，由通用配置接口编辑），GET 仍回显磁盘上的旧群名单（只读）；
 * - 旧纯函数 validateAclValues / evaluateInbound 行为冻结不变：legacy 测试轨与 Python 回退
 *   仍按旧名单语义运行，严格轨（classifyInbound）不再读取这些键
 *   （见 inbound-classify.test.ts）。
 */
import Fastify from "fastify"
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { registerAdminRoutes } from "../src/admin/routes.js"
import { ConfigLoader } from "../src/config/loader.js"
import { DEV_DEFAULT_PORTS } from "../src/config/ports.js"
import { RETIRED_CONFIG_KEYS } from "../src/admin/config-fields.js"
import { DENY_NO_PERM, DENY_SILENT, evaluateInbound, effectiveGroupWhitelist, personBlacklisted, validateAclValues } from "../src/acl/index.js"

const BLACK_GID = "716089821474505176"
const LEGACY_GID = "490481024"
const RETIRED_GROUP_KEYS = [
  "group_whitelist", "group_blacklist", "group_member_whitelist", "group_member_blacklist",
]

async function appAt() {
  const base = mkdtempSync(path.join(tmpdir(), "smbot-aclcaliber-"))
  mkdirSync(path.join(base, "eabot_config"), { recursive: true })
  mkdirSync(path.join(base, "data"), { recursive: true })
  writeFileSync(path.join(base, "eabot_config", "config.json"), JSON.stringify({
    bot_display_name: "服务经理Bot",
    admin_acct: "t00990001",
    group_whitelist: [LEGACY_GID],
    group_blacklist: [],
    group_member_blacklist: { [LEGACY_GID]: ["t00100002"] },
  }, null, 2))
  writeFileSync(path.join(base, "eabot_config", "config.schema.json"), JSON.stringify({
    properties: {
      dm_whitelist: { type: "array", "x-layer": "L1", "x-hot-reload": true },
      dm_blacklist: { type: "array", "x-layer": "L1", "x-hot-reload": true },
      group_whitelist: { type: "array", "x-layer": "L1", "x-hot-reload": true },
      group_blacklist: { type: "array", "x-layer": "L1", "x-hot-reload": true },
      group_member_whitelist: { type: "object", "x-layer": "L1", "x-hot-reload": true },
      group_member_blacklist: { type: "object", "x-layer": "L1", "x-hot-reload": true },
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
  const get = (url: string) => app.inject({ method: "GET" as const, url, headers: auth })
  return { app, base, put, get }
}

const cfgFileOf = (base: string): Record<string, unknown> =>
  JSON.parse(readFileSync(path.join(base, "eabot_config", "config.json"), "utf8")) as Record<string, unknown>

describe("旧群名单键退役：后台只读保留、不再接受编辑", () => {
  it("四个旧群名单键都在退役清单里；group_ids 不在（仍可编辑）", () => {
    for (const key of RETIRED_GROUP_KEYS) expect(RETIRED_CONFIG_KEYS.has(key)).toBe(true)
    expect(RETIRED_CONFIG_KEYS.has("group_ids")).toBe(false)
  })

  it("PUT 任一退役键 → 400「已退役的配置键」，同批其它键也不落盘", async () => {
    const { app, base, put } = await appAt()
    for (const key of RETIRED_GROUP_KEYS) {
      const r = await put("/api/admin/config", { values: { [key]: key.startsWith("group_member_") ? {} : [], bot_display_name: "被连带拒绝" } })
      expect(r.statusCode).toBe(400)
      expect(r.json().error).toContain("已退役的配置键")
      expect(r.json().retired).toEqual([key])
    }
    const cfg = cfgFileOf(base)
    expect(cfg.bot_display_name).toBe("服务经理Bot")
    expect(cfg.group_whitelist).toEqual([LEGACY_GID])
    expect(cfg.group_member_blacklist).toEqual({ [LEGACY_GID]: ["t00100002"] })
    await app.close()
  })

  it("旧群名单冲突不影响其它配置保存，原值保留且其它名单冲突仍拒绝", async () => {
    const { app, base, put } = await appAt()
    const loader = new ConfigLoader(base)
    const legacy = {
      ...cfgFileOf(base),
      group_blacklist: [LEGACY_GID],
      group_member_whitelist: { [LEGACY_GID]: ["t00100002"] },
    }
    writeFileSync(loader.configPath(), JSON.stringify(legacy))
    try {
      const result = await put("/api/admin/config", { values: { group_ids: [BLACK_GID] } })
      expect(result.statusCode).toBe(200)
      const saved = { ...legacy, group_ids: [BLACK_GID] }
      expect(cfgFileOf(base)).toEqual(saved)
      expect(() => loader.writeFileConfig({ dm_whitelist: ["wx100001"], dm_blacklist: ["wx100001"] })).toThrow("名单冲突")
      expect(() => loader.writeFileConfig({ group_blacklist: [LEGACY_GID, BLACK_GID] })).toThrow("名单冲突")
      expect(cfgFileOf(base)).toEqual(saved)
    } finally {
      await app.close()
    }
  })

  it("GET /api/admin/config 仍回显磁盘旧值（只读兼容）；group_ids 照常可改", async () => {
    const { app, base, put, get } = await appAt()
    const before = await get("/api/admin/config")
    expect(before.statusCode).toBe(200)
    expect(before.json().values.group_whitelist).toEqual([LEGACY_GID])
    expect(before.json().values.group_member_blacklist).toEqual({ [LEGACY_GID]: ["t00100002"] })

    const r = await put("/api/admin/config", { values: { group_ids: [BLACK_GID] } })
    expect(r.statusCode).toBe(200)
    expect(cfgFileOf(base).group_ids).toEqual([BLACK_GID])
    // 改 group_ids 不触碰磁盘上的旧群名单
    expect(cfgFileOf(base).group_whitelist).toEqual([LEGACY_GID])
    await app.close()
  })
})

describe("旧纯函数行为冻结（legacy 测试轨与 Python 回退依赖，严格轨不再调用）", () => {
  it("validateAclValues 只查 group_whitelist vs group_blacklist，不含兼容字段 group_ids", () => {
    // 真冲突：被拒（守住既有校验不被放宽）
    expect(validateAclValues({ group_whitelist: [BLACK_GID], group_blacklist: [BLACK_GID] })
      .some((e) => e.includes("群名单冲突"))).toBe(true)
    // 口径差：同一群只在 group_ids ∩ group_blacklist → 纯函数层当前放行
    expect(validateAclValues({ group_whitelist: [], group_ids: [BLACK_GID], group_blacklist: [BLACK_GID] })).toEqual([])
    // 而生效群白名单确实把它并进 allow 集合：判定完全依赖后续的黑名单静默闸
    expect([...effectiveGroupWhitelist([], [BLACK_GID])]).toEqual([BLACK_GID])
    expect(evaluateInbound({
      isPrivate: false, sender: "t00100001", groupId: BLACK_GID, adminAcct: "t00990001",
      groupWhitelist: [], groupIdsLegacy: [BLACK_GID], groupBlacklist: [BLACK_GID],
      dmWhitelist: [], dmBlacklist: [], memberWhitelistMap: {}, memberBlacklistMap: {},
    })).toBe(DENY_SILENT)
  })

  it("磁盘旧值经新进程重读后仍在：旧 evaluateInbound 仍按旧群内黑名单拒绝（仅供回退对拍）", async () => {
    const { app, base } = await appAt()
    const fresh = new ConfigLoader(base).load()
    const memberBlacklistMap = fresh.group_member_blacklist as Record<string, string[]>
    expect(evaluateInbound({
      isPrivate: false, sender: "t00100002", groupId: LEGACY_GID, adminAcct: String(fresh.admin_acct),
      groupWhitelist: fresh.group_whitelist as string[],
      groupIdsLegacy: [],
      groupBlacklist: fresh.group_blacklist as string[],
      dmWhitelist: [], dmBlacklist: [],
      memberWhitelistMap: {}, memberBlacklistMap,
    })).toBe(DENY_NO_PERM)
    expect(personBlacklisted({ isPrivate: false, sender: "t00100002", groupId: LEGACY_GID, memberBlacklistMap })).toBe(true)
    await app.close()
  })
})
