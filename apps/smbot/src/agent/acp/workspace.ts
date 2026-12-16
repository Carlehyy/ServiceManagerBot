import { createHash } from "node:crypto"
import { existsSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { ACP_MODEL_ID, acpPreset, isHostAbsolute, validateTarget } from "./launch.js"
import type { AcpHost, AcpHostOs, AcpProfile } from "./launch.js"
import { journalPath, recoverWorkspaceCommit } from "./workspace-journal.js"

/**
 * 主机与助手的结构只有 launch.ts 一个出处，这里原样转出；本模块只负责持久化口径：
 * 归属账号必填、仅 SSH、主机系统必填、助手必须绑定主机、预设限三种。
 */
export type { AcpHost, AcpHostOs, AcpProfile } from "./launch.js"

export const ACP_WORKSPACE_FILE = "acp-workspace.json"
export const ACP_AGENT_ID = /^[a-z][a-z0-9_-]{0,47}$/
export const WORKSPACE_MAX_BYTES = 256 * 1024
/**
 * 现行工作区格式。旧格式（version 1：本机与 WSL 位置、十种预设、没有归属账号）不在这里隐式转换：
 * 读到旧版本一律按无效处理，必须先由迁移工具（migration.ts）显式转换，避免归属被静默推断。
 */
export const WORKSPACE_VERSION = 2 as const

/** 助手只能选这三种预设；每种预设的命令与参数固定在 launch.ts，这里只收 ID。 */
export const ACP_PRESET_IDS = ["zcode", "codeagent", "deepseek"] as const
export type AcpPresetId = (typeof ACP_PRESET_IDS)[number]

export interface WorkspaceData {
  version: typeof WORKSPACE_VERSION
  hosts: AcpHost[]
  profiles: AcpProfile[]
  /** 下线助手 ID：缺省即全部上线。 */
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

function ownerId(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new Error(`${label}缺少有效的归属账号`)
  return value
}

export function isAcpPresetId(value: unknown): value is AcpPresetId {
  return typeof value === "string" && (ACP_PRESET_IDS as readonly string[]).includes(value)
}

/**
 * 预设能否装在这台主机上。launch.ts 的预设定义带 os 清单时按它判定；
 * 清单尚未提供时不在此拦截（预设是否可拉起仍由启动规划决定）。
 */
export function presetSupportsOs(preset: AcpPresetId, os: AcpHostOs): boolean {
  const spec = acpPreset(preset) as unknown as { os?: readonly AcpHostOs[] } | null
  return spec === null || spec.os === undefined || spec.os.includes(os)
}

/** 管理端只能保存固定预设和位置。磁盘热加载与 API 保存始终用同一份校验。 */
export function parseWorkspace(value: unknown): WorkspaceData {
  const doc = row(value, ["version", "hosts", "profiles", "offlineAgentIds"])
  if (doc.version !== WORKSPACE_VERSION) throw new Error("助手配置版本不受支持，请先运行助手工作区迁移")
  if (!Array.isArray(doc.hosts) || !Array.isArray(doc.profiles) || doc.hosts.length > 100 || doc.profiles.length > 100) {
    throw new Error("助手配置格式错误，主机和助手各最多 100 个")
  }
  if (doc.offlineAgentIds !== undefined && !Array.isArray(doc.offlineAgentIds)) {
    throw new Error("下线助手清单格式错误，应为一组助手 ID")
  }
  const hostIds = new Set<string>()
  const hosts = doc.hosts.map((item): AcpHost => {
    const entry = row(item, ["id", "ownerId", "name", "kind", "os", "target", "port"])
    const { kind, port, os } = entry
    if (kind !== "ssh") throw new Error("主机只能是 SSH 连接，不再支持本机与 WSL")
    if (os !== "windows" && os !== "linux") throw new Error("请选择主机系统：Windows 或 Linux")
    if (port !== undefined && (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535)) {
      throw new Error("端口范围为 1 到 65535")
    }
    const host: AcpHost = {
      id: uniqueId(entry.id, hostIds), ownerId: ownerId(entry.ownerId, "主机"), name: text(entry.name, "主机名称"), kind, os,
      target: text(entry.target, "主机地址", 255),
      ...(port === undefined ? {} : { port }),
    }
    // 启动统一带 -F NUL，不读取 ~/.ssh/config，因此不认 SSH config 里的别名，只认 用户名@主机 或 主机名/IP。
    if (!validateTarget(host)) throw new Error("请填写 SSH 主机地址（用户名@主机 或 主机名/IP），不支持 SSH config 别名")
    return host
  })
  const hostById = new Map(hosts.map((host) => [host.id, host] as const))
  const ids = new Set<string>()
  const profiles = doc.profiles.map((item): AcpProfile => {
    const entry = row(item, ["id", "ownerId", "name", "preset", "hostId", "cwd", "model"])
    const id = uniqueId(entry.id, ids)
    const hostId = entry.hostId
    if (typeof hostId !== "string" || hostId === "") throw new Error(`助手 ${id} 必须选择运行主机`)
    const host = hostById.get(hostId)
    if (!host) throw new Error(`助手 ${id} 引用的主机不存在，请先调整助手的运行位置`)
    const owner = ownerId(entry.ownerId, "助手")
    // 归属一致：助手与它运行的主机必须属于同一个账号，SSH 身份材料与 WeLink 凭据因此始终同属一人。
    if (owner !== host.ownerId) throw new Error(`助手 ${id} 与其主机的归属账号不一致`)
    if (!isAcpPresetId(entry.preset) || acpPreset(entry.preset) === null) throw new Error("请选择 ZCode、CodeAgent 或 DeepSeek 预设")
    const os = host.os ?? "linux"
    if (!presetSupportsOs(entry.preset, os)) throw new Error(`所选 Agent 不能运行在 ${os === "windows" ? "Windows" : "Linux"} 主机上`)
    if (entry.model !== undefined && (typeof entry.model !== "string" || !ACP_MODEL_ID.test(entry.model))) throw new Error("请填写有效的模型 ID，或留空使用默认模型")
    const cwd = text(entry.cwd, "工作目录", 4096)
    if (!isHostAbsolute(cwd, os)) {
      throw new Error(os === "linux" ? "请填写以 / 开头的绝对工作目录" : "请填写带盘符或 UNC 共享的绝对工作目录")
    }
    return {
      id, ownerId: owner, name: text(entry.name, "助手名称"), preset: entry.preset, hostId, cwd,
      ...(entry.model === undefined ? {} : { model: text(entry.model, "模型 ID", 256) }),
    }
  })
  // 下线清单只做格式与去重校验：条目是否存在由保存时的管理接口对照最终助手清单校验，
  // 机主事后删除助手不应让整个工作区文件变成 invalid。
  const offlineIds = new Set<string>()
  const offlineAgentIds = doc.offlineAgentIds?.map((item): string => {
    if (typeof item !== "string" || !ACP_AGENT_ID.test(item)) throw new Error("下线助手 ID 须以小写字母开头，只能含小写字母、数字、下划线或连字符，最长 48 位")
    if (offlineIds.has(item)) throw new Error(`下线助手 ID ${item} 重复`)
    offlineIds.add(item)
    return item
  })
  if (offlineAgentIds !== undefined && offlineAgentIds.length > 200) throw new Error("下线助手最多 200 个")
  return { version: WORKSPACE_VERSION, hosts, profiles, ...(offlineAgentIds === undefined ? {} : { offlineAgentIds }) }
}

/** 落盘文本：保存、迁移与事务写入共用同一序列化，保证 revision 可复现。 */
export function serializeWorkspace(data: WorkspaceData): string {
  const offline = data.offlineAgentIds ?? []
  return `${JSON.stringify({
    version: WORKSPACE_VERSION, hosts: data.hosts, profiles: data.profiles,
    ...(offline.length ? { offlineAgentIds: offline } : {}),
  }, null, 2)}\n`
}

function unavailable(status: "missing" | "invalid"): WorkspaceSnapshot {
  return { version: WORKSPACE_VERSION, status, revision: status, hosts: [], profiles: [], offlineAgentIds: [] }
}

/**
 * 文件不在 config.json 中。读取异常不能作为空白配置写回。
 * 读到未完成的两文件事务（journal）时先按它恢复：恢复不了就按无效处理，不带着半完成状态继续运行。
 */
export class AcpWorkspace {
  readonly file: string
  /** 配置目录（即工作区文件所在目录）：SSH 身份材料、WeLink 凭据密文与事务日志都按它定位。 */
  readonly configDir: string
  private marker = ""
  private snapshot = unavailable("missing")

  constructor(configDir: string) {
    this.configDir = configDir
    this.file = path.join(configDir, ACP_WORKSPACE_FILE)
  }

  private pendingJournal(): boolean {
    try {
      return existsSync(journalPath(this.configDir)) && !recoverWorkspaceCommit(this.configDir).ok
    } catch {
      return true
    }
  }

  read(): WorkspaceSnapshot {
    try {
      if (this.pendingJournal()) throw new Error("pending journal")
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
