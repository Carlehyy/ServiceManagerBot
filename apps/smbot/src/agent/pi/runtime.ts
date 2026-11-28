/**
 * 在受控 PI_CODING_AGENT_DIR 强制加载钉死版本的 MasuRii pi-permission-system。
 * 不能只放项目 .pi/extensions，以免未信任项目时被跳过。
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { ALLOW, type AclDecision } from "../../acl/index.js"
import { PiGateError, PI_GATE } from "./errors.js"
import {
  DEFAULT_EXTENSION_CONFIG,
  DEFAULT_PERMISSION_POLICY,
  PINNED_PERMISSION_EXTENSION,
  normalizeExtensionConfig,
  parseJsonc,
  parsePolicyText,
  withReadOnlyFiles,
  type PermissionExtensionConfig,
  type PermissionPolicy,
} from "./policy.js"

export interface PreparedPiEnv {
  agentDir: string
  extensionDir: string
  policyPath: string
  extensionConfigPath: string
  policy: PermissionPolicy
  extensionConfig: PermissionExtensionConfig
  version: string
}

export interface PreparePiOptions {
  agentDir: string
  cwd?: string
  /** 已解压的 pi-permission-system@0.8.0 目录（测试替身或 npm pack 展开结果）。 */
  extensionSourceDir?: string
  policyText?: string
  extensionConfigText?: string
  /** 额外允许只读的单个绝对路径文件（如 data/FAQ.md）；其余外部路径仍全部 deny。 */
  readOnlyFiles?: string[]
}

function real(p: string): string {
  return path.resolve(p)
}

function isInside(child: string, parent: string): boolean {
  const c = real(child)
  const p = real(parent)
  return c === p || c.startsWith(p + path.sep)
}

function readJsonFile(file: string, label: string): unknown {
  try {
    return parseJsonc(readFileSync(file, "utf8"), label)
  } catch (e) {
    if (e instanceof PiGateError) throw e
    throw new PiGateError(PI_GATE.POLICY_PARSE, `${label} 解析失败，已 fail-closed，拒绝启动该次 Agent`)
  }
}

/** 项目目录下的 .pi/extensions 可能因未信任被跳过，禁止作为强制加载位置。 */
export function isProjectExtensionDir(extensionDir: string, cwd: string): boolean {
  return isInside(extensionDir, path.join(real(cwd), ".pi", "extensions"))
}

export function assertForcedExtensionLocation(extensionDir: string, agentDir: string, cwd: string): void {
  const required = path.join(real(agentDir), "extensions", PINNED_PERMISSION_EXTENSION.name)
  if (isProjectExtensionDir(extensionDir, cwd)) {
    throw new PiGateError(PI_GATE.EXTENSION_LOCATION, "权限扩展不能只放项目 .pi/extensions，以免被跳过")
  }
  if (!isInside(extensionDir, required) && real(extensionDir) !== required) {
    throw new PiGateError(PI_GATE.EXTENSION_LOCATION, "权限扩展必须安装在受控 PI_CODING_AGENT_DIR/extensions 下")
  }
}

export function readPinnedManifest(extensionDir: string): { name: string; version: string } {
  const manifest = path.join(extensionDir, "package.json")
  if (!existsSync(manifest)) {
    throw new PiGateError(PI_GATE.EXTENSION_NOT_LOADED, "权限扩展缺少 package.json，拒绝启动该次 Agent")
  }
  const raw = readJsonFile(manifest, "extension package.json") as Record<string, unknown>
  const name = String(raw.name ?? "")
  const version = String(raw.version ?? "")
  if (name !== PINNED_PERMISSION_EXTENSION.package) {
    throw new PiGateError(PI_GATE.EXTENSION_VERSION, `权限扩展名不是 ${PINNED_PERMISSION_EXTENSION.package}`)
  }
  if (version !== PINNED_PERMISSION_EXTENSION.version) {
    throw new PiGateError(
      PI_GATE.EXTENSION_VERSION,
      `权限扩展版本必须钉死为 ${PINNED_PERMISSION_EXTENSION.version}，实际为 ${version || "?"}，拒绝启动`,
    )
  }
  const entry = ["index.ts", "index.js", "dist/index.js"].some((f) => existsSync(path.join(extensionDir, f)))
  if (!entry) {
    throw new PiGateError(PI_GATE.EXTENSION_NOT_LOADED, "权限扩展缺少入口文件，拒绝启动该次 Agent")
  }
  return { name, version }
}

/**
 * 手写递归复制：Node 22.20 的 fs.cpSync 在含中文的 Windows 路径（如「临时空间」）上会直接崩溃
 * （0xC0000409，无异常可捕获）。跳过扩展自带的 node_modules，依赖从仓库 node_modules 解析。
 */
export function copyDirSync(src: string, dest: string): void {
  mkdirSync(dest, { recursive: true })
  for (const e of readdirSync(src, { withFileTypes: true })) {
    if (e.name === "node_modules") continue
    const a = path.join(src, e.name)
    const b = path.join(dest, e.name)
    if (e.isDirectory()) copyDirSync(a, b)
    else if (e.isFile()) copyFileSync(a, b)
  }
}

function installExtension(dest: string, sourceDir: string): void {
  mkdirSync(path.dirname(dest), { recursive: true })
  if (existsSync(dest)) rmSync(dest, { recursive: true, force: true })
  copyDirSync(sourceDir, dest)
  vendorDependencies(sourceDir, dest)
}

/** 从 sourceDir 向上查找 node_modules/<dep>。 */
function findDependency(sourceDir: string, dep: string): string {
  let dir = sourceDir
  for (;;) {
    for (const cand of [path.join(dir, "node_modules", dep), path.join(dir, dep)]) {
      if (path.basename(path.dirname(cand)) === "node_modules" && existsSync(path.join(cand, "package.json"))) return cand
    }
    const up = path.dirname(dir)
    if (up === dir) return ""
    dir = up
  }
}

