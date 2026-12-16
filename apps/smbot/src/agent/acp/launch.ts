/**
 * ACP 启动规划：只允许 zcode、CodeAgent 3.x、DeepSeek 经 SSH 在远端运行。
 * 本机直启与 wsl.exe 入口已移除；旧 SSH 主机缺省 os=linux，Windows 主机使用固定 PowerShell 运行时模板。
 * 本模块只规划不执行：实际拉起由 stdio.ts 负责（shell:false），cwd/model 只经 ACP session/new 传递。
 * SSH 私钥与 known-hosts 由共享材料模块生成；这里只接收显式路径，不读取内容、不持久化凭据。
 */
import { statSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { AcpConnectionOptions } from "./stdio.js"
import { windowsLaunchCommand } from "./windows.js"

export type AcpHostOs = "windows" | "linux"

export interface AcpHost {
  id: string
  name: string
  kind: "ssh"
  target: string
  port?: number
  /** 旧 SSH 配置没有 os，按 linux 兼容；Windows 必须显式声明。 */
  os?: AcpHostOs
  /** Auth 用户 ID。运行时不参与命令；workspace 持久化校验负责要求新记录填写。 */
  ownerId: number
}

export interface AcpProfile {
  id: string
  /** Auth 用户 ID，必须与 host.ownerId 一致。 */
  ownerId: number
  name: string
  preset: string
  /** SSH-only 的托管助手必须绑定 AcpHost.id。 */
  hostId: string
  /** 目标主机上的绝对路径。 */
  cwd: string
  model?: string
}

/** 与共享 ssh-identity.ts 的 SshIdentity 结构兼容，避免启动层反向依赖资源管理模块。 */
export interface AcpLaunchContext {
  identityFile: string
  knownHostsFile: string
}
export type SshLaunchIdentity = AcpLaunchContext

export interface AcpPresetSpec {
  id: string
  name: string
  command: string
  args: readonly string[]
  remote: true
  envWhitelist: readonly string[]
}
export interface AcpPresetInfo { id: string; name: string; remote: true; installed: boolean }

/** 常见模型名允许 provider/model、llama3:8b 与 CodeAgent 模型名中的括号。 */
export const ACP_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/()+-]{0,199}$/

const PRESETS: readonly AcpPresetSpec[] = [
  // 新 CLI 裸命令会进入 TUI，server 子命令才是 ACP stdio；它内部再启动 zcode app-server --stdio。
  { id: "zcode", name: "ZCode", command: "zcode-acp", args: ["server"], remote: true, envWhitelist: ["NODE_EXTRA_CA_CERTS"] },
  { id: "codeagent", name: "CodeAgent 3.x", command: "codeagent", args: ["--acp"], remote: true, envWhitelist: ["CLI_INSTALL_DIR"] },
  { id: "deepseek", name: "DeepSeek", command: "dsh-acp", args: [], remote: true, envWhitelist: [] },
]
const PRESET_BY_ID = new Map(PRESETS.map(preset => [preset.id, preset] as const))

export function acpPreset(id: string): AcpPresetSpec | null { return PRESET_BY_ID.get(id) ?? null }

/** 保留参数便于管理端复用；现在不存在本机预设，false 返回空清单。 */
export function acpPresetSpecs(remote: boolean): readonly AcpPresetSpec[] { return remote ? PRESETS : [] }

/** 安装状态必须按远端主机检测，不能再用服务本机 PATH 冒充。 */
export function presetInstalled(_id: string, _env: Record<string, string | undefined> = process.env): boolean { return false }

export function acpPresets(): AcpPresetInfo[] {
  return PRESETS.map(preset => ({ id: preset.id, name: preset.name, remote: true, installed: false }))
}

const CONTROL = /[\u0000-\u001f\u007f]/
const SSH_HOST_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9])?$/
const SSH_USER = /^[A-Za-z0-9._-]{1,64}$/
const COMMAND_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const WINDOWS_DRIVE_ABSOLUTE = /^[A-Za-z]:[\\/]/
const WINDOWS_UNC_ABSOLUTE = /^\\\\[^\\/]+[\\/][^\\/]+(?:[\\/]|$)/
const WINDOWS_INVALID_PATH = /[<>"|?*]/

function isText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max && !CONTROL.test(value)
}

function isSshHostName(host: string): boolean {
  if (host.length === 0 || host.length > 253) return false
  const labels = host.split(".")
  if (labels.length === 4 && labels.every(label => /^\d{1,3}$/.test(label))) return labels.every(label => Number(label) <= 255)
  return labels.every(label => SSH_HOST_LABEL.test(label))
}

