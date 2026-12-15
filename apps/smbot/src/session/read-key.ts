/**
 * 读侧会话键归一化（SPEC §4.1）。
 *
 * 落盘数据里同一段会话可能长着好几种键：
 * - 可写键 `dm_{工号}` / `group_{群}_{工号}`（session/router、chat.jsonl、questions.jsonl）
 * - 旧键 `p:{工号}` / `g:{群}`（升级前的 chat/questions/audit，群键无人员归属）
 * - 真实 Pi 会话槽 `pi:chat|dm_{工号}|public|main`（session_map，带 backend 前缀 + 场景槽）
 * - ACP 逻辑槽 `chat|dm_{工号}|public|main`（acp_sessions，不带 backend 前缀；用 parseAcpSlot 校验）
 * - 系统键 `log:` / `teamwork:` / `watch:` / `sched:`（不是真人会话）
 *
 * 读侧一律先过 `resolveReadKey` 归一成 `convKey`，再按 `convKey` 合并多来源。
 * 本模块只做纯函数解析，不碰文件、不碰数据库。
 */
import { normalizeId } from "./keys.js"

/** 读侧归一后的会话类型；`system` 是后台任务键，`unknown` 原样展示但不展开详情。 */
export type ReadKeyKind = "dm" | "group" | "system" | "unknown"

export interface ResolvedReadKey {
  /** 归一化会话键：`dm_{工号}` / `group_{群}_{工号}` / `group_{群}` / 系统键或未知键原样（去掉一层 backend 前缀）。 */
  convKey: string
  kind: ReadKeyKind
  /** 工号；群级键/系统键/未知键为空串。 */
  person: string
  /** 群号；dm/系统/未知键为空串。 */
  groupId: string
  /** 场景槽（`pi:chat|…|…|…` 的第一段），没有则为空。 */
  sceneKey: string
  /** 真实 Pi 会话槽原样（含 backend 前缀），没有则为空。列表/详情用它显示映射。 */
  agentSlot: string
  /** 解析前是否来自旧键 `p:` / `g:`（或已展开的场景槽里是旧键）。 */
  legacy: boolean
  /** 后端前缀（`pi:` → `pi`），没有则为空。 */
  agentBackend: string
  /** 原始输入（未裁剪）。 */
  raw: string
}

const BACKEND_PREFIX_RE = /^(pi|print|sdk|http|fake|once|codeagent|acp):/i
const SYSTEM_PREFIX_RE = /^(log|teamwork|watch|sched):/i

/** ACP 后端名（trajectory.agentBackend 与带前缀的 ACP 键使用的规范值）。 */
export const ACP_BACKEND = "acp"

const ACP_PREFIX_RE = /^acp:/i
/** 逻辑槽里允许的场景 / 层级 / 话题，与写侧 ACP 路由对来源槽的校验一致。 */
const ACP_SLOT_SCENES = new Set(["chat", "chitchat", "log"])
const ACP_SLOT_TIERS = new Set(["internal", "public"])
const ACP_SLOT_TOPIC_RE = /^(?:main|t[1-9]\d*)$/

/** 读侧归一后的 ACP 逻辑槽：只有来源身份（场景 / 会话 / 层级 / 话题），不含远端会话 id 与授权指纹。 */
export interface AcpSlot {
  /** 裸槽：`scene|scope|tier|topic`（已去掉可能存在的 `acp:` 前缀）。 */
  slot: string
  scene: string
  /** 获准来源的会话键：`dm_{工号}` / `group_{群}_{工号}`。 */
  convKey: string
  person: string
  groupId: string
  tier: string
  topic: string
}

/** 是否是 ACP 后端名（大小写不敏感）。 */
export function isAcpBackend(value: unknown): boolean {
  return String(value ?? "").trim().toLowerCase() === ACP_BACKEND
}

/**
 * 解析 ACP 逻辑槽（acp_sessions.conv_key 的落盘形态，也接受带一层 `acp:` 前缀的写法）。
 *
 * 只有能归属到唯一获准来源的槽才返回非 null：四段齐全，场景 chat / chitchat / log，
 * 层级 internal / public，话题 main / tN，且 scope 是本人的现行会话键（`dm_` / `group_{群}_{人}`）。
 * 群级键、旧键（`p:` / `g:`）、系统键、嵌套槽、段数不对的键一律返回 null：
 * 调用方不得据此把一条记录归并到任何人的会话。
 */
