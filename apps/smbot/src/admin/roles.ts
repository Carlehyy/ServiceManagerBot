/**
 * 管理后台「岗位与权限」平台配置（说明书 §5 + §3.3 平台侧）。
 *
 * 数据源与角色认定（acl/roles.ts）、agent 侧策略绑定（agent/pi/role-policy.ts）共用同一份
 * `eabot_config/config.json`（gitignored 运行态、非密钥文件，5 秒热加载）：
 * - 两份工号名单：admins / team_members（一人一角色，互斥）；
 * - 三角色 Pi 策略覆盖：role_policies（agent 侧消费格式，唯一可放开开关 = admin.bash）；
 * - 团队工作区根：team_workspace_root。
 *
 * 本模块只做「读取展示 + 保存校验」，校验 fail-closed，与 agent 侧写死的保守默认互为双保险：
 * - 配置中出现 ask 一律按 deny 处理（保存时直接改写为 deny 并告警）；
 * - yolo 拒绝；未知角色/未知开关/非法值/未知配置项整体拒绝保存；
 * - 团队默认禁止一切本机执行：role_policies.team.*=allow 一律拒绝（不是可配置项，说明书 §4.3）；
 * - 游客零文件系统工具，无可配置项：role_policies.guest 拒绝任何键；
 * - team_workspace_root 不得解析到红线路径（eabot_config、密钥、PROTECTED_FILES 等）内。
 * 红线与开关语义全部以 agent 侧实现为准（只读引用），本层不另立标准。
 */
import path from "node:path"
import type { ConfigLoader } from "../config/loader.js"
import { normalizeId } from "../session/keys.js"
import {
  CONFIG_KEY_ADMINS,
  CONFIG_KEY_TEAM_MEMBERS,
  effectiveRoleLists,
} from "../acl/roles.js"
import {
  CONFIG_KEY_ROLE_POLICIES,
  CONFIG_KEY_TEAM_WORKSPACE_ROOT,
  TEAM_TOOLS,
  normalizeRolePolicyConfig,
  redLinePaths,
  safeWorkspaceName,
} from "../agent/pi/role-policy.js"
import { resolvePiAgentDir } from "../agent/pi/models.js"
import { isPathWithinKey, pathGateKey } from "../agent/pi/pathgate.js"

/** 后台可维护的岗位与权限配置键（与 agent 侧消费键完全一致）。 */
export const ROLE_CONFIG_KEYS = [
  CONFIG_KEY_ADMINS,
  CONFIG_KEY_TEAM_MEMBERS,
  CONFIG_KEY_ROLE_POLICIES,
  CONFIG_KEY_TEAM_WORKSPACE_ROOT,
] as const

/** 每个角色可显式配置的开关全集（与 agent 侧 normalizeRolePolicyConfig 的消费面对齐）。 */
const ROLE_TOGGLE_KEYS: Record<string, ReadonlySet<string>> = {
  admin: new Set(["bash"]),
  team: new Set(["bash", "shell", "outbound"]),
  guest: new Set(),
}

export interface RoleConfigValidation {
  errors: string[]
  warnings: string[]
  /** 归一化后的 patch（ask 已改写为 deny）；只包含传入且合法的键，非法时调用方应整体拒绝保存。 */
  normalized: Record<string, unknown>
}

function validateIdList(key: string, v: unknown, errors: string[]): string[] | undefined {
  if (v === undefined) return undefined
  if (!Array.isArray(v)) {
    errors.push(`${key} 必须是工号字符串数组`)
    return undefined
  }
  const out: string[] = []
  for (const item of v) {
    const id = String(item ?? "").trim()
    if (!id) {
      errors.push(`${key} 含空工号`)
      continue
    }
    // 与 agent 侧同一规则：工号必须能派生安全的工作区目录名（否则该人的会话 fail-closed），保存前拒绝
    try {
      safeWorkspaceName(id)
    } catch {
      errors.push(`${key} 的工号 ${id} 无法派生安全的工作区目录名（一人一隔离目录要求），已拒绝`)
      continue
    }
    out.push(id)
  }
  return out
}

