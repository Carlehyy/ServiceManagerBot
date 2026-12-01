/**
 * 按角色绑定 Pi 会话策略（说明书 §3/§4/§6）。
 *
 * 每次创建/恢复会话时，在内存里为「该角色 × 该工号」构建一份 SessionPolicyBinding
 * （工作目录 cwd、平台侧工具白名单、路径门允许根、角色策略快照），
 * 交由 SdkPiRuntime 在 createAgentSession 时逐会话套上——
 * **绝不通过改写进程共享 pi-permissions.jsonc 切换角色**（并发会串权，说明书 §6.1）。
 *
 * 共享 pi-permissions.jsonc 只承载一份静态超集（supersetPermissionPolicy）：
 * 所有角色允许项的并集 + FAQ 单文件只读，装配期一次写入，之后不再因角色切换而改写；
 * 按角色/按人的收紧全部由平台侧逐会话完成（工具注册白名单 + 工具层路径门），fail-closed。
 *
 * 角色策略默认值在本层写死；管理后台后续经 config 的 role_policies / team_workspace_root
 * 覆盖（默认值在代码，fail-closed；后台编辑由后续任务接入）。
 */
import { mkdirSync } from "node:fs"
import path from "node:path"
import { PROTECTED_FILES } from "../permission.js"
import { normalizeId } from "../../session/keys.js"
import { CONFIG_DIR_NAME } from "../../paths.js"
import { PiGateError, PI_GATE } from "./errors.js"
import {
  DEFAULT_PERMISSION_POLICY,
  withReadOnlyFiles,
  type PermissionPolicy,
} from "./policy.js"

export type RoleName = "admin" | "team" | "guest"

/** 团队工作区根配置键（绝对路径或相对仓库根；缺省 = {agentDir}/workspaces）。 */
export const CONFIG_KEY_TEAM_WORKSPACE_ROOT = "team_workspace_root"
/** 三角色策略配置结构键（预留：admin.bash / admin.outbound；默认值在代码内写死）。 */
export const CONFIG_KEY_ROLE_POLICIES = "role_policies"

/** 平台侧逐会话注册的工具（团队/管理员）：只读检索 + 工作区内读写 + 网页获取 + 受门 glob。 */
export const TEAM_TOOLS = ["read", "grep", "find", "ls", "glob", "write", "edit", "webfetch"] as const
/** 读类工具（按读允许根做门）。 */
export const READ_TOOLS = ["read", "grep", "find", "ls", "glob"] as const
/** 写类工具（按写允许根做门，仅个人工作区）。 */
export const WRITE_TOOLS = ["write", "edit"] as const

export interface SessionPolicyBinding {
  readonly role: RoleName
  readonly requesterId: string
  /** 会话工作目录：团队/管理员=个人工作区；游客=空沙箱（无工作区）。 */
  readonly cwd: string
  /** 平台侧会话工具白名单（权威闸；游客为空=零工具）。 */
  readonly tools: readonly string[]
  /** 工具层路径门：读允许根 / 写允许根 / 红线 / 只读单文件白名单（红线豁免的精确文件）。 */
  readonly gate: {
    readonly readRoots: readonly string[]
    readonly writeRoots: readonly string[]
    readonly redLines: readonly string[]
    readonly readOnlyFiles: readonly string[]
  }
  /** 该角色的权限策略快照（与共享超集一致的收紧版；测试与平台侧 exclude 用）。 */
  readonly policy: PermissionPolicy
  /** 团队成员个人工作区（游客为 null）。 */
  readonly workspace: string | null
  /** 全体团队成员工作区根（bash 门用它拒绝运行任何工作区脚本，含同事的；游客为 null）。 */
  readonly workspacesRoot: string | null
}

/** 角色归一：只认 admin|team；缺失/未知一律按游客（最保守，fail-closed，约定见 agent/clients.ts）。 */
export function normalizeRole(role: unknown): RoleName {
  const r = String(role ?? "").trim().toLowerCase()
  return r === "admin" || r === "team" ? r : "guest"
}

function ensureDir(dir: string): string {
  mkdirSync(dir, { recursive: true })
  return dir
}

