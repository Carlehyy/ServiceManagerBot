/**
 * 助手工作区迁移：把旧配置收敛到现行格式（v2）。
 *
 * 处理对象：
 * - 旧工作区（v1：本机与 WSL 位置、十种预设、没有归属账号）；
 * - 机主登记文件 acp-agents.json（任意本机命令，已淘汰，运行时不再读取）；
 * - 权限策略里指向已淘汰助手的角色绑定；会话库里这些助手的 ACP 恢复行。
 *
 * 规则：
 * - 保留：合法的 SSH 主机（缺省按 Linux）、绑定在这些主机上且预设属于白名单（zcode / codeagent / deepseek）、
 *   工作目录对主机系统合法的助手，以及它们的下线状态。全部归到初始管理员账号名下。
 * - 淘汰：WSL 主机、本机助手、其它预设、全部机主登记。
 * - 不碰：业务轨迹与记录、用户项目目录、远端主机上的任何内容。
 *
 * 先 dry-run 给出计划，再显式 apply；apply 可重复执行（已完成的步骤不会重做）。
 * 所有被改写的文件在改动前先复制到配置目录的 backups/acp-workspace-migration-<时间>/ 下。
 */
import { randomUUID } from "node:crypto"
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import path from "node:path"
import { ACCESS_POLICY_KEY, readAccessPolicy } from "../../acl/access-policy.js"
import { atomicWriteJson } from "../../config/loader.js"
import { acpPreset, isHostAbsolute, validateTarget } from "./launch.js"
import { ACP_REGISTRY_FILE } from "./registry.js"
import { ACP_AGENT_ID, ACP_PRESET_IDS, ACP_WORKSPACE_FILE, WORKSPACE_MAX_BYTES, parseWorkspace, serializeWorkspace, type AcpHost, type AcpHostOs, type AcpProfile } from "./workspace.js"
import { commitWorkspaceFiles } from "./workspace-journal.js"

export const ACP_MIGRATION_BACKUPS = "backups"
export const ACP_USERS_FILE = "smbot_admin_users.json"
const MAX_BYTES = 1024 * 1024

export interface MigrationInput {
  /** eabot_config 所在目录。 */
  configDir: string
  /** 会话库文件（smbot_sessions.db）；缺省不处理会话行。 */
  sessionsDb?: string
  /** 保留资源的新归属账号；缺省从账号文件解析初始管理员。 */
  adminId?: number
}

export interface RetiredItem { id: string; name: string; reason: string }
export interface AcpMigrationPlan {
  adminId: number
  workspace: "v1" | "v2" | "missing" | "invalid"
  registry: "present" | "absent" | "invalid"
  hosts: AcpHost[]
  profiles: AcpProfile[]
  offlineAgentIds: string[]
  retiredHosts: RetiredItem[]
  retiredProfiles: RetiredItem[]
  retiredOfflineAgentIds: string[]
  retiredRegistryAgents: RetiredItem[]
  /** 需要解除 agentId 的共享角色（助手已淘汰或不存在）。 */
  unbindRoles: { role: string; agentId: string }[]
  /** 会话库里将被删除的 ACP 恢复行数量。 */
  staleSessions: number
  /** apply 是否会改动任何内容。 */
  changes: boolean
}
export interface MigrationApplyResult {
  ok: boolean
  changed: boolean
  /** 备份目录；没有任何改动时为 null。 */
  backupDir: string | null
  removedSessions: number
  unboundRoles: number
  /** 部分步骤已完成（重跑即可继续）。 */
  partial?: boolean
  error?: string
  plan: AcpMigrationPlan
}

function readJson(file: string): unknown {
  const raw = readFileSync(file, "utf8")
  if (raw.length > MAX_BYTES) throw new Error("file too large")
  return JSON.parse(raw.replace(/^\uFEFF/, ""))
}

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function listOf(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(object).filter((item): item is Record<string, unknown> => item !== null) : []
}

function text(value: unknown, max = 80): string {
  return typeof value === "string" ? value.trim().slice(0, max) : ""
}

/**
 * 初始管理员：启用且角色为 admin，优先用户名 admin，其次最小 ID。账号文件不可读时返回 null。
 * 判定与后台运行时（admin/auth.ts 的账号解码）是同一规则：enabled 缺省视为启用；
 * 没有显式有效角色的行里，唯一且精确为 admin 的用户名视为管理员。
 * 这里不借用 AuthService：它的构造会补种默认账号、回写角色并清理会话，而计划阶段必须只读。
 */