function validateRolePolicies(v: unknown, errors: string[], warnings: string[]): Record<string, Record<string, string>> | undefined {
  if (v === undefined) return undefined
  if (!v || typeof v !== "object" || Array.isArray(v)) {
    errors.push("role_policies 必须是按角色分组的对象（admin/team/guest）")
    return undefined
  }
  const out: Record<string, Record<string, string>> = {}
  for (const [role, toggles] of Object.entries(v as Record<string, unknown>)) {
    if (!(role in ROLE_TOGGLE_KEYS)) {
      errors.push(`role_policies.${role} 未知角色（只允许 admin/team/guest）`)
      continue
    }
    if (!toggles || typeof toggles !== "object" || Array.isArray(toggles)) {
      errors.push(`role_policies.${role} 必须是开关对象`)
      continue
    }
    const clean: Record<string, string> = {}
    for (const [toggle, valueRaw] of Object.entries(toggles as Record<string, unknown>)) {
      const value = String(valueRaw ?? "").trim().toLowerCase()
      if (value === "yolo") {
        errors.push(`role_policies.${role}.${toggle}=yolo 被拒绝（禁止 yolo 模式）`)
        continue
      }
      if (value === "ask") {
        // WeLink 无确认弹窗：ask 一律按 deny 处理（保存时直接改写为 deny）
        warnings.push(`role_policies.${role}.${toggle}=ask 一律按 deny 处理，已改写保存`)
        clean[toggle] = "deny"
        continue
      }
      if (value !== "allow" && value !== "deny") {
        errors.push(`role_policies.${role}.${toggle} 只允许 allow/deny（ask 按 deny、yolo 拒绝），收到: ${JSON.stringify(String(valueRaw)).slice(0, 40)}`)
        continue
      }
      if (role === "guest") {
        errors.push("role_policies.guest 无可配置项（游客零文件系统工具）")
        continue
      }
      if (role === "team" && value === "allow") {
        errors.push(`role_policies.team.${toggle}=allow 被拒绝（团队默认禁止一切本机执行，不可配置，说明书 §4.3）`)
        continue
      }
      if (!ROLE_TOGGLE_KEYS[role]!.has(toggle)) {
        errors.push(`role_policies.${role} 未知开关 ${toggle}（admin 只允许 bash）`)
        continue
      }
      clean[toggle] = value
    }
    if (Object.keys(clean).length) out[role] = clean
  }
  return out
}

function validateWorkspaceRoot(v: unknown, baseDir: string, errors: string[]): string | undefined {
  if (v === undefined) return undefined
  if (typeof v !== "string") {
    errors.push("team_workspace_root 必须是字符串（绝对路径或相对项目根；留空用默认）")
    return undefined
  }
  const raw = v.trim()
  if (!raw) return ""
  // 与 agent 侧 resolveTeamWorkspaceRoot 相同的解析口径；红线校验宁多勿漏（双保险）
  const resolved = path.resolve(path.isAbsolute(raw) ? raw : path.join(baseDir, raw))
  const key = pathGateKey(resolved)
  for (const red of redLinePaths(baseDir)) {
    if (isPathWithinKey(key, pathGateKey(red))) {
      errors.push(`team_workspace_root 解析到红线路径内（密钥/配置/受保护文件所在），被拒绝: ${resolved}`)
      break
    }
  }
  return raw
}

/**
 * 校验岗位与权限配置 patch（fail-closed）。任何 errors 都必须整体拒绝保存；
 * warnings（如 ask→deny 改写）不阻断保存，但需在响应中提示。
 */
export function validateRoleConfig(patch: Record<string, unknown>, baseDir: string): RoleConfigValidation {
  const errors: string[] = []
  const warnings: string[] = []
  const normalized: Record<string, unknown> = {}
  for (const key of Object.keys(patch)) {
    if (!(ROLE_CONFIG_KEYS as readonly string[]).includes(key)) errors.push(`未知角色配置项: ${key}`)
  }
  const admins = validateIdList(CONFIG_KEY_ADMINS, patch[CONFIG_KEY_ADMINS], errors)
  if (admins) normalized[CONFIG_KEY_ADMINS] = admins
  const team = validateIdList(CONFIG_KEY_TEAM_MEMBERS, patch[CONFIG_KEY_TEAM_MEMBERS], errors)
  if (team) normalized[CONFIG_KEY_TEAM_MEMBERS] = team
  const policies = validateRolePolicies(patch[CONFIG_KEY_ROLE_POLICIES], errors, warnings)
  if (policies) normalized[CONFIG_KEY_ROLE_POLICIES] = policies
  const root = validateWorkspaceRoot(patch[CONFIG_KEY_TEAM_WORKSPACE_ROOT], baseDir, errors)
  if (root !== undefined) normalized[CONFIG_KEY_TEAM_WORKSPACE_ROOT] = root
  return { errors, warnings, normalized }
}

export interface RoleConfigView {
  ok: true
  lists: { admins: string[]; teamMembers: string[] }
  /** 名单是否已显式写入 config.json（false = 旧分散白名单 fail-safe 派生）。 */
  explicit: { admins: boolean; teamMembers: boolean }
  /** 生效的三角色 Pi 策略（agent 侧消费格式：唯一开关 admin.bash）。 */
  rolePolicies: { admin: { bash: "allow" | "deny" } }
  policyWarnings: readonly string[]
  teamWorkspaceRoot: string
  defaults: { teamWorkspaceRoot: string; adminBash: "deny" }
  /** 三角色能力矩阵（默认值 = agent 侧写死的保守默认；只读展示 + 可配置开关标注）。 */
  roles: Array<{
    role: "guest" | "team" | "admin"
    tools: string[]
    bash: "allow" | "deny"
    mcp: "deny"
    skills: "deny"
    external: string
    workspace: string
    configurable: string[]
  }>
  note: string
}

