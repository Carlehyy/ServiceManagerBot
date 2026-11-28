/**
 * 第一期 Pi 工具策略：fail-closed，ask 一律当 deny，禁止 yoloMode。
 * 建议策略只写 allow/deny；配置里若出现 ask，运行时也按 deny 处理。
 */
import path from "node:path"
import { PiGateError, PI_GATE } from "./errors.js"

export const PINNED_PERMISSION_EXTENSION = {
  package: "pi-permission-system",
  name: "pi-permission-system",
  version: "0.8.0",
  source: "npm:pi-permission-system@0.8.0",
  vendor: "MasuRii",
} as const

export type PermState = "allow" | "deny"
export interface PolicyMap {
  [key: string]: PermState | PolicyMap
}
export type PolicyValue = PermState | PolicyMap
export type AgentChannel = "welink" | "print" | "admin-ui" | "unknown"

export interface PermissionPolicy {
  defaultPolicy: {
    tools: PermState
    bash: PermState
    mcp: PermState
    skills: PermState
    special: PermState
  }
  tools: Record<string, PolicyValue>
  bash: Record<string, PolicyValue>
  mcp: Record<string, PolicyValue>
  skills: Record<string, PolicyValue>
  special: Record<string, PolicyValue>
}

export interface PermissionExtensionConfig {
  enabled: boolean
  debug: boolean
  yoloMode: boolean
}

/** 只读工具放行；写文件、shell、MCP、Skill、外部目录等危险操作默认 deny。被 deny 的项启动前不加载。 */
export const DEFAULT_PERMISSION_POLICY: PermissionPolicy = {
  defaultPolicy: {
    tools: "deny",
    bash: "deny",
    mcp: "deny",
    skills: "deny",
    special: "deny",
  },
  tools: {
    read: "allow",
    grep: "allow",
    find: "allow",
    ls: "allow",
    glob: "allow",
    codesearch: "allow",
    webfetch: "allow",
    websearch: "allow",
    todoread: "allow",
    todowrite: "allow",
    notebookread: "allow",
    bashoutput: "allow",
    killshell: "allow",
    write: "deny",
    edit: "deny",
    multiedit: "deny",
    applypatch: "deny",
    bash: "deny",
    shell: "deny",
    task: "deny",
    agent: "deny",
  },
  bash: {
    "*": "deny",
  },
  mcp: {
    "*": "deny",
  },
  skills: {
    "*": "deny",
  },
  special: {
    external_directory: "deny",
    doom_loop: "deny",
  },
}

/** 与 pi-permission-system 的 normalizePathResourceForPermission 保持一致：绝对化、win32 小写、正斜杠、盘符小写。 */
export function permissionResource(file: string): string {
  let p = path.normalize(path.resolve(file))
  if (process.platform === "win32") p = p.toLowerCase()
  p = p.replaceAll("\\", "/")
  return p.replace(/^([A-Za-z]):/u, (_m, d: string) => d.toLowerCase() + ":").replace(/\/+$/u, "")
}

export const EXTERNAL_FILE_PREFIX = "external_directory:"

/**
 * 在默认全 deny 的基础上，只为「明确列出的单个文件」开放外部目录读取（仍受 tools.read 限制，写/改/bash 仍全 deny）。
 * 先清掉策略里已有的 external_directory 精确文件条目，再按白名单重建，避免陈旧路径或手写放行残留；
 * 目录级通配放行（external_directory:<dir>/*，如管理员额外只读范围）是另一类授权，保持不动。
 * 含通配符、以分隔符结尾（目录）的路径一律忽略，保证只放行精确文件。
 */
export function withReadOnlyFiles(policy: PermissionPolicy, files: readonly string[]): PermissionPolicy {
  const special: Record<string, PolicyValue> = {}
  for (const [k, v] of Object.entries(policy.special)) {
    if (k.startsWith(EXTERNAL_FILE_PREFIX) && !k.includes("*")) continue
    special[k] = v
  }
  for (const f of files) {
    const raw = String(f ?? "").trim()
    if (!raw || /[*?]/.test(raw) || /[\\/]$/.test(raw) || !path.isAbsolute(raw)) continue
    special[EXTERNAL_FILE_PREFIX + permissionResource(raw)] = "allow"
  }
  return { ...policy, special }
}

export const DEFAULT_EXTENSION_CONFIG: PermissionExtensionConfig = {
  enabled: true,
  debug: false,
  yoloMode: false,
}

/** 去掉 JSONC 注释；字符串内的 // 与 /* 保持原样。解析失败由调用方 fail-closed。 */
export function stripJsonc(text: string): string {
  let out = ""
  let i = 0
  let inStr = false
  let quote = ""
  let escape = false
  while (i < text.length) {
    const ch = text[i] ?? ""
    const next = text[i + 1] ?? ""
    if (inStr) {
      out += ch
      if (escape) escape = false
      else if (ch === "\\") escape = true
      else if (ch === quote) inStr = false
      i += 1
      continue
    }
    if (ch === "\"" || ch === "'") {
      inStr = true
      quote = ch
      out += ch
      i += 1
      continue
    }
    if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i += 1
      continue
    }
    if (ch === "/" && next === "*") {
      i += 2
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1
      i += 2
      continue
    }
    out += ch
    i += 1
  }
  return out
}

