/**
 * 助手工作区管理接口。
 * 成员只能看到和改写自己名下的分区（他人的主机、助手、下线状态原样保留）；管理员与全局 Bearer 可改全量，
 * 但既有的归属账号不会被静默改写。
 * 保存顺序：完整校验 → 一次性提交（助手配置与凭据密文同成同败）。校验不通过时磁盘上什么都不变。
 * 电脑只能经 Daemon 配对添加（见 acp-daemon.ts）；这里保存的是电脑之上的助手配置。
 */
import { sessionPolicy } from "../agent/acp/presets.js"
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify"
import { ACCESS_POLICY_KEY, readAccessPolicy } from "../acl/access-policy.js"
import { acpPresets } from "../agent/acp/launch.js"
import type { AcpRegistry } from "../agent/acp/registry.js"
import { AcpSecretStore, hasWelinkIdentity, validateWelinkIdentity, withoutWelinkIdentities, type SecretDocument, type WelinkIdentity } from "../agent/acp/secrets.js"
import { AcpError, ACP_ERROR, type AcpConnection } from "../agent/acp/stdio.js"
import { ACP_AGENT_ID, parseWorkspace, WORKSPACE_MAX_BYTES, WORKSPACE_VERSION, type AcpHost, type AcpProfile, type WorkspaceData, type WorkspaceSnapshot } from "../agent/acp/workspace.js"
import { commitWorkspace } from "../agent/acp/workspace-commit.js"
import { ACP_HOST_BUSY, ACP_HOST_BUSY_MESSAGE, DAEMON_UNAVAILABLE_INFO, type AcpDaemonInfo, type AcpDaemonService, type AcpNodeView } from "../agent/acp/daemon-service.js"
import { recordAdminAudit } from "./audit.js"
import { ACP_LOGIN_REQUIRED, ACP_PASSWORD_CHANGE_REQUIRED, AcpScopeError, acpAccess, canAccess, creationOwner, type AcpOperator } from "./acp-access.js"
import type { AdminDeps } from "./routes.js"

const CHANGED = "助手或主机配置已更新，请核对最新配置后重试"
const STALE = "助手配置无效或仍是旧版本，请先运行助手工作区迁移"
const OWNER_UNRESOLVED = "无法确定新资源的归属账号，请用管理员账号登录后再试"
/** 按 ID 访问助手时，他人名下与不存在回同一句话。 */
const NO_AGENT = "助手不存在或无权访问"
/** 整份保存里出现未登记的电脑：电脑只能经配对添加。 */
const NEW_HOST = "清单里有尚未配对的电脑。请先在「添加电脑」里生成安装命令完成配对，再刷新页面"
export const ACP_IDENTITY_BODY_MAX = 16 * 1024

// 提交失败的提示。涉及密文与主密钥时只引导检查服务运行账号、权限与备份恢复，
// 绝不建议删除或移走密文文件、重新生成密钥：那会让已保存的 WeLink 凭据永久丢失。
const COMMIT_ERRORS: Record<string, string> = {
  acp_workspace_write_failed: "保存失败，已恢复原配置。请检查配置目录的写入权限后重试",
  acp_workspace_commit_pending: "保存未完成且自动恢复失败，配置目录留有事务日志，服务会在下次读写时自动收尾。请联系管理员检查",
  acp_journal_recovery_failed: "上一次保存尚未收尾且无法自动恢复。请联系管理员检查配置目录中的事务日志",
  acp_workspace_too_large: "助手配置保存后超过大小上限（256 KB），未保存任何改动。请精简主机、助手或工作目录等内容后重试",
  acp_secrets_invalid: "WeLink 凭据密文文件已损坏，未保存任何改动。请保留该文件并联系管理员从备份恢复，不要删除或移走它，否则已保存的凭据会丢失",
  acp_secrets_unreadable: "WeLink 凭据密文文件无法读取，未保存任何改动。请检查服务账号对配置目录的读取权限，或文件是否被占用；不要删除或移走它，否则已保存的凭据会丢失",
  acp_welink_identity_invalid: "WeLink AK 和 SK 必须同时填写，且只能包含可打印 ASCII 字符（各不超过 256 位）",
  acp_master_key_unavailable: "凭据主密钥无法解开，未保存任何改动。请确认服务仍以保存凭据时的同一系统账号运行（主密钥由该账号保护），或联系管理员检查 SMBOT_ACP_MASTER_KEY 与密钥文件；不要删除密钥文件或凭据密文文件",
  acp_master_key_unreadable: "凭据主密钥文件无法读取，未保存任何改动。请检查服务账号对配置目录里密钥文件的读取权限；不要删除密钥文件或凭据密文文件，否则已保存的凭据会丢失",
  acp_master_key_invalid: "凭据主密钥不可用，未保存任何改动。请检查 SMBOT_ACP_MASTER_KEY（32 字节密钥的十六进制或 Base64）与密钥文件；不要重新生成密钥，也不要删除凭据密文文件",
}