function isSshTarget(target: string): boolean {
  if (!isText(target, 255) || target.startsWith("-")) return false
  const at = target.indexOf("@")
  if (at === -1) return isSshHostName(target)
  if (target.indexOf("@", at + 1) !== -1) return false
  const user = target.slice(0, at)
  return SSH_USER.test(user) && !user.startsWith("-") && isSshHostName(target.slice(at + 1))
}

/** 只接受 SSH；ownerId 缺省由旧配置迁移层处理，出现时必须是正整数 Auth ID。 */
export function validateTarget(host: AcpHost): boolean {
  if (typeof host !== "object" || host === null) return false
  if (!isText(host.id, 64) || !isText(host.name, 120) || host.kind !== "ssh") return false
  if (host.os !== undefined && host.os !== "windows" && host.os !== "linux") return false
  if (host.ownerId !== undefined && (!Number.isSafeInteger(host.ownerId) || host.ownerId < 1)) return false
  return (host.port === undefined || (Number.isInteger(host.port) && host.port >= 1 && host.port <= 65535)) && isSshTarget(host.target)
}

/** Windows 必须带盘符或是明确的 \\server\share UNC；拒绝当前盘根相对路径与引号等非法字符。 */
export function isWindowsAbsolute(value: string): boolean {
  return isText(value, 4096) && !WINDOWS_INVALID_PATH.test(value) && (WINDOWS_DRIVE_ABSOLUTE.test(value) || WINDOWS_UNC_ABSOLUTE.test(value))
}

export function isHostAbsolute(value: string, hostOs: AcpHostOs): boolean {
  if (!isText(value, 4096)) return false
  return hostOs === "windows" ? isWindowsAbsolute(value) : value.startsWith("/")
}

/** 保留给旧调用方做本机路径判断，不代表允许本机启动。 */
export function isLocalAbsolute(value: string): boolean {
  return process.platform === "win32" ? isWindowsAbsolute(value) : isText(value, 4096) && value.startsWith("/")
}

const WINDOWS_BASE_ENV = ["PATH", "PATHEXT", "SystemRoot", "windir", "ComSpec", "TEMP", "TMP", "USERPROFILE", "USERNAME", "APPDATA", "LOCALAPPDATA", "PROGRAMFILES", "PROGRAMDATA", "HOMEDRIVE", "HOMEPATH"] as const
const POSIX_BASE_ENV = ["PATH", "HOME", "LANG", "TERM", "TMPDIR", "USER", "LOGNAME", "SHELL"] as const

function whitelistedEnv(names: readonly string[], env: Record<string, string | undefined>, platform: NodeJS.Platform): Record<string, string> {
  const fold = (key: string) => platform === "win32" ? key.toUpperCase() : key
  const wanted = new Set(names.map(fold))
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string" && wanted.has(fold(key))) out[key] = value
  }
  return out
}

/** 本机只启动 ssh，不透传 Agent/API 密钥，也不再把 SSH_AUTH_SOCK 当作服务身份来源。 */
export function remoteTransportEnv(env: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform): Record<string, string> {
  return whitelistedEnv(platform === "win32" ? WINDOWS_BASE_ENV : POSIX_BASE_ENV, env, platform)
}