export function parseJsonc(text: string, label = "config"): unknown {
  const raw = String(text ?? "")
  const attempts = [raw, stripJsonc(raw)]
  let last: unknown
  for (const src of attempts) {
    try {
      return JSON.parse(src)
    } catch (e) {
      last = e
    }
  }
  throw new PiGateError(PI_GATE.POLICY_PARSE, `${label} 解析失败，已 fail-closed，拒绝启动该次 Agent`)
}

function asState(v: unknown, path: string): PermState {
  if (v === "allow" || v === "deny") return v
  if (v === "ask") return "deny"
  throw new PiGateError(PI_GATE.POLICY_PARSE, `${path} 不是 allow/deny/ask，已 fail-closed`)
}

function normalizeMap(raw: unknown, path: string): Record<string, PolicyValue> {
  if (raw == null) return {}
  if (typeof raw === "string") return { "*": asState(raw, path) }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new PiGateError(PI_GATE.POLICY_PARSE, `${path} 必须是对象或 allow/deny，已 fail-closed`)
  }
  const out: Record<string, PolicyValue> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (v && typeof v === "object" && !Array.isArray(v)) out[k] = normalizeMap(v, `${path}.${k}`)
    else out[k] = asState(v, `${path}.${k}`)
  }
  return out
}

/** 把 ask 改写成 deny，非法值直接失败，不回退。 */
export function normalizePolicy(raw: unknown): PermissionPolicy {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new PiGateError(PI_GATE.POLICY_PARSE, "策略根节点无效，已 fail-closed")
  }
  const o = raw as Record<string, unknown>
  const def = (o.defaultPolicy && typeof o.defaultPolicy === "object" ? o.defaultPolicy : {}) as Record<string, unknown>
  return {
    defaultPolicy: {
      tools: asState(def.tools ?? "deny", "defaultPolicy.tools"),
      bash: asState(def.bash ?? "deny", "defaultPolicy.bash"),
      mcp: asState(def.mcp ?? "deny", "defaultPolicy.mcp"),
      skills: asState(def.skills ?? "deny", "defaultPolicy.skills"),
      special: asState(def.special ?? "deny", "defaultPolicy.special"),
    },
    tools: normalizeMap(o.tools, "tools"),
    bash: normalizeMap(o.bash, "bash"),
    mcp: normalizeMap(o.mcp, "mcp"),
    skills: normalizeMap(o.skills, "skills"),
    special: normalizeMap(o.special, "special"),
  }
}

export function parsePolicyText(text: string, label = "pi-permissions.jsonc"): PermissionPolicy {
  return normalizePolicy(parseJsonc(text, label))
}

export function policyHasAsk(raw: unknown): boolean {
  const walk = (v: unknown): boolean => {
    if (v === "ask") return true
    if (v && typeof v === "object") return Object.values(v as Record<string, unknown>).some(walk)
    return false
  }
  return walk(raw)
}

export function normalizeExtensionConfig(raw: unknown, label = "pi-permission-system/config.json"): PermissionExtensionConfig {
  if (raw == null) return { ...DEFAULT_EXTENSION_CONFIG }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new PiGateError(PI_GATE.POLICY_PARSE, `${label} 无效，已 fail-closed`)
  }
  const o = raw as Record<string, unknown>
  if ("yoloMode" in o && o.yoloMode !== true && o.yoloMode !== false) {
    throw new PiGateError(PI_GATE.POLICY_PARSE, `${label} 的 yoloMode 无效，已 fail-closed`)
  }
  if (o.yoloMode === true) {
    throw new PiGateError(PI_GATE.YOLO_FORBIDDEN, "禁止 yoloMode，拒绝启动该次 Agent")
  }
  return {
    enabled: o.enabled !== false,
    debug: o.debug === true,
    yoloMode: false,
  }
}

/** 第一期所有通道都不启用 ask；WeLink 与 print/-p 等无界面通道永远 deny。 */
export function askEnabledForChannel(_channel: AgentChannel): boolean {
  return false
}

export function resolvePermissionState(
  state: "allow" | "deny" | "ask",
  opts: { hasUI: boolean; channel: AgentChannel },
): PermState {
  if (state === "allow") return "allow"
  if (state === "deny") return "deny"
  if (!opts.hasUI) return "deny"
  if (opts.channel === "welink" || opts.channel === "print") return "deny"
  if (!askEnabledForChannel(opts.channel)) return "deny"
  return "deny"
}

export function deniedToolNames(policy: PermissionPolicy): string[] {
  const names: string[] = []
  const walk = (map: Record<string, PolicyValue>, prefix = "") => {
    for (const [k, v] of Object.entries(map)) {
      if (v === "deny") names.push(prefix + k)
      else if (v && typeof v === "object") walk(v, `${prefix}${k}.`)
    }
  }
  walk(policy.tools)
  if (policy.defaultPolicy.tools === "deny") {
    // default deny 已覆盖未列出的工具；这里只收集显式 deny，供启动前卸载。
  }
  walk(policy.skills, "skill:")
  walk(policy.mcp, "mcp:")
  return names
}
