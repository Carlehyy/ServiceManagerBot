/**
 * Agent 会话持久化：{sessions: {槽位键: 会话id}, session_meta: {...}, topics: {...}}。
 * 开发期写 data/smbot_state.json，绝不写现网 Python 的 data/state.json。
 */
import { existsSync, readFileSync } from "node:fs"
import { atomicWriteJson } from "../config/loader.js"
import type { SessionStore as TopicStore } from "../session/router.js"

export interface SessionMeta {
  kind?: string
  created_at?: number
  updated_at?: number
}

interface StateShape {
  sessions: Record<string, string>
  session_meta: Record<string, SessionMeta>
  topics: Record<string, number>
  [section: string]: unknown
}

export class AgentSessionStore implements TopicStore {
  private data: StateShape = { sessions: {}, session_meta: {}, topics: {} }

  constructor(private readonly file: string | null = null, private readonly now = () => Date.now() / 1000) {
    if (file && existsSync(file)) {
      try {
        const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<StateShape>
        this.data = { ...this.data, ...raw, sessions: raw.sessions ?? {}, session_meta: raw.session_meta ?? {}, topics: raw.topics ?? {} }
      } catch {
        /* 损坏按空状态处理 */
      }
    }
  }

  private save(): void {
    if (this.file) atomicWriteJson(this.file, this.data, 64 * 1024 * 1024)
  }

  get(key: string): string {
    return this.data.sessions[key] ?? ""
  }

  set(key: string, sessionId: string, kind = "chat"): void {
    const t = this.now()
    const prev = this.data.session_meta[key]
    this.data.sessions[key] = sessionId
    this.data.session_meta[key] = { kind, created_at: prev?.created_at ?? t, updated_at: t }
    this.save()
  }

  touch(key: string): void {
    const m = this.data.session_meta[key]
    if (m) {
      m.updated_at = this.now()
      this.save()
    }
  }

  drop(key: string): void {
    delete this.data.sessions[key]
    delete this.data.session_meta[key]
    this.save()
  }

  /** 距上次使用秒数；无记录返回 Infinity。 */
  age(key: string): number {
    const m = this.data.session_meta[key]
    if (!m) return Number.POSITIVE_INFINITY
    return Math.max(0, this.now() - Number(m.updated_at ?? m.created_at ?? 0))
  }

  // ── SessionRouter 所需 ──
  getTopics(): Record<string, number> {
    return this.data.topics
  }

  setTopic(slotId: string, n: number): void {
    this.data.topics[slotId] = n
    this.save()
  }

  allSessionMeta(): Record<string, SessionMeta> {
    const out: Record<string, SessionMeta> = {}
    for (const [k, v] of Object.entries(this.data.session_meta)) {
      out[k.replace(/^(print|sdk|http):/, "")] = v
    }
    return out
  }

  // ── 通用分区（teamwork / mr_reviews / mr_queue 等） ──
  section<T>(name: string, fallback: T): T {
    return (this.data[name] as T | undefined) ?? fallback
  }

  update<T>(name: string, fn: (cur: T | undefined) => T): T {
    const next = fn(this.data[name] as T | undefined)
    this.data[name] = next
    this.save()
    return next
  }
}
