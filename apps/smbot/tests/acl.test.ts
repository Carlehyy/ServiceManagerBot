
import { describe, expect, it } from "vitest"
import {
  ALLOW, DENY_NO_PERM, DENY_NO_PERM_TEXT, DENY_SILENT,
  applyGlobalBlock, effectiveGroupWhitelist, evaluateInbound,
  findListConflicts, validateAclValues,
} from "../src/acl/index.js"

const ADMIN = "h00914276"
const TEAM = "t00100001"
const OTHER = "z00804913"
const GID = "490481024"
const GID2 = "716089821474505176"

function ev(kw: Record<string, unknown> = {}) {
  return evaluateInbound({
    isPrivate: false, sender: TEAM, groupId: GID, adminAcct: ADMIN,
    dmWhitelist: [], dmBlacklist: [],
    groupWhitelist: [GID], groupBlacklist: [],
    groupIdsLegacy: [],
    memberWhitelistMap: {}, memberBlacklistMap: {},
    ...kw,
  } as any)
}

describe("group allowlist", () => {
  it("empty group whitelist denies all groups silently", () => {
    expect(effectiveGroupWhitelist([], [])).toEqual(new Set())
    expect(ev({ groupWhitelist: [], groupIdsLegacy: [] })).toBe(DENY_SILENT)
    expect(ev({ groupWhitelist: [], groupIdsLegacy: [], sender: OTHER })).toBe(DENY_SILENT)
  })
  it("legacy group_ids union", () => {
    expect(effectiveGroupWhitelist([], [GID])).toEqual(new Set([GID]))
    expect(ev({ groupWhitelist: [], groupIdsLegacy: [GID] })).toBe(ALLOW)
  })
  it("unregistered and blacklisted groups are silent", () => {
    expect(ev({ groupId: GID2 })).toBe(DENY_SILENT)
    expect(ev({ groupBlacklist: [GID] })).toBe(DENY_SILENT)
  })
  it("dirty group both lists blacklist wins", () => {
    expect(ev({ groupWhitelist: [GID], groupBlacklist: [GID] })).toBe(DENY_SILENT)
  })
})

describe("people lists", () => {
  it("empty dm whitelist allows except blacklist", () => {
    expect(ev({ isPrivate: true, groupId: "", dmWhitelist: [] })).toBe(ALLOW)
    expect(ev({ isPrivate: true, groupId: "", sender: OTHER, dmBlacklist: [OTHER] })).toBe(DENY_NO_PERM)
  })
  it("dm whitelist nonempty", () => {
    expect(ev({ isPrivate: true, groupId: "", sender: TEAM, dmWhitelist: [TEAM] })).toBe(ALLOW)
    expect(ev({ isPrivate: true, groupId: "", sender: OTHER, dmWhitelist: [TEAM] })).toBe(DENY_NO_PERM)
  })
  it("empty member whitelist allows except blacklist in allowed group", () => {
    expect(ev({ sender: OTHER, memberWhitelistMap: {} })).toBe(ALLOW)
    expect(ev({ sender: OTHER, memberBlacklistMap: { [GID]: [OTHER] } })).toBe(DENY_NO_PERM)
  })
  it("member whitelist nonempty", () => {
    expect(ev({ sender: TEAM, memberWhitelistMap: { [GID]: [TEAM] } })).toBe(ALLOW)
    expect(ev({ sender: OTHER, memberWhitelistMap: { [GID]: [TEAM] } })).toBe(DENY_NO_PERM)
  })
  it("group permission does not grant dm", () => {
    expect(ev({ sender: TEAM, groupWhitelist: [GID] })).toBe(ALLOW)
    expect(ev({ isPrivate: true, groupId: "", sender: TEAM, dmWhitelist: [ADMIN] })).toBe(DENY_NO_PERM)
  })
  it("dm permission does not grant group", () => {
    expect(ev({ isPrivate: true, groupId: "", sender: OTHER, dmWhitelist: [] })).toBe(ALLOW)
    expect(ev({ isPrivate: false, sender: OTHER, groupWhitelist: [], dmWhitelist: [OTHER] })).toBe(DENY_SILENT)
  })
  it("admin bypass including unregistered group", () => {
    expect(ev({ sender: ADMIN, groupWhitelist: [] })).toBe(ALLOW)
    expect(ev({ isPrivate: true, groupId: "", sender: ADMIN, dmWhitelist: [TEAM], dmBlacklist: [ADMIN] })).toBe(ALLOW)
  })
  it("case insensitive", () => {
    expect(ev({ sender: "  T00100001 ", groupWhitelist: ["490481024"] })).toBe(ALLOW)
    expect(ev({ isPrivate: true, groupId: "", sender: "Z00804913", dmBlacklist: ["  z00804913  "] })).toBe(DENY_NO_PERM)
  })
  it("deny text", () => {
    expect(DENY_NO_PERM_TEXT).toBe("没有权限")
  })
})

