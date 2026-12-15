import { describe, expect, it } from "vitest"
import {
  canonicalKey,
  equivalentKeys,
  isAcpBackend,
  isDetailAllowed,
  isGroupLevel,
  parseAcpSlot,
  resolveReadKey,
  resolveRows,
} from "../src/session/read-key.js"

const GID = "1022664912033419453"
const A = "h00900001"
const B = "h00900002"

describe("resolveReadKey：可写键", () => {
  it("dm_{工号} 归一成 dm 会话", () => {
    const r = resolveReadKey(`dm_${A}`)
    expect(r).toMatchObject({
      convKey: `dm_${A}`,
      kind: "dm",
      person: A,
      groupId: "",
      sceneKey: "",
      agentSlot: "",
      legacy: false,
      agentBackend: "",
    })
    expect(isDetailAllowed(r)).toBe(true)
    expect(isGroupLevel(r)).toBe(false)
  })

  it("group_{群}_{工号} 归一成群成员会话", () => {
    const r = resolveReadKey(`group_${GID}_${A}`)
    expect(r).toMatchObject({ convKey: `group_${GID}_${A}`, kind: "group", person: A, groupId: GID, legacy: false })
    expect(isDetailAllowed(r)).toBe(true)
    expect(isGroupLevel(r)).toBe(false)
  })

  it("没有人员的 group_{群} 是群级键（不展开成员内容）", () => {
    const r = resolveReadKey(`group_${GID}`)
    expect(r).toMatchObject({ convKey: `group_${GID}`, kind: "group", person: "", groupId: GID })
    expect(isGroupLevel(r)).toBe(true)
    expect(isDetailAllowed(r)).toBe(false)
  })

  it("去掉首尾空白并把工号转小写，保证同一会话只归一成一个键", () => {
    const r = resolveReadKey(`  dm_${A.toUpperCase()}  `)
    expect(r.person).toBe(A)
    expect(r.convKey).toBe(`dm_${A}`)
  })
})

describe("resolveReadKey：9 位群号（现网群 490481024）", () => {
  const GID9 = "490481024"

  it("group_{9 位群} 是群级键：群号正确、person 空、不可展开详情", () => {
    const r = resolveReadKey(`group_${GID9}`)
    expect(r).toMatchObject({ convKey: `group_${GID9}`, kind: "group", groupId: GID9, person: "" })
    expect(isGroupLevel(r)).toBe(true)
    expect(isDetailAllowed(r)).toBe(false)
    expect(canonicalKey(`group_${GID9}`)).toBe(null)
  })

  it("group_{9 位群}_{工号} 是可展开的群成员会话", () => {
    const r = resolveReadKey(`group_${GID9}_${A}`)
    expect(r).toMatchObject({ convKey: `group_${GID9}_${A}`, kind: "group", groupId: GID9, person: A })
    expect(isDetailAllowed(r)).toBe(true)
    expect(equivalentKeys(`group_${GID9}_${A}`)).toEqual([`group_${GID9}_${A}`, `g:${GID9}`])
  })

  it("旧键 g:{9 位群} 与 Pi 会话槽都能归一", () => {
    expect(resolveReadKey(`g:${GID9}`)).toMatchObject({
      convKey: `group_${GID9}`,
      kind: "group",
      groupId: GID9,
      person: "",
      legacy: true,
    })
    const slot = `pi:chat|group_${GID9}_${A}|public|main`
    expect(resolveReadKey(slot)).toMatchObject({
      convKey: `group_${GID9}_${A}`,
      kind: "group",
      groupId: GID9,
      person: A,
      sceneKey: "chat",
      agentSlot: slot,
      agentBackend: "pi",
    })
  })

  it("群号长度不写死：9/10/12 位都按群号解析", () => {
    for (const gid of ["490481024", "1022664912033419453", "123456789012"]) {
      expect(resolveReadKey(`group_${gid}_${A}`)).toMatchObject({ kind: "group", groupId: gid, person: A })
      expect(resolveReadKey(`g:${gid}`)).toMatchObject({ kind: "group", groupId: gid, person: "" })
    }
    // 群号边界不能被误判成工号/未知键
    expect(resolveReadKey(`group_${GID9}`).kind).toBe("group")
    expect(resolveReadKey(`group_${GID9}_`).kind).toBe("unknown") // 缺人员 → 非法
  })
})

