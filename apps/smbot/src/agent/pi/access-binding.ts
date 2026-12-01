/**
 * v1 访问策略（acl/access-policy.ts，配置键 access_policy）的 Pi 会话绑定边界。
 *
 * 主线程契约（生产装配始终注入 `accessPolicy: () => AccessPolicy | null`）：
 * - `readAccessPolicy(config)`：未配置/校验失败 → null（Pi 对所有人关闭，fail-closed）；
 * - `accessRoleFor(policy, 工号)` → `{id: 角色 ID, role} | null`：策略缺失/损坏/工号未列名/黑名单一律 null；
 * - `accessGrantFingerprint(policy, 工号)`：工号 × 角色完整配置 × 服务端 generation 的摘要，
 *   策略每次实际修改都会变化——Pi 用它决定「同一会话能否复用」：指纹变化（含降权为 null）即丢弃重建，
 *   绝不让降权后的人复用旧 Pi 上下文/工具集。
 *
 * 本层职责（Pi 侧明确边界：按字符串角色 ID × 工号绑定，替代旧 RoleName 三值路径）：
 * - `resolveAccessGrant`：每次 ask 实时读取策略（热更新生效）并解析工号授权；
 * - `bindAccessSessionPolicy`：把角色 capabilities 机械映射为会话策略绑定
 *   （工作区 none/read/write → 读/写允许根；tools ∩ 已装配安全工具集；bash 永不出现），
 *   拒未知能力：workspace 只认 none/read/write（未知按 none=零工作区）、工具只认
 *   read/grep/find/ls/glob/write/edit/webfetch、写类工具仅 workspace=write 才保留——
 *   配置变更（哪怕直改 config.json）也无法启用任意执行或超出安全工具集的能力；
 * - 行为提示词（behaviorPrompt）随绑定逐会话注入系统提示；push/schedule 能力快照由
 *   队友的延后任务（定时/监听重解析）消费，本层只承载不解释。
 */
import { mkdirSync } from "node:fs"
import path from "node:path"
import { activePerson, accessGrantFingerprint, accessRoleFor, type AccessPolicy, type AccessRole } from "../../acl/access-policy.js"
import { PI_GATE, PiGateError } from "./errors.js"
import { withReadOnlyFiles, type PermissionPolicy } from "./policy.js"
import { redLinePaths, resolveTeamWorkspaceRoot, safeReadOnlyFiles, safeWorkspaceName, TEAM_TOOLS, WRITE_TOOLS, type SessionPolicyBinding } from "./role-policy.js"

/** 一次 ask 的工号授权（含策略指纹；角色为已规范化的 AccessRole 快照）。 */
export interface AccessGrant {
  readonly personId: string
  readonly roleId: string
  readonly role: AccessRole
  readonly fingerprint: string
}

/** 授权解析结果：策略缺失/损坏与「工号未授权」分别给码（fail-closed，两者都不拉起 Pi）。 */
export type AccessGrantOutcome =
  | { ok: true; grant: AccessGrant }
  | { ok: false; reason: typeof PI_GATE.ACCESS_POLICY | typeof PI_GATE.ACCESS_DENIED }

/**
 * 实时读取访问策略并解析工号授权（Pi 每次请求、排队出队、结果交付前三处调用）。
 * accessor 抛异常按策略缺失处理（fail-closed，绝不放宽）。
 */
export function resolveAccessGrant(accessPolicy: () => AccessPolicy | null | undefined, requester: unknown): AccessGrantOutcome {
  let policy: AccessPolicy | null | undefined
  try {
    policy = accessPolicy()
  } catch {
    return { ok: false, reason: PI_GATE.ACCESS_POLICY }
  }
  // 策略缺失/损坏（null=关）：Pi 对所有人关闭，区别于「工号未授权」。
  if (!policy) return { ok: false, reason: PI_GATE.ACCESS_POLICY }
  const hit = accessRoleFor(policy, requester)
  if (!hit) return { ok: false, reason: PI_GATE.ACCESS_DENIED }
  const personId = activePerson(policy, requester)
  const fingerprint = accessGrantFingerprint(policy, requester)
  if (!personId || !fingerprint) return { ok: false, reason: PI_GATE.ACCESS_DENIED }
  return { ok: true, grant: { personId, roleId: hit.id, role: hit.role, fingerprint } }
}

