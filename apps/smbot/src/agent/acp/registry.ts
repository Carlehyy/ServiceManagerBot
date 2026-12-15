import { createHash } from "node:crypto"
import { readFileSync, statSync, type Stats } from "node:fs"
import path from "node:path"
import { planLaunch, type AcpHost, type AcpProfile } from "./launch.js"
import type { AcpConnectionOptions } from "./stdio.js"
import { ACP_AGENT_ID, AcpWorkspace, type WorkspaceSnapshot } from "./workspace.js"

export { ACP_AGENT_ID }
export const ACP_REGISTRY_FILE = "acp-agents.json"
const MAX_BYTES = 256 * 1024

export interface PublicAcpAgent { id: string; name: string }
export interface LocalAcpAgent extends PublicAcpAgent {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  readonly fingerprint: string
}
/** 机主登记在 catalog 里的形态：叠加下线状态，指纹含下线代次（上下线即换代）。 */
export interface OfflineLocalAcpAgent extends LocalAcpAgent {
  readonly offline: boolean
}

interface ManagedAgent extends PublicAcpAgent {
  profile: AcpProfile
  host?: AcpHost
  offline: boolean
  fingerprint: string
}
export type RegisteredAgent = OfflineLocalAcpAgent | ManagedAgent

export interface AcpRegistrySnapshot<T extends PublicAcpAgent = LocalAcpAgent> {
  status: "ready" | "missing" | "invalid"
  agents: ReadonlyMap<string, T>
}

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function only(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key))
}

function text(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max && !value.includes("\0")
}

function absolute(value: unknown): value is string {
  if (!text(value, 4096) || !path.isAbsolute(value)) return false
  // On Windows, a path rooted on the caller's current drive is not a fixed launch path.
  return process.platform !== "win32" || /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(value)
}

function parse(value: unknown, epoch: number): AcpRegistrySnapshot {
  const raw = object(value)
  if (!raw || !only(raw, ["version", "agents"]) || raw.version !== 1 || !Array.isArray(raw.agents) || raw.agents.length > 100) {
    throw new Error("invalid ACP registry")
  }
  const agents = new Map<string, LocalAcpAgent>()
  for (const item of raw.agents) {
    const entry = object(item)
    if (!entry || !only(entry, ["id", "name", "command", "args", "cwd", "env"])) throw new Error("invalid ACP registration")
    const { id, name, command, cwd } = entry
    const args: unknown = Object.hasOwn(entry, "args") ? entry.args : []
    const suppliedEnv = Object.hasOwn(entry, "env") ? object(entry.env) : {}
    if (!text(id, 48) || !ACP_AGENT_ID.test(id) || agents.has(id) || !text(name, 80) || !name.trim()
      || !absolute(command) || !absolute(cwd) || !Array.isArray(args) || args.length > 64
      || !args.every((arg): arg is string => text(arg, 4096)) || !suppliedEnv || Object.keys(suppliedEnv).length > 64) {
      throw new Error("invalid ACP registration")
    }
    const env: Record<string, string> = Object.create(null)
    const envNames = new Set<string>()
    for (const key of Object.keys(suppliedEnv).sort()) {
      const value = suppliedEnv[key]
      const canonical = process.platform === "win32" ? key.toUpperCase() : key
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key) || envNames.has(canonical) || !text(value, 8192)) {
        throw new Error("invalid ACP environment")
      }
      envNames.add(canonical)
      env[key] = value
    }
    // 每次登记文件替换都开启新一代。即使恢复到相同内容，旧会话也不再有效。
    const fingerprint = createHash("sha256").update(JSON.stringify([epoch, id, command, args, cwd, env])).digest("hex")
    agents.set(id, Object.freeze({ id, name: name.trim(), command, args: Object.freeze(args), cwd, env: Object.freeze(env), fingerprint }))
  }
  return { status: "ready", agents }
}

