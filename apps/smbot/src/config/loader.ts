
import { existsSync, readFileSync, statSync, writeFileSync, mkdirSync, renameSync } from "node:fs"
import path from "node:path"
import { createHash, randomUUID } from "node:crypto"
import { CONFIG_DIR_NAME } from "../paths.js"
import { validateAclValues } from "../acl/index.js"
import { ACCESS_POLICY_KEY, emptyAccessPolicy, readAccessPolicy, validateAccessPolicy, type AccessPolicy } from "../acl/access-policy.js"

export const SECRET_KEYS = new Set(["agent_app_id", "agent_api_key", "ws_secret", "codehub_token", "smbot_llm_api_key"])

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

  constructor(readonly baseDir: string, private readonly configDirName = CONFIG_DIR_NAME) {}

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
    for (const key of [ACCESS_POLICY_KEY, "group_whitelist", "group_blacklist", "group_ids", "group_member_whitelist", "group_member_blacklist"]) {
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
    const invalidBindings = Object.keys(policy.adminBindings).filter((key) => !operatorIds.has(key))
    if (invalidBindings.length) return { ok: false, status: 400, errors: ["存在无效的后台账号绑定"] }
    if (!previous && Object.values(policy.roles).some((role) => role.push.recipients.length)) {
      return { ok: false, status: 400, errors: ["请先保存人员白名单，再配置收件范围"] }
    }
    const previousContent = previous && { ...previous, generation: undefined }
    const nextContent = { ...policy, generation: undefined }
    if (previous?.generation && JSON.stringify(previousContent) === JSON.stringify(nextContent)) {
      return { ok: true, policy: previous, revision }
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

  readFileConfig(): LiveConfig {
    return this.readJson(this.configPath())
  }

  writeFileConfig(patch: LiveConfig): { restartKeys: string[] } {
    if (Object.hasOwn(patch, ACCESS_POLICY_KEY)) throw new Error("请通过专用权限接口保存人员名单与角色")
    const current = this.readJson(this.configPath(), true)
    const merged = { ...current, ...patch }
    const aclErrors = validateAclValues(merged)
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

export function atomicWriteText(filePath: string, text: string, maxBytes = 2 * 1024 * 1024): void {
  if (Buffer.byteLength(text, "utf8") > maxBytes) throw new Error(`内容超过 ${maxBytes} 字节`)
  mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = filePath + ".tmp"
  writeFileSync(tmp, text, "utf8")
  renameSync(tmp, filePath)
}

export function atomicWriteJson(filePath: string, obj: unknown, maxBytes?: number): void {
  atomicWriteText(filePath, JSON.stringify(obj, null, 2) + "\n", maxBytes)
}