export function parseAcpSlot(value: unknown): AcpSlot | null {
  const text = String(value ?? "").trim().replace(ACP_PREFIX_RE, "")
  if (!text) return null
  const parts = text.split("|")
  if (parts.length !== 4) return null
  const [scene, scope, tier, topic] = parts as [string, string, string, string]
  if (!ACP_SLOT_SCENES.has(scene) || !ACP_SLOT_TIERS.has(tier) || !ACP_SLOT_TOPIC_RE.test(topic)) return null
  const rr = resolveReadKey(scope)
  if (rr.legacy || rr.agentSlot || rr.agentBackend) return null
  if (rr.kind !== "dm" && !(rr.kind === "group" && rr.person)) return null
  // scope 必须本身就是会话键：归一前后一致，排除夹带空白或其它前缀的写法。
  if (rr.convKey !== normalizeId(scope)) return null
  return { slot: text, scene, convKey: rr.convKey, person: rr.person, groupId: rr.groupId, tier, topic }
}

function blank(raw: string): ResolvedReadKey {
  return {
    convKey: raw,
    kind: "unknown",
    person: "",
    groupId: "",
    sceneKey: "",
    agentSlot: "",
    legacy: false,
    agentBackend: "",
    raw,
  }
}

/**
 * 解析一段 `dm_/group_/p:/g:` 文本（已去掉 backend 前缀与场景槽）。
 * 无法识别时返回 `null`。
 */
function parseConvPart(part: string, legacy: boolean): ResolvedReadKey | null {
  if (part.startsWith("dm_")) {
    const person = normalizeId(part.slice(3))
    if (!person) return null
    return {
      convKey: `dm_${person}`,
      kind: "dm",
      person,
      groupId: "",
      sceneKey: "",
      agentSlot: "",
      legacy,
      agentBackend: "",
      raw: part,
    }
  }
  if (part.startsWith("p:")) {
    const person = normalizeId(part.slice(2))
    if (!person) return null
    return {
      convKey: `dm_${person}`,
      kind: "dm",
      person,
      groupId: "",
      sceneKey: "",
      agentSlot: "",
      legacy: true,
      agentBackend: "",
      raw: part,
    }
  }
  if (part.startsWith("group_")) {
    const tail = part.slice("group_".length)
    const idx = tail.indexOf("_")
    if (idx < 0) {
      const groupId = normalizeId(tail)
      if (!groupId) return null
      // 群级键：只有群号，没有人员归属，不能展开成员内容。
      return {
        convKey: `group_${groupId}`,
        kind: "group",
        person: "",
        groupId,
        sceneKey: "",
        agentSlot: "",
        legacy,
        agentBackend: "",
        raw: part,
      }
    }
    const groupId = normalizeId(tail.slice(0, idx))
    const person = normalizeId(tail.slice(idx + 1))
    if (!groupId || !person) return null
    return {
      convKey: `group_${groupId}_${person}`,
      kind: "group",
      person,
      groupId,
      sceneKey: "",
      agentSlot: "",
      legacy,
      agentBackend: "",
      raw: part,
    }
  }
  if (part.startsWith("g:")) {
    const groupId = normalizeId(part.slice(2))
    if (!groupId) return null
    return {
      convKey: `group_${groupId}`,
      kind: "group",
      person: "",
      groupId,
      sceneKey: "",
      agentSlot: "",
      legacy: true,
      agentBackend: "",
      raw: part,
    }
  }
  return null
}

/**
 * 把任意落盘会话键归一成读侧键（SPEC §4.1，顺序敏感）：
 *
 * 1. 去掉一层 backend 前缀（`pi:` / `print:` / `sdk:` / `http:` / `fake:` / `once:` / `codeagent:` / `acp:`）；
 * 2. 若含 `|` 且不少于 4 段，视为真实会话槽 `scene|scope|tier|topic`：保留原样到 `agentSlot`，
 *    `sceneKey=第一段`，再用第二段按规则 3 解析；
 * 3. `dm_…` → dm；`group_…` → group（首个 `_` 前是群号，其余是工号）；`p:` → dm 旧键；`g:` → 群级旧键；
 *    系统前缀 → system；
 * 4. 其余 → unknown（列表仍展示，详情 400）。
 */
