/**
 * 助手工作区迁移：把 SSH 版工作区（v2）收敛到 Daemon 版（v3）。
 *
 * 处理对象：
 * - v2 工作区：SSH 主机与绑定在它们上面的助手整体淘汰。主机只能经 Daemon 配对重新添加，
 *   助手随后在新主机上重建；淘汰助手的 WeLink 凭据密文一并清除。
 * - 机主登记文件 acp-agents.json（任意本机命令，已淘汰，运行时不再读取）；
 * - 平台为 SSH 主机生成的密钥与信任记录（配置目录 acp-ssh/），移入备份目录，新版不再使用；
 * - 权限策略里指向已淘汰助手的角色绑定；会话库里这些助手的 ACP 恢复行。
 *
 * 不碰：业务轨迹与记录、用户项目目录、远端主机上的任何内容。
 *
 * 先 dry-run 给出计划，再显式 apply；apply 可重复执行（已完成的步骤不会重做）。
 * 所有被改写的文件在改动前先复制到配置目录的 backups/acp-workspace-migration-<时间>/ 下。
 */
import { randomUUID } from "node:crypto"
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import path from "node:path"
import { ACCESS_POLICY_KEY, readAccessPolicy } from "../../acl/access-policy.js"
import { atomicWriteJson } from "../../config/loader.js"
import { ACP_REGISTRY_FILE } from "./registry.js"
import { AcpSecretStore, ACP_SECRETS_FILE, withoutWelinkIdentities } from "./secrets.js"
import {
  ACP_WORKSPACE_FILE, WORKSPACE_MAX_BYTES, WORKSPACE_VERSION, parseWorkspace, serializeWorkspace,
  type AcpHost, type AcpProfile,
} from "./workspace.js"
import { commitWorkspaceFiles } from "./workspace-journal.js"

export const ACP_MIGRATION_BACKUPS = "backups"
/** 平台为 SSH 主机生成材料的目录（已下线）；迁移时整体移入备份目录。 */
export const ACP_SSH_MATERIAL_DIR = "acp-ssh"
const MAX_BYTES = 1024 * 1024

export interface MigrationInput {
  /** eabot_config 所在目录。 */
  configDir: string
  /** 会话库文件（smbot_sessions.db）；缺省不处理会话行。 */
  sessionsDb?: string
}