function testError(error: unknown): string {
  if (error instanceof AcpError) {
    switch (error.code) {
      case ACP_ERROR.SELECTION_MISMATCH: return "无法确认助手的模型和思考深度，请检查目标电脑上的模型和登录状态"
      case ACP_ERROR.SELECTION_UNSUPPORTED: return "请将目标电脑上的 Daemon 升级到 0.18.0 或更高版本后再测试"
      case ACP_ERROR.PROBE_UNSUPPORTED: return "请将目标电脑上的 Daemon 升级到 0.9.0 或更高版本后再测试"
      case ACP_ERROR.MODEL_UNAVAILABLE: return "助手未提供指定模型，请清空模型 ID 后测试可选模型"
      case ACP_ERROR.AUTH_REQUIRED: return "助手认证失败，请在目标电脑检查当前模型的登录状态或 API 配置后重试"
      case ACP_ERROR.TIMEOUT: return "等待 ACP 应答超时，请检查连接和适配器状态"
      case ACP_ERROR.PROTOCOL_ERROR: return "收到无效的 ACP 应答，请检查适配器版本和启动输出"
      case ACP_ERROR.AGENT_ERROR: return "Agent 拒绝了请求，请检查工作目录、模型与登录状态"
      case ACP_ERROR.HOST_OFFLINE: return "这台电脑未连接，请确认 Daemon 正在运行后重试"
      case ACP_ERROR.HOST_REVOKED: return "这台电脑的连接已撤销，请重新配对后再试"
    }
  }
  return "Agent 启动失败，请确认这台电脑上已安装对应 Agent（可在电脑管理里重新检测环境）"
}

/** 凭据密文是否可用：文件缺失算可用（尚未配置任何凭据）；损坏或读不了时为 unavailable，此时不判断任何助手是否已配置。 */
export type SecretsStatus = "ready" | "unavailable"

/** welinkConfigured 为 null 表示凭据密文不可用、无法判断是否已配置，不能当成“未配置”。 */
type ProfileView = AcpProfile & { welinkConfigured: boolean | null; canShare: boolean }
type SharedProfileView = { id: string; name: string; preset: string; hostName: string; model?: string; offline: boolean }
interface View {
  status: string
  revision: string
  hosts: AcpHost[]
  profiles: ProfileView[]
  sharedProfiles: SharedProfileView[]
  offlineAgentIds: string[]
  secretsStatus: SecretsStatus
  /** Daemon 接入是否可用、安装命令所需的信息；未接线时为固定的「未启用」。 */
  daemon: AcpDaemonInfo
  /** 每台可见电脑的连接状态，按主机 ID 索引。 */
  nodes: Record<string, AcpNodeView>
}

/** 读取密文文档；读不了时按不可用处理（由视图如实标出，保存时 fail-closed）。只判断“是否已配置”，不解密。 */
function loadSecrets(store: AcpSecretStore): SecretDocument | null {
  try {
    return store.load()
  } catch {
    return null
  }
}

/**
 * 共享开关只认助手所有者本人的登录账号，而且管理员不参与助手共享：管理员既不能开关自己名下的，
 * 也不能代管他人名下的；纯 Bearer 没有账号身份，同样不能开关。
 */
function canShareProfile(operator: AcpOperator, profile: { ownerId: number }): boolean {
  return operator.userId !== null && !operator.isAdmin && profile.ownerId === operator.userId
}