describe("resolveReadKey：旧键与 backend 前缀", () => {
  it("p:{工号} 归一到 dm_{工号} 并标记 legacy", () => {
    const r = resolveReadKey(`p:${A}`)
    expect(r).toMatchObject({ convKey: `dm_${A}`, kind: "dm", person: A, legacy: true })
  })

  it("g:{群} 归一到群级键并标记 legacy", () => {
    const r = resolveReadKey(`g:${GID}`)
    expect(r).toMatchObject({ convKey: `group_${GID}`, kind: "group", person: "", groupId: GID, legacy: true })
    expect(isGroupLevel(r)).toBe(true)
  })

  it("只剥一层 backend 前缀（pi/print/sdk/http/fake/once/codeagent）", () => {
    expect(resolveReadKey(`pi:dm_${A}`)).toMatchObject({ convKey: `dm_${A}`, agentBackend: "pi", person: A })
    expect(resolveReadKey(`print:group_${GID}_${A}`)).toMatchObject({
      convKey: `group_${GID}_${A}`,
      agentBackend: "print",
      person: A,
    })
    expect(resolveReadKey(`sdk:p:${A}`)).toMatchObject({ convKey: `dm_${A}`, agentBackend: "sdk", legacy: true })
    expect(resolveReadKey(`http:g:${GID}`)).toMatchObject({ convKey: `group_${GID}`, agentBackend: "http", legacy: true })
  })
})

describe("resolveReadKey：真实 Pi 会话槽", () => {
  it("scene|scope|tier|topic 保留整槽到 agentSlot，再用第二段归一", () => {
    const slot = `pi:chat|dm_${A}|public|main`
    const r = resolveReadKey(slot)
    expect(r).toMatchObject({
      convKey: `dm_${A}`,
      kind: "dm",
      person: A,
      sceneKey: "chat",
      agentSlot: slot,
      agentBackend: "pi",
      legacy: false,
    })
  })

  it("群会话槽同样归一，且槽内旧键仍标记 legacy", () => {
    const groupSlot = `pi:chat|group_${GID}_${A}|public|main`
    expect(resolveReadKey(groupSlot)).toMatchObject({
      convKey: `group_${GID}_${A}`,
      kind: "group",
      person: A,
      groupId: GID,
      sceneKey: "chat",
      agentSlot: groupSlot,
    })
    const legacySlot = `pi:chat|p:${A}|public|main`
    expect(resolveReadKey(legacySlot)).toMatchObject({ convKey: `dm_${A}`, legacy: true, agentSlot: legacySlot })
  })

  it("段数不足 4 的竖线键不当会话槽，按未知键原样保留", () => {
    const r = resolveReadKey(`pi:chat|dm_${A}`)
    expect(r.kind).toBe("unknown")
    expect(r.convKey).toBe(`chat|dm_${A}`)
    expect(r.agentSlot).toBe("")
  })
})

describe("resolveReadKey：系统键与未知键", () => {
  it("系统前缀是系统条目，不展开详情", () => {
    for (const key of [`sched:digest`, `log:error`, `teamwork:t1`, `watch:w1`]) {
      const r = resolveReadKey(key)
      expect(r).toMatchObject({ convKey: key, kind: "system", person: "" })
      expect(isDetailAllowed(r)).toBe(false)
      expect(isGroupLevel(r)).toBe(false)
    }
  })

  it("无法识别的键原样进入未知分类（列表仍展示，详情 400）", () => {
    const r = resolveReadKey("nonsense")
    expect(r).toMatchObject({ convKey: "nonsense", kind: "unknown", person: "" })
    expect(isDetailAllowed(r)).toBe(false)
    const adhoc = resolveReadKey("once:adhoc-7f3a")
    expect(adhoc).toMatchObject({ convKey: "adhoc-7f3a", kind: "unknown", agentBackend: "once" })
  })

  it("空键是未知键且没有 convKey", () => {
    expect(resolveReadKey("")).toMatchObject({ convKey: "", kind: "unknown" })
    expect(resolveReadKey(null)).toMatchObject({ convKey: "", kind: "unknown" })
    expect(resolveReadKey(undefined)).toMatchObject({ convKey: "", kind: "unknown" })
  })
})

