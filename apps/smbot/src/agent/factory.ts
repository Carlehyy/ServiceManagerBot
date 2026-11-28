/**
 * Agent 装配：按配置选择后端，密钥只从环境变量或 eabot_config/secrets.json 运行时读取。
 * Pi 接替原 CodeAgent 的位置，是默认后端：
 * - 未配置 / auto：http 三件套齐全时走 http，否则走 Pi。
 * - pi / sdk / print：一律走 Pi（现网 agent_backend=sdk 的旧配置映射到 Pi）。
 * - codeagent：显式回退开关，沿用旧 sdk（注入 Runtime）→ -p 的逻辑。
 * - http：只走 http；none 关闭。
 * Pi 权限门失败或模型未配置返回 NullAgent / 拒绝该次请求，不自动回落 CodeAgent，也不回退到 ask。
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { CONFIG_DIR_NAME, DATA_FILE_DEFAULTS } from "../paths.js"
import { log } from "../logger.js"
import { HttpAgent, NullAgent, PrintAgent, type AgentClient, type FetchLike } from "./clients.js"
import { ConcurrencyGate } from "./gate.js"
import { codeagentEnv, runCmd, type CommandRunner } from "./runner.js"
import type { AgentSessionStore } from "./session-store.js"
import { SdkAgent, type SdkRuntime } from "./sdk.js"
import { FallbackAgent } from "./fallback.js"
import { PiAgent, PiGateError, SdkPiRuntime, loadModelConfig, preparePiAgentDir, resolvePiAgentDir, resolveTeamWorkspaceRoot, supersetPermissionPolicy, normalizeRolePolicyConfig, defaultSessionPolicyBinder, bindSessionPolicy, type PiRuntime } from "./pi/index.js"

export interface AgentFactoryInput {
  baseDir: string
  config: Record<string, unknown>
  env?: NodeJS.ProcessEnv
  store: AgentSessionStore | null
  callbackPort: number
  runner?: CommandRunner
  fetch?: FetchLike
  exists?: (p: string) => boolean
  /** Pi 额外允许只读的单个文件（装配层传入 handler 实际使用的 FAQ 路径）；缺省取 data/FAQ.md。 */
  readOnlyFiles?: string[]
  /** 测试或显式注入的 SDK 运行时（已 start）。未注入则 SDK 后端回落 print。 */
  sdkRuntime?: SdkRuntime
  /** 测试或显式注入的 Pi 运行时。backend=pi 且未注入时拒绝启动该次 Agent。 */
  piRuntime?: PiRuntime
  /** 钉死的 pi-permission-system@0.8.0 解压目录（隔离测试或预置安装源）。 */
  piExtensionSourceDir?: string
}

function ensureDir(dir: string): string {
  mkdirSync(dir, { recursive: true })
  return dir
}

export function readSecret(baseDir: string, key: string): string {
  const p = path.join(baseDir, CONFIG_DIR_NAME, "secrets.json")
  if (!existsSync(p)) return ""
  try {
    const v = (JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>)[key]
    return typeof v === "string" ? v : ""
  } catch {
    return ""
  }
}

export function buildPrintAgent(input: AgentFactoryInput): PrintAgent | NullAgent {
  const env = input.env ?? process.env
  const cfg = input.config
  const exists = input.exists ?? existsSync
  const codeagent = String(env.SMBOT_CODEAGENT || cfg.codeagent || "")
  if (!codeagent || !exists(codeagent)) return new NullAgent("agent_not_configured")
  return new PrintAgent({
    codeagent,
    runner: input.runner ?? runCmd,
    cwd: String(cfg.codeagent_cwd || "") || input.baseDir,
    env: codeagentEnv(env, { caCert: String(cfg.codeagent_ca_cert || ""), callbackPort: input.callbackPort }),
  }, input.store, new ConcurrencyGate(1))
}

function absOrJoin(baseDir: string, p: string): string {
  return path.isAbsolute(p) ? p : path.join(baseDir, p)
}

