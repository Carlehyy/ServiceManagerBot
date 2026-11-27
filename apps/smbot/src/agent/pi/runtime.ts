/**
 * 在受控 PI_CODING_AGENT_DIR 强制加载钉死版本的 MasuRii pi-permission-system。
 * 不能只放项目 .pi/extensions，以免未信任项目时被跳过。
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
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

function installExtension(dest: string, sourceDir: string): void {
  mkdirSync(path.dirname(dest), { recursive: true })
  if (existsSync(dest)) rmSync(dest, { recursive: true, force: true })
  cpSync(sourceDir, dest, { recursive: true })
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