/** 按操作人裁剪可见分区，并标出已配置 WeLink 凭据的助手（只给布尔值或 null，不返回任何凭据）。 */
function view(registry: AcpRegistry, operator: AcpOperator, store: AcpSecretStore, daemon: AcpDaemonService | undefined): View {
  const current = registry.workspace.read()
  const secrets = loadSecrets(store)
  const visible = <T extends { ownerId: number }>(items: readonly T[]): T[] => operator.isAdmin ? [...items] : items.filter((item) => item.ownerId === operator.userId)
  const profiles = visible(current.profiles)
  const hosts = visible(current.hosts)
  const hostById = new Map(current.hosts.map((host) => [host.id, host] as const))
  const ids = new Set(profiles.map((profile) => profile.id))
  const sharedProfiles = operator.isAdmin ? [] : current.profiles
    .filter((profile) => profile.shared === true && profile.ownerId !== operator.userId)
    .flatMap((profile): SharedProfileView[] => {
      const host = hostById.get(profile.hostId)
      if (!host) return []
      return [{
        id: profile.id, name: profile.name, preset: profile.preset, hostName: host.name,
        ...(profile.model === undefined ? {} : { model: profile.model }), offline: current.offlineAgentIds.includes(profile.id),
      }]
    })
  return {
    status: registry.catalog().status,
    revision: current.revision,
    hosts,
    sharedProfiles,
    secretsStatus: secrets === null ? "unavailable" : "ready",
    profiles: profiles.map((profile) => ({
      ...profile,
      welinkConfigured: secrets === null ? null : hasWelinkIdentity(secrets, profile.ownerId, profile.id),
      canShare: canShareProfile(operator, profile),
    })),
    offlineAgentIds: current.offlineAgentIds.filter((id) => ids.has(id)),
    daemon: daemon?.info() ?? DAEMON_UNAVAILABLE_INFO,
    nodes: daemon?.nodeViews(hosts) ?? {},
  }
}

function row(value: unknown, kind: "主机" | "助手"): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || typeof (value as Record<string, unknown>).id !== "string") {
    throw new AcpScopeError(400, `${kind}清单格式错误`)
  }
  return value as Record<string, unknown>
}

function ownerFor(row: Record<string, unknown>, existing: { ownerId: number } | undefined, kind: string, operator: AcpOperator, deps: AdminDeps): number {
  if (existing !== undefined) {
    if (row.ownerId !== undefined && row.ownerId !== existing.ownerId) throw new AcpScopeError(400, `${kind} ${String(row.id)} 的归属账号不可变更`)
    return existing.ownerId
  }
  if (row.ownerId !== undefined && operator.userId !== null && row.ownerId !== operator.userId) throw new AcpScopeError(400, "新资源只能登记在创建者自己名下")
  const owner = creationOwner(operator, deps)
  if (owner === null) throw new AcpScopeError(403, OWNER_UNRESOLVED)
  if (row.ownerId !== undefined && row.ownerId !== owner) throw new AcpScopeError(400, "新资源只能登记在创建者自己名下")
  return owner
}

/**
 * 把请求体合并进操作人可写的范围：
 * - 成员：他人的条目原样保留；请求里出现他人的 ID 一律拒绝，新条目的归属只能是自己。
 * - 管理员 / Bearer：全量覆盖；既有条目的归属不变，新条目只能落在创建者自己名下。
 * - 电脑只能经配对添加，未登记的电脑 ID 一律拒绝；默认电脑标记由服务端保留，不随整份保存改写
 *   （它只由「设为默认电脑」接口修改，且不改助手指纹）。
 */
