/**
 * `agentConfig` RPC：读取某个 Agent 运行时在目标机上「用户级、当前生效」的 MCP 与 Skill 配置。
 *
 * 请求只能指定预设，不能指定路径：候选文件由这里按预设硬编码，平台因此无法借这个方法读取任意文件。
 * 配置文件只提取固定的键（MCP server 集合、Skill 的 frontmatter），整份内容不外传——
 * `~/.cac.json` 这类文件里还有企业身份信息，凭据字段（env / headers / token 等）只报「有无」，不报值。
 *
 * 与 `listDirs` 同一套防护：符号链接与目录联接一律不跟、路径必须能通过 `normalizeDirPath`、
 * 文件体积有上限、文件系统访问全部异步（Daemon 的心跳与 RPC 在同一个事件循环里，同步读盘会堵住心跳）。
 */
import { supportsLocalConfig, type LocalConfigPresetId } from "../../smbot/src/agent/acp/presets.js"
import { lstat, readFile, readdir } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
  posixDirectory,
  DAEMON_AGENT_CONFIG_MAX_DESCRIPTION,
  DAEMON_AGENT_CONFIG_MAX_FILE_BYTES,
  DAEMON_AGENT_CONFIG_MAX_MCP,
  DAEMON_AGENT_CONFIG_MAX_NAME,
  DAEMON_AGENT_CONFIG_MAX_SKILLS,
  DAEMON_RPC_ERROR,
  type DaemonAgentConfigResult,
  type DaemonAgentMcpServer,
  type DaemonAgentSkill,
} from "../../smbot/src/agent/acp/daemon-protocol.js"
import { normalizeDirPath, type DirEntryLike } from "./dirs.js"
import type { Logger } from "./log.js"
import { RpcError } from "./rpc.js"

/** 读取配置的处理预算：超时回 daemon_timeout，迟到的结果由分发层丢弃。 */
export const AGENT_CONFIG_TIMEOUT_MS = 15_000
/** 单帧守护：结果远超这个量级说明实现出了问题，裁掉末尾的 Skill 兜底。 */
export const AGENT_CONFIG_MAX_FRAME_BYTES = 512 * 1024

/** 目录条目之外只需要这三项；测试可以造假的。 */
export interface FileStatLike {
  isSymbolicLink(): boolean
  isFile(): boolean
  isDirectory(): boolean
  readonly size: number
}

/** 文件系统与环境访问；默认用真实实现，测试注入假实现（无权限、超大文件、链接、奇怪的用户目录）。 */
export interface AgentConfigOptions {
  platform?: NodeJS.Platform
  readdir?: (dir: string) => Promise<readonly DirEntryLike[]>
  lstat?: (file: string) => Promise<FileStatLike>
  readFile?: (file: string) => Promise<string>
  /** 当前用户目录；默认 `os.homedir()`。 */
  homedir?: () => string
  /** 环境变量；默认 `process.env`。覆盖配置根目录的变量与 Agent 自己用的是同一套。 */
  env?: Record<string, string | undefined>
  /** 成功时最多记一条：预设与条数，不含配置内容。 */
  log?: Logger
  maxFileBytes?: number
  maxFrameBytes?: number
}

interface PresetSpec {
  /** 该运行时是否读取本机 MCP 配置。 */
  mcpSupported: boolean
  /** 覆盖配置根目录的环境变量；未设置时用用户目录下的默认目录。 */
  homeEnv: string
  /** 默认配置根目录（相对用户目录）。 */
  homeSegments: readonly string[]
  /** MCP server 集合在配置里的键路径；不读本机 MCP 的运行时为空。 */
  mcpKeyPath: readonly string[]
  /** MCP 配置文件；不读本机 MCP 的运行时返回 null。 */
  mcpFile: (root: string) => string | null
  skillDir: (root: string) => string
  /** 配置来源的固定说明；不含绝对路径。 */
  mcpSource: string | null
  skillSource: string
}