/** 工号 → 工作区目录名：防路径注入（拒绝分隔符、..、盘符、通配、前导点等一切可疑形态）。 */
export function safeWorkspaceName(personId: unknown): string {
  const id = normalizeId(personId)
  if (!id || !/^[a-z0-9][a-z0-9_.-]{0,63}$/u.test(id) || id.includes("..") || id.includes("/") || id.includes("\\")) {
    throw new PiGateError(PI_GATE.ROLE_POLICY, `工号不能派生安全的工作区目录名，拒绝该次会话（fail-closed）: ${JSON.stringify(String(personId ?? "")).slice(0, 40)}`)
  }
  return id
}

/** 团队工作区根：team_workspace_root（绝对或相对 baseDir）> {agentDir}/workspaces；不得落在任何红线路径内。 */
export function resolveTeamWorkspaceRoot(baseDir: string, agentDir: string, config: Record<string, unknown> = {}): string {
  const raw = String(config[CONFIG_KEY_TEAM_WORKSPACE_ROOT] ?? "").trim()
  const root = raw ? (path.isAbsolute(raw) ? raw : path.join(baseDir, raw)) : path.join(agentDir, "workspaces")
  const resolved = path.resolve(root)
  // 与管理后台 validateWorkspaceRoot 同一红线全集（eabot_config、.master-key、logs/、backups/、records/、
  // 现网 data 运行时文件、PROTECTED_FILES 等）：直改 config.json 绕过后台时，agent 侧同样 fail-closed。
  const key = pathGateKeyOf(resolved)
  for (const red of redLinePaths(baseDir)) {
    if (isPathWithinKey(key, pathGateKeyOf(red))) {
      throw new PiGateError(PI_GATE.ROLE_POLICY, `团队工作区根解析到红线路径内（密钥/配置/受保护文件所在），拒绝（fail-closed）: ${red}`)
    }
  }
  return resolved
}

function pathGateKeyOf(p: string): string {
  let x = path.normalize(path.resolve(p))
  if (process.platform === "win32") x = x.toLowerCase()
  return x.replaceAll("\\", "/").replace(/\/+$/u, "")
}

function isPathWithinKey(childKey: string, rootKey: string): boolean {
  return Boolean(childKey && rootKey) && (childKey === rootKey || childKey.startsWith(rootKey + "/"))
}

/** 红线路径全集（绝对路径；目录按前缀匹配）：管理员也始终 deny（说明书 §3.3）。 */
export function redLinePaths(baseDir: string): string[] {
  const base = path.resolve(baseDir)
  const out: string[] = [
    path.join(base, CONFIG_DIR_NAME), // 整个 eabot_config（含 smbot_models.json、token、用户/会话文件）
    path.join(base, ".master-key"),
    path.join(base, "data", "duty.json"),
    path.join(base, "data", "tasks.json"),
    path.join(base, "data", "FAQ_pending.md"),
    path.join(base, "data", "smbot_state.json"),
    path.join(base, "data", "state.json"),
    path.join(base, "data", "smbot_sessions.db"),
    path.join(base, "logs"),
    path.join(base, "backups"),
    path.join(base, "records"),
  ]
  // 现网 PROTECTED_FILES（以 baseDir 与 baseDir/data 两处落点为准，宁多勿漏）
  for (const name of PROTECTED_FILES) {
    out.push(path.join(base, name))
    out.push(path.join(base, "data", name))
  }
  return out
}

const HARD_SECRET_BASENAMES = new Set([
  "secrets.json",
  "smbot_models.json",
  "smbot_admin_users.json",
  "smbot_admin_sessions.json",
  "config.example.json",
  ".master-key",
])

/** 只读单文件白名单里剔除硬密钥类红线（eabot_config 内一切、.master-key、token/密钥文件）；FAQ 等发布知识库保留。v1 访问策略绑定（access-binding.ts）复用同一收敛。 */
export function safeReadOnlyFiles(readOnlyFiles: readonly string[] | undefined, baseDir: string): string[] {
  const base = path.resolve(baseDir)
  const configDirKey = pathGateKeyOf(path.join(base, CONFIG_DIR_NAME))
  return (readOnlyFiles ?? []).filter((f) => {
    const p = String(f ?? "").trim()
    if (!p) return false
    const key = pathGateKeyOf(p)
    if (isPathWithinKey(key, configDirKey)) return false
    const name = path.posix.basename(key)
    if (name === ".master-key" || name.endsWith(".token") || name.endsWith("_token")) return false
    if (HARD_SECRET_BASENAMES.has(name)) return false
    return Boolean(key)
  })
}

