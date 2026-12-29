/**
 * ACP 助手登记表：唯一来源是管理工作区（acp-workspace.json）里的托管助手。
 * 旧机主登记文件（acp-agents.json，任意本机命令）已淘汰：运行时不再读取，也不会再有本机启动入口；
 * 该文件只保留文件名常量供迁移工具备份后删除。
 */
import { createHash } from "node:crypto"
import path from "node:path"
import { planSession } from "./launch.js"
import { AcpConnection, type AcpSessionOptions } from "./stdio.js"
import { ACP_AGENT_ID, AcpWorkspace, type WorkspaceSnapshot } from "./workspace.js"
import type { AcpHost, AcpProfile } from "./launch.js"

export { ACP_AGENT_ID }
export const ACP_REGISTRY_FILE = "acp-agents.json"

export interface PublicAcpAgent { id: string; name: string }
/** 工作区里的托管助手：固定预设 + 已配对的主机。 */
export interface ManagedAgent extends PublicAcpAgent {
  profile: AcpProfile
  host: AcpHost
  ownerId: number
  offline: boolean
  /** 主机节点的配对代次：重新配对或撤销后变化，旧会话随之失效。没有节点登记时为 0。 */
  nodeGeneration: number
  fingerprint: string
}
export type RegisteredAgent = ManagedAgent

export interface AcpRegistrySnapshot<T extends PublicAcpAgent = PublicAcpAgent> {
  status: "ready" | "missing" | "invalid"
  agents: ReadonlyMap<string, T>
}

/** 归属账号是否为平台管理员；未接线时恒为 false（fail-closed）。 */
export type AdminOwnerPredicate = (ownerId: number) => boolean

/**
 * 打开一条 agent 连接。返回 null 表示无法启动（acp_spawn_failed）；
 * 主机不在线或已被撤销时抛 AcpError（acp_host_offline / acp_host_revoked）。
 */
export type AcpAgentOpener = (agent: ManagedAgent, purpose?: { probe: true }) => AcpConnection | null

/** Daemon 通道在注册表上的最小依赖：由 AcpDaemonService 提供，未接线（自测、迁移工具）时为 null。 */
export interface AcpDaemonChannel {
  open(agent: ManagedAgent, options: AcpSessionOptions): AcpConnection | null
  /** 主机节点的配对代次；没有节点登记返回 0。 */
  generation(hostId: string): number
  /**
   * 节点登记的版本号：每次变化递增，用于让登记表缓存失效。
   * 登记表只按「工作区引用 + 这个版本号」判断缓存是否仍有效，所以凡是会让 generation() 结果变化的操作
   * （配对、重新配对、撤销、清理孤儿节点）都必须同时让 version() 递增，否则助手的 nodeGeneration 会滞后。
   */
  version(): number
}

/** 显示名称、默认标记和升级偏好只影响管理界面，修改它们不应使助手会话失效。 */
function hostIdentity(host: AcpHost): Omit<AcpHost, "name" | "default" | "autoUpgrade"> {
  const { id, kind, os, ownerId } = host
  return { id, kind, os, ownerId }
}

export class AcpRegistry {
  readonly configDir: string
  readonly workspace: AcpWorkspace
  /**
   * 管理员归属判定，由装配处接到真实账号角色（http/server.ts）。
   * 没有接线、账号存储不可读或抛错都按“不是管理员”处理：此时没有任何助手能进共享角色。
   */
  isAdminOwner: AdminOwnerPredicate = () => false
  /** Daemon 通道：真实会话与连接测试的唯一启动途径。 */
  daemon: AcpDaemonChannel | null = null

  private merged?: { channel: AcpDaemonChannel | null; workspace: WorkspaceSnapshot; daemonVersion: number; result: AcpRegistrySnapshot<ManagedAgent> }
  private epoch = 0

  /** 兼容旧接线的文件路径：只取其所在目录作为配置目录，不再读取该文件本身。第二个参数仅供测试注入连接来源。 */
  constructor(fileOrDir: string, private readonly opener?: AcpAgentOpener) {
    this.configDir = path.basename(fileOrDir) === ACP_REGISTRY_FILE ? path.dirname(fileOrDir) : fileOrDir
    this.workspace = new AcpWorkspace(this.configDir)
  }

  /** 会话与连接测试共用同一入口：参数校验通过后经 Daemon 通道在主机上启动 agent。 */
  open(agent: ManagedAgent, purpose?: { probe: true }): AcpConnection | null {
    if (this.opener) return this.opener(agent, purpose)
    const options = planSession(agent.profile, agent.host)
    if (options === null || this.daemon === null) return null
    return this.daemon.open(agent, { ...options, ...purpose })
  }

  catalog(): AcpRegistrySnapshot<ManagedAgent> {
    const workspace = this.workspace.read()
    const daemonVersion = this.daemon?.version() ?? 0
    if (this.merged?.workspace === workspace && this.merged.channel === this.daemon && this.merged.daemonVersion === daemonVersion) return this.merged.result
    const agents = new Map<string, ManagedAgent>()
    if (workspace.status === "ready") {
      const hosts = new Map(workspace.hosts.map((host) => [host.id, host] as const))
      const offline = new Set(workspace.offlineAgentIds)
      const previous = this.merged?.result.agents
      for (const profile of workspace.profiles) {
        const host = hosts.get(profile.hostId)
        if (host === undefined) continue
        const isOffline = offline.has(profile.id)
        const generation = this.daemon?.generation(host.id) ?? 0
        const before = previous?.get(profile.id)
        const runtimeProfile = { ...profile, shared: undefined, description: undefined, thought: undefined }
        const beforeRuntimeProfile = before ? { ...before.profile, shared: undefined, description: undefined, thought: undefined } : undefined
        // 共享和描述只影响展示。默认思考深度只在新建会话时写入，不改变在途任务。
        const unchanged = before !== undefined && before.offline === isOffline && before.nodeGeneration === generation
          && JSON.stringify([beforeRuntimeProfile, hostIdentity(before.host)]) === JSON.stringify([runtimeProfile, hostIdentity(host)])
        const fingerprint = unchanged ? before.fingerprint
          : createHash("sha256").update(JSON.stringify(["managed", ++this.epoch, runtimeProfile, hostIdentity(host), isOffline, generation])).digest("hex")
        agents.set(profile.id, { id: profile.id, name: profile.name, profile, host, ownerId: profile.ownerId, offline: isOffline, nodeGeneration: generation, fingerprint })
      }
    }
    const result: AcpRegistrySnapshot<ManagedAgent> = { status: workspace.status, agents }
    this.merged = { channel: this.daemon, workspace, daemonVersion, result }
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