function mergeWorkspace(current: WorkspaceSnapshot, operator: AcpOperator, deps: AdminDeps, body: Record<string, unknown>): { hosts: unknown[]; profiles: unknown[]; offlineAgentIds: string[] } {
  if (!Array.isArray(body.hosts) || !Array.isArray(body.profiles)) throw new AcpScopeError(400, "请提交完整的助手和主机配置及版本号")
  const foreignHosts = new Set(operator.isAdmin ? [] : current.hosts.filter((host) => host.ownerId !== operator.userId).map((host) => host.id))
  const foreignProfiles = new Set(operator.isAdmin ? [] : current.profiles.filter((profile) => profile.ownerId !== operator.userId).map((profile) => profile.id))
  const hostsBefore = new Map(current.hosts.map((host) => [host.id, host] as const))
  const profilesBefore = new Map(current.profiles.map((profile) => [profile.id, profile] as const))
  const rows = (list: unknown[], kind: "主机" | "助手", foreign: Set<string>, existing: Map<string, { ownerId: number }>): Record<string, unknown>[] =>
    list.map((raw) => {
      const entry = row(raw, kind)
      if (foreign.has(entry.id as string)) throw new AcpScopeError(403, `不能修改他人名下的${kind} ${String(entry.id)}`)
      return { ...entry, ownerId: ownerFor(entry, existing.get(entry.id as string), kind, operator, deps) }
    })
  const hosts = rows(body.hosts, "主机", foreignHosts, hostsBefore).map((entry) => {
    const before = hostsBefore.get(entry.id as string)
    if (before === undefined) throw new AcpScopeError(400, NEW_HOST)
    if (entry.os !== before.os) throw new AcpScopeError(400, "电脑系统只能在配对时登记")
    const kept: Record<string, unknown> = { ...entry }
    delete kept.default
    return before.default === true ? { ...kept, default: true } : kept
  })
  const profiles = rows(body.profiles, "助手", foreignProfiles, profilesBefore).map((profile) => {
    const existing = profilesBefore.get(profile.id as string)
    if (!existing) {
      const created = { ...profile }
      delete created.shared
      delete created.canShare
      return created
    }
    // 共享只能通过所有者专用开关修改；canShare 是视图派生字段；整份保存不接受请求中的共享状态。
    const kept = { ...profile }
    delete kept.shared
    delete kept.canShare
    if (kept.description === undefined && existing.description !== undefined) kept.description = existing.description
    return existing.shared === true ? { ...kept, shared: true } : kept
  })
  const mine = new Set(profiles.map((profile) => profile.id as string))
  let submitted: string[]
  if (body.offlineAgentIds === undefined) {
    // 旧请求不携带下线清单：沿用已保存的下线状态，且只保留仍然存在的助手。
    submitted = current.offlineAgentIds.filter((id) => mine.has(id))
  } else {
    if (!Array.isArray(body.offlineAgentIds) || body.offlineAgentIds.some((id) => typeof id !== "string")) throw new AcpScopeError(400, "下线助手清单格式错误，应为一组助手 ID")
    submitted = body.offlineAgentIds as string[]
  }
  const foreignOffline = current.offlineAgentIds.filter((id) => foreignProfiles.has(id))
  if (submitted.some((id) => !mine.has(id) && !foreignOffline.includes(id))) throw new AcpScopeError(400, "下线助手尚未登记或不在你的工作区内，请刷新助手清单后重试")
  // 成员分区合并：他人名下的主机与助手从磁盘现状原样带回，只替换操作人自己的那一份。
  const foreignHostItems = operator.isAdmin ? [] : current.hosts.filter((host) => host.ownerId !== operator.userId)
  const foreignProfileItems = operator.isAdmin ? [] : current.profiles.filter((profile) => profile.ownerId !== operator.userId)
  return {
    hosts: [...foreignHostItems, ...hosts],
    profiles: [...foreignProfileItems, ...profiles],
    offlineAgentIds: [...new Set([...foreignOffline, ...submitted.filter((id) => mine.has(id))])],
  }
}

/** 把单个助手写进当前配置（同 ID 整条替换，否则追加），其余条目与顺序不动；字段由 parseWorkspace 校验。 */
function mergeOneProfile(current: WorkspaceSnapshot, profile: Record<string, unknown>): Record<string, unknown> {
  const existing = current.profiles.find((item) => item.id === profile.id)
  const kept = { ...profile }
  delete kept.shared
  if (kept.description === undefined && existing?.description !== undefined) kept.description = existing.description
  if (existing?.shared === true) kept.shared = true
  return {
    version: WORKSPACE_VERSION,
    hosts: current.hosts,
    profiles: existing ? current.profiles.map((item) => (item.id === profile.id ? kept as unknown as AcpProfile : item)) : [...current.profiles, kept as unknown as AcpProfile],
    ...(current.offlineAgentIds.length ? { offlineAgentIds: current.offlineAgentIds } : {}),
  }
}