function denyTools(names: readonly string[]): Record<string, "deny"> {
  return Object.fromEntries(names.map((n) => [n, "deny"])) as Record<string, "deny">
}

/** 游客策略：零文件系统工具；最多只读 FAQ 单文件（withReadOnlyFiles 精确文件机制）。 */
export function guestPermissionPolicy(readOnlyFiles: readonly string[]): PermissionPolicy {
  const base: PermissionPolicy = {
    defaultPolicy: { ...DEFAULT_PERMISSION_POLICY.defaultPolicy },
    tools: {
      ...denyTools(["read", "grep", "find", "ls", "glob", "codesearch", "webfetch", "websearch", "todoread", "todowrite", "notebookread", "bashoutput", "killshell", "write", "edit", "multiedit", "applypatch", "bash", "shell", "task", "agent"]),
    },
    bash: { "*": "deny" },
    mcp: { "*": "deny" },
    skills: { "*": "deny" },
    special: { external_directory: "deny", doom_loop: "deny" },
  }
  return withReadOnlyFiles(base, readOnlyFiles)
}

function teamBasePermissionPolicy(readOnlyFiles: readonly string[]): PermissionPolicy {
  const policy: PermissionPolicy = {
    defaultPolicy: { tools: "deny", bash: "deny", mcp: "deny", skills: "deny", special: "deny" },
    tools: {
      read: "allow", grep: "allow", find: "allow", ls: "allow", glob: "allow", webfetch: "allow",
      write: "allow", edit: "allow",
      // 一切本机代码执行/解释器/脚本宿主/子代理：deny（说明书 §4.3.1）
      bash: "deny", shell: "deny", multiedit: "deny", applypatch: "deny", task: "deny", agent: "deny",
    },
    bash: { "*": "deny" },
    mcp: { "*": "deny" },
    skills: { "*": "deny" },
    special: { external_directory: "deny", doom_loop: "deny" },
  }
  return withReadOnlyFiles(policy, readOnlyFiles)
}

/** 管理员策略：团队能力 + 自己的工作区写；bash 仅在显式配置 allow 时放开（红线由平台 bash 门机械拦截）。 */
export function adminPermissionPolicy(readOnlyFiles: readonly string[], adminBash: boolean): PermissionPolicy {
  const policy = teamBasePermissionPolicy(readOnlyFiles)
  if (!adminBash) return policy
  return {
    ...policy,
    tools: { ...policy.tools, bash: "allow" },
    bash: { "*": "allow" },
  }
}

export interface RolePolicyConfig {
  /** 管理员交办本机执行（bash）：默认 false；红线路径仍由平台 bash 门拒绝。 */
  readonly adminBash: boolean
  /** 配置里的告警（如请求放开团队 bash——说明书 §4.3 明令禁止，已按 deny 处理）。 */
  readonly warnings: readonly string[]
}

/**
 * 解析 role_policies 配置（默认值在代码内写死、fail-closed）：
 * - admin.bash = "allow" 才放开管理员 bash；其余值（含缺省）一律 deny；
 * - team.bash / guest.* 请求放开一律告警并按 deny 处理（团队侧任意代码执行未获批准，说明书 §4.3.5）。
 */
export function normalizeRolePolicyConfig(config: Record<string, unknown> = {}): RolePolicyConfig {
  const warnings: string[] = []
  const raw = config[CONFIG_KEY_ROLE_POLICIES]
  const root = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>
  const asMap = (v: unknown): Record<string, unknown> =>
    v && typeof v === "object" && !Array.isArray(v) ? { ...(v as Record<string, unknown>) } : {}
  const admin = asMap(root.admin)
  const team = asMap(root.team)
  const state = (v: unknown): string => (typeof v === "string" ? v.trim().toLowerCase() : "")
  const adminBash = state(admin.bash) === "allow"
  for (const key of ["bash", "shell", "outbound"] as const) {
    if (state(team[key]) === "allow") {
      warnings.push(`role_policies.team.${key}=allow 超出已确认职责（说明书 §4.3 团队默认禁止一切本机执行），已按 deny 处理`)
    }
  }
  if (root.guest && Object.keys(asMap(root.guest)).length) {
    warnings.push("role_policies.guest 无可配置项（游客零工具），已忽略")
  }
  return { adminBash, warnings }
}