function stamp(stats: Stats): string {
  return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`
}

/** 机主维护的独立文件。后台和通用配置只使用公开的 ID/名称，不参与进程启动参数。 */
export class AcpRegistry {
  private snapshot: AcpRegistrySnapshot = { status: "missing", agents: new Map() }
  private stamp = ""
  private epoch = 0

  readonly workspace: AcpWorkspace
  private merged?: { local: AcpRegistrySnapshot; workspace: WorkspaceSnapshot; result: AcpRegistrySnapshot<RegisteredAgent> }
  private managedEpoch = 0
  /** 机主登记条目的有效代次：登记文件没变时，只有上下线状态变化的条目换代。 */
  private localCatalog?: { local: AcpRegistrySnapshot; gens: Map<string, { offline: boolean; fingerprint: string }> }

  constructor(private readonly file: string, private readonly plan: typeof planLaunch = planLaunch) {
    this.workspace = new AcpWorkspace(path.dirname(file))
  }

  /** 连接测试和真实会话使用同一启动计划，隔离预览通过构造参数替换为离线适配器。下线状态不影响诊断用的启动计划。 */
  launchOptions(agent: RegisteredAgent): AcpConnectionOptions | null {
    return "profile" in agent ? this.plan(agent.profile, agent.host) : agent
  }

  /** 只读机主登记文件。两种来源在 catalog 中合并，不能让管理端覆盖私有 ID。 */
  read(): AcpRegistrySnapshot {
    try {
      const before = statSync(this.file)
      if (!before.isFile() || before.size > MAX_BYTES) return this.unavailable("invalid")
      const marker = stamp(before)
      if (marker === this.stamp) return this.snapshot
      const raw = readFileSync(this.file)
      if (raw.length > MAX_BYTES || stamp(statSync(this.file)) !== marker) return this.unavailable("invalid")
      this.snapshot = parse(JSON.parse(raw.toString("utf8").replace(/^\uFEFF/, "")), ++this.epoch)
      this.stamp = marker
      return this.snapshot
    } catch (error) {
      return this.unavailable((error as NodeJS.ErrnoException)?.code === "ENOENT" ? "missing" : "invalid")
    }
  }

  /** 轮询授权时只检查文件戳，不在每次轮询里查找适配器或启动进程。 */
  catalog(): AcpRegistrySnapshot<RegisteredAgent> {
    const local = this.read()
    const workspace = this.workspace.read()
    if (this.merged?.local === local && this.merged.workspace === workspace) return this.merged.result
    const offline = new Set(workspace.offlineAgentIds)
    const agents = new Map<string, RegisteredAgent>()
    const invalid = local.status === "invalid" || workspace.status === "invalid" || workspace.profiles.some(p => local.agents.has(p.id))
    if (!invalid) {
      // 机主登记也支持上下线（下线清单存放在工作区文件）。登记文件重读时全部换代；
      // 登记文件没变时，只有下线状态翻转的条目换代，其余沿用原代次。
      const cached = this.localCatalog
      const gens = cached && cached.local === local ? cached.gens : new Map<string, { offline: boolean; fingerprint: string }>()
      for (const [id, agent] of local.agents) {
        const isOffline = offline.has(id)
        const gen = gens.get(id)
        const fingerprint = gen && gen.offline === isOffline ? gen.fingerprint
          : createHash("sha256").update(JSON.stringify(["local", ++this.managedEpoch, agent.fingerprint, isOffline])).digest("hex")
        gens.set(id, { offline: isOffline, fingerprint })
        agents.set(id, Object.freeze({ ...agent, offline: isOffline, fingerprint }))
      }
      this.localCatalog = { local, gens }
      for (const profile of workspace.profiles) {
        const host = workspace.hosts.find(h => h.id === profile.hostId)
        const isOffline = offline.has(profile.id)
        const previous = this.merged?.result.agents.get(profile.id)
        // 只换代发生变化的助手（含上下线翻转）；改回原配置也不能复用更早一代的会话。
        const unchanged = previous && "profile" in previous && previous.offline === isOffline
          && JSON.stringify([previous.profile, previous.host]) === JSON.stringify([profile, host])
        const fingerprint = unchanged ? previous.fingerprint
          : createHash("sha256").update(JSON.stringify(["managed", ++this.managedEpoch, profile, host, isOffline])).digest("hex")
        agents.set(profile.id, { id: profile.id, name: profile.name, profile, host, offline: isOffline, fingerprint })
      }
    }
    const status = invalid ? "invalid" : local.status === "ready" || workspace.status === "ready" ? "ready" : "missing"
    const result: AcpRegistrySnapshot<RegisteredAgent> = { status, agents }
    this.merged = { local, workspace, result }
    return result
  }

  publicSnapshot(): { agents: PublicAcpAgent[]; agentRegistryStatus: AcpRegistrySnapshot["status"] } {
    const { status, agents } = this.catalog()
    return {
      agents: Array.from(agents.values(), ({ id, name }) => ({ id, name })).sort((a, b) => a.id.localeCompare(b.id)),
      agentRegistryStatus: status,
    }
  }

  private unavailable(status: "missing" | "invalid"): AcpRegistrySnapshot {
    this.stamp = ""
    if (this.snapshot.status !== status) this.snapshot = { status, agents: new Map() }
    return this.snapshot
  }
}
