import { createHash } from "node:crypto"
import { readFileSync, statSync } from "node:fs"
import path from "node:path"
import { ACP_MODEL_ID, acpPreset, validateTarget, type AcpHost, type AcpProfile } from "./launch.js"

export const ACP_WORKSPACE_FILE = "acp-workspace.json"
export const ACP_AGENT_ID = /^[a-z][a-z0-9_-]{0,47}$/
export const WORKSPACE_MAX_BYTES = 256 * 1024

export interface WorkspaceData {
  version: 1
  hosts: AcpHost[]
  profiles: AcpProfile[]
  /** 下线助手 ID（托管预设与机主登记通用）：缺省即全部上线，兼容不带此字段的旧文件。 */
  offlineAgentIds?: string[]
}
export interface WorkspaceSnapshot extends WorkspaceData {
  status: "missing" | "invalid" | "ready"
  revision: string
  offlineAgentIds: string[]
}

function row(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(k => !keys.includes(k))) {
    throw new Error("助手配置包含无效字段。只能选择预设，不能填写启动参数或凭据。")
  }
  return value as Record<string, unknown>
}

function text(value: unknown, label: string, max = 80): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error(`${label}不能为空，不能含控制字符，最长 ${max} 个字符`)
  }
  return value.trim()
}

function uniqueId(value: unknown, ids: Set<string>): string {
  if (typeof value !== "string" || !ACP_AGENT_ID.test(value)) throw new Error("ID 须以小写字母开头，只能含小写字母、数字、下划线或连字符，最长 48 位")
  if (ids.has(value)) throw new Error(`ID ${value} 已被使用`)
  ids.add(value)
  return value
}

/** 管理端只能保存固定预设和位置。磁盘热加载与 API 保存始终用同一份校验。 */
export function parseWorkspace(value: unknown): WorkspaceData {
  const doc = row(value, ["version", "hosts", "profiles", "offlineAgentIds"])
  if (doc.version !== 1 || !Array.isArray(doc.hosts) || !Array.isArray(doc.profiles) || doc.hosts.length > 100 || doc.profiles.length > 100) {
    throw new Error("助手配置格式错误，主机和助手各最多 100 个")
  }
  if (doc.offlineAgentIds !== undefined && !Array.isArray(doc.offlineAgentIds)) {
    throw new Error("下线助手清单格式错误，应为一组助手 ID")
  }
  const hostIds = new Set<string>()
  const hosts = doc.hosts.map((item): AcpHost => {
    const entry = row(item, ["id", "name", "kind", "target", "port"])
    const { kind, port } = entry
    if (kind !== "ssh" && kind !== "wsl") throw new Error("请选择 SSH 或 WSL")
    if (port !== undefined && (kind !== "ssh" || typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535)) {
      throw new Error("仅 SSH 可指定端口，范围为 1 到 65535")
    }
    const host: AcpHost = {
      id: uniqueId(entry.id, hostIds), name: text(entry.name, "主机名称"), kind, target: text(entry.target, "主机地址或发行版", 255),
      ...(port === undefined ? {} : { port }),
    }
    if (!validateTarget(host)) throw new Error(kind === "ssh" ? "请填写 SSH 主机别名、主机地址或 用户名@主机" : "请填写有效的 WSL 发行版名称")
    return host
  })
  const ids = new Set<string>()
  const profiles = doc.profiles.map((item): AcpProfile => {
    const entry = row(item, ["id", "name", "preset", "hostId", "cwd", "model"])
    const id = uniqueId(entry.id, ids)
    const hostId = entry.hostId
    if (hostId !== undefined && (typeof hostId !== "string" || !hostIds.has(hostId))) throw new Error(`助手 ${id} 引用的主机不存在，请先调整助手的运行位置`)
    const preset = acpPreset(text(entry.preset, "Agent 预设"))
    if (entry.model !== undefined && (typeof entry.model !== "string" || !ACP_MODEL_ID.test(entry.model))) throw new Error("请填写有效的模型 ID，或留空使用默认模型")
    if (!preset || (hostId && !preset.remote)) throw new Error("当前运行位置不支持所选 Agent")
    const cwd = text(entry.cwd, "工作目录", 4096)
    if (hostId || process.platform !== "win32") {
      if (!cwd.startsWith("/")) throw new Error("请填写以 / 开头的绝对工作目录")
    } else if (!/^(?:[a-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/i.test(cwd)) throw new Error("本机工作目录需要带盘符或 UNC 共享的绝对路径")
    return {
      id, name: text(entry.name, "助手名称"), preset: preset.id, cwd, ...(hostId ? { hostId } : {}),
      ...(entry.model === undefined ? {} : { model: text(entry.model, "模型 ID", 256) }),
    }
  })
  // 下线清单只做格式与去重校验：条目是否存在（托管或机主登记）由保存时的管理接口对照 catalog 校验，
  // 机主事后撤销登记不应让整个工作区文件变成 invalid。
  const offlineIds = new Set<string>()
  const offlineAgentIds = doc.offlineAgentIds?.map((item): string => {
    if (typeof item !== "string" || !ACP_AGENT_ID.test(item)) throw new Error("下线助手 ID 须以小写字母开头，只能含小写字母、数字、下划线或连字符，最长 48 位")
    if (offlineIds.has(item)) throw new Error(`下线助手 ID ${item} 重复`)
    offlineIds.add(item)
    return item
  })
  if (offlineAgentIds !== undefined && offlineAgentIds.length > 200) throw new Error("下线助手最多 200 个")
  return { version: 1, hosts, profiles, ...(offlineAgentIds === undefined ? {} : { offlineAgentIds }) }
}

function unavailable(status: "missing" | "invalid"): WorkspaceSnapshot {
  return { version: 1, status, revision: status, hosts: [], profiles: [], offlineAgentIds: [] }
}

/** 文件不在 config.json 中。读取异常不能作为空白配置写回。 */
export class AcpWorkspace {
  readonly file: string
  readonly defaultCwd: string
  private marker = ""
  private snapshot = unavailable("missing")

  constructor(configDir: string) {
    this.file = path.join(configDir, ACP_WORKSPACE_FILE)
    this.defaultCwd = path.resolve(configDir, "..", "data", "acp-workspace")
  }

  read(): WorkspaceSnapshot {
    try {
      const stats = statSync(this.file)
      const marker = `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`
      if (marker === this.marker) return this.snapshot
      if (!stats.isFile() || stats.size > WORKSPACE_MAX_BYTES) throw new Error()
      const raw = readFileSync(this.file)
      const after = statSync(this.file)
      if (raw.length > WORKSPACE_MAX_BYTES || `${after.dev}:${after.ino}:${after.size}:${after.mtimeMs}:${after.ctimeMs}` !== marker) throw new Error()
      const data = parseWorkspace(JSON.parse(raw.toString("utf8").replace(/^\uFEFF/, "")))
      const revision = createHash("sha256").update(raw).digest("hex")
      this.snapshot = { ...data, status: "ready", revision, offlineAgentIds: data.offlineAgentIds ?? [] }
      this.marker = marker
    } catch (error) {
      const status = (error as NodeJS.ErrnoException)?.code === "ENOENT" ? "missing" : "invalid"
      if (this.snapshot.status !== status) this.snapshot = unavailable(status)
      this.marker = ""
    }
    return this.snapshot
  }
}