/**
 * 支持本机配置的预设布局。路径语义来自对各 ACP 服务端实现的核对：
 * - ZCode：`session/new` 不带 mcpServers 时，后端自己加载 `~/.zcode/cli/config.json` 的 `mcp.servers`；Skill 扫 `~/.zcode/skills`。
 * - CodeAgent 3.x：MCP 来自 `~/.cac.json` 的 `mcpServers`（尊重 enabled）；Skill 扫 `~/.cac/skills`。
 *   注意 `~/.config/opencode` 是旧分支，与 3.x 无关，这里一律不读。
 * - DeepSeek Harness：实现不读任何本机 MCP 配置（只有平台注入的才生效），因此 mcpSupported 为 false；Skill 扫 `~/.dsh/skills`。
 */
const PRESETS: Readonly<Record<LocalConfigPresetId, PresetSpec>> = {
  zcode: {
    mcpSupported: true,
    homeEnv: "ZCODE_HOME",
    homeSegments: [".zcode"],
    mcpKeyPath: ["mcp", "servers"],
    mcpFile: (root) => joinConfig(root, "cli", "config.json"),
    skillDir: (root) => joinConfig(root, "skills"),
    mcpSource: "用户目录下的 .zcode\\cli\\config.json",
    skillSource: "用户目录下的 .zcode\\skills",
  },
  codeagent: {
    mcpSupported: true,
    homeEnv: "CODEAGENT3_CONFIG_DIR",
    homeSegments: [".cac"],
    mcpKeyPath: ["mcpServers"],
    // CodeAgent 的 MCP 配置是配置根的兄弟文件：配置根 `~/.cac` 对应 `~/.cac.json`。
    mcpFile: (root) => `${root}.json`,
    skillDir: (root) => joinConfig(root, "skills"),
    mcpSource: "用户目录下的 .cac.json",
    skillSource: "用户目录下的 .cac\\skills",
  },
  deepseek: {
    mcpSupported: false,
    homeEnv: "DSH_HOME",
    homeSegments: [".dsh"],
    mcpKeyPath: [],
    mcpFile: () => null,
    skillDir: (root) => joinConfig(root, "skills"),
    mcpSource: null,
    skillSource: "用户目录下的 .dsh\\skills",
  },
}

