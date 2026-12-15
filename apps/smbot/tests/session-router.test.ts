
import { describe, expect, it } from "vitest"
import {
  sessionKey, parseSessionKey, deriveTier, SessionRouter, migrateLegacySessions,
} from "../src/session/router.js"

const INTERNAL = new Set(["490481024", "716089821474505176"])

class MemStore {
  topics: Record<string, number> = {}
  meta: Record<string, { kind?: string; updated_at?: number; created_at?: number }> = {}
  getTopics() { return { ...this.topics } }
  setTopic(id: string, n: number) { this.topics[id] = n }
  allSessionMeta() { return { ...this.meta } }
  set(key: string, _sid: string, kind = "chat") {
    this.meta[key] = { kind, created_at: 1, updated_at: 2 }
  }
}

describe("session key", () => {
  it("format and parse", () => {
    expect(sessionKey({ scene: "chat", scope: "g:490481024", tier: "internal", topic: "main" }))
      .toBe("chat|g:490481024|internal|main")
    expect(parseSessionKey("log|p:h00914276|internal|t3")).toEqual({
      scene: "log", scope: "p:h00914276", tier: "internal", topic: "t3",
    })
    expect(parseSessionKey("g:490481024")).toBeNull()
  })
  it("rejects pipe and bad topic/tier", () => {
    expect(() => sessionKey({ scene: "chat|x", scope: "g:1", tier: "public", topic: "main" })).toThrow()
    expect(() => sessionKey({ scene: "chat", scope: "g:1", tier: "public", topic: "x1" })).toThrow()
    expect(() => sessionKey({ scene: "chat", scope: "g:1", tier: "secret", topic: "main" })).toThrow()
  })
  it("derive tier", () => {
    expect(deriveTier("g:490481024", INTERNAL)).toBe("internal")
    expect(deriveTier("g:999", INTERNAL)).toBe("public")
    expect(deriveTier("p:h00914276", INTERNAL)).toBe("public")
    expect(deriveTier("sched:xx", INTERNAL)).toBe("public")
  })
})