describe("equivalentKeys / canonicalKey", () => {
  it("dm 会话的等价写法是 dm_ 与 p:", () => {
    expect(equivalentKeys(`dm_${A}`)).toEqual([`dm_${A}`, `p:${A}`])
    expect(equivalentKeys(`p:${A}`)).toEqual([`dm_${A}`, `p:${A}`])
    expect(equivalentKeys(`pi:chat|dm_${A}|public|main`)).toEqual([`dm_${A}`, `p:${A}`])
  })

  it("群成员键兼容旧群键，群级键不带人员", () => {
    expect(equivalentKeys(`group_${GID}_${A}`)).toEqual([`group_${GID}_${A}`, `g:${GID}`])
    expect(equivalentKeys(`g:${GID}`)).toEqual([`group_${GID}`, `g:${GID}`])
  })

  it("系统/未知键只有自身，空键没有等价键", () => {
    expect(equivalentKeys(`sched:digest`)).toEqual([`sched:digest`])
    expect(equivalentKeys("nonsense")).toEqual(["nonsense"])
    expect(equivalentKeys("")).toEqual([])
  })

  it("canonicalKey 只认可展开的会话键", () => {
    expect(canonicalKey(`p:${A}`)).toEqual({ key: `dm_${A}`, kind: "dm", person: A, groupId: "", legacy: true })
    expect(canonicalKey(`group_${GID}_${B}`)).toEqual({
      key: `group_${GID}_${B}`,
      kind: "group",
      person: B,
      groupId: GID,
      legacy: false,
    })
    expect(canonicalKey(`group_${GID}`)).toBe(null)
    expect(canonicalKey(`g:${GID}`)).toBe(null)
    expect(canonicalKey(`sched:digest`)).toBe(null)
    expect(canonicalKey("nonsense")).toBe(null)
    expect(canonicalKey("")).toBe(null)
  })
})

describe("resolveRows", () => {
  it("批量归一，保留原行并区分空键", () => {
    const got = resolveRows([
      { key: `p:${A}`, n: 1 },
      { key: `group_${GID}_${B}`, n: 2 },
      { key: "nonsense", n: 3 },
      { key: "", n: 4 },
    ])
    expect(got.map((x) => x.ok)).toEqual([true, true, true, false])
    expect(got[0]?.resolved.convKey).toBe(`dm_${A}`)
    expect(got[0]?.row.n).toBe(1)
    expect(got[1]?.resolved.convKey).toBe(`group_${GID}_${B}`)
    expect(got[2]?.resolved.kind).toBe("unknown")
  })
})

describe("归一幂等性（合并去重的前提）", () => {
  it("convKey 再归一一次结果不变", () => {
    const inputs = [
      `dm_${A}`,
      `p:${A}`,
      `group_${GID}_${A}`,
      `g:${GID}`,
      `pi:chat|dm_${A}|public|main`,
      `pi:chat|group_${GID}_${B}|public|main`,
      `sched:digest`,
      "once:adhoc-7f3a",
    ]
    for (const input of inputs) {
      const once = resolveReadKey(input)
      const twice = resolveReadKey(once.convKey)
      expect(twice.convKey).toBe(once.convKey)
      expect(twice.kind).toBe(once.kind)
      expect(twice.person).toBe(once.person)
      expect(twice.groupId).toBe(once.groupId)
    }
  })
})