describe("t10/F3：入口管理员旁路按生效 admins 名单判定", () => {
  it("提供 admins 名单时（含空数组）完全按名单；admin_acct 不在名单即无旁路", () => {
    expect(ev({ sender: ADMIN, admins: [ADMIN], groupWhitelist: [] })).toBe(ALLOW)
    expect(ev({ sender: ADMIN, admins: [], groupWhitelist: [] })).toBe(DENY_SILENT)
    expect(ev({ isPrivate: true, groupId: "", sender: ADMIN, admins: [], dmWhitelist: [TEAM] })).toBe(DENY_NO_PERM)
    expect(ev({ isPrivate: true, groupId: "", sender: ADMIN, admins: [TEAM], dmWhitelist: [TEAM] })).toBe(DENY_NO_PERM)
    // 名单内管理员照常旁路（含未登记群；与旧 admin_acct 旁路行为一致）
    expect(ev({ sender: ADMIN, admins: [ADMIN], groupWhitelist: [] })).toBe(ALLOW)
  })
  it("未提供 admins 时回落单 admin_acct 旁路（迁移 fail-safe，原行为不回归）", () => {
    expect(ev({ sender: ADMIN, groupWhitelist: [] })).toBe(ALLOW)
    expect(ev({ isPrivate: true, groupId: "", sender: ADMIN, admins: null, dmWhitelist: [TEAM], dmBlacklist: [ADMIN] })).toBe(ALLOW)
  })
})

describe("validate and block", () => {
  it("save rejects same object on both lists", () => {
    expect(validateAclValues({ dm_whitelist: ["U1"], dm_blacklist: ["u1"] }).some((e) => e.includes("私聊"))).toBe(true)
    expect(validateAclValues({ group_whitelist: [GID], group_blacklist: [GID] }).some((e) => e.includes("群名单"))).toBe(true)
    expect(validateAclValues({
      group_member_whitelist: { [GID]: [TEAM] },
      group_member_blacklist: { [GID]: ["T00100001"] },
    }).some((e) => e.includes("群内人员"))).toBe(true)
  })
  it("no conflict ok", () => {
    expect(validateAclValues({
      dm_whitelist: [TEAM], dm_blacklist: [OTHER],
      group_whitelist: [GID], group_blacklist: [GID2],
    })).toEqual([])
  })
  it("find list conflicts", () => {
    expect(findListConflicts(["A"], ["a"])).toEqual(["a"])
  })
  it("apply global block", () => {
    const [dm, mapping] = applyGlobalBlock("Z1", {
      dmBlacklist: ["x"], memberBlacklistMap: { [GID]: ["y"] }, groupIds: [GID2],
    })
    expect(dm).toContain("z1")
    expect(mapping[GID]).toContain("z1")
    expect(mapping[GID2]).toContain("z1")
  })
})