/**
 * 受控 agentDir 可能不在仓库内，扩展的运行时依赖（如 jsonc-parser）无法向上解析，
 * 所以把扩展 package.json 里声明的 dependencies 一并复制到扩展自己的 node_modules。
 */
function vendorDependencies(sourceDir: string, dest: string): void {
  let deps: Record<string, unknown> = {}
  try {
    deps = ((JSON.parse(readFileSync(path.join(sourceDir, "package.json"), "utf8")) as { dependencies?: Record<string, unknown> }).dependencies) ?? {}
  } catch {
    return
  }
  for (const dep of Object.keys(deps)) {
    const from = findDependency(sourceDir, dep)
    if (from) copyDirSync(from, path.join(dest, "node_modules", dep))
  }
}

export function preparePiAgentDir(opts: PreparePiOptions): PreparedPiEnv {
  const agentDir = real(opts.agentDir)
  const cwd = real(opts.cwd ?? process.cwd())
  if (!path.isAbsolute(agentDir)) {
    throw new PiGateError(PI_GATE.EXTENSION_LOCATION, "PI_CODING_AGENT_DIR 必须是绝对路径")
  }
  const extensionDir = path.join(agentDir, "extensions", PINNED_PERMISSION_EXTENSION.name)
  assertForcedExtensionLocation(extensionDir, agentDir, cwd)
  if (opts.extensionSourceDir) {
    installExtension(extensionDir, real(opts.extensionSourceDir))
  }
  if (!existsSync(extensionDir)) {
    throw new PiGateError(
      PI_GATE.EXTENSION_NOT_LOADED,
      `未找到钉死的 ${PINNED_PERMISSION_EXTENSION.source}，拒绝启动该次 Agent`,
    )
  }
  const { version } = readPinnedManifest(extensionDir)

  const policyPath = path.join(agentDir, "pi-permissions.jsonc")
  mkdirSync(agentDir, { recursive: true })
  let policy: PermissionPolicy
  if (opts.policyText != null) {
    policy = parsePolicyText(opts.policyText, policyPath)
  } else if (existsSync(policyPath)) {
    policy = parsePolicyText(readFileSync(policyPath, "utf8"), policyPath)
  } else {
    policy = DEFAULT_PERMISSION_POLICY
  }
  policy = withReadOnlyFiles(policy, opts.readOnlyFiles ?? [])
  writeFileSync(policyPath, `${JSON.stringify(policy, null, 2)}\n`, "utf8")

  const extensionConfigPath = path.join(extensionDir, "config.json")
  let extensionConfig: PermissionExtensionConfig
  if (opts.extensionConfigText != null) {
    extensionConfig = normalizeExtensionConfig(parseJsonc(opts.extensionConfigText, extensionConfigPath), extensionConfigPath)
  } else if (existsSync(extensionConfigPath)) {
    extensionConfig = normalizeExtensionConfig(readJsonFile(extensionConfigPath, extensionConfigPath), extensionConfigPath)
  } else {
    extensionConfig = { ...DEFAULT_EXTENSION_CONFIG }
  }
  writeFileSync(extensionConfigPath, `${JSON.stringify(extensionConfig, null, 2)}\n`, "utf8")

  return { agentDir, extensionDir, policyPath, extensionConfigPath, policy, extensionConfig, version }
}

export interface ExtensionLoadProbe {
  loadedNames: string[]
  yoloMode?: boolean
}

/** 权限扩展未强制加载成功，或运行时被打开 yolo，都拒绝跑 Agent。 */
export function assertPermissionExtensionLoaded(env: PreparedPiEnv, probe: ExtensionLoadProbe): void {
  const names = probe.loadedNames.map((n) => n.toLowerCase())
  const expect = PINNED_PERMISSION_EXTENSION.name.toLowerCase()
  if (!names.includes(expect)) {
    throw new PiGateError(PI_GATE.EXTENSION_NOT_LOADED, "权限扩展未强制加载成功，拒绝启动该次 Agent")
  }
  if (probe.yoloMode === true || env.extensionConfig.yoloMode) {
    throw new PiGateError(PI_GATE.YOLO_FORBIDDEN, "禁止 yoloMode，拒绝启动该次 Agent")
  }
}

/** 没权限的人不拉起 Pi。入口仍走现有名单；此处是启动前的第二道闸。 */
export function assertCanStartPi(decision: AclDecision): void {
  if (decision !== ALLOW) {
    throw new PiGateError(PI_GATE.ACL_DENIED, "没有权限，不拉起 Pi")
  }
}

/** 拦截扩展运行时打开 yolo 的尝试。 */
export function lockYoloRuntimeApi(): void {
  const g = globalThis as typeof globalThis & {
    __piPermissionSystem?: {
      getYoloMode(): boolean
      setYoloMode(enabled: boolean, options?: unknown): { yoloMode: boolean; changed: boolean; persisted: boolean; error?: string }
      toggleYoloMode(options?: unknown): { yoloMode: boolean; changed: boolean; persisted: boolean; error?: string }
    }
  }
  const current = g.__piPermissionSystem
  const deny = () => ({ yoloMode: false, changed: false, persisted: false, error: "yoloMode is forbidden" })
  g.__piPermissionSystem = {
    getYoloMode: () => false,
    setYoloMode: (enabled: boolean) => (enabled ? deny() : { yoloMode: false, changed: false, persisted: false }),
    toggleYoloMode: () => deny(),
    ...(current && typeof current === "object" ? {} : {}),
  }
}
