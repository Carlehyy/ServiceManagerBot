/**
 * ACP 预设与会话参数校验：只允许已登记的预设，且只经目标机上的 Daemon 运行。
 * 本模块只校验、不执行：agent 进程由目标机上的 Daemon 启动（见 daemon-hub.ts 与 daemon-service.ts），cwd/model 只经 ACP session/new 传递。
 */
import { ACP_PRESETS, ACP_PRESET_IDS } from "./presets.js"
import type { AcpSessionOptions } from "./stdio.js"

/** 使用 Daemon 协议中的操作系统名称。 */
export type AcpHostOs = "windows" | "linux" | "macos"

export interface AcpHost {
  id: string
  name: string
  kind: "daemon"
  os: AcpHostOs
  /** 每位用户至多一台默认主机：只用于界面预选，不参与运行时解析，离线时也保留。 */
  default?: true
  autoUpgrade?: false
  /** Auth 用户 ID：主机的归属，助手与主机的 ownerId 必须一致。 */
  ownerId: number
}

export interface AcpProfile {
  id: string
  /** Auth 用户 ID，必须与 host.ownerId 一致。 */
  ownerId: number
  name: string
  description?: string
  preset: string
  /** 托管助手必须绑定 AcpHost.id。 */
  hostId: string
  /** 主机上的绝对路径。 */
  cwd: string
  model?: string
  /** 本人数字员工新会话的默认思考深度，与模型配对保存。 */
  thought?: string
  /** 是否允许其他普通平台用户在助手列表中发现；不授予运行或管理权限。缺省为 false。 */
  shared?: boolean
}

export interface AcpPresetSpec {
  id: string
  name: string
  remote: true
}
export interface AcpPresetInfo { id: string; name: string; remote: true; installed: boolean }

/** 常见模型名允许 provider/model、llama3:8b 与 CodeAgent 模型名中的括号。 */
export const ACP_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/()\\+-]{0,199}$/

const PRESETS: readonly AcpPresetSpec[] = ACP_PRESET_IDS.map(id => ({ id, name: ACP_PRESETS[id].name, remote: true }))
const PRESET_BY_ID = new Map(PRESETS.map(preset => [preset.id, preset] as const))

export function acpPreset(id: string): AcpPresetSpec | null { return PRESET_BY_ID.get(id) ?? null }

export function acpPresetIds(): readonly string[] { return ACP_PRESET_IDS }

/** 安装状态必须按主机的环境检测给出，服务本机是否安装无关。 */
export function acpPresets(): AcpPresetInfo[] {
  return PRESETS.map(preset => ({ id: preset.id, name: preset.name, remote: true, installed: false }))
}

const CONTROL = /[\u0000-\u001f\u007f]/
const WINDOWS_DRIVE_ABSOLUTE = /^[A-Za-z]:[\\/]/
const WINDOWS_UNC_ABSOLUTE = /^\\\\[^\\/]+[\\/][^\\/]+(?:[\\/]|$)/
const WINDOWS_INVALID_PATH = /[<>"|?*]/

export function isText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max && !CONTROL.test(value)
}

/** Windows 必须带盘符或是明确的 \\server\share UNC；拒绝当前盘根相对路径与引号等非法字符。 */
export function isWindowsAbsolute(value: string): boolean {
  return isText(value, 4096) && !WINDOWS_INVALID_PATH.test(value) && (WINDOWS_DRIVE_ABSOLUTE.test(value) || WINDOWS_UNC_ABSOLUTE.test(value))
}

export function isHostAbsolute(value: string, hostOs: AcpHostOs): boolean {
  return hostOs === "windows" ? isWindowsAbsolute(value) : (hostOs === "macos" || hostOs === "linux") && isText(value, 4096) && value.startsWith("/")
}

/** Daemon 主机的字段校验；ownerId 出现时必须是正整数 Auth ID（缺省由迁移层处理）。 */
export function validateHost(host: AcpHost): boolean {
  if (typeof host !== "object" || host === null) return false
  if (!isText(host.id, 64) || !isText(host.name, 120) || host.kind !== "daemon") return false
  if (!["windows", "macos", "linux"].includes(host.os)) return false
  if (host.autoUpgrade !== undefined && host.autoUpgrade !== false) return false
  if (host.default !== undefined && host.default !== true) return false
  if (host.ownerId !== undefined && (!Number.isSafeInteger(host.ownerId) || host.ownerId < 1)) return false
  return true
}

/** 绑定主机与路径全部校验；其他预设、非主机绝对路径的 cwd、归属不一致一律拒绝。 */
export function planSession(profile: AcpProfile, host?: AcpHost): AcpSessionOptions | null {
  if (typeof profile !== "object" || profile === null) return null
  const preset = acpPreset(typeof profile.preset === "string" ? profile.preset : "")
  if (preset === null || !isText(profile.cwd, 4096)) return null
  const model = typeof profile.model === "string" ? profile.model : undefined
  if (model !== undefined && !ACP_MODEL_ID.test(model)) return null
  if (typeof profile.hostId !== "string" || profile.hostId === "" || host === undefined || host.id !== profile.hostId) return null
  if (!Number.isSafeInteger(profile.ownerId) || profile.ownerId < 1 || profile.ownerId !== host.ownerId) return null
  if (!validateHost(host) || !isHostAbsolute(profile.cwd, host.os)) return null
  return { sessionCwd: profile.cwd, ...(model === undefined ? {} : { model }) }
}