export interface RetiredItem { id: string; name: string; reason: string }
export interface AcpMigrationPlan {
  workspace: "v2" | "v3" | "missing" | "invalid"
  registry: "present" | "absent" | "invalid"
  /** 迁移后保留的主机与助手。SSH 主机无法自动转成 Daemon 主机，所以从 v2 迁移时总是空的；列出是为了让计划自解释。 */
  hosts: AcpHost[]
  profiles: AcpProfile[]
  offlineAgentIds: string[]
  retiredHosts: RetiredItem[]
  retiredProfiles: RetiredItem[]
  retiredOfflineAgentIds: string[]
  retiredRegistryAgents: RetiredItem[]
  /** 将被清除 WeLink 凭据的助手数量。 */
  welinkIdentities: number
  /** 凭据密文文件：缺失视为没有凭据；读不了时 apply 拒绝继续。 */
  secrets: "absent" | "ready" | "unavailable"
  /** SSH 材料目录的绝对路径；不存在为 null。 */
  sshMaterialDir: string | null
  /** 需要解除 agentId 的共享角色（助手已淘汰或不存在）。 */
  unbindRoles: { role: string; agentId: string }[]
  /** 会话库里将被删除的 ACP 恢复行数量。 */
  staleSessions: number
  /** 需要操作者注意的提示（例如无法解析的 config.json 导致角色绑定未处理）；不改动任何文件。 */
  warnings: string[]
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

/** 凭据密文文档；文件不存在返回空文档，读不了返回 null（计划如实标出，apply 拒绝继续）。 */
function loadSecrets(configDir: string): { doc: ReturnType<AcpSecretStore["load"]>; state: "absent" | "ready" } | null {
  try {
    return { doc: new AcpSecretStore(configDir).load(), state: existsSync(path.join(configDir, ACP_SECRETS_FILE)) ? "ready" : "absent" }
  } catch {
    return null
  }
}

/** 只读：给出迁移计划，不修改任何文件。 */
export function planAcpMigration(input: MigrationInput): AcpMigrationPlan {
  const configDir = input.configDir
  const workspaceFile = path.join(configDir, ACP_WORKSPACE_FILE)
  const registryFile = path.join(configDir, ACP_REGISTRY_FILE)
  const hosts: AcpHost[] = []
  const profiles: AcpProfile[] = []
  const retiredHosts: RetiredItem[] = []
  const retiredProfiles: RetiredItem[] = []
  const retiredOfflineAgentIds: string[] = []
  let offlineAgentIds: string[] = []
  let workspace: AcpMigrationPlan["workspace"] = "missing"

  if (existsSync(workspaceFile)) {
    let doc: Record<string, unknown> | null = null
    try {
      doc = object(readJson(workspaceFile))
    } catch {
      doc = null
    }
    if (doc?.version === WORKSPACE_VERSION) {
      // 已是现行格式：只做校验，不改动内容。
      try {
        const data = parseWorkspace(doc)
        hosts.push(...data.hosts)
        profiles.push(...data.profiles)
        offlineAgentIds = data.offlineAgentIds ?? []
        workspace = "v3"
      } catch {
        workspace = "invalid"
      }
    } else if (doc?.version === 2) {
      workspace = "v2"
      const seenHosts = new Set<string>()
      for (const row of listOf(doc.hosts)) {
        const id = text(row.id, 48) || "?"
        const name = text(row.name, 120) || id
        if (seenHosts.has(id)) continue
        seenHosts.add(id)
        retiredHosts.push({ id, name, reason: "SSH 远程主机已下线，请用 Daemon 重新添加这台电脑" })
      }
      const seenProfiles = new Set<string>()
      for (const row of listOf(doc.profiles)) {
        const id = text(row.id, 48) || "?"
        if (seenProfiles.has(id)) continue
        seenProfiles.add(id)
        retiredProfiles.push({ id, name: text(row.name, 120) || id, reason: "运行主机已下线，请在新添加的电脑上重建助手" })
      }
      retiredOfflineAgentIds.push(...(Array.isArray(doc.offlineAgentIds) ? doc.offlineAgentIds.filter((id): id is string => typeof id === "string") : []))
    } else {
      workspace = "invalid"
    }
  }

  const keptIds = new Set(profiles.map((profile) => profile.id))
  const secrets = loadSecrets(configDir)
  const secretsState: AcpMigrationPlan["secrets"] = secrets === null ? "unavailable" : secrets.state
  // 从 v2 迁移时全部助手淘汰：密文里有记录的都要清除；已是 v3 时只清已不存在的助手（如有）。
  const retiredIds = workspace === "v2" ? retiredProfiles.map((item) => item.id) : Object.keys(secrets?.doc.records ?? {}).filter((id) => !keptIds.has(id))
  const welinkIdentities = secrets === null ? 0 : retiredIds.filter((id) => Object.hasOwn(secrets.doc.records, id)).length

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
  const warnings: string[] = []
  const configFile = path.join(configDir, "config.json")
  if (existsSync(configFile)) {
    try {
      const policy = readAccessPolicy(readJson(configFile) as Record<string, unknown>)
      for (const [role, binding] of Object.entries(policy?.roles ?? {})) {
        if (binding.agentId && !keptIds.has(binding.agentId)) unbindRoles.push({ role, agentId: binding.agentId })
      }
    } catch {
      // config.json 无法解析时不改动策略（fail-closed）：如实给出提示，由操作者修复后重跑。
      warnings.push("config.json 无法解析，未处理权限策略里的角色绑定。请修复该文件后重跑迁移")
    }
  }

  const sshDir = path.join(configDir, ACP_SSH_MATERIAL_DIR)
  const staleSessions = staleSessionCount(input.sessionsDb, keptIds)
  const changes = workspace === "v2" || registry !== "absent" || unbindRoles.length > 0 || staleSessions > 0
    || welinkIdentities > 0 || existsSync(sshDir)
  return {
    workspace, registry, hosts, profiles, offlineAgentIds, retiredHosts, retiredProfiles, retiredOfflineAgentIds,
    retiredRegistryAgents, welinkIdentities, secrets: secretsState, sshMaterialDir: existsSync(sshDir) ? sshDir : null,
    unbindRoles, staleSessions, warnings, changes,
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

/** 执行计划。先备份，再按“会话库 → 工作区、机主登记与凭据密文 → 角色绑定 → SSH 材料”的顺序落地；每一步都可重入。 */
export function applyAcpMigration(input: MigrationInput, plan: AcpMigrationPlan = planAcpMigration(input)): MigrationApplyResult {
  const configDir = input.configDir
  const none = { changed: false, backupDir: null, removedSessions: 0, unboundRoles: 0, plan }
  // 工作区既不是现行版本、也不是可迁移的 v2 时必须明确拒绝：此时即使没有别的步骤可做，
  // 也不能返回 ok——那会让操作者以为升级已经完成，而服务照旧把这个文件判为无效。
  if (plan.workspace === "invalid") {
    return { ok: false, ...none, error: "acp-workspace.json 不是有效的现行版本，也不是可迁移的 v2 版本，未做任何改动。请先修复该文件" }
  }
  if (!plan.changes) return { ok: true, ...none }
  if (plan.secrets === "unavailable") {
    return { ok: false, ...none, error: "WeLink 凭据密文文件无法读取，未做任何改动。请检查服务账号对配置目录的读取权限，或从备份恢复该文件；不要删除或移走它，否则已保存的凭据会丢失" }
  }
  // 迁移后的内容先在内存里定稿：超过读取上限的文件一写下去整个工作区都会判为无效。
  const workspaceNext = plan.workspace === "missing" ? null : Buffer.from(serializeWorkspace({
    version: WORKSPACE_VERSION, hosts: plan.hosts, profiles: plan.profiles,
    ...(plan.offlineAgentIds.length ? { offlineAgentIds: plan.offlineAgentIds } : {}),
  }), "utf8")
  if (workspaceNext !== null && workspaceNext.length > WORKSPACE_MAX_BYTES) {
    return { ok: false, ...none, error: `迁移后的助手配置超过大小上限（${WORKSPACE_MAX_BYTES / 1024} KB），未做任何改动。请先精简主机与助手` }
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-")
  const backupDir = path.join(configDir, ACP_MIGRATION_BACKUPS, `acp-workspace-migration-${stamp}`)
  mkdirSync(backupDir, { recursive: true })
  for (const name of [ACP_WORKSPACE_FILE, ACP_REGISTRY_FILE, ACP_SECRETS_FILE, "config.json"]) {
    const source = path.join(configDir, name)
    if (existsSync(source)) copyFileSync(source, path.join(backupDir, name))
  }
  const keep = new Set(plan.profiles.map((profile) => profile.id))
  let removedSessions = 0
  try {
    // 会话库在最前面：库被占用等情况在这里就失败，配置文件尚未改动。
    removedSessions = input.sessionsDb ? purgeRetiredAcpSessions(input.sessionsDb, keep, path.join(backupDir, `acp-sessions-removed-${stamp}.json`)) : 0
  } catch (error) {
    return { ok: false, ...none, backupDir, error: `会话库未能清理，配置文件未改动。请停止服务后重试（${(error as Error).message}）` }
  }
  // 淘汰助手的 WeLink 凭据：整条密文记录移除，不需要解密；记录全部移除时密文文件一并删除。
  let secretsNext: Buffer | null | undefined
  try {
    if (plan.welinkIdentities > 0) {
      const store = new AcpSecretStore(configDir)
      const records = store.load().records
      secretsNext = store.bytes(withoutWelinkIdentities({ version: 1, records }, Object.keys(records).filter((id) => !keep.has(id))))
    }
  } catch {
    return { ok: false, ...none, backupDir, removedSessions, partial: removedSessions > 0, error: "WeLink 凭据密文文件无法读取，助手配置未改动。请检查配置目录的读取权限后重试；不要删除或移走密文文件" }
  }
  // 从未有过工作区时不凭空创建空文件，只清理机主登记与 SSH 材料。
  const commit = commitWorkspaceFiles(configDir, [
    ...(workspaceNext === null ? [] : [{ path: path.join(configDir, ACP_WORKSPACE_FILE), next: workspaceNext }]),
    { path: path.join(configDir, ACP_REGISTRY_FILE), next: null },
    ...(secretsNext === undefined ? [] : [{ path: path.join(configDir, ACP_SECRETS_FILE), next: secretsNext }]),
  ])
  if (!commit.ok) {
    return { ok: false, ...none, backupDir, removedSessions, partial: removedSessions > 0, error: `工作区写入失败（${commit.error}），助手配置与机主登记保持原样。请检查配置目录权限后重试` }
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
  // SSH 材料新版不再使用：整体移入本次备份目录（回滚到旧版时还能用），不留在配置目录里。
  if (plan.sshMaterialDir !== null && existsSync(plan.sshMaterialDir)) {
    try {
      renameSync(plan.sshMaterialDir, path.join(backupDir, ACP_SSH_MATERIAL_DIR))
    } catch (error) {
      return { ok: false, changed: true, backupDir, removedSessions, unboundRoles: unbound, plan, partial: true, error: `其余迁移已完成，但 SSH 材料目录未能移入备份（${(error as Error).message}）。请停止服务后删除配置目录下的 ${ACP_SSH_MATERIAL_DIR} 文件夹` }
    }
  }
  writeFileSync(path.join(backupDir, "report.json"), JSON.stringify(plan, null, 2))
  return { ok: true, changed: true, backupDir, removedSessions, unboundRoles: unbound, plan }
}