function ensureDir(dir: string): string {
  mkdirSync(dir, { recursive: true })
  return dir
}

const KNOWN_TOOL_DENY = [
  "read", "grep", "find", "ls", "glob", "codesearch", "webfetch", "websearch", "todoread", "todowrite", "notebookread",
  "bashoutput", "killshell", "write", "edit", "multiedit", "applypatch", "bash", "shell", "task", "agent",
] as const

/** v1 会话策略快照：全量显式 deny 基线，只为该角色授权工具开 allow；bash/mcp/skills/task/agent 永远 deny。 */
function accessPermissionPolicy(tools: readonly string[], readOnlyFiles: readonly string[]): PermissionPolicy {
  const map: Record<string, "allow" | "deny"> = Object.fromEntries(KNOWN_TOOL_DENY.map((n) => [n, "deny"]))
  for (const t of tools) map[t] = "allow"
  const policy: PermissionPolicy = {
    defaultPolicy: { tools: "deny", bash: "deny", mcp: "deny", skills: "deny", special: "deny" },
    tools: map as PermissionPolicy["tools"],
    bash: { "*": "deny" },
    mcp: { "*": "deny" },
    skills: { "*": "deny" },
    special: { external_directory: "deny", doom_loop: "deny" },
  }
  return withReadOnlyFiles(policy, readOnlyFiles)
}

/**
 * v1 会话绑定：在旧 SessionPolicyBinding 之上按「字符串角色 ID × 工号」给出明确边界
 * （`role` 字段仅作旧观察口径的兼容视图，不参与任何放权判定）。
 */
export interface AccessSessionBinding extends SessionPolicyBinding {
  /** 角色 ID（access_policy.roles 的键，如 admin/guest/自定义角色）。 */
  readonly roleId: string
  /** 授权指纹（acl/access-policy accessGrantFingerprint）：策略/角色/工号/generation 变化即失效。 */
  readonly fingerprint: string
  /** 角色能力快照：behaviorPrompt 逐会话注入系统提示；schedule/push 由延后任务（队友）重解析消费。 */
  readonly access: {
    readonly agent: boolean
    readonly schedule: boolean
    readonly behaviorPrompt: string
    readonly push: AccessRole["push"]
  }
}

/** 旧观察口径兼容视图：admin 保持 admin，其余有能力的按 team、零能力按 guest；仅供诊断展示，不参与放权。 */
function legacyRoleView(roleId: string, caps: { agent: boolean; schedule: boolean }, toolCount: number): "admin" | "team" | "guest" {
  if (roleId === "admin") return "admin"
  return caps.agent || caps.schedule || toolCount > 0 ? "team" : "guest"
}

export interface BindAccessSessionPolicyInput {
  grant: AccessGrant
  baseDir: string
  agentDir: string
  config?: Record<string, unknown>
  /** 只读单文件白名单（如 data/FAQ.md）；红线文件自动剔除。 */
  readOnlyFiles?: readonly string[]
  /** 测试注入。 */
  ensureDir?: (p: string) => string
}

/**
 * 把工号授权映射为一次 Pi 会话的策略绑定（纯内存构建，无共享可变状态，并发安全）。
 * fail-closed：工号无法派生安全工作区名时抛 PiGateError（该次会话拒绝，不回落、不放宽）。
 */