describe("router", () => {
  it("rotate and switch", () => {
    const store = new MemStore()
    const router = new SessionRouter(store, 3)
    const ck = "g:490481024"
    expect(router.currentTopic(ck, "chat")).toBe("main")
    expect(router.rotateTopic(ck, "chat")).toBe("t1")
    expect(router.rotateTopic(ck, "chat")).toBe("t2")
    router.rotateTopic(ck, "chat")
    expect(router.rotateTopic(ck, "chat")).toBe("t1")
    expect(router.switchTopic(ck, "chat", "t2")).toBe(true)
    expect(router.currentTopic(ck, "chat")).toBe("t2")
    // /会话 切 main 回到主会话（本仓库需求：多话题使用下可切回 main；旧断言 switchTopic(main)=false 已过时）。
    expect(router.switchTopic(ck, "chat", "main")).toBe(true)
    expect(router.currentTopic(ck, "chat")).toBe("main")
    expect(router.key(ck, "chat", "internal")).toBe("chat|g:490481024|internal|main")
    expect(router.switchTopic(ck, "chat", "t99")).toBe(false)
    expect(router.switchTopic(ck, "chat", "x1")).toBe(false)
  })

  it("openTopic prefers a free slot and only clears the slot it overwrites", () => {
    const store = new MemStore()
    const router = new SessionRouter(store, 2)
    const ck = "p:h00914276"
    const slot = (topic: string) => `chat|${ck}|public|${topic}`
    // 全空：沿轮换环推进（main→t1→t2），不清理任何会话。
    expect(router.openTopic(ck, "chat")).toEqual({ topic: "t1", replacedKeys: [] })
    expect(router.openTopic(ck, "chat")).toEqual({ topic: "t2", replacedKeys: [] })
    // 切回 main 后再开新话题：t1 已占用，优先选空闲的 t2（不复用 t1 的旧会话）。
    expect(router.switchTopic(ck, "chat", "main")).toBe(true)
    store.set(slot("t1"), "uuid-a", "chat")
    expect(router.openTopic(ck, "chat")).toEqual({ topic: "t2", replacedKeys: [] })
    // t1、t2 全部占用：按后继槽覆盖（当前在 t2 → 回卷 t1），报告被覆盖槽键。
    store.set(slot("t2"), "uuid-b", "chat")
    expect(router.openTopic(ck, "chat")).toEqual({ topic: "t1", replacedKeys: [slot("t1")] })
    // 游标已到 t1、两槽仍占用：再次开新话题覆盖后继的 t2（含后续槽，不只回卷 t1）。
    expect(router.openTopic(ck, "chat")).toEqual({ topic: "t2", replacedKeys: [slot("t2")] })
  })

  it("关联场景共用话题，回收范围限于相同来源和层级，禁用或缩小上限时回主话题", () => {
    const store = new MemStore()
    let enabled = true, max = 3
    const router = new SessionRouter(store, () => max, () => enabled)
    const ck = "group_490481024_h00914276"
    const slot = (scene: string, n: number) => `${scene}|${ck}|internal|t${n}`
    store.set(slot("log", 1), "log")
    store.set(slot("chitchat", 1), "chitchat")
    store.set(`chat|${ck}|public|t2`, "public")
    store.set("log|group_490481024_h00920003|internal|t2", "other")
    expect(router.openTopic(ck, "chat", INTERNAL)).toEqual({ topic: "t2", replacedKeys: [] })
    expect(router.key(ck, "log", "internal")).toBe(slot("log", 2))
    expect(router.key(ck, "chitchat", "internal")).toBe(slot("chitchat", 2))
    store.set(slot("chat", 2), "chat")
    router.switchTopic(ck, "chat", "t3")
    enabled = false
    expect(router.currentTopic(ck, "chat")).toBe("main")
    enabled = true
    max = 2
    expect(router.currentTopic(ck, "log")).toBe("main")
    expect(router.openTopic(ck, "chat", INTERNAL)).toEqual({
      topic: "t1", replacedKeys: [slot("chitchat", 1), slot("log", 1)],
    })
  })

  it("topicMax follows a live config source and matches schema (integer 2..20, default 5)", () => {
    const store = new MemStore()
    let configured = 5
    const router = new SessionRouter(store, () => configured)
    const ck = "p:h00914276"
    expect(router.topicMax).toBe(5)
    expect(router.switchTopic(ck, "chat", "t5")).toBe(true)
    expect(router.switchTopic(ck, "chat", "t6")).toBe(false)
    configured = 2 // 热重载后收紧
    expect(router.topicMax).toBe(2)
    expect(router.switchTopic(ck, "chat", "t3")).toBe(false)
    expect(new SessionRouter(store, 20).topicMax).toBe(20)
    // 超出 schema 范围或非整数：回落默认 5（integer 2..20 之外都不是有效配置）。
    for (const bad of [1, 0, 21, 100, Number.NaN, 3.5, "x"]) {
      expect(new SessionRouter(store, bad as number).topicMax).toBe(5)
    }
  })

  it("listSessions only shows topics still usable under the current topicMax", () => {
    const store = new MemStore()
    let configured = 5
    const router = new SessionRouter(store, () => configured)
    const ck = "p:h00914276"
    const slot = (topic: string) => `chat|${ck}|public|${topic}`
    for (const topic of ["main", "t1", "t2", "t5"]) store.set(slot(topic), "u", "acp")
    // 他人槽位不展示。
    store.set("chat|dm_other|public|t1", "u", "acp")
    expect(router.listSessions(ck).map((r) => r.topic).sort()).toEqual(["main", "t1", "t2", "t5"])
    configured = 2 // 收紧后 t5 不再可切换，也不再展示
    expect(router.listSessions(ck).map((r) => r.topic).sort()).toEqual(["main", "t1", "t2"])
  })

  it("migration rules and idempotent", () => {
    const st: { sessions: Record<string, string>; session_meta: Record<string, unknown> } = { sessions: {
      "g:490481024": "uuid-1",
      "g:999": "uuid-2",
      "p:h00914276": "uuid-3",
      "log:g:490481024": "uuid-4",
      "teamwork:p:h00914276": "uuid-5",
      "watch:watch_w12": "uuid-6",
      "sched:abc123": "uuid-7",
      "sdk:g:490481024": "uuid-8",
      "print:log:p:h00914276": "uuid-9",
    }, session_meta: {
      "g:490481024": { kind: "chat", created_at: 1, updated_at: 2 },
      "log:g:490481024": { kind: "log", created_at: 1, updated_at: 2 },
    } }
    const moved = migrateLegacySessions(st, { internalGroupIds: INTERNAL })
    expect(moved).toBe(9)
    expect(st.sessions["chat|g:490481024|internal|main"]).toBe("uuid-1")
    expect(st.sessions["chat|g:999|public|main"]).toBe("uuid-2")
    expect(st.sessions["chat|p:h00914276|public|main"]).toBe("uuid-3")
    expect(st.sessions["log|g:490481024|internal|main"]).toBe("uuid-4")
    expect(st.sessions["teamwork|p:h00914276|public|main"]).toBe("uuid-5")
    expect(st.sessions["watch|watch_w12|public|main"]).toBe("uuid-6")
    expect(st.sessions["sched|abc123|public|main"]).toBe("uuid-7")
    expect(st.sessions["sdk:chat|g:490481024|internal|main"]).toBe("uuid-8")
    expect(st.sessions["print:log|p:h00914276|public|main"]).toBe("uuid-9")
    expect("chat|g:490481024|internal|main" in st.session_meta).toBe(true)
    expect(migrateLegacySessions(st, { internalGroupIds: INTERNAL })).toBe(0)
    expect(migrateLegacySessions({ sessions: { weird_key: "u0" } }, { internalGroupIds: INTERNAL })).toBe(0)
  })
})
