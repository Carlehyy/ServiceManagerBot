/**
 * ACP agent 启动规划：十种预设（claude、codex、opencode、zcode、deepseek、codeagent、nga、pi、omp、hermes），
 * 本机直启；claude/codex/opencode/codeagent 另支持经 ssh（远程 Linux 主机）与 wsl.exe（本机 WSL 发行版）拉起。
 * 只规划不执行：实际拉起由 stdio.ts 负责（恒 shell:false、固定参数），安装检测只查文件存在、不执行命令。
 * 安全边界：依赖机主现有的可信 OpenSSH 配置与已装 WSL 发行版，不生成、不写入任何密钥或凭据；凭据一律走
 * 各 CLI 已登录的自身配置（特定密钥由机主自定义登记），环境只按基础白名单加预设的少量非凭据变量透传、
 * 不带 `*` 前缀（ANTHROPIC_*、OPENAI_* 等可能带密钥）；远端命令是纯常量模板（不含 cwd/model），会话目录与
 * 模型经 ACP 协议传递；ssh 恒 BatchMode=yes、StrictHostKeyChecking=yes、超时与心跳，目标在 `--` 之后；
 * 无 --yolo 等跳过批准的参数；Windows 优先系统 OpenSSH/wsl.exe 与 .exe，npm bin 的 .cmd/.ps1/无扩展名
 * sh 包装器不直接运行（那要过 cmd/sh），解析出包里的 js/.mjs/.cjs 入口用启动器自己的 node 跑（唯一例外：
 * 固定 opencode 命令的包装器明确引用 node_modules\@opencode\cli\bin\opencode.exe 且该文件存在时直用该
 * 包内 exe，不放开任意 .exe 路径）；PATH 只认绝对目录、不从 cwd 查找，本机路径要求真正的盘符绝对路径。
 */
import { readFileSync, statSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { AcpConnectionOptions } from "./stdio.js"

export interface AcpHost { id: string; name: string; kind: "ssh" | "wsl"; target: string; port?: number }

export interface AcpProfile {
  id: string
  name: string
  preset: string
  /** 绑定的主机（AcpHost.id）；不绑定就是本机启动。 */
  hostId?: string
  /** 会话在本机或远端机器上的绝对路径。 */
  cwd: string
  model?: string
}

/** 允许 ssh/WSL 远端拉起的预设自己的固定定义。 */
export interface AcpPresetSpec { id: string; name: string; command: string; args: readonly string[]; remote: boolean; envWhitelist: readonly string[] }
export interface AcpPresetInfo { id: string; name: string; remote: boolean; installed: boolean }

/** 模型标识：允许常见模型名里的冒号、斜杠等（provider/model、llama3:8b）。 */
export const ACP_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,199}$/

/** 十种预设：命令与参数固定（hermes 不带 --yolo，那会免掉命令审批）；envWhitelist 只收精确名非凭据变量。 */
const PRESETS: readonly AcpPresetSpec[] = [
  { id: "claude", name: "Claude Code", command: "claude-agent-acp", args: [], remote: true, envWhitelist: ["MAX_THINKING_TOKENS"] },
  { id: "codex", name: "Codex", command: "codex-acp", args: [], remote: true, envWhitelist: [] },
  { id: "opencode", name: "OpenCode", command: "opencode", args: ["acp"], remote: true, envWhitelist: [] },
  { id: "zcode", name: "ZCode", command: "zcode-acp", args: [], remote: false, envWhitelist: ["NODE_EXTRA_CA_CERTS"] },
  { id: "deepseek", name: "DeepSeek", command: "dsh-acp", args: [], remote: false, envWhitelist: [] },
  { id: "codeagent", name: "CodeAgent", command: "codeagent", args: ["--acp"], remote: true, envWhitelist: ["CLI_INSTALL_DIR"] },
  { id: "nga", name: "NGA", command: "nga", args: ["acp"], remote: false, envWhitelist: ["CODEAGENT_CONFIG_DIR", "CODEAGENT_CONFIG", "NODE_EXTRA_CA_CERTS", "OMO_SEND_ANONYMOUS_TELEMETRY"] },
  { id: "pi", name: "pi", command: "pi-acp", args: [], remote: false, envWhitelist: [] },
  { id: "omp", name: "oh-my-pi", command: "omp", args: ["acp"], remote: false, envWhitelist: [] },
  { id: "hermes", name: "Hermes", command: "hermes", args: ["acp"], remote: false, envWhitelist: [] },
]