export function bindAccessSessionPolicy(input: BindAccessSessionPolicyInput): AccessSessionBinding {
  const grant = input.grant
  const baseDir = path.resolve(input.baseDir)
  const agentDir = path.resolve(input.agentDir)
  const ensure = input.ensureDir ?? ensureDir
  const config = input.config ?? {}
  const readOnlyFiles = safeReadOnlyFiles(input.readOnlyFiles, baseDir)
  const redLines = redLinePaths(baseDir)
  const caps = grant.role.capabilities
  const push = grant.role.push
  const access = {
    agent: caps.agent === true,
    schedule: caps.schedule === true,
    behaviorPrompt: String(caps.behaviorPrompt ?? ""),
    push: { scope: push.scope, recipients: [...push.recipients], immediate: push.immediate === true, scheduled: push.scheduled === true },
  }
  // 拒未知能力：workspace 只认 none/read/write（未知一律按 none=零工作区）。
  const workspaceKind: "none" | "read" | "write" = caps.workspace === "read" || caps.workspace === "write" ? caps.workspace : "none"
  // 工具白名单 ∩ 已装配安全工具集（read/grep/find/ls/glob/write/edit/webfetch）；写类工具仅 workspace=write 保留；bash 永不。
  const wanted = [...new Set(caps.tools ?? [])].filter((t) => (TEAM_TOOLS as readonly string[]).includes(t))
  const tools = workspaceKind === "write" ? wanted : wanted.filter((t) => !(WRITE_TOOLS as readonly string[]).includes(t))
  const role = legacyRoleView(grant.roleId, access, tools.length)

  if (workspaceKind === "none") {
    // 零工作区角色：无个人工作区；读类工具只能触及只读单文件白名单（FAQ 等发布知识库）。
    return {
      role,
      requesterId: grant.personId,
      cwd: ensure(path.join(agentDir, "guest-sandbox")),
      tools,
      gate: { readRoots: [...readOnlyFiles], writeRoots: [], redLines, readOnlyFiles },
      policy: accessPermissionPolicy(tools, readOnlyFiles),
      workspace: null,
      workspacesRoot: null,
      roleId: grant.roleId,
      fingerprint: grant.fingerprint,
      access,
    }
  }

  const name = safeWorkspaceName(grant.personId)
  const workspaceRoot = resolveTeamWorkspaceRoot(baseDir, agentDir, config)
  const workspace = ensure(path.join(workspaceRoot, name))
  return {
    role,
    requesterId: grant.personId,
    cwd: workspace,
    tools,
    gate: {
      readRoots: [workspace, ...readOnlyFiles],
      writeRoots: workspaceKind === "write" ? [workspace] : [],
      redLines,
      readOnlyFiles,
    },
    policy: accessPermissionPolicy(tools, readOnlyFiles),
    workspace,
    workspacesRoot: workspaceRoot,
    roleId: grant.roleId,
    fingerprint: grant.fingerprint,
    access,
  }
}

/** v1 绑定器（PiAgent 缺省使用/测试用）：agentDir 必须来自受控 PreparedPiEnv。 */
export function defaultAccessSessionBinder(opts: {
  agentDir: string
  baseDir?: string
  config?: Record<string, unknown>
  readOnlyFiles?: readonly string[]
  ensureDir?: (p: string) => string
}): (grant: AccessGrant) => AccessSessionBinding {
  const agentDir = String(opts.agentDir ?? "").trim()
  return (grant) => {
    if (!agentDir || !path.isAbsolute(path.resolve(agentDir))) {
      throw new PiGateError(PI_GATE.ROLE_POLICY, "缺少受控 agentDir，无法绑定访问策略会话（fail-closed）")
    }
    return bindAccessSessionPolicy({
      grant,
      baseDir: opts.baseDir ?? path.dirname(agentDir),
      agentDir,
      config: opts.config,
      readOnlyFiles: opts.readOnlyFiles,
      ensureDir: opts.ensureDir,
    })
  }
}

/**
 * v1 治理态的运行时兜底会话绑定器（factory 注入给 SdkPiRuntime 的 sessionPolicy）：
 * 治理态一切会话都必须携带显式 binding——PiAgent 每次调用 createSession 都按工号×授权指纹
 * （askOnce 则是显式的零工具内部绑定）显式绑定；兜底路径不再允许按 role 字符串走旧口径绑定
 * （旧口径会读取 role_policies.admin.bash / pi_cwd 等旧放行，配置变更可能启用越权工具）。
 * 无显式 binding 的 createSession 一律 fail-closed 抛 PiGateError（拒绝创建，不回落、不放宽）。
 * 非治理（未注入 accessPolicy 的旧单测/显式回退装配）仍用 defaultSessionPolicyBinder，行为不变。
 */
export function failClosedSessionPolicyBinder(): (o: { role?: unknown; requesterId?: unknown }) => SessionPolicyBinding {
  return () => {
    throw new PiGateError(
      PI_GATE.ROLE_POLICY,
      "v1 访问策略治理下会话必须携带显式授权绑定（binding），兜底按角色绑定已停用（fail-closed）",
    )
  }
}
