
import { existsSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { createHash, randomUUID } from "node:crypto"
import { atomicWriteText } from "./atomic-write.js"
import { CONFIG_DIR_NAME } from "../paths.js"
import { validateAclValues } from "../acl/index.js"
import { ACCESS_POLICY_KEY, accessPolicyIsCanonical, emptyAccessPolicy, readAccessPolicy, validateAccessPolicy, type AccessPolicy } from "../acl/access-policy.js"
import { ACP_REGISTRY_FILE, AcpRegistry } from "../agent/acp/registry.js"

export const SECRET_KEYS = new Set(["agent_app_id", "agent_api_key", "ws_secret", "codehub_token", "smbot_llm_api_key"])
const LEGACY_GROUP_LISTS = ["group_whitelist", "group_blacklist", "group_member_whitelist", "group_member_blacklist"]

/** 旧配置键名 → 现行键名：读取兼容旧拼写（如复数 modules_scan_interval_sec），落盘时归一到现行键。 */
const CONFIG_KEY_ALIASES: Readonly<Record<string, string>> = {
  modules_scan_interval_sec: "module_scan_interval_sec",
}

/** 旧键名归一到现行键名；无别名的键原样返回。 */
export function canonicalConfigKey(key: string): string {
  return CONFIG_KEY_ALIASES[key] ?? key
}

/** 把配置记录里的旧键名折叠到现行键（现行键与旧键并存时以现行键的值为准），用于读取展示与落盘。 */
export function canonicalConfigRecord(record: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  // 第一遍落现行键；第二遍仅在现行键缺失时用旧键值补上（旧值只作回退，不覆盖现行值）
  for (const [key, value] of Object.entries(record)) {
    if (canonicalConfigKey(key) === key) out[key] = value
  }
  for (const [key, value] of Object.entries(record)) {
    const canonical = canonicalConfigKey(key)
    if (canonical !== key && !Object.hasOwn(out, canonical)) out[canonical] = value
  }
  return out
}

export interface LiveConfig {
  [key: string]: unknown
}

export function accessPolicyRevision(config: LiveConfig): string {
  return createHash("sha256").update(JSON.stringify([config[ACCESS_POLICY_KEY]])).digest("hex")
}

export type AccessPolicyWrite = { ok: true; policy: AccessPolicy; revision: string }
  | { ok: false; status: 400 | 409; errors: string[] }

export class ConfigLoader {
  current: LiveConfig = {}
  private mtimes = new Map<string, number>()
  private policySource: unknown
  private policy: AccessPolicy | null = null

  readonly acpRegistry: AcpRegistry

  constructor(readonly baseDir: string, private readonly configDirName = CONFIG_DIR_NAME, registry?: AcpRegistry) {
    this.acpRegistry = registry ?? new AcpRegistry(path.join(this.configDir(), ACP_REGISTRY_FILE))
  }

  configDir(): string {
    return path.join(this.baseDir, this.configDirName)
  }

  configPath(): string {
    return path.join(this.configDir(), "config.json")
  }

  load(): LiveConfig {
    const file = this.readJson(this.configPath())
    const local = this.readJson(path.join(this.configDir(), "local.json"))
    // 权限只有一个事实来源。local.json 仍可覆盖开发参数，但不覆盖准入或群限制。
    const merged = { ...file, ...local }
    for (const key of [ACCESS_POLICY_KEY, "group_ids", ...LEGACY_GROUP_LISTS]) {
      if (Object.hasOwn(file, key)) merged[key] = file[key]
      else delete merged[key]
    }
    this.current = merged
    this.touch()
    return this.current
  }

  checkReload(): boolean {
    const files = [this.configPath(), path.join(this.configDir(), "local.json")]
    const changed = files.some((file) => this.mtimes.get(file) !== this.mtime(file))
    if (changed) this.load()
    return changed
  }

  accessPolicy(): AccessPolicy | null {
    try { this.checkReload() } catch { return null }
    const source = this.current[ACCESS_POLICY_KEY]
    if (source !== this.policySource) {
      this.policySource = source
      this.policy = readAccessPolicy(this.current)
    }
    return this.policy
  }

  /** 同步读、版本核对、校验、原子写入，单进程的多个管理端口不会丢更新。 */
  writeAccessPolicy(value: unknown, revision: string, operatorIds: ReadonlySet<string>): AccessPolicyWrite {
    let current: LiveConfig
    try { current = this.readJson(this.configPath(), true) } catch {
      return { ok: false, status: 400, errors: ["config.json 无法读取或不是有效对象，未覆盖原文件"] }
    }
    if (accessPolicyRevision(current) !== revision) return { ok: false, status: 409, errors: ["权限配置已变化，请刷新后重试"] }
    const previous = readAccessPolicy(current)
    // 损坏的策略可由后台修复，但不能借修复恢复其中已无法核实的授权。
    const { policy, errors } = validateAccessPolicy(value, previous ?? emptyAccessPolicy())
    if (!policy) return { ok: false, status: 400, errors }
    // 只有新增或变更的绑定需要对照有效登记表：既有绑定原样保存不依赖登记表，
    // 登记表损坏时仍可独立撤权、解绑（修复）后再重新绑定。
    const previousRoles = previous?.roles ?? {}
    const changedBindings = Object.entries(policy.roles).filter(([id, role]) =>
      role.agentId && previousRoles[id]?.agentId !== role.agentId)
    if (changedBindings.length) {
      const { status, agents } = this.acpRegistry.catalog()
      const missing = changedBindings.filter(([, role]) => !agents.has(role.agentId!))
      if (missing.length) return { ok: false, status: 400, errors: missing.map(([id, role]) => (
        status === "invalid" ? `ACP 登记配置无效，无法校验角色 ${id} 的绑定` : `角色 ${id} 绑定了未登记的 ACP Agent ${role.agentId}`
      ) ) }
      // 成员名下的个人助手不能进入共享的 WeLink 角色：保存策略时按归属拒绝（运行时路由还会再拦一次）。
      const personal = changedBindings.filter(([, role]) => !this.acpRegistry.shareable(role.agentId!))
      if (personal.length) {
        return { ok: false, status: 400, errors: personal.map(([id]) => `角色 ${id} 不能绑定个人助手（仅管理员名下的助手可用于共享角色）`) }
      }
    }
    const invalidBindings = Object.keys(policy.adminBindings).filter((key) => !operatorIds.has(key))
    if (invalidBindings.length) return { ok: false, status: 400, errors: ["存在无效的后台账号绑定"] }
    if (!previous && Object.values(policy.roles).some((role) => role.push.recipients.length)) {
      return { ok: false, status: 400, errors: ["请先保存人员白名单，再配置收件范围"] }
    }
    const previousContent = previous && { ...previous, generation: undefined }
    const nextContent = { ...policy, generation: undefined }
    if (previous?.generation && JSON.stringify(previousContent) === JSON.stringify(nextContent)) {
      // 内容没变也要看磁盘上的原始片段：仍含 v1 旧字段（schedule/tools/workspace/scheduled）或
      // 键序不一时落下 canonical 清理，沿用原授权代次，不重置任何人的会话。
      if (accessPolicyIsCanonical(current[ACCESS_POLICY_KEY], previous)) {
        return { ok: true, policy: previous, revision }
      }
      const cleanup = { ...policy, generation: previous.generation }
      const next = { ...current, [ACCESS_POLICY_KEY]: cleanup }
      atomicWriteJson(this.configPath(), next)
      this.load()
      return { ok: true, policy: cleanup, revision: accessPolicyRevision(next) }
    }
    const updated = { ...policy, generation: randomUUID() }
    const next = { ...current, [ACCESS_POLICY_KEY]: updated }
    atomicWriteJson(this.configPath(), next)
    this.load()
    return { ok: true, policy: updated, revision: accessPolicyRevision(next) }
  }

  get<T = unknown>(key: string, fallback?: T): T {
    if (Object.prototype.hasOwnProperty.call(this.current, key)) return this.current[key] as T
    return fallback as T
  }

  readFileConfig(strict = false): LiveConfig {
    return this.readJson(this.configPath(), strict)
  }

  writeFileConfig(rawPatch: LiveConfig): { restartKeys: string[] } {
    // 键名迁移：入参旧拼写归一到现行键；现行键落盘的同时清掉旧键，旧值不再滞留双写
    const patch = canonicalConfigRecord(rawPatch)
    if (Object.hasOwn(patch, ACCESS_POLICY_KEY)) throw new Error("请通过专用权限接口保存人员名单与角色")
    const current = this.readJson(this.configPath(), true)
    const merged = { ...current, ...patch }
    for (const key of Object.keys(merged)) {
      const canonical = canonicalConfigKey(key)
      if (canonical !== key && Object.hasOwn(patch, canonical)) delete merged[key]
    }
    // 旧群名单已退役，历史冲突不能阻塞其它配置。只从校验副本排除，磁盘保留原值供回退。
    const toValidate = { ...merged }
    if (!LEGACY_GROUP_LISTS.some(key => Object.hasOwn(patch, key))) {
      for (const key of LEGACY_GROUP_LISTS) delete toValidate[key]
    }
    const aclErrors = validateAclValues(toValidate)
    if (aclErrors.length) {
      const err = new Error("名单冲突，未保存。同一来源下同一对象不能同时出现在白名单和黑名单里。")
      ;(err as Error & { conflicts: string[] }).conflicts = aclErrors
      throw err
    }
    for (const key of Object.keys(patch)) {
      if (SECRET_KEYS.has(key) || key === "_comment") {
        throw new Error("不允许通过此接口读写凭据或注释字段")
      }
    }
    atomicWriteJson(this.configPath(), merged)
    this.load()
    return { restartKeys: [] }
  }

  secretsPresent(): Record<string, boolean> {
    const secrets = this.readJson(path.join(this.configDir(), "secrets.json"))
    const file = this.readFileConfig()
    const out: Record<string, boolean> = {}
    for (const key of SECRET_KEYS) {
      out[key] = Boolean(String(secrets[key] || file[key] || this.current[key] || "").trim())
    }
    return out
  }

  private readJson(p: string, strict = false): LiveConfig {
    if (!existsSync(p)) return {}
    try {
      const data = JSON.parse(readFileSync(p, "utf8")) as unknown
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("配置必须是 JSON 对象")
      return data as LiveConfig
    } catch (error) {
      if (strict) throw error
      return {}
    }
  }

  private mtime(file: string): number | undefined {
    return statSync(file, { throwIfNoEntry: false })?.mtimeMs
  }

  private touch(): void {
    for (const file of [this.configPath(), path.join(this.configDir(), "local.json")]) {
      const mtime = this.mtime(file)
      if (mtime === undefined) this.mtimes.delete(file)
      else this.mtimes.set(file, mtime)
    }
  }
}

export { atomicWriteText }

export function atomicWriteJson(filePath: string, obj: unknown, maxBytes?: number): void {
  atomicWriteText(filePath, JSON.stringify(obj, null, 2) + "\n", maxBytes)
}
