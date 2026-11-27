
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
    expect(router.switchTopic(ck, "chat", "main")).toBe(false)
    expect(router.key(ck, "chat", "internal")).toBe("chat|g:490481024|internal|t2")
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