export function resolveReadKey(value: unknown): ResolvedReadKey {
  const raw = String(value ?? "")
  const trimmed = raw.trim()
  if (!trimmed) return blank("")

  let rest = trimmed
  let agentBackend = ""
  const backend = BACKEND_PREFIX_RE.exec(rest)
  if (backend) {
    agentBackend = String(backend[1] ?? "").toLowerCase()
    rest = rest.slice(backend[0].length)
  }

  let sceneKey = ""
  let agentSlot = ""
  if (rest.includes("|")) {
    const parts = rest.split("|")
    if (parts.length >= 4) {
      agentSlot = raw.trim()
      sceneKey = normalizeId(parts[0] ?? "")
      rest = String(parts[1] ?? "").trim()
    }
  }

  if (SYSTEM_PREFIX_RE.test(rest)) {
    // 系统键不是真人会话：原样保留（已去一层 backend 前缀），列表默认隐藏，详情不展开。
    return {
      convKey: rest,
      kind: "system",
      person: "",
      groupId: "",
      sceneKey,
      agentSlot,
      legacy: false,
      agentBackend,
      raw,
    }
  }

  const parsed = parseConvPart(rest, false)
  if (!parsed) {
    const out = blank(rest || trimmed)
    out.agentBackend = agentBackend
    out.sceneKey = sceneKey
    out.agentSlot = agentSlot
    return out
  }
  parsed.agentBackend = agentBackend
  parsed.sceneKey = sceneKey
  parsed.agentSlot = agentSlot
  parsed.raw = raw
  // 场景槽里的第二段若本身是旧键（`pi:chat|p:h00900001|…`），`legacy` 以它为真。
  return parsed
}

/** 是否是可展开详情的真实会话键（dm 或带人员的 group）。 */
export function isDetailAllowed(r: ResolvedReadKey): boolean {
  return r.kind === "dm" || (r.kind === "group" && Boolean(r.person))
}

/** 是否是群级键（`group_{群}` / `g:{群}`）：历史记录不展开成员内容。 */
export function isGroupLevel(r: ResolvedReadKey): boolean {
  return r.kind === "group" && !r.person
}

/**
 * 同一会话在落盘里可能的等价写法（matching 用；匹配时更推荐比较 `resolveReadKey(…).convKey`）。
 * - dm：`dm_{工号}`、`p:{工号}`
 * - 群成员：`group_{群}_{工号}`、`g:{群}`（旧群键无人员归属，只作兼容匹配）
 */
export function equivalentKeys(input: string | ResolvedReadKey): string[] {
  const r = typeof input === "string" ? resolveReadKey(input) : input
  if (!r || !r.convKey) return []
  if (r.kind === "dm") return [`dm_${r.person}`, `p:${r.person}`]
  if (r.kind === "group") {
    const out = r.person ? [`group_${r.groupId}_${r.person}`] : [`group_${r.groupId}`]
    if (r.groupId) out.push(`g:${r.groupId}`)
    return [...new Set(out)]
  }
  return [r.convKey]
}

/**
 * 兼容旧 `canonicalKey`：只认可写键/旧键（dm、带人员的 group），其余返回 `null`。
 * 新代码请直接用 `resolveReadKey`；这里保留给已有调用方与测试。
 */
export function canonicalKey(raw: unknown): { key: string; kind: "dm" | "group"; person: string; groupId: string; legacy: boolean } | null {
  const r = resolveReadKey(raw)
  if (r.kind !== "dm" && r.kind !== "group") return null
  if (r.kind === "group" && !r.person) return null
  return { key: r.convKey, kind: r.kind, person: r.person, groupId: r.groupId, legacy: r.legacy }
}

export interface ResolvedRow<T extends { key: string }> {
  resolved: ResolvedReadKey
  row: T
  /** 键可用（`convKey` 非空）。unknown 也算可用：列表要原样展示。 */
  ok: boolean
}

/** 批量把「带 key 字段的行」归一化；调用方自己决定 unknown/空键怎么跳过。 */
export function resolveRows<T extends { key: string }>(rows: readonly T[]): ResolvedRow<T>[] {
  return rows.map((row) => {
    const resolved = resolveReadKey(row.key)
    return { resolved, row, ok: Boolean(resolved.convKey) }
  })
}