export function resolveInitialAdminId(configDir: string): number | null {
  try {
    const doc = object(readJson(path.join(configDir, ACP_USERS_FILE)))
    const rows = listOf(doc?.users ?? doc)
    const defaultAdmins = rows.filter((row) => row.username === "admin").length
    const admins = rows.filter((row) => typeof row.id === "number" && row.enabled !== false
      && (row.role === "admin" || (row.role !== "user" && row.username === "admin" && defaultAdmins === 1)))
    const pick = admins.find((row) => row.username === "admin") ?? admins.sort((a, b) => Number(a.id) - Number(b.id))[0]
    return typeof pick?.id === "number" && Number.isSafeInteger(pick.id) && pick.id >= 1 ? pick.id : null
  } catch {
    return null
  }
}

function staleSessionCount(file: string | undefined, keep: ReadonlySet<string>): number {
  if (file === undefined || !existsSync(file)) return 0
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(file, { readOnly: true })
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'acp_sessions'").get()) return 0
    const rows = db.prepare("SELECT agent_id FROM acp_sessions").all() as { agent_id?: unknown }[]
    return rows.filter((row) => !keep.has(String(row.agent_id))).length
  } catch {
    // 会话库暂时不可读（例如服务仍在运行）：计划里记为 0，apply 时再按实际结果处理。
    return 0
  } finally {
    db?.close()
  }
}