const PRESET_BY_ID = new Map<string, AcpPresetSpec>(PRESETS.map((preset) => [preset.id, preset] as const))

export function acpPreset(id: string): AcpPresetSpec | null { return PRESET_BY_ID.get(id) ?? null }

/** 只读固定定义，列远程目录和合成预览时无需检查本机 PATH。 */
export function acpPresetSpecs(remote: boolean): readonly AcpPresetSpec[] {
  return remote ? PRESETS.filter(preset => preset.remote) : PRESETS
}

/** 单个预设的本机检测（只查文件存在；env 可注入便于测试）。 */
export function presetInstalled(id: string, env: Record<string, string | undefined> = process.env): boolean {
  const preset = PRESET_BY_ID.get(id)
  return preset !== undefined && resolveCommandFile(preset.command, env, process.platform) !== null
}

/** 预设清单与安装检测。installed 只是本机找得到入口；展示/保存侧另有校验，未装也允许保存。 */
export function acpPresets(): AcpPresetInfo[] {
  return PRESETS.map((preset) => ({ id: preset.id, name: preset.name, remote: preset.remote, installed: presetInstalled(preset.id) }))
}

const CONTROL = /[\u0000-\u001f\u007f]/
const SSH_HOST_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9])?$/
const SSH_USER = /^[A-Za-z0-9._-]{1,64}$/
const WSL_DISTRO = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,62}[A-Za-z0-9])?$/
const COMMAND_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
/** Windows 的真正盘符/UNC 绝对路径（`/srv` 这种当前盘根相对路径不算）。 */
const WINDOWS_DRIVE_ABSOLUTE = /^(?:[A-Za-z]:[\\/]|\\\\)/

function isText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max && !value.includes("\0") && !CONTROL.test(value)
}

/** 主机名 / OpenSSH 别名 / 常规 IPv4；四段纯数字按 IPv4 规则（octet 不超 255）。 */
function isSshHostName(host: string): boolean {
  if (host.length === 0 || host.length > 253) return false
  const labels = host.split(".")
  if (labels.length === 4 && labels.every((label) => /^\d{1,3}$/.test(label))) return labels.every((label) => Number(label) <= 255)
  return labels.every((label) => SSH_HOST_LABEL.test(label))
}

function isSshTarget(target: string): boolean {
  if (!isText(target, 255) || target.startsWith("-")) return false
  const at = target.indexOf("@")
  if (at === -1) return isSshHostName(target)
  if (target.indexOf("@", at + 1) !== -1) return false
  const user = target.slice(0, at)
  return SSH_USER.test(user) && !user.startsWith("-") && isSshHostName(target.slice(at + 1))
}

/** ssh 只收纯别名/user@host/常规 IP；wsl 只收发行版名且不带端口；拒绝选项注入与控制字符，端口 1-65535 整数。 */
export function validateTarget(host: AcpHost): boolean {
  if (typeof host !== "object" || host === null) return false
  if (!isText(host.id, 64) || !isText(host.name, 120)) return false
  const { kind, target, port } = host
  if (kind === "wsl") return port === undefined && isText(target, 64) && !target.startsWith("-") && WSL_DISTRO.test(target)
  if (kind === "ssh") return (port === undefined || (Number.isInteger(port) && port >= 1 && port <= 65535)) && isSshTarget(target)
  return false
}

/** 本机平台的真正绝对路径（Windows 要盘符/UNC，`/srv` 这种当前盘根相对路径不算）。 */
export function isLocalAbsolute(value: string): boolean { return process.platform === "win32" ? WINDOWS_DRIVE_ABSOLUTE.test(value) : value.startsWith("/") }

