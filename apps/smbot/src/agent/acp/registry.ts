/**
 * ACP 助手登记表：唯一来源是管理工作区（acp-workspace.json）里的托管助手。
 * 旧机主登记文件（acp-agents.json，任意本机命令）已淘汰：运行时不再读取，也不会再有本机启动入口；
 * 该文件只保留文件名常量供迁移工具备份后删除。
 */
import { createHash } from "node:crypto"
import path from "node:path"
import { planLaunch } from "./launch.js"
import { sshIdentityPaths } from "./ssh-identity.js"
import type { AcpConnectionOptions } from "./stdio.js"
import { ACP_AGENT_ID, AcpWorkspace, type WorkspaceSnapshot } from "./workspace.js"
import type { AcpHost, AcpProfile } from "./launch.js"

export { ACP_AGENT_ID }
export const ACP_REGISTRY_FILE = "acp-agents.json"

export interface PublicAcpAgent { id: string; name: string }
/** 工作区里的托管助手：固定预设 + 已登记的 SSH 主机。 */
export interface ManagedAgent extends PublicAcpAgent {
  profile: AcpProfile
  host: AcpHost
  ownerId: number
  offline: boolean
  fingerprint: string
}
export type RegisteredAgent = ManagedAgent

export interface AcpRegistrySnapshot<T extends PublicAcpAgent = PublicAcpAgent> {
  status: "ready" | "missing" | "invalid"
  agents: ReadonlyMap<string, T>
}

/** 归属账号是否为平台管理员；未接线时恒为 false（fail-closed）。 */
export type AdminOwnerPredicate = (ownerId: number) => boolean

export class AcpRegistry {
  readonly configDir: string
  readonly workspace: AcpWorkspace
  /**
   * 管理员归属判定，由装配处接到真实账号角色（http/server.ts）。
   * 没有接线、账号存储不可读或抛错都按“不是管理员”处理：此时没有任何助手能进共享角色。
   */
  isAdminOwner: AdminOwnerPredicate = () => false

  private merged?: { workspace: WorkspaceSnapshot; result: AcpRegistrySnapshot<ManagedAgent> }
  private epoch = 0

  /** 兼容旧接线的文件路径：只取其所在目录作为配置目录，不再读取该文件本身。 */
  constructor(fileOrDir: string, private readonly plan: typeof planLaunch = planLaunch) {
    this.configDir = path.basename(fileOrDir) === ACP_REGISTRY_FILE ? path.dirname(fileOrDir) : fileOrDir
    this.workspace = new AcpWorkspace(this.configDir)
  }

  /** 连接测试和真实会话使用同一启动计划；SSH 身份材料按主机归属与地址解析，缺归属即无法启动。 */
  launchOptions(agent: ManagedAgent): AcpConnectionOptions | null {
    let identity
    try {
      identity = sshIdentityPaths(this.configDir, agent.host)
    } catch {
      return null
    }
    return this.plan(agent.profile, agent.host, identity)
  }

  catalog(): AcpRegistrySnapshot<ManagedAgent> {
    const workspace = this.workspace.read()
    if (this.merged?.workspace === workspace) return this.merged.result
    const agents = new Map<string, ManagedAgent>()
    if (workspace.status === "ready") {
      const hosts = new Map(workspace.hosts.map((host) => [host.id, host] as const))
      const offline = new Set(workspace.offlineAgentIds)
      const previous = this.merged?.result.agents
      for (const profile of workspace.profiles) {
        const host = hosts.get(profile.hostId)
        if (host === undefined) continue
        const isOffline = offline.has(profile.id)
        const before = previous?.get(profile.id)
        // 只换代发生变化的助手（含上下线翻转）；改回原配置也不能复用更早一代的会话。
        const unchanged = before !== undefined && before.offline === isOffline
          && JSON.stringify([before.profile, before.host]) === JSON.stringify([profile, host])
        const fingerprint = unchanged ? before.fingerprint
          : createHash("sha256").update(JSON.stringify(["managed", ++this.epoch, profile, host, isOffline])).digest("hex")
        agents.set(profile.id, { id: profile.id, name: profile.name, profile, host, ownerId: profile.ownerId, offline: isOffline, fingerprint })
      }
    }
    const result: AcpRegistrySnapshot<ManagedAgent> = { status: workspace.status, agents }
    this.merged = { workspace, result }
    return result
  }

  /** 能否用于共享的 WeLink 角色：只有管理员名下的助手；登记表无效或角色不可判定一律为否。 */
  shareable(agentId: string): boolean {
    const agent = this.catalog().agents.get(agentId)
    if (agent === undefined) return false
    try {
      return this.isAdminOwner(agent.profile.ownerId) === true
    } catch {
      return false
    }
  }

  /** 可绑定到共享角色的助手清单（管理员名下）；供权限策略页等只关心共享能力的页面使用。 */
  publicSnapshot(): { agents: PublicAcpAgent[]; agentRegistryStatus: AcpRegistrySnapshot["status"] } {
    const { status, agents } = this.catalog()
    const shareable = [...agents.values()].filter((agent) => this.shareable(agent.id))
    return {
      agents: shareable.map(({ id, name }) => ({ id, name })).sort((a, b) => a.id.localeCompare(b.id)),
      agentRegistryStatus: status,
    }
  }
}