/** POSIX 单引号转义；只用于固定 Linux 预设与安装包名。 */
export function shQuote(value: string): string { return `'${value.replace(/'/g, `'\\''`)}'` }

/** Linux 经交互登录 shell 找到 nvm 等 PATH；内容只有固定命令与参数，不含 cwd/model。 */
export function remoteExecScript(command: string, args: readonly string[]): string {
  return `exec "$SHELL" -lic ${shQuote(["exec", shQuote(command), ...args.map(shQuote)].join(" "))}`
}

const SSH_BASE_OPTIONS = [
  "-T",
  "-o", "BatchMode=yes",
  "-o", "StrictHostKeyChecking=yes",
  "-o", "ConnectTimeout=15",
  "-o", "ServerAliveInterval=15",
  "-o", "ServerAliveCountMax=3",
] as const

function validIdentityFile(file: unknown, platform: NodeJS.Platform): file is string {
  if (!isText(file, 4096) || file.includes('"')) return false
  return platform === "win32" ? isWindowsAbsolute(file) : file.startsWith("/")
}

/** 显式材料必须成对、为本机绝对路径；缺省材料由集成层补齐，但仍会隔绝服务账户 SSH config。 */
export function validateLaunchContext(identity?: AcpLaunchContext, platform: NodeJS.Platform = process.platform): boolean {
  if (identity === undefined) return true
  if (typeof identity !== "object" || identity === null) return false
  return validIdentityFile(identity.identityFile, platform) && validIdentityFile(identity.knownHostsFile, platform)
}

/** SSH 信任文件路径的选项引用。OpenSSH 会把 UserKnownHostsFile 的值再解析成空白分隔的文件列表，argv 边界不足以保护空格：
 *  Windows 路径统一为正斜杠并在选项内部引用，避免 C:\Program Files\... 被拆成两个文件。
 *  引号内的值仍会做 % 记号展开（%d 展开为家目录，未知记号让客户端直接报错退出），路径里的 % 要写成 %%。 */
export function sshKnownHostsOption(file: string, platform: NodeJS.Platform = process.platform): string {
  if (/[\r\n"\x00]/.test(file)) throw new Error("SSH 信任文件路径无效")
  return `UserKnownHostsFile="${(platform === "win32" ? file.replaceAll("\\", "/") : file).replace(/%/g, "%%")}"`
}

/**
 * SSH 始终用空配置隔绝服务账户 ~/.ssh/config。显式材料再限制为唯一私钥与固定信任库，
 * 禁 agent、禁其他默认身份、禁全局 known-hosts；目标位于 -- 后，不能注入选项。
 */
export function sshCommandArgs(
  target: string,
  port: number | undefined,
  script: string,
  identity?: AcpLaunchContext,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const identityArgs = identity === undefined ? [] : [
    "-i", identity.identityFile,
    "-o", "IdentitiesOnly=yes",
    "-o", "IdentityAgent=none",
    "-o", "GlobalKnownHostsFile=none",
    "-o", sshKnownHostsOption(identity.knownHostsFile, platform),
  ]
  return [
    "-F", platform === "win32" ? "NUL" : "/dev/null",
    ...identityArgs,
    ...SSH_BASE_OPTIONS,
    ...(port === undefined ? [] : ["-p", String(port)]),
    "--", target, script,
  ]
}

function isRegularFile(file: string): boolean { try { return statSync(file).isFile() } catch { return false } }

/** Windows 优先系统 OpenSSH；PATH 只认绝对目录与 .exe，不运行 bat/cmd/ps1/sh 包装器。 */
export function locateExecutable(name: "ssh", env: Record<string, string | undefined>): string | null {
  if (!COMMAND_NAME.test(name)) return null
  if (process.platform === "win32") {
    const root = env.SystemRoot ?? env.SYSTEMROOT
    const system = typeof root === "string" && root !== "" ? path.win32.join(root, "System32", "OpenSSH", "ssh.exe") : null
    if (system !== null && path.win32.isAbsolute(system) && isRegularFile(system)) return system
    for (const dir of (env.PATH ?? env.Path ?? "").split(";")) {
      if (!path.win32.isAbsolute(dir)) continue
      const file = path.win32.join(dir, "ssh.exe")
      if (isRegularFile(file)) return file
    }
    return null
  }
  for (const dir of (env.PATH ?? "").split(":")) {
    if (!path.posix.isAbsolute(dir)) continue
    const file = path.posix.join(dir, "ssh")
    if (isRegularFile(file)) return file
  }
  return null
}

function safeHomedir(): string | null { try { return os.homedir() } catch { return null } }

/** 绑定主机与路径全部校验；本机无 hostId、WSL、其他预设、非远端 cwd 一律拒绝。 */
export function planLaunch(profile: AcpProfile, host?: AcpHost, identity?: AcpLaunchContext): AcpConnectionOptions | null {
  if (typeof profile !== "object" || profile === null) return null
  const preset = acpPreset(typeof profile.preset === "string" ? profile.preset : "")
  if (preset === null || !isText(profile.cwd, 4096)) return null
  const model = typeof profile.model === "string" ? profile.model : undefined
  if (model !== undefined && !ACP_MODEL_ID.test(model)) return null
  if (typeof profile.hostId !== "string" || profile.hostId === "" || host === undefined || host.id !== profile.hostId) return null
  if (!Number.isSafeInteger(profile.ownerId) || profile.ownerId < 1 || profile.ownerId !== host.ownerId) return null
  if (!validateTarget(host) || identity === undefined || !validateLaunchContext(identity)) return null

  const hostOs = host.os ?? "linux"
  if (!isHostAbsolute(profile.cwd, hostOs)) return null
  const home = safeHomedir()
  const transport = locateExecutable("ssh", process.env)
  if (home === null || !isLocalAbsolute(home) || transport === null) return null
  const script = hostOs === "windows" ? windowsLaunchCommand(preset.id) : remoteExecScript(preset.command, preset.args)
  if (script === null) return null
  return {
    command: transport,
    args: sshCommandArgs(host.target, host.port, script, identity),
    cwd: home,
    env: remoteTransportEnv(process.env),
    sessionCwd: profile.cwd,
    ...(model === undefined ? {} : { model }),
  }
}
