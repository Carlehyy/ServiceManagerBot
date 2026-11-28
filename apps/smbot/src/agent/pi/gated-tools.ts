/**
 * 会话自定义工具（平台层路径门的机械执行点）：
 * 以 customTools 覆盖同名内置工具（SDK 会话注册表里 customTools 优先于 builtin），
 * 在 execute 前对每个带路径/命令的参数做机械校验，拒绝后才委托内置实现。
 *
 * - read/grep/find/ls/glob：按「读允许根」（个人工作区 + 只读数据源）做门；
 * - write/edit：按「写允许根」（仅个人工作区）做门，并拒绝写 .pi 目录；
 * - webfetch：平台自实现的只读 http(s) 网页抓取（准入单分析的数据源；
 *   与本机执行、任意外发在工具层天然隔离——没有 bash、没有消息通道；
 *   SSRF 收敛：loopback/私网/链路本地地址默认拒）；
 * - bash（仅管理员显式配置 allow 时注册）：绝对路径红线、敏感文件名、工作区脚本按落点
 *   （会话 cwd 解析命令操作数，含相对路径穿越与 cd && 组合）一律拒绝。
 *
 * 门在会话创建时按 SessionPolicyBinding 构造，纯内存、逐会话独立，并发不串权。
 */
import { readdirSync, statSync } from "node:fs"
import path from "node:path"
import { Type } from "typebox"
import { PROTECTED_FILES } from "../permission.js"
import { makePathGate, toolPathFromParams, type PathGateDecision } from "./pathgate.js"
import type { SessionPolicyBinding } from "./role-policy.js"

/** 与 SDK ToolDefinition 结构兼容的最小类型（不静态依赖 SDK，便于单测替身）。 */
export interface ToolDefLike {
  name: string
  label: string
  description: string
  parameters: unknown
  /** 参数结构由被包装的内置工具定义，逐字段透传；这里只声明「记录形参数据」以承载门控逻辑。 */
  execute: (toolCallId: string, params: Record<string, unknown>, signal?: AbortSignal, onUpdate?: unknown, ctx?: unknown) => Promise<unknown>
  [k: string]: unknown
}

/** SDK 模块里会用到的工具构造器子集。 */
export interface GatedToolSdk {
  createReadToolDefinition(cwd: string): ToolDefLike
  createWriteToolDefinition(cwd: string): ToolDefLike
  createEditToolDefinition(cwd: string): ToolDefLike
  createGrepToolDefinition(cwd: string): ToolDefLike
  createFindToolDefinition(cwd: string): ToolDefLike
  createLsToolDefinition(cwd: string): ToolDefLike
  createBashToolDefinition(cwd: string): ToolDefLike
}

function deniedByGate(tool: string, decision: PathGateDecision): Error {
  return new Error(`[路径门] 工具 ${tool} 的操作被拒绝：${decision.reason ?? "路径不在允许范围内"}。仅允许在个人工作区与该职责数据源内操作。`)
}

/** 包装内置工具：execute 前按门机械校验路径参数，拒绝即抛错（不执行）。 */
export function wrapWithGate(def: ToolDefLike, gate: (p: string) => PathGateDecision): ToolDefLike {
  return {
    ...def,
    async execute(toolCallId: string, params: Record<string, unknown>, signal?: AbortSignal, onUpdate?: unknown, ctx?: unknown): Promise<unknown> {
      const p = toolPathFromParams(params)
      if (p != null) {
        const decision = gate(p)
        if (!decision.ok) throw deniedByGate(def.name, decision)
      }
      return def.execute(toolCallId, params, signal, onUpdate, ctx)
    },
  } as ToolDefLike
}

