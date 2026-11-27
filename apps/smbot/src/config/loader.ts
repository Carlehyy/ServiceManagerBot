
import { existsSync, readFileSync, statSync, writeFileSync, mkdirSync, renameSync } from "node:fs"
import path from "node:path"
import { CONFIG_DIR_NAME } from "../paths.js"
import { validateAclValues } from "../acl/index.js"

export const SECRET_KEYS = new Set(["agent_app_id", "agent_api_key", "ws_secret", "codehub_token", "smbot_llm_api_key"])

export interface LiveConfig {
  [key: string]: unknown
}

export class ConfigLoader {
  current: LiveConfig = {}
  private mtimes = new Map<string, number>()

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
    this.current = { ...file, ...local }
    this.touch()
    return this.current
  }

  checkReload(): boolean {
    const files = [this.configPath(), path.join(this.configDir(), "local.json")]
    let changed = false
    for (const f of files) {
      if (!existsSync(f)) continue
      const m = statSync(f).mtimeMs
      if (this.mtimes.get(f) !== m) changed = true
    }
    if (changed) this.load()
    return changed
  }

  get<T = unknown>(key: string, fallback?: T): T {
    if (Object.prototype.hasOwnProperty.call(this.current, key)) return this.current[key] as T
    return fallback as T
  }

  readFileConfig(): LiveConfig {
    return this.readJson(this.configPath())
  }

  writeFileConfig(patch: LiveConfig): { restartKeys: string[] } {
    const current = this.readFileConfig()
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

  private readJson(p: string): LiveConfig {
    if (!existsSync(p)) return {}
    try {
      const data = JSON.parse(readFileSync(p, "utf8")) as unknown
      return data && typeof data === "object" && !Array.isArray(data) ? data as LiveConfig : {}
    } catch {
      return {}
    }
  }

  private touch(): void {
    for (const f of [this.configPath(), path.join(this.configDir(), "local.json")]) {
      if (existsSync(f)) this.mtimes.set(f, statSync(f).mtimeMs)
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
