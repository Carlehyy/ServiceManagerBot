
/**
 * 一人一角色（说明书《岗位与权限》§2.1）：每个同事对本 Bot 只归属一个角色，
 * 由**这条消息的发送人工号**在入口认定，群聊/私聊不改变角色。
 *
 * 平台侧只维护两份工号名单（config.json 的 `admins` / `team_members`，gitignored 运行态）：
 * - 未写入名单的一律按游客（guest）处理——空名单=全员游客；
 * - 管理员优先于团队成员（同一工号同时出现在两份名单属脏数据：按管理员处理并告警）。
 *
 * 迁移 fail-safe（说明书 §5「不得丢掉现网已生效的入口控制」）：
 * 新键【缺失】时从旧分散白名单派生初始名单（admins ← admin_acct；
 * team ← dm_whitelist ∪ group_member_whitelist 各群并集 ∪ schedule_allowed ∪ watcher_allowed
 * ∪ mr_progress_allowed ∪ mr_review_trigger_accounts）；一旦管理员显式写入新键
 * （哪怕空数组），旧键不再参与角色认定。映射与迁移细节见 docs/design/roles-and-sessions-migration.md。
 *
 * 旧白/黑名单的入口语义（acl/index.ts）保持不变：
 * - 群白名单「空=拒所有群」fail-closed 原样保留（第一道闸：谁能唤醒 Bot）；
 * - 黑名单仍是「拒绝唤醒」（连 FAQ 也不响应），去向待管理员归类确认，不删除不放宽；
 * - 旧私聊/群内白名单的「白名单内=放行」不再授予能力：名单外的人按游客进入游客管道
 *   （仅 FAQ 问答），名单内但未写入新两份名单的人同样按游客处理。
 */
import { normalizeId, normalizeIdList } from "../session/keys.js"

export type Role = "admin" | "team" | "guest"

export const CONFIG_KEY_ADMINS = "admins"
export const CONFIG_KEY_TEAM_MEMBERS = "team_members"

/** 新键缺省时，团队成员名单的旧键派生来源（并集）。 */
export const LEGACY_TEAM_LIST_KEYS = [
  "dm_whitelist",
  "group_member_whitelist",
  "schedule_allowed",
  "watcher_allowed",
  "mr_progress_allowed",
  "mr_review_trigger_accounts",
] as const

export interface RoleLists {
  admins: Set<string>
  teamMembers: Set<string>
}

/** 显式名单：仅当键存在且为字符串数组时生效（空数组=显式「全员游客」）；否则返回 null（回落旧键派生）。 */
function explicitList(cfg: Record<string, unknown>, key: string, onDirty?: (msg: string) => void): Set<string> | null {
  const v = cfg[key]
  if (Array.isArray(v)) return normalizeIdList(v)
  if (v !== undefined && v !== null) onDirty?.(`[角色] 脏数据：${key} 不是字符串数组，按缺省回落旧名单派生`)
  return null
}

/** 旧分散白名单 → 团队成员候选（并集，normalizeId 归一）。 */
export function legacyTeamCandidates(cfg: Record<string, unknown>): Set<string> {
  const out = new Set<string>()
  for (const key of LEGACY_TEAM_LIST_KEYS) {
    const v = cfg[key]
    if (Array.isArray(v)) {
      for (const id of normalizeIdList(v)) out.add(id)
    } else if (v && typeof v === "object") {
      for (const ids of Object.values(v as Record<string, unknown>)) {
        if (Array.isArray(ids)) for (const id of normalizeIdList(ids)) out.add(id)
      }
    }
  }
  return out
}

/**
 * 生效的两份名单：新键显式写入即接管；缺失时 fail-safe 派生（admins ← admin_acct，
 * team ← 旧名单并集），保证迁移前现网入口控制不丢。热加载配置下每次调用重算。
 */
export function effectiveRoleLists(cfg: Record<string, unknown>, opts: { onDirty?: (msg: string) => void } = {}): RoleLists {
  const admins = explicitList(cfg, CONFIG_KEY_ADMINS, opts.onDirty) ?? normalizeIdList([cfg.admin_acct])
  const teamMembers = explicitList(cfg, CONFIG_KEY_TEAM_MEMBERS, opts.onDirty) ?? legacyTeamCandidates(cfg)
  const both = [...teamMembers].filter((id) => admins.has(id))
  if (both.length) {
    opts.onDirty?.(`[角色] 脏数据：${both.join(", ")} 同时在管理员与团队成员名单，按一人一角色取管理员`)
  }
  return { admins, teamMembers }
}

/** 角色认定：发送人工号 → 唯一角色；管理员优先于团队成员；名单外（含无工号）一律游客。 */
export function resolveRole(sender: unknown, lists: { admins: Iterable<unknown> | null | undefined; teamMembers: Iterable<unknown> | null | undefined }): Role {
  const id = normalizeId(sender)
  if (!id) return "guest"
  if (normalizeIdList(lists.admins).has(id)) return "admin"
  if (normalizeIdList(lists.teamMembers).has(id)) return "team"
  return "guest"
}

/** 两份名单互斥校验（一人一角色）：供配置写入路径（loader.writeFileConfig / 后台 PUT）复用。 */
export function findRoleListConflicts(values: Record<string, unknown>): string[] {
  const admins = Array.isArray(values[CONFIG_KEY_ADMINS]) ? normalizeIdList(values[CONFIG_KEY_ADMINS] as unknown[]) : new Set<string>()
  const team = Array.isArray(values[CONFIG_KEY_TEAM_MEMBERS])
    ? normalizeIdList(values[CONFIG_KEY_TEAM_MEMBERS] as unknown[])
    : new Set<string>()
  return [...team].filter((id) => admins.has(id)).sort()
}

/** 游客提示（说明书 §3.1：游客只能走已发布的 FAQ 一类问答）。 */
export function guestNotice(botDisplayName: string): string {
  return `🤖【${botDisplayName}】当前你以游客身份使用公开服务，仅支持已发布 FAQ 范围内的问答。` +
    `如需更多服务，请联系管理员把你的工号加入团队成员名单。`
}

/** 游客问题未命中 FAQ 时的回复。 */
export function guestFaqMissText(botDisplayName: string): string {
  return `抱歉，这个问题暂未收录在已发布的 FAQ 中。${guestNotice(botDisplayName)}`
}

/**
 * 团队成员「待归类」提示（说明书 §3.2）：本轮已确认职责仅「准入单分析」（入口后续上线）。
 * 与实现保持一致（t10/F1）：已发布 FAQ 命中的问题走 faqDirectAnswer 直接引用，
 * 本提示只在 FAQ 未命中时作为团队兜底文案。
 */
export function teamPendingText(botDisplayName: string): string {
  return `🤖【${botDisplayName}】团队成员已确认的职责目前仅有「准入单分析」（入口待上线）。` +
    `你请求的这项能力尚未归类，待管理员确认归类后会再开放；` +
    `已发布 FAQ 范围内的问题可继续直接提问（与游客一致）。`
}