/** 只读：给出迁移计划，不修改任何文件。 */
export function planAcpMigration(input: MigrationInput): AcpMigrationPlan {
  const configDir = input.configDir
  const adminId = input.adminId ?? resolveInitialAdminId(configDir)
  if (adminId === null || !Number.isSafeInteger(adminId) || adminId < 1) throw new Error("无法确定初始管理员账号，请用 --admin-id 指定保留资源的归属账号")
  const workspaceFile = path.join(configDir, ACP_WORKSPACE_FILE)
  const registryFile = path.join(configDir, ACP_REGISTRY_FILE)
  const hosts: AcpHost[] = []
  const profiles: AcpProfile[] = []
  const retiredHosts: RetiredItem[] = []
  const retiredProfiles: RetiredItem[] = []
  let offlineAgentIds: string[] = []
  let workspace: AcpMigrationPlan["workspace"] = "missing"

  if (existsSync(workspaceFile)) {
    let doc: Record<string, unknown> | null = null
    try {
      doc = object(readJson(workspaceFile))
    } catch {
      doc = null
    }
    if (doc?.version === 2) {
      // 已是现行格式：只做校验，不重新推断归属。
      try {
        const data = parseWorkspace(doc)
        hosts.push(...data.hosts)
        profiles.push(...data.profiles)
        offlineAgentIds = data.offlineAgentIds ?? []
        workspace = "v2"
      } catch {
        workspace = "invalid"
      }
    } else if (doc?.version === 1) {
      workspace = "v1"
      const hostById = new Map<string, AcpHost>()
      const seenHosts = new Set<string>()
      for (const row of listOf(doc.hosts)) {
        const id = text(row.id, 48)
        const name = text(row.name, 120) || id
        if (!ACP_AGENT_ID.test(id) || seenHosts.has(id)) {
          retiredHosts.push({ id: id || "?", name, reason: "主机 ID 无效或重复" })
          continue
        }
        seenHosts.add(id)
        if (row.kind !== "ssh") {
          retiredHosts.push({ id, name, reason: row.kind === "wsl" ? "WSL 主机已淘汰" : "仅保留 SSH 主机" })
          continue
        }
        const os: AcpHostOs = row.os === "windows" ? "windows" : "linux"
        const host: AcpHost = {
          id, ownerId: adminId, name, kind: "ssh", os, target: text(row.target, 255),
          ...(typeof row.port === "number" ? { port: row.port } : {}),
        }
        if (!validateTarget(host)) {
          retiredHosts.push({ id, name, reason: "SSH 地址无效" })
          continue
        }
        hostById.set(id, host)
        hosts.push(host)
      }
      const seenProfiles = new Set<string>()
      for (const row of listOf(doc.profiles)) {
        const id = text(row.id, 48)
        const name = text(row.name, 120) || id
        if (!ACP_AGENT_ID.test(id) || seenProfiles.has(id)) {
          retiredProfiles.push({ id: id || "?", name, reason: "助手 ID 无效或重复" })
          continue
        }
        seenProfiles.add(id)
        const hostId = typeof row.hostId === "string" ? row.hostId : ""
        const host = hostById.get(hostId)
        const retire = (reason: string) => retiredProfiles.push({ id, name, reason })
        if (!hostId) {
          retire("本机运行已淘汰")
          continue
        }
        if (!host) {
          retire(doc.hosts !== undefined && listOf(doc.hosts).some((item) => item.id === hostId) ? "运行主机已淘汰" : "运行主机不存在")
          continue
        }
        const preset = typeof row.preset === "string" && (ACP_PRESET_IDS as readonly string[]).includes(row.preset) && acpPreset(row.preset) !== null ? row.preset : null
        if (preset === null) {
          retire("预设不在白名单")
          continue
        }
        const cwd = typeof row.cwd === "string" ? row.cwd.trim() : ""
        const hostOs = host.os ?? "linux"
        if (!isHostAbsolute(cwd, hostOs)) {
          retire(hostOs === "windows" ? "工作目录不是 Windows 绝对路径" : "工作目录不是 Linux 绝对路径")
          continue
        }
        const model = typeof row.model === "string" && row.model.trim() ? row.model.trim() : undefined
        if (model !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._:/()+-]{0,199}$/.test(model)) {
          retire("模型 ID 无效")
          continue
        }
        profiles.push({ id, ownerId: adminId, name, preset, hostId, cwd, ...(model === undefined ? {} : { model }) })
      }
      offlineAgentIds = Array.isArray(doc.offlineAgentIds) ? doc.offlineAgentIds.filter((id): id is string => typeof id === "string") : []
    } else {
      workspace = "invalid"
    }
  }

  const keptIds = new Set(profiles.map((profile) => profile.id))
  const retiredOfflineAgentIds = offlineAgentIds.filter((id) => !keptIds.has(id))
  offlineAgentIds = offlineAgentIds.filter((id) => keptIds.has(id))

  let registry: AcpMigrationPlan["registry"] = "absent"
  const retiredRegistryAgents: RetiredItem[] = []
  if (existsSync(registryFile)) {
    try {
      const doc = object(readJson(registryFile))
      registry = "present"
      for (const row of listOf(doc?.agents)) {
        retiredRegistryAgents.push({ id: text(row.id, 48) || "?", name: text(row.name, 80) || text(row.id, 48), reason: "机主任意命令登记已淘汰" })
      }
    } catch {
      registry = "invalid"
      retiredRegistryAgents.push({ id: "?", name: "acp-agents.json", reason: "文件无法解析，整体淘汰" })
    }
  }

  const unbindRoles: { role: string; agentId: string }[] = []
  const configFile = path.join(configDir, "config.json")
  if (existsSync(configFile)) {
    try {
      const policy = readAccessPolicy(readJson(configFile) as Record<string, unknown>)
      for (const [role, binding] of Object.entries(policy?.roles ?? {})) {
        if (binding.agentId && !keptIds.has(binding.agentId)) unbindRoles.push({ role, agentId: binding.agentId })
      }
    } catch {
      // config.json 无法解析时不改动策略，由 apply 报告。
    }
  }

  const staleSessions = staleSessionCount(input.sessionsDb, keptIds)
  const changes = workspace === "v1" || registry !== "absent" || unbindRoles.length > 0 || staleSessions > 0
  return {
    adminId, workspace, registry, hosts, profiles, offlineAgentIds,
    retiredHosts, retiredProfiles, retiredOfflineAgentIds, retiredRegistryAgents, unbindRoles, staleSessions, changes,
  }
}

/** 删除 agent_id 不在保留清单内的 ACP 恢复行；被删除的行先写入 dumpFile。 */
export function purgeRetiredAcpSessions(dbFile: string, keep: ReadonlySet<string>, dumpFile: string): number {
  if (!existsSync(dbFile)) return 0
  const db = new DatabaseSync(dbFile)
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'acp_sessions'").get()) return 0
    const rows = db.prepare("SELECT * FROM acp_sessions").all() as Record<string, unknown>[]
    const stale = rows.filter((row) => !keep.has(String(row.agent_id)))
    if (stale.length === 0) return 0
    writeFileSync(dumpFile, JSON.stringify(stale, null, 2), { mode: 0o600, flag: "wx" })
    db.exec("BEGIN")
    const remove = db.prepare("DELETE FROM acp_sessions WHERE conv_key = ?")
    for (const row of stale) remove.run(String(row.conv_key))
    db.exec("COMMIT")
    return stale.length
  } finally {
    db.close()
  }
}

