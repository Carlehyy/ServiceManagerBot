import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { AgentSessionStore } from "../src/agent/session-store.js"
import { SessionIdleTracker } from "../src/session/idle.js"
import { SessionSqlite, sessionsDbPathFromStateFile } from "../src/session/sqlite.js"

const stores: AgentSessionStore[] = []
afterEach(() => {
  while (stores.length) stores.pop()!.close()
})

function tmp() {
  const dir = mkdtempSync(path.join(tmpdir(), "smbot-sess-"))
  mkdirSync(path.join(dir, "data"), { recursive: true })
  const state = path.join(dir, "data", "smbot_state.json")
  const db = path.join(dir, "data", "smbot_sessions.db")
  return { dir, state, db }
}

describe("SQLite 会话映射", () => {
  it("写入后重新加载映射仍在；私聊与群聊加人分开", () => {
    const { state, db } = tmp()
    let t = 1000
    const a = new AgentSessionStore(state, () => t, db)
    stores.push(a)
    a.set("fake:chat|dm_z00100001|public|main", "sess-dm", "chat")
    a.set("fake:chat|group_1022_z00100001|public|main", "sess-g1", "chat")
    a.set("fake:chat|group_1022_h00914276|public|main", "sess-g2", "chat")
    expect(a.get("fake:chat|dm_z00100001|public|main")).toBe("sess-dm")
    expect(a.get("fake:chat|group_1022_z00100001|public|main")).toBe("sess-g1")
    expect(a.get("fake:chat|group_1022_h00914276|public|main")).toBe("sess-g2")
    expect(existsSync(db)).toBe(true)
    a.close()

    const b = new AgentSessionStore(state, () => t + 10, db)
    stores.push(b)
    expect(b.get("fake:chat|dm_z00100001|public|main")).toBe("sess-dm")
    expect(b.get("fake:chat|group_1022_z00100001|public|main")).toBe("sess-g1")
    expect(b.get("fake:chat|group_1022_h00914276|public|main")).toBe("sess-g2")
    expect(b.get("fake:chat|dm_z00100001|public|main")).not.toBe(b.get("fake:chat|group_1022_z00100001|public|main"))
  })

  it("从 smbot_state.json 迁移 sessions/session_meta/topics，不丢数据，且不覆盖已有 SQLite 行", () => {
    const { state, db } = tmp()
    writeFileSync(state, JSON.stringify({
      sessions: {
        "print:chat|dm_z00100001|public|main": "uuid-dm",
        "print:chat|group_9_z00100001|public|main": "uuid-g",
      },
      session_meta: {
        "print:chat|dm_z00100001|public|main": { kind: "chat", created_at: 10, updated_at: 20 },
      },
      topics: { "chat@dm_z00100001": 2 },
      teamwork: { x: 1 },
    }), "utf8")
    const a = new AgentSessionStore(state, () => 30, db)
    stores.push(a)
    expect(a.get("print:chat|dm_z00100001|public|main")).toBe("uuid-dm")
    expect(a.get("print:chat|group_9_z00100001|public|main")).toBe("uuid-g")
    expect(a.getTopics()["chat@dm_z00100001"]).toBe(2)
    expect(a.section("teamwork", {})).toEqual({ x: 1 })
    a.set("print:chat|dm_z00100001|public|main", "uuid-new", "chat")
    a.close()

    // 再迁移同一 JSON：已有行不被旧 uuid 覆盖
    const b = new AgentSessionStore(state, () => 40, db)
    stores.push(b)
    expect(b.get("print:chat|dm_z00100001|public|main")).toBe("uuid-new")
    expect(b.get("print:chat|group_9_z00100001|public|main")).toBe("uuid-g")
  })

  it("停机时间不触发空闲重置", () => {
    const { db } = tmp()
    let t = 1_000
    const sql = new SessionSqlite(db, () => t)
    sql.markActive("dm_z00100001", t)
    sql.markHeartbeat(t)
    sql.close()

    t = 1_000 + 2_000 // 停机 2000 秒（超过 1800）后再启动
    const sql2 = new SessionSqlite(db, () => t)
    const delta = sql2.applyStartupDowntime()
    expect(delta).toBeGreaterThanOrEqual(1999)
    const store = {
      getLastActive: (k: string) => sql2.getLastActive(k),
      markActive: (k: string, ts: number) => sql2.markActive(k, ts),
      clearActive: (k: string) => sql2.clearActive(k),
    }
    const idle = new SessionIdleTracker(store)
    expect(idle.peekIdle("dm_z00100001", t, 1800)).toBe(false)
    expect(idle.peekIdle("dm_z00100001", t + 100, 1800)).toBe(false)
    expect(idle.peekIdle("dm_z00100001", t + 1801, 1800)).toBe(true)
    expect(idle.maybeIdleReset("dm_z00100001", t + 1801, 1800)).toBe(true)
    sql2.close()
  })

  it("sessionsDbPathFromStateFile 与状态文件同目录", () => {
    expect(sessionsDbPathFromStateFile("/tmp/data/smbot_state.json")).toContain("smbot_sessions.db")
  })
})