function buildPiAgent(input: AgentFactoryInput): AgentClient {
  const env = input.env ?? process.env
  const cfg = input.config
  const agentDir = resolvePiAgentDir(input.baseDir, cfg, env)
  const exists = input.exists ?? existsSync
  const bundled = path.join(input.baseDir, "node_modules", "pi-permission-system")
  const src = input.piExtensionSourceDir
    || String(env.SMBOT_PI_PERMISSION_SOURCE || cfg.pi_permission_source || "")
    || (existsSync(path.join(bundled, "package.json")) ? bundled : "")
  // FAQ 等只读单文件（与 handlers 的 faq_path 同一来源；隔离模式可能含两份路径）。
  const readOnlyFiles = input.readOnlyFiles ?? [absOrJoin(input.baseDir, String(cfg.faq_path || DATA_FILE_DEFAULTS.faq))]
  // 管理员交办的额外只读范围：pi_cwd > source_repo（业务源码区）；都没有则无额外范围。
  const legacyRaw = String(cfg.pi_cwd || cfg.source_repo || "")
  const legacyCwd = legacyRaw && exists(legacyRaw) ? legacyRaw : ""
  const roleCfg = normalizeRolePolicyConfig(cfg)
  for (const w of roleCfg.warnings) log("agent", `[角色策略] ${w}`)
  const piWorkspace = path.join(agentDir, "workspace")
  try {
    // 装配期即校验团队工作区根（如指向 eabot_config 凭据目录则权限门失败，不回落 CodeAgent）
    resolveTeamWorkspaceRoot(input.baseDir, agentDir, cfg)
    const prepared = preparePiAgentDir({
      agentDir,
      cwd: input.baseDir,
      extensionSourceDir: src || undefined,
      // 共享策略文件只承载静态超集（所有角色允许项的并集 + FAQ 单文件只读）；
      // 按角色/按人的收紧全部由逐会话绑定（SessionPolicyBinding）完成，绝不改写这份文件切换角色（并发会串权）。
      policyText: JSON.stringify(supersetPermissionPolicy({
        baseDir: input.baseDir,
        readOnlyFiles,
        legacyCwds: legacyCwd ? [legacyCwd] : [],
        adminBash: roleCfg.adminBash,
      })),
      readOnlyFiles,
    })
    // 按角色×工号逐会话绑定（cwd=个人工作区、工具白名单、工具层路径门）；绑定失败 fail-closed。
    const bindPolicy = (o: { role: "admin" | "team" | "guest"; requesterId: string }) =>
      bindSessionPolicy({
        role: o.role,
        requesterId: o.requesterId,
        baseDir: input.baseDir,
        agentDir,
        config: cfg,
        readOnlyFiles,
        legacyCwd,
      })
    const runtime = input.piRuntime ?? new SdkPiRuntime({
      cwd: legacyCwd || ensureDir(piWorkspace),
      loadModels: () => loadModelConfig(input.baseDir),
      sessionPolicy: defaultSessionPolicyBinder({ agentDir, baseDir: input.baseDir, config: cfg, readOnlyFiles, legacyCwd }),
    })
    log("agent", `后端: pi（权限扩展 ${prepared.version} 已强制加载到 ${prepared.extensionDir}；会话策略按角色×工号逐会话绑定）`)
    return new PiAgent({
      env: prepared,
      runtime,
      store: input.store,
      gate: new ConcurrencyGate(Math.max(1, Number(cfg.agent_global_slots ?? 3) || 3)),
      bindPolicy,
    })
  } catch (e) {
    const code = e instanceof PiGateError ? e.code : "pi_gate_failed"
    log("agent", `Pi 权限门未通过，拒绝启动 Agent，不回落: ${code} ${String(e)}`)
    return new NullAgent(code)
  }
}

export function buildAgent(input: AgentFactoryInput): AgentClient {
  const env = input.env ?? process.env
  const cfg = input.config
  const raw = String(env.SMBOT_AGENT_BACKEND || cfg.smbot_agent_backend || cfg.agent_backend || "auto").toLowerCase()
  if (raw === "none" || env.SMBOT_AGENT_ENABLED === "0") return new NullAgent("agent_disabled")
  const gate = new ConcurrencyGate(Math.max(1, Number(cfg.agent_global_slots ?? 3) || 3))

  if (raw === "http" || raw === "auto") {
    const baseUrl = String(env.SMBOT_LLM_BASE_URL || cfg.smbot_llm_base_url || "")
    const model = String(env.SMBOT_LLM_MODEL || cfg.smbot_llm_model || "")
    const apiKey = String(env.SMBOT_LLM_API_KEY || readSecret(input.baseDir, "smbot_llm_api_key"))
    if (baseUrl && model && apiKey) return new HttpAgent({ baseUrl, model, apiKey, fetch: input.fetch }, input.store, gate)
    if (raw === "http") return new NullAgent("http_agent_missing_config")
  }

  if (raw !== "codeagent") {
    if (raw !== "pi" && raw !== "auto") log("agent", `agent_backend=${raw} 已由 Pi 接替（CodeAgent 需显式 SMBOT_AGENT_BACKEND=codeagent）`)
    return buildPiAgent(input)
  }

  // 显式回退：CodeAgent（sdk 注入 Runtime → -p）
  const print = buildPrintAgent(input)
  if (input.sdkRuntime) {
    const sdk = new SdkAgent({ runtime: input.sdkRuntime, store: input.store, gate })
    const fallbackOn = cfg.agent_fallback_to_print !== false && env.SMBOT_AGENT_FALLBACK !== "0"
    log("agent", "后端: codeagent sdk（已注入 Runtime，显式回退开关）")
    return fallbackOn && print.backend === "print" ? new FallbackAgent(sdk, print, true) : sdk
  }
  log("agent", `后端: codeagent ${print.backend === "print" ? "-p" : "未配置"}（显式回退开关）`)
  return print
}