/** Windows 子进程需要的基础变量（node 的 crypto 要 SystemRoot，临时目录在 TEMP/TMP）。 */
const WINDOWS_BASE_ENV = ["PATH", "PATHEXT", "SystemRoot", "windir", "ComSpec", "TEMP", "TMP", "USERPROFILE", "USERNAME", "APPDATA", "LOCALAPPDATA", "PROGRAMFILES", "PROGRAMDATA", "HOMEDRIVE", "HOMEPATH"] as const
/** POSIX 子进程需要的基础变量（HOME 是 ssh 找 ~/.ssh 的依据；SSH_AUTH_SOCK 是机主已有 agent 密钥的入口）。 */
const POSIX_BASE_ENV = ["PATH", "HOME", "LANG", "TERM", "TMPDIR", "USER", "LOGNAME", "SHELL", "SSH_AUTH_SOCK"] as const

/** 只把名单里的变量从机主环境复制过去，其余（含 secrets）一律不带；Windows 下名字不分大小写。 */
function whitelistedEnv(names: readonly string[], env: Record<string, string | undefined>, platform: NodeJS.Platform): Record<string, string> {
  const fold = (key: string) => (platform === "win32" ? key.toUpperCase() : key)
  const wanted = new Set<string>(names.map(fold))
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string" && wanted.has(fold(key))) out[key] = value
  }
  return out
}

/** 本机拉起的 env：基础白名单打底，再叠预设自己的非凭据变量。 */
export function localAgentEnv(presetId: string, env: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const base = whitelistedEnv(platform === "win32" ? WINDOWS_BASE_ENV : POSIX_BASE_ENV, env, platform)
  return { ...base, ...whitelistedEnv(acpPreset(presetId)?.envWhitelist ?? [], env, platform) }
}

/** 远端拉起（本机进程是 ssh/wsl.exe）的 env：只有基础白名单，凭据由 agent 用远端机器自己的登录配置取；WSL 另加 WSL_UTF8=1。 */
export function remoteTransportEnv(env: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform, wsl: boolean): Record<string, string> {
  const base = whitelistedEnv(platform === "win32" ? WINDOWS_BASE_ENV : POSIX_BASE_ENV, env, platform)
  return wsl ? { ...base, WSL_UTF8: "1" } : base
}