export interface BindSessionPolicyInput {
  role?: unknown
  requesterId?: unknown
  baseDir: string
  agentDir: string
  config?: Record<string, unknown>
  /** 只读单文件白名单（如 data/FAQ.md）；红线文件自动剔除。 */
  readOnlyFiles?: readonly string[]
  /** 管理员额外只读本机范围（如业务源码区 pi_cwd/source_repo）；仍受红线约束。 */
  legacyCwd?: string
  /** 测试注入。 */
  ensureDir?: (p: string) => string
}

/**
 * 为一次会话绑定「角色 × 工号」策略（纯内存构建，无共享可变状态，并发安全）。
 * fail-closed：工号无法派生安全工作区名时抛 PiGateError（该次会话拒绝，不回落、不放宽）。
 */
export function bindSessionPolicy(input: BindSessionPolicyInput): SessionPolicyBinding {
  const role = normalizeRole(input.role)
  const requesterId = normalizeId(input.requesterId)
  const baseDir = path.resolve(input.baseDir)
  const agentDir = path.resolve(input.agentDir)
  const ensure = input.ensureDir ?? ensureDir
  const config = input.config ?? {}
  const readOnlyFiles = safeReadOnlyFiles(input.readOnlyFiles, baseDir)
  const redLines = redLinePaths(baseDir)

  if (role === "guest") {
    // 游客：无工作区；零文件系统工具；FAQ 单文件只读只在扩展层兜底（本侧零工具不注册 read）。
    return {
      role,
      requesterId,
      cwd: ensure(path.join(agentDir, "guest-sandbox")),
      tools: [],
      gate: { readRoots: [], writeRoots: [], redLines, readOnlyFiles },
      policy: guestPermissionPolicy(readOnlyFiles),
      workspace: null,
      workspacesRoot: null,
    }
  }

  const name = safeWorkspaceName(requesterId)
  const workspaceRoot = resolveTeamWorkspaceRoot(baseDir, agentDir, config)
  const workspace = ensure(path.join(workspaceRoot, name))
  const { adminBash } = normalizeRolePolicyConfig(config)

  if (role === "team") {
    return {
      role,
      requesterId,
      cwd: workspace,
      tools: [...TEAM_TOOLS],
      gate: {
        readRoots: [workspace, ...readOnlyFiles],
        writeRoots: [workspace],
        redLines,
        readOnlyFiles,
      },
      policy: teamBasePermissionPolicy(readOnlyFiles),
      workspace,
      workspacesRoot: workspaceRoot,
    }
  }

  // 管理员：行使团队职责同样落自己的工作区；交办可更宽（额外只读业务源码区、可选 bash），红线始终拒绝。
  const legacy = String(input.legacyCwd ?? "").trim()
  const readRoots = [workspace, ...readOnlyFiles]
  if (legacy) readRoots.push(path.resolve(legacy))
  return {
    role,
    requesterId,
    cwd: workspace,
    tools: adminBash ? [...TEAM_TOOLS, "bash"] : [...TEAM_TOOLS],
    gate: { readRoots, writeRoots: [workspace], redLines, readOnlyFiles },
    policy: adminPermissionPolicy(readOnlyFiles, adminBash),
    workspace,
    workspacesRoot: workspaceRoot,
  }
}

