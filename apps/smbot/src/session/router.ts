/** 场景会话路由（兼容 Python SessionRouter：scene|scope|tier|topic）。 */

import { groupIdFromKey, isGroupKey } from "./keys.js"

export const SCENES = ["chat", "chitchat", "log", "teamwork", "watch", "sched"] as const
export type Scene = (typeof SCENES)[number]

export function deriveTier(
  chatKey: string,
  internalGroupIds: Iterable<unknown> | null | undefined,
): "internal" | "public" {
  const allow = new Set(
    [...(internalGroupIds ?? [])].map((x) => String(x).trim().toLowerCase()).filter(Boolean),
  )
  if (isGroupKey(chatKey)) {
    const gid = groupIdFromKey(chatKey)
    if (gid && allow.has(gid)) return "internal"
  }
  return "public"
}

export function sessionKey(opts: { scene: string; scope: string; tier: string; topic?: string }): string {
  const topic = opts.topic ?? "main"
  for (const part of [opts.scene, opts.scope, opts.tier, topic]) {
    if (part.includes("|")) {
      throw new Error(`会话 key 段含非法分隔符: ${JSON.stringify(part)}`)
    }
  }
  if (topic !== "main" && !(topic.startsWith("t") && /^\d+$/.test(topic.slice(1)))) {
    throw new Error(`topic 槽非法（main 或 tN）: ${JSON.stringify(topic)}`)
  }
  if (opts.tier !== "internal" && opts.tier !== "public") {
    throw new Error(`tier 非法（internal/public）: ${JSON.stringify(opts.tier)}`)
  }
  return `${opts.scene}|${opts.scope}|${opts.tier}|${topic}`
}

export function parseSessionKey(
  key: string,
): { scene: string; scope: string; tier: string; topic: string } | null {
  const parts = key.split("|")
  if (parts.length !== 4) return null
  return { scene: parts[0]!, scope: parts[1]!, tier: parts[2]!, topic: parts[3]! }
}

export interface SessionStore {
  getTopics(): Record<string, number>
  setTopic(slotId: string, n: number): void
  allSessionMeta(): Record<string, { kind?: string; updated_at?: number; created_at?: number }>
}

export class SessionRouter {
  readonly topicMax: number

  constructor(private store: SessionStore, topicMax = 5) {
    this.topicMax = Math.max(2, Number(topicMax) || 5)
  }

  key(chatKey: string, scene: Scene | string, tier = "", internalGroupIds?: Iterable<unknown>): string {
    const t = tier || deriveTier(chatKey, internalGroupIds ?? [])
    const topic = this.currentTopic(chatKey, scene)
    return sessionKey({ scene: String(scene), scope: chatKey, tier: t, topic })
  }

  private topicSlotId(chatKey: string, scene: Scene | string): string {
    return `${scene}@${chatKey}`
  }

  private cursor(chatKey: string, scene: Scene | string): number {
    return Number(this.store.getTopics()[this.topicSlotId(chatKey, scene)] ?? 0)
  }

  currentTopic(chatKey: string, scene: Scene | string): string {
    const n = this.cursor(chatKey, scene)
    return n <= 0 ? "main" : `t${n}`
  }

  rotateTopic(chatKey: string, scene: Scene | string): string {
    let n = this.cursor(chatKey, scene) + 1
    if (n > this.topicMax) n = 1
    this.store.setTopic(this.topicSlotId(chatKey, scene), n)
    return `t${n}`
  }

  switchTopic(chatKey: string, scene: Scene | string, topic: string): boolean {
    if (!(topic.startsWith("t") && /^\d+$/.test(topic.slice(1)))) return false
    const n = Number(topic.slice(1))
    if (n < 1 || n > this.topicMax) return false
    this.store.setTopic(this.topicSlotId(chatKey, scene), n)
    return true
  }

  listSessions(chatKey = ""): Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = []
    for (const [key, meta] of Object.entries(this.store.allSessionMeta())) {
      const parsed = parseSessionKey(key)
      if (!parsed) continue
      if (chatKey && parsed.scope !== chatKey) continue
      out.push({
        key,
        ...parsed,
        kind: meta.kind ?? "",
        updated_at: meta.updated_at ?? 0,
        created_at: meta.created_at ?? 0,
      })
    }
    out.sort((a, b) => Number(b.updated_at ?? 0) - Number(a.updated_at ?? 0))
    return out
  }
}

export interface MigrationState {
  sessions?: Record<string, unknown>
  session_meta?: Record<string, unknown>
}

function rewriteLegacyKey(bare: string, internalGroupIds: Iterable<unknown>): string | null {
  if (parseSessionKey(bare)) return null
  const colon = bare.indexOf(":")
  if (bare.startsWith("log:") || bare.startsWith("teamwork:")) {
    const scene = bare.slice(0, colon)
    const ck = bare.slice(colon + 1)
    return `${scene}|${ck}|${deriveTier(ck, internalGroupIds)}|main`
  }
  if (bare.startsWith("watch:")) return `watch|${bare.slice(6)}|public|main`
  if (bare.startsWith("sched:")) return `sched|${bare.slice(6)}|public|main`
  if (bare.startsWith("g:") || bare.startsWith("p:")) {
    return `chat|${bare}|${deriveTier(bare, internalGroupIds)}|main`
  }
  return null
}

export function migrateLegacySessions(
  state: MigrationState,
  opts: { internalGroupIds: Iterable<unknown>; enabled?: boolean },
): number {
  if (opts.enabled === false) return 0
  const sessions = state.sessions
  if (!sessions || typeof sessions !== "object") return 0

  const rewrite = (bare: string) => rewriteLegacyKey(bare, opts.internalGroupIds)
  let moved = 0
  for (const key of Object.keys(sessions)) {
    let handled = false
    for (const prefix of ["sdk:", "print:"] as const) {
      if (key.startsWith(prefix)) {
        const neu = rewrite(key.slice(prefix.length))
        if (neu) {
          sessions[prefix + neu] = sessions[key]
          delete sessions[key]
          moved += 1
        }
        handled = true
        break
      }
    }
    if (handled) continue
    const neu = rewrite(key)
    if (neu) {
      sessions[neu] = sessions[key]
      delete sessions[key]
      moved += 1
    }
  }

  const meta = state.session_meta
  if (meta && typeof meta === "object") {
    for (const key of Object.keys(meta)) {
      let sessionsKey: string | null = null
      let handled = false
      for (const prefix of ["sdk:", "print:"] as const) {
        if (key.startsWith(prefix)) {
          const neu = rewrite(key.slice(prefix.length))
          if (neu) sessionsKey = prefix + neu
          handled = true
          break
        }
      }
      if (!handled) sessionsKey = rewrite(key)
      if (sessionsKey) {
        meta[sessionsKey] = meta[key]
        delete meta[key]
      }
    }
  }
  return moved
}