describe("ACP 逻辑槽（parseAcpSlot / isAcpBackend）", () => {
  const slot = (scene: string, scope: string, tier = "public", topic = "main") => `${scene}|${scope}|${tier}|${topic}`

  it("本人的现行会话键加允许的场景 / 层级 / 话题，才是可归属的 ACP 逻辑槽", () => {
    expect(parseAcpSlot(slot("chat", `dm_${A}`))).toEqual({
      slot: slot("chat", `dm_${A}`), scene: "chat", convKey: `dm_${A}`, person: A, groupId: "", tier: "public", topic: "main",
    })
    expect(parseAcpSlot(slot("log", `group_${GID}_${A}`, "internal", "t2"))).toEqual({
      slot: slot("log", `group_${GID}_${A}`, "internal", "t2"), scene: "log", convKey: `group_${GID}_${A}`, person: A, groupId: GID, tier: "internal", topic: "t2",
    })
    for (const scene of ["chat", "chitchat", "log"]) expect(parseAcpSlot(slot(scene, `dm_${A}`))?.scene).toBe(scene)
    for (const tier of ["internal", "public"]) expect(parseAcpSlot(slot("chat", `dm_${A}`, tier))?.tier).toBe(tier)
    for (const topic of ["main", "t1", "t12"]) expect(parseAcpSlot(slot("chat", `dm_${A}`, "public", topic))?.topic).toBe(topic)
  })

  it("接受一层 acp: 前缀并返回裸槽；工号大小写与首尾空白按会话键归一", () => {
    expect(parseAcpSlot(`acp:${slot("chat", `dm_${A}`)}`)?.slot).toBe(slot("chat", `dm_${A}`))
    expect(parseAcpSlot(`ACP:${slot("chat", `dm_${A}`)}`)?.slot).toBe(slot("chat", `dm_${A}`))
    expect(parseAcpSlot(`  ${slot("chat", `dm_${A.toUpperCase()}`)}  `)).toMatchObject({ convKey: `dm_${A}`, person: A })
  })

  it("群级键、旧键、系统键、无法识别的键与嵌套槽都不算 ACP 逻辑槽", () => {
    expect(parseAcpSlot(slot("chat", `group_${GID}`))).toBeNull() // 群级：没有人员归属
    expect(parseAcpSlot(slot("chat", `p:${A}`))).toBeNull() // 旧私聊键
    expect(parseAcpSlot(slot("chat", `g:${GID}`))).toBeNull() // 旧群键
    expect(parseAcpSlot(slot("chat", "sched:digest"))).toBeNull()
    expect(parseAcpSlot(slot("chat", `pi:chat|dm_${A}|public|main`))).toBeNull() // 嵌套槽
    expect(parseAcpSlot(slot("chat", "nonsense"))).toBeNull()
    expect(parseAcpSlot(slot("chat", "dm_"))).toBeNull()
  })

  it("场景、层级、话题或段数不合规时返回 null", () => {
    expect(parseAcpSlot(slot("teamwork", `dm_${A}`))).toBeNull()
    expect(parseAcpSlot(slot("sched", `dm_${A}`))).toBeNull()
    expect(parseAcpSlot(slot("chat", `dm_${A}`, "secret"))).toBeNull()
    expect(parseAcpSlot(slot("chat", `dm_${A}`, "public", "t0"))).toBeNull()
    expect(parseAcpSlot(slot("chat", `dm_${A}`, "public", "main|extra"))).toBeNull() // 五段
    expect(parseAcpSlot(`chat|dm_${A}|public`)).toBeNull() // 三段
    expect(parseAcpSlot(`dm_${A}`)).toBeNull()
    for (const empty of ["", null, undefined, "acp:", "||||"]) expect(parseAcpSlot(empty)).toBeNull()
  })

  it("acp 是 backend 前缀：带前缀的键归一到会话键并标出后端，裸槽本身不带后端", () => {
    const bare = slot("chat", `dm_${A}`)
    expect(resolveReadKey(`acp:${bare}`)).toMatchObject({ convKey: `dm_${A}`, kind: "dm", agentBackend: "acp", agentSlot: `acp:${bare}` })
    // 裸槽没有后端前缀：会话键照常归一，是否为 ACP 由数据来源（acp_sessions）决定
    expect(resolveReadKey(bare)).toMatchObject({ convKey: `dm_${A}`, agentBackend: "" })
    expect(isAcpBackend("acp")).toBe(true)
    expect(isAcpBackend(" ACP ")).toBe(true)
    expect(isAcpBackend("pi")).toBe(false)
    expect(isAcpBackend(undefined)).toBe(false)
  })
})