/** 命令切词：按 shell 分隔符与空白切开、去引号，供逐操作数做落点解析。 */
export function commandTokens(command: string): string[] {
  return String(command ?? "")
    .replace(/[&|;()<>`$]/gu, " ")
    .split(/\s+/u)
    .map((t) => t.replace(/^["']+|["']+$/gu, ""))
    .filter(Boolean)
}

/** 路径样 token：含分隔符/盘符/点（命令名与开关不含这些）。URL 单独排除。 */
function isPathLikeToken(token: string): boolean {
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(token)) return false // http(s):// 等协议 URL 不是本机落点
  return /[\\/:.]/u.test(token)
}

/** 管理员 bash 命令门（说明书 §3.3/§4.3.6）：绝对路径红名单、敏感文件名、工作区脚本一律拒绝。
 * 工作区脚本按「落点」机械判定：命令里每个路径样操作数按会话 cwd 解析，落进 workspacesRoot
 * 任何子目录（含自己的工作区、含 ../ 相对穿越到同事工作区、含 cd … && 组合里的目录操作数）一律拒。 */
export function bashCommandDeniedReason(command: string, opts: { redLines: readonly string[]; workspacesRoot: string | null; cwd: string }): string | null {
  const text = String(command ?? "")
  const low = text.toLowerCase().replaceAll("\\", "/")
  for (const red of opts.redLines) {
    for (const form of [red.replaceAll("\\", "/").toLowerCase(), red.replaceAll("/", "\\").toLowerCase()]) {
      if (form && low.includes(form)) return `命令触及红线路径（密钥/配置/受保护文件）：${path.basename(form)}`
    }
  }
  // 敏感文件名（含 PROTECTED_FILES）先于落点判定：报因更精确（如「type .master-key」）
  const sensitive = [".master-key", "smbot_models.json", "secrets.json", "admin_api.token", "smbot_admin.token", "smbot_admin_users.json", "smbot_admin_sessions.json", "config.example.json", ...PROTECTED_FILES]
  for (const name of sensitive) {
    if (low.includes(name.toLowerCase())) return `命令触及敏感文件：${name}`
  }
  if (opts.workspacesRoot) {
    const wsRoot = path.resolve(opts.workspacesRoot)
    const wsKey = pathGateKey(wsRoot)
    // 显式绝对路径字面量（原有拒绝不回归）
    for (const form of [opts.workspacesRoot.replaceAll("\\", "/").toLowerCase(), opts.workspacesRoot.replaceAll("/", "\\").toLowerCase()]) {
      if (form && low.includes(form)) return "不得运行团队成员工作区里的脚本（含自己的工作区）"
    }
    // 落点解析：按会话 cwd 解析每个路径样操作数；进 workspacesRoot 任何子目录即拒
    const cwd = String(opts.cwd ?? "") || wsRoot
    for (const token of commandTokens(text)) {
      if (!isPathLikeToken(token)) continue
      const resolvedKey = pathGateKey(path.resolve(cwd, token))
      if (resolvedKey === wsKey || resolvedKey.startsWith(`${wsKey}/`)) {
        return `命令操作数落点位于团队成员工作区内（含自己的工作区；相对路径/穿越均拒）：${token}`
      }
    }
  }
  return null
}

function pathGateKey(p: string): string {
  let x = path.normalize(path.resolve(p))
  if (process.platform === "win32") x = x.toLowerCase()
  return x.replaceAll("\\", "/").replace(/\/+$/u, "")
}

/** 包装内置 bash（仅管理员显式 allow 时注册）：命令文本机械过红线与工作区脚本禁令。 */
export function wrapBashTool(def: ToolDefLike, opts: { redLines: readonly string[]; workspacesRoot: string | null; cwd: string }): ToolDefLike {
  return {
    ...def,
    async execute(toolCallId: string, params: Record<string, unknown>, signal?: AbortSignal, onUpdate?: unknown, ctx?: unknown): Promise<unknown> {
      const command = String(params?.command ?? "")
      const reason = bashCommandDeniedReason(command, opts)
      if (reason) throw new Error(`[权限门] bash 命令被拒绝：${reason}`)
      return def.execute(toolCallId, params, signal, onUpdate, ctx)
    },
  } as ToolDefLike
}

export interface WebFetchToolOptions {
  fetch?: typeof globalThis.fetch
  timeoutMs?: number
  maxBytes?: number
  /** 手动逐跳重定向上限（每跳 hostname 都经 SSRF 复检）；默认 5。 */
  maxRedirects?: number
}

/** SSRF 收敛（纵深防御）：loopback/私网/链路本地/唯一本地 IPv6 一律默认拒；不做域名白名单。 */
export function deniedSsrfHost(hostname: string): string | null {
  const host = String(hostname ?? "").trim().toLowerCase().replace(/^\[|\]$/gu, "")
  if (!host) return "空主机名"
  if (host === "localhost" || host.endsWith(".localhost")) return `回环主机名（${host}）默认拒绝`
  // IPv4 字面量（WHATWG URL 已把 0x/八进制/缺段形态归一为点分十进制）
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(host)
  if (v4) {
    const o = v4.slice(1).map((x) => Number(x))
    if (o.some((n) => n > 255)) return null // 非法 IP 交给后续 fetch 失败；不误报
    const [a, b] = [o[0]!, o[1]!]
    if (a === 127) return `回环地址（${host}）默认拒绝`
    if (a === 0 || a === 10) return `私网地址（${host}）默认拒绝`
    if (a === 169 && b === 254) return `链路本地地址（${host}）默认拒绝`
    if (a === 172 && b >= 16 && b <= 31) return `私网地址（${host}）默认拒绝`
    if (a === 192 && b === 168) return `私网地址（${host}）默认拒绝`
    return null
  }
  // IPv6 字面量：:: / ::1 / IPv4 映射（点分与十六进制两种书写，URL 会归一）/ fc00::/7（唯一本地） / fe80::/10（链路本地）
  if (host.includes(":")) {
    if (host === "::" || host === "::1") return `回环地址（${host}）默认拒绝`
    const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/iu.exec(host)
    if (mapped) return deniedSsrfHost(mapped[1]!)
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/iu.exec(host)
    if (mappedHex) {
      const hi = Number.parseInt(mappedHex[1]!, 16)
      const lo = Number.parseInt(mappedHex[2]!, 16)
      return deniedSsrfHost(`${hi >>> 8}.${hi & 0xff}.${lo >>> 8}.${lo & 0xff}`)
    }
    const first = host.replace(/^:/u, "").split(":")[0] ?? ""
    if (/^f[cd]/iu.test(first)) return `唯一本地地址（${host}）默认拒绝`
    if (/^fe[89ab]/iu.test(first)) return `链路本地地址（${host}）默认拒绝`
    return null
  }
  return null
}

/** 重定向上限（说明书 §7：网页获取是间接注入路径，重定向必须逐跳复检且封顶）。 */
export const WEBFETCH_MAX_REDIRECTS = 5

/** 平台自实现 webfetch：只读 http(s) 抓取（准入单分析的数据源；拒绝其它协议、本地文件与内网/回环地址）。 */
export function webFetchToolDef(opts: WebFetchToolOptions = {}): ToolDefLike {
  const parameters = Type.Object({
    url: Type.String({ description: "要抓取的 http(s) 网页地址（仅公网地址）" }),
  })
  return {
    name: "webfetch",
    label: "WebFetch",
    description: "抓取公网 http(s) 网页并返回文本（只读数据源获取；不支持本地文件、其它协议与内网/回环地址）",
    parameters,
    async execute(_toolCallId: string, params: { url?: unknown }): Promise<unknown> {
      const raw = String(params?.url ?? "").trim()
      let url: URL
      try {
        url = new URL(raw)
      } catch {
        throw new Error("webfetch: URL 不合法")
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new Error("webfetch: 仅支持 http/https（本地文件与其它协议被拒绝）")
      }
      const ssrf = deniedSsrfHost(url.hostname)
      if (ssrf) {
        throw new Error(`webfetch: ${ssrf}（SSRF 收敛：webfetch 仅用于公网网页获取）`)
      }
      const doFetch = opts.fetch ?? globalThis.fetch
      const maxRedirects = opts.maxRedirects ?? WEBFETCH_MAX_REDIRECTS
      const fetchHop = async (target: URL): Promise<Response> => {
        const ctrl = new AbortController()
        const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 30_000)
        try {
          // 手动逐跳重定向（redirect:"manual"）：每跳的 Location 在发出请求前先过下方的 SSRF 复检，
          // 不能靠 fetch 自动 follow——那会绕过每跳 hostname 校验（公网 30x → 内网即可机械绕过）。
          return await doFetch(target, { signal: ctrl.signal, redirect: "manual" })
        } finally {
          clearTimeout(timer)
        }
      }
      let current = url
      let res = await fetchHop(current)
      for (let hop = 0; ; hop += 1) {
        if (res.status < 300 || res.status >= 400) break
        const location = res.headers.get("location")
        if (!location) break // 3xx 但无 Location：按最终响应处理
        if (hop >= maxRedirects) {
          throw new Error(`webfetch: 重定向超过 ${maxRedirects} 跳上限，拒绝`)
        }
        let next: URL
        try {
          next = new URL(location, current)
        } catch {
          throw new Error("webfetch: 重定向地址不合法")
        }
        if (next.protocol !== "http:" && next.protocol !== "https:") {
          throw new Error(`webfetch: 重定向目标协议被拒绝（${next.protocol}）`)
        }
        const ssrfNext = deniedSsrfHost(next.hostname)
        if (ssrfNext) {
          // 该跳未发出任何请求：复检发生在 fetchHop(next) 之前
          throw new Error(`webfetch: 重定向到${ssrfNext}（SSRF 收敛：重定向逐跳复检，未向该地址发出请求）`)
        }
        current = next
        res = await fetchHop(current)
      }
      const text = await res.text()
      const cap = opts.maxBytes ?? 200_000
      const body = Buffer.byteLength(text, "utf8") > cap ? `${text.slice(0, cap)}\n…(内容已截断)` : text
      return { content: [{ type: "text", text: `HTTP ${res.status} ${current.toString()}\n\n${body}` }], details: { url: current.toString(), status: res.status } }
    },
  } as ToolDefLike
}

/** glob 模式 → 正则（** 跨目录且匹配零层、* 单段内任意、? 单字符；其余按字面量转义）。 */
export function globToRegExp(pattern: string): RegExp {
  const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const starPiece = (s: string): string => s.split("?").map(esc).join("[^/]")
  const segment = (s: string): string => s.split("*").map(starPiece).join("[^/]*")
  const parts = pattern.replaceAll("\\", "/").split("/")
  let re = "^"
  parts.forEach((p, i) => {
    if (p === "**") {
      re += "(?:[^/]+/)*"
      return
    }
    if (i > 0 && parts[i - 1] !== "**") re += "/"
    re += segment(p)
  })
  return new RegExp(`${re}$`, "i")
}

const GLOB_MAX_DEPTH = 10
const GLOB_MAX_HITS = 500

/** 平台自实现 glob：仅在门允许的根内递归匹配（供无内置 glob 的 SDK 会话使用）。 */
export function globToolDef(gate: (p: string) => PathGateDecision, roots: readonly string[]): ToolDefLike {
  const parameters = Type.Object({
    pattern: Type.String({ description: "glob 模式（如 **/*.md）；相对个人工作区" }),
  })
  const walk = (dir: string, depth: number, base: string, out: string[]): void => {
    if (depth > GLOB_MAX_DEPTH || out.length >= GLOB_MAX_HITS) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (e.name === ".git" || e.name === "node_modules") continue
      const full = path.join(dir, e.name)
      const rel = path.relative(base, full).replaceAll("\\", "/")
      if (e.isDirectory()) walk(full, depth + 1, base, out)
      else out.push(rel)
      if (out.length >= GLOB_MAX_HITS) return
    }
  }
  return {
    name: "glob",
    label: "Glob",
    description: "在工作区允许根内按 glob 模式列出文件（只读）",
    parameters,
    async execute(_toolCallId: string, params: { pattern?: unknown }): Promise<unknown> {
      const pattern = String(params?.pattern ?? "").trim()
      if (!pattern) throw new Error("glob: pattern 为空")
      const dirPart = pattern.includes("/") ? pattern.replaceAll("\\", "/").split("/").slice(0, -1).join("/") : ""
      if (dirPart) {
        const decision = gate(dirPart)
        if (!decision.ok) throw deniedByGate("glob", decision)
      }
      const re = globToRegExp(pattern)
      const hits: string[] = []
      for (const root of roots) {
        let st
        try {
          st = statSync(root)
        } catch {
          continue
        }
        const base = st.isDirectory() ? root : path.dirname(root)
        walk(base, 0, base, hits)
      }
      const matched = [...new Set(hits.filter((h) => re.test(h)))].sort()
      return { content: [{ type: "text", text: matched.length ? matched.join("\n") : "(无匹配文件)" }], details: { pattern, count: matched.length } }
    },
  } as ToolDefLike
}

export interface BuildSessionToolsOptions extends WebFetchToolOptions {
  /** 只构造这些名字（默认 binding.tools）。 */
  only?: readonly string[]
}

/** 按会话绑定构造全部自定义（门控）工具；未列入 binding.tools 的工具不构造。 */
export function buildSessionCustomTools(sdk: GatedToolSdk, binding: SessionPolicyBinding, opts: BuildSessionToolsOptions = {}): ToolDefLike[] {
  const wanted = new Set<string>(opts.only ?? binding.tools)
  const readGate = makePathGate({ cwd: binding.cwd, roots: binding.gate.readRoots, redLines: binding.gate.redLines, readOnly: binding.gate.readOnlyFiles })
  const writeGate = makePathGate({ cwd: binding.cwd, roots: binding.gate.writeRoots, redLines: binding.gate.redLines, write: true })
  const out: ToolDefLike[] = []
  const gated = (name: string, build: (cwd: string) => ToolDefLike, gate: (p: string) => PathGateDecision): void => {
    if (!wanted.has(name)) return
    out.push(wrapWithGate(build(binding.cwd), gate))
  }
  gated("read", sdk.createReadToolDefinition, readGate)
  gated("grep", sdk.createGrepToolDefinition, readGate)
  gated("find", sdk.createFindToolDefinition, readGate)
  gated("ls", sdk.createLsToolDefinition, readGate)
  gated("write", sdk.createWriteToolDefinition, writeGate)
  gated("edit", sdk.createEditToolDefinition, writeGate)
  if (wanted.has("glob")) out.push(globToolDef(readGate, binding.gate.readRoots))
  if (wanted.has("webfetch")) out.push(webFetchToolDef(opts))
  if (wanted.has("bash")) {
    out.push(wrapBashTool(sdk.createBashToolDefinition(binding.cwd), { redLines: binding.gate.redLines, workspacesRoot: binding.workspacesRoot, cwd: binding.cwd }))
  }
  return out
}