/** 默认绑定器（SdkPiRuntime 直接使用/测试用）：agentDir 必须来自受控 PreparedPiEnv。 */
export function defaultSessionPolicyBinder(opts: {
  agentDir: string
  baseDir?: string
  config?: Record<string, unknown>
  readOnlyFiles?: readonly string[]
  legacyCwd?: string
  ensureDir?: (p: string) => string
}): (o: { role?: unknown; requesterId: unknown }) => SessionPolicyBinding {
  const agentDir = String(opts.agentDir ?? "").trim()
  return (o) => {
    if (!agentDir || !path.isAbsolute(path.resolve(agentDir))) {
      throw new PiGateError(PI_GATE.ROLE_POLICY, "缺少受控 agentDir，无法绑定会话策略（fail-closed）")
    }
    return bindSessionPolicy({
      role: o.role,
      requesterId: o.requesterId,
      baseDir: opts.baseDir ?? path.dirname(agentDir),
      agentDir,
      config: opts.config,
      readOnlyFiles: opts.readOnlyFiles,
      legacyCwd: opts.legacyCwd,
      ensureDir: opts.ensureDir,
    })
  }
}

export interface SupersetPolicyOptions {
  /** 仓库根：用于剔除只读白名单里的硬密钥类红线（eabot_config 内一切、.master-key、token）。 */
  baseDir: string
  readOnlyFiles?: readonly string[]
  /** 管理员额外只读范围（业务源码区等）：以 read/grep/find/ls 工具级路径规则放行。 */
  legacyCwds?: readonly string[]
  /** 管理员 bash 显式配置 allow 时为 true（扩展层放行；平台 bash 门仍是权威闸）。 */
  adminBash?: boolean
}

function resourcePath(p: string): string {
  let x = path.normalize(path.resolve(p))
  if (process.platform === "win32") x = x.toLowerCase()
  return x.replaceAll("\\", "/").replace(/\/+$/u, "")
}

/**
 * 共享 pi-permissions.jsonc 的静态超集：所有角色允许项的并集。
 * 装配期一次写入、之后不因角色切换改写；逐会话收紧由平台侧（binding.tools + 路径门）完成。
 * 注意：超集放开只代表扩展层不拦（兜底），团队/游客会话没有注册相应工具，仍无法调用。
 *
 * 管理员额外只读范围（legacyCwds）：扩展层的 external_directory 检查发生在工具级规则之前，
 * 因此以 external_directory:<dir>/* 放行（工具级兜底），同时显式 deny write/edit/<dir>/*——
 * 工作区以外永远不可写；按角色的读取收紧由平台路径门完成。
 */
export function supersetPermissionPolicy(opts: SupersetPolicyOptions): PermissionPolicy {
  const tools: Record<string, unknown> = {
    ...DEFAULT_PERMISSION_POLICY.tools,
    // 团队/管理员工作区内读写（会话 cwd 内；工具层路径门按角色收紧）
    write: "allow",
    edit: "allow",
    multiedit: "allow",
    applypatch: "allow",
  }
  const bash: Record<string, unknown> = { "*": opts.adminBash === true ? "allow" : "deny" }
  if (opts.adminBash === true) tools.bash = "allow"
  // withReadOnlyFiles 会先清掉已有的 external_directory:* 条目再重建精确文件白名单，
  // 因此额外只读范围的目录放行必须在它之后追加（扩展层的外部目录检查先于工具级规则）。
  const base: PermissionPolicy = {
    defaultPolicy: { ...DEFAULT_PERMISSION_POLICY.defaultPolicy },
    tools: tools as PermissionPolicy["tools"],
    bash: bash as PermissionPolicy["bash"],
    mcp: { ...DEFAULT_PERMISSION_POLICY.mcp },
    skills: { ...DEFAULT_PERMISSION_POLICY.skills },
    special: { ...DEFAULT_PERMISSION_POLICY.special },
  }
  const policy = withReadOnlyFiles(base, safeReadOnlyFiles(opts.readOnlyFiles, opts.baseDir))
  const merged: Record<string, unknown> = { ...policy.special }
  for (const dir of opts.legacyCwds ?? []) {
    const res = `${resourcePath(dir)}/*`
    // 扩展层兜底只读放行（外部目录检查先于工具级规则）
    merged[`external_directory:${res}`] = "allow"
    // 工具级兜底：额外只读范围内禁止一切写入（写只发生在各人工作区=cwd 内）
    for (const t of ["write", "edit", "multiedit", "applypatch"]) tools[`${t}:${res}`] = "deny"
  }
  return {
    ...policy,
    special: merged as PermissionPolicy["special"],
  }
}