/** POSIX 单引号转义（固定常量命令/参数拼进远端脚本用）。 */
export function shQuote(value: string): string { return `'${value.replace(/'/g, `'\\''`)}'` }

/** 远端脚本：经远端用户的交互登录 shell（`$SHELL -lic`）exec 预设命令（nvm 等只在 rc 文件里加载的 PATH 才找得到）。内容只有预设常量，不含 cwd/model 等任何调用方数据。 */
export function remoteExecScript(command: string, args: readonly string[]): string {
  return `exec "$SHELL" -lic ${shQuote(["exec", shQuote(command), ...args.map(shQuote)].join(" "))}`
}

/** ssh 固定参数：禁 TTY、无提示登录、严格已知主机、超时与心跳；目标在 `--` 之后（不能再被当成选项）。 */
const SSH_BASE_OPTIONS = ["-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3"]

export function sshCommandArgs(target: string, port: number | undefined, script: string): string[] {
  return [...SSH_BASE_OPTIONS, ...(port === undefined ? [] : ["-p", String(port)]), "--", target, script]
}

/** wsl.exe 参数：指定发行版、从 Linux 主目录出发、sh 执行同一段远端脚本。 */
export function wslCommandArgs(distro: string, script: string): string[] { return ["-d", distro, "--cd", "~", "-e", "sh", "-c", script] }

export type ResolvedCommand = { readonly kind: "direct"; readonly file: string } | { readonly kind: "node"; readonly js: string }

/** npm .cmd/.ps1 包装器里的 js 入口（`%dp0%\<相对路径>.js` / `$basedir/<相对路径>.js`，可含 `..` 段）；包的 bin 也可能是 .mjs/.cjs。 */
const CMD_SHIM_JS = /(?:%~dp0|%dp0%)\\([^"\r\n]+\.(?:m|c)?js)"/
const PS1_SHIM_JS = /\$basedir\/([^"\r\n$]+\.(?:m|c)?js)/
/** npm 无扩展名 sh shim（给 bash/MSYS 用）里的 js 入口：`"$basedir/node_modules/…/bin.mjs"`。 */
const SH_SHIM_JS = /\$basedir\/([^"'\s]+\.(?:m|c)?js)/
/**
 * @opencode/cli 在 Windows 的公开 bin 是 opencode -> bin/opencode.exe，npm 会生成指向包内原生 exe 的
 * 包装器；这里只认对这一个固定相对路径的明确引用（.cmd 的 %dp0%/%~dp0、.ps1/sh 的 $basedir 前缀），
 * 不放开任意 .exe 路径，且只对固定 opencode 命令生效。
 */
const OPENCODE_CMD_SHIM_EXE = /(?:%~dp0|%dp0%)\\(node_modules\\@opencode\\cli\\bin\\opencode\.exe)"/
const OPENCODE_BASEDIR_SHIM_EXE = /\$basedir\/(node_modules\/@opencode\/cli\/bin\/opencode\.exe)"/

function isRegularFile(file: string): boolean { try { return statSync(file).isFile() } catch { return false } }

/** 包装器按基目录标记（%dp0%/%~dp0、$basedir）引用的相对路径：解析到包装器所在目录下并确认是真实文件。 */
function shimRelativeFile(shimDir: string, relative: string | undefined): string | null {
  const file = relative === undefined ? null : path.win32.resolve(shimDir, relative)
  return file !== null && path.win32.isAbsolute(file) && isRegularFile(file) ? file : null
}

/**
 * npm .cmd/.ps1/无扩展名 sh 包装器（win32）里解析入口（只读文本、不执行）：先按原有规则找包里的
 * js/.mjs/.cjs 入口、交给启动器自己的 node 跑；找不到时，固定 opencode 命令的包装器若明确引用
 * node_modules\@opencode\cli\bin\opencode.exe 且该文件存在，就按原生可执行直用；其余 .exe 引用不认。
 */
function shimEntry(name: string, shimDir: string, shim: string, ext: string): ResolvedCommand | null {
  try {
    const source = readFileSync(shim, "utf8").slice(0, 65536)
    const jsMatch = ext === ".ps1" ? PS1_SHIM_JS.exec(source) : ext === ".cmd" ? CMD_SHIM_JS.exec(source) : SH_SHIM_JS.exec(source)
    const js = shimRelativeFile(shimDir, jsMatch?.[1])
    if (js !== null) return { kind: "node", js }
    if (name === "opencode") {
      const exeMatch = ext === ".cmd" ? OPENCODE_CMD_SHIM_EXE.exec(source) : OPENCODE_BASEDIR_SHIM_EXE.exec(source)
      const exe = shimRelativeFile(shimDir, exeMatch?.[1])
      if (exe !== null) return { kind: "direct", file: exe }
    }
    return null
  } catch {
    return null
  }
}

/**
 * 在 PATH 上找启动命令（只查文件存在，不执行）：PATH 只认绝对目录，空段与相对段（含 `.`、盘符相对
 * 路径）一律跳过，不从 cwd 查找；名字只收不带分隔符的裸名。Windows：`.exe` 直接可用（优先）；`.cmd`/
 * `.ps1`/npm 的无扩展名 sh shim 都是包装器、不直接运行，解析出包里的 js/.mjs/.cjs 入口（解析不出或不
 * 存在就当没装；固定 opencode 命令的包装器另认 node_modules\@opencode\cli\bin\opencode.exe 的明确引用
 * 并直用该包内 exe，仅此一例、不放开其它 .exe）；POSIX 直接用 PATH 上的文件。
 */
export function resolveCommandFile(
  name: string,
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform,
  options: { executableOnly?: boolean } = {},
): ResolvedCommand | null {
  if (!COMMAND_NAME.test(name)) return null
  const p = platform === "win32" ? path.win32 : path.posix
  const extensions = platform === "win32" ? (options.executableOnly === true ? [".exe"] : [".exe", ".cmd", ".ps1", ""]) : [""]
  for (const dir of (env.PATH ?? env.Path ?? "").split(platform === "win32" ? ";" : ":")) {
    if (!p.isAbsolute(dir)) continue
    for (const ext of extensions) {
      const file = p.join(dir, `${name}${ext}`)
      if (!isRegularFile(file)) continue
      if (ext === ".cmd" || ext === ".ps1" || (ext === "" && platform === "win32")) {
        // 包装器不直接运行：解析出包里的 js 入口（opencode 另认包内 bin/opencode.exe 的固定引用、直用）；
        // 解析不出或不存在就当没装、继续找后面的目录
        const entry = shimEntry(name, dir, file, ext)
        if (entry !== null) return entry
        continue
      }
      return { kind: "direct", file }
    }
  }
  return null
}

/** ssh/wsl.exe 可执行文件：Windows 优先系统自带（System32，PATH 上可能是 Git 的 ssh，它不认 Windows 的 ssh-agent）；POSIX 只有 PATH。 */
export function locateExecutable(name: "ssh" | "wsl", env: Record<string, string | undefined>): string | null {
  if (process.platform === "win32") {
    const root = env.SystemRoot ?? env.SYSTEMROOT
    const system = typeof root === "string" && root !== "" ? path.join(root, "System32", ...(name === "ssh" ? ["OpenSSH", "ssh.exe"] : ["wsl.exe"])) : null
    if (system !== null && path.isAbsolute(system) && isRegularFile(system)) return system
  }
  const found = resolveCommandFile(name, env, process.platform, { executableOnly: true })
  return found?.kind === "direct" ? found.file : null
}

function safeHomedir(): string | null { try { return os.homedir() } catch { return null } }

/**
 * 规划一次 ACP 启动，返回 stdio 的连接参数；找不到程序或预设/主机/路径不支持返回 null。绑定主机时 host
 * 必须存在且 id 一致、只支持四种远端预设，会话路径是远端机器上的 POSIX 绝对路径（本机进程 cwd 取主目录）；
 * 未绑定时 host 必须不传。sessionCwd 恒为 profile.cwd，model 原样随协议层传递；两者都不进命令行。
 */
export function planLaunch(profile: AcpProfile, host?: AcpHost): AcpConnectionOptions | null {
  if (typeof profile !== "object" || profile === null) return null
  const preset = acpPreset(typeof profile.preset === "string" ? profile.preset : "")
  if (preset === null || !isText(profile.cwd, 4096)) return null
  const model = typeof profile.model === "string" ? profile.model : undefined
  if (model !== undefined && !ACP_MODEL_ID.test(model)) return null

  if (profile.hostId !== undefined) {
    if (typeof profile.hostId !== "string" || profile.hostId === "" || host === undefined || host.id !== profile.hostId) return null
    if (!validateTarget(host) || !preset.remote || !profile.cwd.startsWith("/")) return null
    const home = safeHomedir()
    const wsl = host.kind === "wsl"
    const transport = locateExecutable(wsl ? "wsl" : "ssh", process.env)
    if (home === null || transport === null) return null
    const script = remoteExecScript(preset.command, preset.args)
    const args = wsl ? wslCommandArgs(host.target, script) : sshCommandArgs(host.target, host.port, script)
    return { command: transport, args, cwd: home, env: remoteTransportEnv(process.env, process.platform, wsl), sessionCwd: profile.cwd, ...(model === undefined ? {} : { model }) }
  }

  if (host !== undefined || !isLocalAbsolute(profile.cwd)) return null
  const resolved = resolveCommandFile(preset.command, process.env, process.platform)
  if (resolved === null) return null
  const env = localAgentEnv(preset.id, process.env)
  // codeagent 的 launcher 要安装器写在用户环境变量里的 CLI_INSTALL_DIR；应用启动后才装的进程里没有，按入口所在目录补上。
  if (preset.id === "codeagent" && env.CLI_INSTALL_DIR === undefined && resolved.kind === "direct") env.CLI_INSTALL_DIR = path.dirname(resolved.file)
  const command = resolved.kind === "node" ? process.execPath : resolved.file
  const args = resolved.kind === "node" ? [resolved.js, ...preset.args] : [...preset.args]
  return { command, args, cwd: profile.cwd, env, sessionCwd: profile.cwd, ...(model === undefined ? {} : { model }) }
}