/** 凭据类字段名（小写比较）：命中只报「有」，绝不取值。 */
const SECRET_KEYS: ReadonlySet<string> = new Set([
  "env", "environment", "headers", "header", "token", "tokens", "apikey", "api_key", "authorization",
  "auth", "password", "passwd", "secret", "secrets", "credential", "credentials", "cookie", "cookies", "bearer",
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** 默认读文本：显式指定 utf8，避免拿到 Buffer。 */
function readTextFile(file: string): Promise<string> {
  return readFile(file, "utf8")
}

function readDirectory(dir: string): Promise<readonly DirEntryLike[]> {
  return readdir(dir, { withFileTypes: true })
}

function clampText(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value
}

function mapError(error: unknown, what: string): RpcError {
  if (error instanceof RpcError) return error
  const code = typeof error === "object" && error !== null ? (error as NodeJS.ErrnoException).code : undefined
  switch (code) {
    case "ENOENT":
    case "ENOTDIR":
      return new RpcError(DAEMON_RPC_ERROR.NOT_FOUND, `${what}不存在`)
    case "EPERM":
    case "EACCES":
      return new RpcError(DAEMON_RPC_ERROR.ACCESS_DENIED, `无权读取${what}`)
    case "ENAMETOOLONG":
      return new RpcError(DAEMON_RPC_ERROR.INVALID_PATH, "路径过长")
    default:
      return new RpcError(DAEMON_RPC_ERROR.FAILED, `读取${what}失败${code === undefined ? "" : `（${code}）`}`)
  }
}

function joinConfig(root: string, ...parts: string[]): string {
  return (root.startsWith("/") ? path.posix : path.win32).join(root, ...parts)
}

function configPath(value: string) {
  return value.startsWith("/") ? posixDirectory(value) : normalizeDirPath(value)
}

/** 配置根：优先用 Agent 自己认的环境变量，否则用用户目录下的默认目录；不是合法绝对路径就拒绝。 */
function resolveRoot(spec: PresetSpec, options: AgentConfigOptions): string | null {
  const env = options.env ?? process.env
  const fromEnv = env[spec.homeEnv]
  const raw = typeof fromEnv === "string" && fromEnv.trim().length > 0
    ? fromEnv.trim()
    : joinConfig((options.homedir ?? os.homedir)(), ...spec.homeSegments)
  return (options.platform ?? process.platform) === "win32" ? normalizeDirPath(raw) : posixDirectory(raw)
}

/**
 * 读一个 JSON 配置文件：链接不跟、不是普通文件按不存在处理、体积超限直接拒。
 * 解析失败按读取失败返回，而不是当成「没有配置」——那会让界面给出错误结论。
 */
async function readJsonFile(file: string, options: AgentConfigOptions, maxFileBytes: number): Promise<unknown | null> {
  let stat: FileStatLike
  try {
    stat = await (options.lstat ?? lstat)(file)
  } catch (error) {
    const code = typeof error === "object" && error !== null ? (error as NodeJS.ErrnoException).code : undefined
    // 文件不存在是常态（用户还没配过 MCP），不是失败：按「没找到」处理。
    if (code === "ENOENT" || code === "ENOTDIR") return null
    throw error
  }
  // 符号链接一律不跟：配置根之外的链接会把读取带出预期范围。
  if (stat.isSymbolicLink() || !stat.isFile()) return null
  if (stat.size > maxFileBytes) {
    throw new RpcError(DAEMON_RPC_ERROR.TOO_LARGE, `配置文件超过 ${maxFileBytes} 字节`)
  }
  const text = await (options.readFile ?? readTextFile)(file)
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  try {
    return JSON.parse(body)
  } catch {
    throw new RpcError(DAEMON_RPC_ERROR.FAILED, "配置文件不是有效的 JSON")
  }
}

/** 按键路径取出 server 集合；任何一层缺失或形状不对都按「没有配置」处理。 */
function pickServers(config: unknown, keyPath: readonly string[]): Record<string, unknown> | null {
  let node: unknown = config
  for (const key of keyPath) {
    if (!isRecord(node) || !Object.prototype.hasOwnProperty.call(node, key)) return null
    node = node[key]
  }
  return isRecord(node) ? node : null
}

/**
 * 命令名或 URL 的主机部分。参数、路径、查询串与凭据一律不返回：
 * `command` 只取首个可执行文件的文件名，`url` 只取主机（含端口）。
 */
function safeTarget(raw: Record<string, unknown>): string | null {
  if (typeof raw.url === "string") {
    try {
      const url = new URL(raw.url)
      return clampText(url.host, DAEMON_AGENT_CONFIG_MAX_NAME) || null
    } catch {
      return null
    }
  }
  const command = Array.isArray(raw.command) ? raw.command[0] : raw.command
  if (typeof command !== "string" || command.trim().length === 0) return null
  const name = path.win32.basename(command.trim().replaceAll("/", "\\"))
  return name.length > 0 ? clampText(name, DAEMON_AGENT_CONFIG_MAX_NAME) : null
}

/** 配置里是否带凭据类字段：只报有无。URL 带查询串或用户信息也算。 */
function detectSecrets(raw: Record<string, unknown>): boolean {
  for (const key of Object.keys(raw)) {
    if (SECRET_KEYS.has(key.toLowerCase())) return true
  }
  if (typeof raw.url === "string") {
    try {
      const url = new URL(raw.url)
      if (url.search !== "" || url.username !== "" || url.password !== "") return true
    } catch {
      // URL 解析失败时按无凭据处理：值本身不会被返回。
    }
  }
  return false
}

function toServer(name: string, raw: unknown): DaemonAgentMcpServer | null {
  if (!isRecord(raw)) return null
  const transport = typeof raw.type === "string" && raw.type.trim().length > 0
    ? clampText(raw.type.trim(), DAEMON_AGENT_CONFIG_MAX_NAME)
    : null
  // enabled 与旧写法 enable 都认；两者都缺省视为启用。
  const enabled = raw.enabled !== false && raw.enable !== false
  return { name: clampText(name, DAEMON_AGENT_CONFIG_MAX_NAME), transport, enabled, target: safeTarget(raw), hasSecrets: detectSecrets(raw) }
}

function toServers(config: unknown, keyPath: readonly string[]): DaemonAgentMcpServer[] {
  const servers = pickServers(config, keyPath)
  if (servers === null) return []
  const result: DaemonAgentMcpServer[] = []
  for (const [name, raw] of Object.entries(servers)) {
    if (name.length === 0) continue
    const server = toServer(name, raw)
    if (server === null) continue
    result.push(server)
    if (result.length >= DAEMON_AGENT_CONFIG_MAX_MCP) break
  }
  // 不区分大小写升序：同名时按原始字符串排，保证两次读取的顺序一致。
  result.sort((a, b) => {
    const left = a.name.toLowerCase()
    const right = b.name.toLowerCase()
    if (left !== right) return left < right ? -1 : 1
    return a.name === b.name ? 0 : a.name < b.name ? -1 : 1
  })
  return result
}

/** 只解析开头的 YAML frontmatter，取单行的 `key: value`；多行块状写法取不到就按缺省处理。 */
function parseFrontmatter(text: string): Record<string, string> {
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  if (!body.startsWith("---")) return {}
  const end = body.indexOf("\n---", 3)
  if (end === -1) return {}
  const fields: Record<string, string> = {}
  for (const line of body.slice(3, end).split(/\r?\n/)) {
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line)
    if (match === null) continue
    let value = match[2]!.trim()
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1)
    }
    fields[match[1]!.toLowerCase()] = value
  }
  return fields
}