/** 执行计划。先备份，再按“会话库 → 工作区与机主登记 → 角色绑定”的顺序落地；每一步都可重入。 */
export function applyAcpMigration(input: MigrationInput, plan: AcpMigrationPlan = planAcpMigration(input)): MigrationApplyResult {
  const configDir = input.configDir
  if (!plan.changes) return { ok: true, changed: false, backupDir: null, removedSessions: 0, unboundRoles: 0, plan }
  if (plan.workspace === "invalid") return { ok: false, changed: false, backupDir: null, removedSessions: 0, unboundRoles: 0, plan, error: "acp-workspace.json 既不是旧版本也不是有效的现行版本，未做任何改动。请先修复该文件" }
  // 迁移后的内容先在内存里定稿：加上归属账号等字段后可能超过读取上限，超限的文件一写下去整个工作区都会判为无效。
  const workspaceNext = plan.workspace === "missing" ? null : Buffer.from(serializeWorkspace({
    version: 2, hosts: plan.hosts, profiles: plan.profiles,
    ...(plan.offlineAgentIds.length ? { offlineAgentIds: plan.offlineAgentIds } : {}),
  }), "utf8")
  if (workspaceNext !== null && workspaceNext.length > WORKSPACE_MAX_BYTES) {
    return { ok: false, changed: false, backupDir: null, removedSessions: 0, unboundRoles: 0, plan, error: `迁移后的助手配置超过大小上限（${WORKSPACE_MAX_BYTES / 1024} KB），未做任何改动。请先在旧配置里精简主机与助手` }
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-")
  const backupDir = path.join(configDir, ACP_MIGRATION_BACKUPS, `acp-workspace-migration-${stamp}`)
  mkdirSync(backupDir, { recursive: true })
  for (const name of [ACP_WORKSPACE_FILE, ACP_REGISTRY_FILE, "config.json"]) {
    const source = path.join(configDir, name)
    if (existsSync(source)) copyFileSync(source, path.join(backupDir, name))
  }
  const keep = new Set(plan.profiles.map((profile) => profile.id))
  let removedSessions = 0
  try {
    // 会话库在最前面：库被占用等情况在这里就失败，配置文件尚未改动。
    removedSessions = input.sessionsDb ? purgeRetiredAcpSessions(input.sessionsDb, keep, path.join(backupDir, `acp-sessions-removed-${stamp}.json`)) : 0
  } catch (error) {
    return { ok: false, changed: false, backupDir, removedSessions: 0, unboundRoles: 0, plan, error: `会话库未能清理，配置文件未改动。请停止服务后重试（${(error as Error).message}）` }
  }
  // 从未有过工作区时不凭空创建空文件，只清理机主登记。
  const commit = commitWorkspaceFiles(configDir, [
    ...(workspaceNext === null ? [] : [{ path: path.join(configDir, ACP_WORKSPACE_FILE), next: workspaceNext }]),
    { path: path.join(configDir, ACP_REGISTRY_FILE), next: null },
  ])
  if (!commit.ok) {
    return { ok: false, changed: false, backupDir, removedSessions, unboundRoles: 0, plan, partial: removedSessions > 0, error: `工作区写入失败（${commit.error}），助手配置与机主登记保持原样。请检查配置目录权限后重试` }
  }
  let unbound = 0
  if (plan.unbindRoles.length > 0) {
    const configFile = path.join(configDir, "config.json")
    try {
      const config = readJson(configFile) as Record<string, unknown>
      const policy = object(config[ACCESS_POLICY_KEY])
      if (policy === null || readAccessPolicy(config) === null) throw new Error("access policy invalid")
      const roles = object(policy.roles) ?? {}
      for (const { role, agentId } of plan.unbindRoles) {
        const binding = object(roles[role])
        if (binding && binding.agentId === agentId) {
          delete binding.agentId
          unbound += 1
        }
      }
      // 授权代次换代：旧会话不会沿用被解除的绑定。
      policy.generation = randomUUID()
      atomicWriteJson(configFile, config)
    } catch {
      return { ok: false, changed: true, backupDir, removedSessions, unboundRoles: unbound, plan, partial: true, error: "工作区已迁移，但权限策略里的角色绑定未能解除。请检查 config.json 后重跑迁移" }
    }
  }
  writeFileSync(path.join(backupDir, "report.json"), JSON.stringify(plan, null, 2))
  return { ok: true, changed: true, backupDir, removedSessions, unboundRoles: unbound, plan }
}