/** 助手工作区只管理固定预设与已配对的电脑，不提供读取或改写启动参数的途径。 */
export function registerAcpRoutes(app: FastifyInstance, deps: AdminDeps): void {
  const registry = deps.loader.acpRegistry
  const secrets = new AcpSecretStore(registry.configDir)
  const daemon = deps.acpDaemon
  const tests = new Set<string>()
  const audit = (req: FastifyRequest, operator: string, action: string, allowed: boolean, scope: string) => recordAdminAudit({
    baseDir: deps.baseDir, operator, category: "名单与策略", action, target: "ACP", scope, allowed,
  })

  app.get("/api/admin/acp/host-history", async (req, reply) => {
    const access = acpAccess(req)
    if (!access.ok) return reply.code(access.status).send({ error: access.error })
    const current = registry.workspace.read()
    if (current.status !== "ready") return reply.code(409).send({ error: STALE })
    const visible = current.hosts.filter(host => canAccess(access.operator, host.ownerId))
    try {
      if (deps.history) return deps.history.read("hosts", visible)
    } catch { /* never expose storage paths */ }
    return reply.code(503).send({ error: "电脑历史暂不可用" })
  })

  app.get("/api/admin/acp/workspace", async (req) => {
    const access = acpAccess(req)
    if (!access.ok) return { ok: false, error: access.error }
    const visible = view(registry, access.operator, secrets, daemon)
    const { agents: ownAgents, agentRegistryStatus } = publicAgents(registry, access.operator)
    const sharedAgents = visible.sharedProfiles.map(({ id, name }) => ({ id, name }))
    const agents = [...ownAgents, ...sharedAgents].sort((a, b) => a.id.localeCompare(b.id))
    return { ok: true, ...visible, sharingEnabled: !access.operator.isAdmin, status: agentRegistryStatus, presets: acpPresets(), agents, agentRegistryStatus }
  })

  app.put("/api/admin/acp/assistants/:id/share", async (req, reply) => {
    const access = acpAccess(req)
    const reject = (status: number, error: string) => {
      if (access.ok) audit(req, access.operator.label, "acp-assistant-share", false, `共享状态更新失败 ${status}`)
      return reply.code(status).send({ ok: false, error })
    }
    if (!access.ok) return reject(access.status, access.error)
    const id = (req.params as { id?: unknown }).id
    const body = req.body as Record<string, unknown> | null
    if (typeof id !== "string" || !ACP_AGENT_ID.test(id) || !body || Object.keys(body).some(k => !["revision", "shared"].includes(k))
      || typeof body.revision !== "string" || typeof body.shared !== "boolean") return reject(400, "请提交有效的共享状态和助手版本")
    const current = registry.workspace.read()
    if (current.status !== "ready") return reject(409, STALE)
    if (current.revision !== body.revision) return reject(409, CHANGED)
    const profile = current.profiles.find((item) => item.id === id)
    if (!profile || !canShareProfile(access.operator, profile)) return reject(404, NO_AGENT)
    const next = parseWorkspace({
      version: WORKSPACE_VERSION, hosts: current.hosts,
      profiles: current.profiles.map((item) => item.id === id ? { ...item, ...(body.shared ? { shared: true } : { shared: undefined }) } : item),
      offlineAgentIds: current.offlineAgentIds,
    })
    const result = commitWorkspace(registry.configDir, next, undefined, secrets)
    if (!result.ok) return reject(result.status, COMMIT_ERRORS[result.error] ?? "保存失败，未保存任何改动")
    registry.catalog()
    audit(req, access.operator.label, "acp-assistant-share", true, `助手 ${id} ${body.shared ? "开启共享" : "关闭共享"}`)
    return { ok: true, revision: registry.workspace.read().revision }
  })

  app.put("/api/admin/acp/workspace", { bodyLimit: WORKSPACE_MAX_BYTES }, async (req, reply) => {
    const access = acpAccess(req)
    const reject = (status: number, error: string, extra: Record<string, unknown> = {}) => {
      if (access.ok) audit(req, access.operator.label, "acp-workspace-update", false, `保存失败 ${status}`)
      return reply.code(status).send({ ok: false, error, ...extra })
    }
    if (!access.ok) return reject(access.status, access.error)
    const { operator } = access
    const body = req.body as Record<string, unknown> | null
    if (!body || typeof body.revision !== "string" || Object.keys(body).some(k => !["revision", "hosts", "profiles", "offlineAgentIds"].includes(k))) {
      return reject(400, "请提交完整的助手和主机配置及版本号")
    }
    const current = registry.workspace.read()
    if (current.status === "invalid") return reject(409, STALE)
    if (current.revision !== body.revision) return reject(409, CHANGED)
    let next: WorkspaceData
    try {
      next = parseWorkspace({ version: WORKSPACE_VERSION, ...mergeWorkspace(current, operator, deps, body) })
    } catch (error) {
      const scoped = error instanceof AcpScopeError
      return reject(scoped ? error.status : 400, error instanceof Error ? error.message : "助手配置无效")
    }
    const ids = new Set(next.profiles.map(p => p.id))
    const unknown = next.offlineAgentIds?.find(id => !ids.has(id))
    if (unknown) return reject(400, `下线助手 ${unknown} 尚未登记，请刷新助手清单后重试`)
    try {
      // 只认已落盘的角色绑定：被删除的助手若仍被角色引用，必须先解除绑定并保存权限策略。
      const config = deps.loader.readFileConfig(true)
      const policy = readAccessPolicy(config)
      if (!policy && Object.hasOwn(config, ACCESS_POLICY_KEY)) return reject(400, "请先修复无效的权限策略")
      for (const { agentId } of Object.values(policy?.roles ?? {})) {
        if (agentId && current.profiles.some(p => p.id === agentId) !== ids.has(agentId)) {
          return reject(400, "该助手仍被角色绑定，请先解除绑定并保存权限策略")
        }
      }
    } catch {
      return reject(500, "无法读取权限策略，未保存任何改动")
    }
    const removedProfiles = current.profiles.filter(p => !ids.has(p.id)).map(p => p.id)
    const result = commitWorkspace(registry.configDir, next,
      removedProfiles.length ? (doc) => withoutWelinkIdentities(doc, removedProfiles) : undefined, secrets)
    if (!result.ok) return reject(result.status, COMMIT_ERRORS[result.error] ?? "保存失败，未保存任何改动", { code: result.error, ...(result.partial ? { partial: true } : {}) })
    // 电脑被删除后，它的节点登记与在线连接一并清掉；助手配置已经落盘，这一步只动平台自己的登记文件。
    daemon?.pruneHosts(next.hosts.map((host) => host.id))
    registry.catalog()
    audit(req, operator.label, "acp-workspace-update", true, `助手 ${ids.size} 个，主机 ${next.hosts.length} 台，下线 ${next.offlineAgentIds?.length ?? 0} 个`)
    const saved = view(registry, operator, secrets, daemon)
    return { ok: true, revision: saved.revision, secretsStatus: saved.secretsStatus }
  })

  /** 助手配置与 WeLink 凭据一次提交：路径给出助手 ID，归属由服务端补齐（新建即操作人，已存在则沿用）。 */
  app.put("/api/admin/acp/assistants/:id/welink-identity", { bodyLimit: ACP_IDENTITY_BODY_MAX }, async (req, reply) => {
    const access = acpAccess(req)
    const reject = (status: number, error: string, extra: Record<string, unknown> = {}) => {
      if (access.ok) audit(req, access.operator.label, "acp-welink-identity", false, `保存失败 ${status}`)
      return reply.code(status).send({ ok: false, error, ...extra })
    }
    if (!access.ok) return reject(access.status, access.error)
    const { operator } = access
    const id = (req.params as { id?: unknown }).id
    const body = req.body as Record<string, unknown> | null
    const patch = body?.profile as Record<string, unknown> | undefined
    const hasOnly = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).every(k => keys.includes(k))
    if (typeof id !== "string" || !ACP_AGENT_ID.test(id) || !body || typeof body.revision !== "string"
      || !hasOnly(body, ["revision", "profile", "ak", "sk"])
      || !patch || typeof patch !== "object" || Array.isArray(patch) || !hasOnly(patch, ["name", "description", "preset", "hostId", "cwd", "model", "shared"])) {
      return reject(400, "请提交完整的助手配置及 WeLink AK 和 SK")
    }
    let identity: WelinkIdentity
    try {
      identity = validateWelinkIdentity({ ak: body.ak, sk: body.sk })
    } catch {
      return reject(400, COMMIT_ERRORS.acp_welink_identity_invalid!)
    }
    const current = registry.workspace.read()
    if (current.status === "invalid") return reject(409, STALE)
    if (current.revision !== body.revision) return reject(409, CHANGED)
    const existing = current.profiles.find(p => p.id === id)
    // 他人名下的助手与不存在的助手回同一个 404 和同一句话，不借接口探测别人有哪些助手。
    if (existing !== undefined && !canAccess(operator, existing.ownerId)) return reject(404, NO_AGENT)
    const ownerId = existing?.ownerId ?? creationOwner(operator, deps)
    if (ownerId === null || ownerId === undefined) return reject(403, OWNER_UNRESOLVED)
    const host = current.hosts.find(item => item.id === patch.hostId)
    if (!host || !canAccess(operator, host.ownerId)) return reject(400, "所选电脑不存在或无权访问")
    if (host.ownerId !== ownerId) return reject(403, "助手只能运行在归属账号自己的主机上")
    let next: WorkspaceData
    try {
      // 路径上的 ID 与服务端补齐的归属优先于请求体；其余字段交给同一份持久化校验。
      // WeLink 更新只改助手配置；共享状态由专用所有者接口管理，忽略该补丁里的 shared。
      const { shared: _ignoredShared, ...identityPatch } = patch
      next = parseWorkspace(mergeOneProfile(current, { ...identityPatch, id, ownerId }))
    } catch (error) {
      return reject(400, error instanceof Error ? error.message : "助手配置无效")
    }
    const savedProfile = next.profiles.find(item => item.id === id)!
    const result = commitWorkspace(registry.configDir, next, (doc) => secrets.put(doc, savedProfile.ownerId, savedProfile.id, identity), secrets)
    if (!result.ok) return reject(result.status, COMMIT_ERRORS[result.error] ?? "保存失败，未保存任何改动", { code: result.error, ...(result.partial ? { partial: true } : {}) })
    registry.catalog()
    audit(req, operator.label, "acp-welink-identity", true, `助手 ${id}`)
    return { ok: true, revision: registry.workspace.read().revision, secretsStatus: "ready", profile: { ...savedProfile, welinkConfigured: true } }
  })

  app.post("/api/admin/acp/test", async (req, reply) => {
    const access = acpAccess(req)
    const reject = (status: number, error: string) => {
      if (access.ok) audit(req, access.operator.label, "acp-test", false, `连接测试失败 ${status}`)
      return reply.code(status).send({ ok: false, error })
    }
    if (!access.ok) return reject(access.status, access.error)
    const { operator } = access
    const body = req.body as Record<string, unknown> | null
    const id = body?.agentId
    if (!body || typeof id !== "string" || !ACP_AGENT_ID.test(id) || Object.keys(body).some(k => !["agentId", "revision"].includes(k))) {
      return reject(400, "请选择已登记的助手")
    }
    const current = registry.workspace.read()
    if (current.revision !== body.revision) return reject(409, CHANGED)
    if (!current.profiles.some(p => p.id === id && canAccess(operator, p.ownerId))) return reject(404, NO_AGENT)
    const agent = registry.catalog().agents.get(id)
    if (!agent) return reject(400, "助手尚未登记或登记已失效")
    if (tests.size >= 3 || tests.has(id)) return reject(429, "连接测试正在进行，请稍后重试")
    tests.add(id)
    let connection: AcpConnection | undefined
    try {
      // 与真实会话同一入口：经 Daemon 在电脑上启动 agent。电脑未连接或已撤销时抛出对应错误码。
      const opened = registry.open(agent, { probe: true })
      if (!opened) return reject(400, "无法启动 Agent：请确认这台电脑上已安装对应 Agent，且工作目录存在")
      connection = opened
      const signal = AbortSignal.timeout(30_000)
      await connection.initialize(signal)
      const sessionId = await connection.newSession(signal, sessionPolicy(agent.profile.preset)?.probe === "ephemeral")
      const verified = connection.thought && await connection.verifySelection(sessionId, signal)
      if (registry.catalog().agents.get(id)?.fingerprint !== agent.fingerprint) return reject(409, CHANGED)
      audit(req, operator.label, "acp-test", true, `助手 ${id} 连接成功`)
      return { ok: true, models: connection.models.slice(0, 100), ...(verified ? { verified: true } : {}) }
    } catch (error) {
      if (error instanceof AcpError && error.code === ACP_HOST_BUSY) return reject(429, ACP_HOST_BUSY_MESSAGE)
      return reject(502, testError(error))
    } finally {
      connection?.close()
      tests.delete(id)
    }
  })
}

/** 工作区页的助手清单按操作人裁剪：成员只看到自己的助手，管理员看到全部。 */
function publicAgents(registry: AcpRegistry, operator: AcpOperator): { agents: { id: string; name: string }[]; agentRegistryStatus: string } {
  const { status, agents } = registry.catalog()
  return {
    agents: [...agents.values()].filter((agent) => canAccess(operator, agent.ownerId)).map(({ id, name }) => ({ id, name })).sort((a, b) => a.id.localeCompare(b.id)),
    agentRegistryStatus: status,
  }
}