async function readSkill(dir: string, entryName: string, options: AgentConfigOptions, maxFileBytes: number): Promise<DaemonAgentSkill | null> {
  const file = joinConfig(dir, entryName, "SKILL.md")
  let stat: FileStatLike
  try {
    stat = await (options.lstat ?? lstat)(file)
  } catch {
    // 目录里没有 SKILL.md 就不算一个 Skill：跳过，不让整次读取失败。
    return null
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > maxFileBytes) return null
  let text: string
  try {
    text = await (options.readFile ?? readTextFile)(file)
  } catch {
    return null
  }
  const fields = parseFrontmatter(text)
  const name = fields.name?.trim()
  const description = fields.description?.trim()
  return {
    name: clampText(name !== undefined && name.length > 0 ? name : entryName, DAEMON_AGENT_CONFIG_MAX_NAME),
    description: description !== undefined && description.length > 0 ? clampText(description, DAEMON_AGENT_CONFIG_MAX_DESCRIPTION) : null,
    modelInvocable: fields["disable-model-invocation"] !== "true",
    userInvocable: fields["user-invocable"] !== "false",
  }
}

async function toSkills(dir: string, options: AgentConfigOptions, maxFileBytes: number): Promise<{ found: boolean; skills: DaemonAgentSkill[] }> {
  let raw: readonly DirEntryLike[]
  try {
    raw = await (options.readdir ?? readDirectory)(dir)
  } catch (error) {
    const code = typeof error === "object" && error !== null ? (error as NodeJS.ErrnoException).code : undefined
    // 目录不存在是常态（用户还没装任何 Skill），不是失败。
    if (code === "ENOENT" || code === "ENOTDIR") return { found: false, skills: [] }
    throw mapError(error, "Skill 目录")
  }
  const names = raw
    // 符号链接与目录联接在 Dirent 里是链接而不是目录：自然被排除，不跟出当前目录。
    .filter((entry) => entry.isDirectory() && entry.name.length > 0 && !entry.name.startsWith("$"))
    .map((entry) => entry.name)
    .filter((name) => configPath(joinConfig(dir, name)) !== null)
    .sort((a, b) => {
      const left = a.toLowerCase()
      const right = b.toLowerCase()
      if (left !== right) return left < right ? -1 : 1
      return a === b ? 0 : a < b ? -1 : 1
    })
  const skills: DaemonAgentSkill[] = []
  for (const name of names) {
    if (skills.length >= DAEMON_AGENT_CONFIG_MAX_SKILLS) break
    const skill = await readSkill(dir, name, options, maxFileBytes)
    if (skill !== null) skills.push(skill)
  }
  return { found: true, skills }
}