/** 读取当前生效的岗位与权限配置视图（只读；不写任何文件，不回显任何密钥）。 */
export function roleConfigView(loader: ConfigLoader, baseDir: string): RoleConfigView {
  const cfg = loader.current
  const fileCfg = loader.readFileConfig()
  const lists = effectiveRoleLists(cfg)
  const { adminBash, warnings } = normalizeRolePolicyConfig(cfg)
  const root = String(cfg[CONFIG_KEY_TEAM_WORKSPACE_ROOT] ?? "").trim()
  return {
    ok: true,
    lists: { admins: [...lists.admins], teamMembers: [...lists.teamMembers] },
    explicit: {
      admins: Array.isArray(fileCfg[CONFIG_KEY_ADMINS]),
      teamMembers: Array.isArray(fileCfg[CONFIG_KEY_TEAM_MEMBERS]),
    },
    rolePolicies: { admin: { bash: adminBash ? "allow" : "deny" } },
    policyWarnings: warnings,
    teamWorkspaceRoot: root,
    // 与 agent 侧同源：SMBOT_PI_AGENT_DIR > PI_CODING_AGENT_DIR > pi_agent_dir > {baseDir}/.smbot-pi-agent（resolvePiAgentDir 同一函数派生）
    defaults: { teamWorkspaceRoot: path.join(resolvePiAgentDir(baseDir, cfg), "workspaces"), adminBash: "deny" },
    roles: [
      {
        role: "guest",
        tools: [],
        bash: "deny",
        mcp: "deny",
        skills: "deny",
        external: "零文件系统工具；仅已发布 FAQ 单文件只读（扩展层兜底）",
        workspace: "无工作区",
        configurable: [],
      },
      {
        role: "team",
        tools: [...TEAM_TOOLS],
        bash: "deny",
        mcp: "deny",
        skills: "deny",
        external: "个人工作区读写 + webfetch 职责数据源；无 bash/shell/解释器",
        workspace: "一人一隔离目录（team_workspace_root 根下按工号派生）",
        configurable: [],
      },
      {
        role: "admin",
        tools: adminBash ? [...TEAM_TOOLS, "bash"] : [...TEAM_TOOLS],
        bash: adminBash ? "allow" : "deny",
        mcp: "deny",
        skills: "deny",
        external: "个人工作区读写 + 业务源码区只读 + webfetch；红线路径始终拒绝",
        workspace: "自己的工作区（同团队规则）",
        configurable: ["bash"],
      },
    ],
    note: "两份名单保存后约 5 秒热加载生效；role_policies 与 team_workspace_root 为装配期静态快照，保存后需重启服务经理Bot 进程才生效（本后台不会自动重启任何进程）。未列入两份名单的工号一律按游客处理。",
  }
}

function listDiff(a: unknown, b: unknown): string[] {
  const norm = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => normalizeId(x)).filter(Boolean) : [])
  const other = new Set(norm(b))
  return norm(a).filter((x) => !other.has(x))
}

/** 名单与策略变更摘要（审计「内容范围」用；只含工号与开关值，不含任何密钥）。 */
export function describeRoleChange(before: Record<string, unknown>, after: Record<string, unknown>): string {
  const parts: string[] = []
  for (const [key, label] of [[CONFIG_KEY_ADMINS, "管理员"], [CONFIG_KEY_TEAM_MEMBERS, "团队成员"]] as const) {
    if (JSON.stringify(after[key] ?? null) !== JSON.stringify(before[key] ?? null)) {
      const added = listDiff(after[key], before[key])
      const removed = listDiff(before[key], after[key])
      const bits: string[] = []
      if (added.length) bits.push(`+${added.join(",")}`)
      if (removed.length) bits.push(`-${removed.join(",")}`)
      parts.push(`${label}名单 ${bits.join(" ") || "整体重写"}`)
    }
  }
  if (JSON.stringify(after[CONFIG_KEY_ROLE_POLICIES] ?? null) !== JSON.stringify(before[CONFIG_KEY_ROLE_POLICIES] ?? null)) {
    parts.push(`角色策略 → ${JSON.stringify(after[CONFIG_KEY_ROLE_POLICIES] ?? {})}`)
  }
  if (String(after[CONFIG_KEY_TEAM_WORKSPACE_ROOT] ?? "") !== String(before[CONFIG_KEY_TEAM_WORKSPACE_ROOT] ?? "")) {
    parts.push(`工作区根 → ${String(after[CONFIG_KEY_TEAM_WORKSPACE_ROOT] ?? "") || "（默认 .smbot-pi-agent/workspaces）"}`)
  }
  return parts.join("；") || "无实际变化"
}