/** 单帧守护：结果超限时从末尾裁 Skill（至少保留一条）。条数与字段长度已有上限，这里只是兜底。 */
function fitFrame(result: DaemonAgentConfigResult, maxBytes: number): void {
  while (result.skills.length > 1 && Buffer.byteLength(JSON.stringify(result), "utf8") > maxBytes) {
    result.skills.pop()
  }
}

/**
 * `agentConfig` RPC：按预设读取目标机用户级的 MCP 与 Skill 配置。
 * 参数只认登记表里自己的预设名；`constructor` 这类原型链上的名字不是预设。
 */
export async function agentConfig(params: unknown, options: AgentConfigOptions = {}): Promise<DaemonAgentConfigResult> {
  if (!isRecord(params) || typeof params.preset !== "string") {
    throw new RpcError(DAEMON_RPC_ERROR.FAILED, "agentConfig 参数无效")
  }
  const preset = params.preset
  if (!supportsLocalConfig(preset)) throw new RpcError(DAEMON_RPC_ERROR.NOT_ALLOWED, "该预设没有可读取的本机配置")
  const spec = PRESETS[preset]

  const startedAt = Date.now()
  const maxFileBytes = options.maxFileBytes ?? DAEMON_AGENT_CONFIG_MAX_FILE_BYTES
  const root = resolveRoot(spec, options)
  // 根目录不可用（环境变量指向了非法路径）时如实回报「找不到」，不猜一个默认位置去读。
  const source = (label: string) => (options.platform ?? process.platform) === "win32" ? label : label.replaceAll("\\", "/")
  const result: DaemonAgentConfigResult = {
    preset,
    mcpSupported: spec.mcpSupported,
    mcpFound: false,
    mcpSource: spec.mcpSource && source(spec.mcpSource),
    mcp: [],
    skillFound: false,
    skillSource: source(spec.skillSource),
    skills: [],
  }
  if (root !== null) {
    const mcpFile = spec.mcpFile(root)
    if (spec.mcpSupported && mcpFile !== null && configPath(mcpFile) !== null) {
      try {
        const config = await readJsonFile(mcpFile, options, maxFileBytes)
        if (config !== null) {
          result.mcpFound = true
          result.mcp = toServers(config, spec.mcpKeyPath)
        }
      } catch (error) {
        throw mapError(error, "MCP 配置文件")
      }
    }
    const skillDir = spec.skillDir(root)
    if (configPath(skillDir) !== null) {
      const skills = await toSkills(skillDir, options, maxFileBytes)
      result.skillFound = skills.found
      result.skills = skills.skills
    }
  }
  fitFrame(result, options.maxFrameBytes ?? AGENT_CONFIG_MAX_FRAME_BYTES)
  if (options.log !== undefined) {
    // 只记预设与条数：配置内容可能带项目或客户信息。
    options.log.info("agent-config", `读取配置 preset=${preset} mcp=${result.mcp.length} skills=${result.skills.length} 耗时=${Date.now() - startedAt}ms`)
  }
  return result
}
