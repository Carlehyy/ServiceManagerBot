/**
 * Agent 装配：按配置选择后端，密钥只从环境变量或 eabot_config/secrets.json 运行时读取。
 * 选择：none 关闭；pi（权限门通过且注入 PiRuntime）；http（有地址+模型+密钥）；sdk（注入 Runtime 或凭据齐全时）失败回落 print；print（codeagent 可执行文件）；否则 NullAgent。
 * 现网 agent_backend=sdk：无可用 Runtime 时回落 -p，与 Python「缺凭据 / serve 不健康」路径一致。
 * 第一期 Pi 需显式 SMBOT_AGENT_BACKEND=pi / agent_backend=pi；权限门失败返回 NullAgent，不自动回落到 print，也不回退到 ask。
 */
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { CONFIG_DIR_NAME } from "../paths.js"
import { log } from "../logger.js"
import { HttpAgent, NullAgent, PrintAgent, type AgentClient, type FetchLike } from "./clients.js"
import { ConcurrencyGate } from "./gate.js"
import { codeagentEnv, runCmd, type CommandRunner } from "./runner.js"
import type { AgentSessionStore } from "./session-store.js"
import { SdkAgent, type SdkRuntime } from "./sdk.js"
import { FallbackAgent } from "./fallback.js"
import { PiAgent, PiGateError, preparePiAgentDir, type PiRuntime } from "./pi/index.js"

export interface AgentFactoryInput {
  baseDir: string
  config: Record<string, unknown>
  env?: NodeJS.ProcessEnv
  store: AgentSessionStore | null
  callbackPort: number
  runner?: CommandRunner
  fetch?: FetchLike
  exists?: (p: string) => boolean
  /** 测试或显式注入的 SDK 运行时（已 start）。未注入则 SDK 后端回落 print。 */
  sdkRuntime?: SdkRuntime
  /** 测试或显式注入的 Pi 运行时。backend=pi 且未注入时拒绝启动该次 Agent。 */
  piRuntime?: PiRuntime
  /** 钉死的 pi-permission-system@0.8.0 解压目录（隔离测试或预置安装源）。 */
  piExtensionSourceDir?: string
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

function buildPiAgent(input: AgentFactoryInput): AgentClient {
  const env = input.env ?? process.env
  const cfg = input.config
  const agentDir = String(env.SMBOT_PI_AGENT_DIR || env.PI_CODING_AGENT_DIR || cfg.pi_agent_dir || path.join(input.baseDir, ".smbot-pi-agent"))
  const src = input.piExtensionSourceDir || String(env.SMBOT_PI_PERMISSION_SOURCE || cfg.pi_permission_source || "")
  try {
    const prepared = preparePiAgentDir({
      agentDir,
      cwd: input.baseDir,
      extensionSourceDir: src || undefined,
    })
    if (!input.piRuntime) {
      log("agent", "Pi 权限门已通过，但未注入 PiRuntime，拒绝启动该次 Agent（不回落 print/ask）")
      return new NullAgent("pi_runtime_not_injected")
    }
    log("agent", `后端: pi（权限扩展 ${prepared.version} 已强制加载到 ${prepared.extensionDir}）`)
    return new PiAgent({
      env: prepared,
      runtime: input.piRuntime,
      store: input.store,
      gate: new ConcurrencyGate(Math.max(1, Number(cfg.agent_global_slots ?? 3) || 3)),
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
  const want = String(env.SMBOT_AGENT_BACKEND || cfg.smbot_agent_backend || cfg.agent_backend || "auto").toLowerCase()
  if (want === "none" || env.SMBOT_AGENT_ENABLED === "0") return new NullAgent("agent_disabled")
  const gate = new ConcurrencyGate(Math.max(1, Number(cfg.agent_global_slots ?? 3) || 3))

  if (want === "pi") return buildPiAgent(input)

  if (want === "http" || want === "auto") {
    const baseUrl = String(env.SMBOT_LLM_BASE_URL || cfg.smbot_llm_base_url || "")
    const model = String(env.SMBOT_LLM_MODEL || cfg.smbot_llm_model || "")
    const apiKey = String(env.SMBOT_LLM_API_KEY || readSecret(input.baseDir, "smbot_llm_api_key"))
    if (baseUrl && model && apiKey) return new HttpAgent({ baseUrl, model, apiKey, fetch: input.fetch }, input.store, gate)
    if (want === "http") return new NullAgent("http_agent_missing_config")
  }

  const print = buildPrintAgent(input)
  if (want === "sdk" || (want === "auto" && input.sdkRuntime)) {
    if (input.sdkRuntime) {
      const sdk = new SdkAgent({ runtime: input.sdkRuntime, store: input.store, gate })
      const fallbackOn = cfg.agent_fallback_to_print !== false && env.SMBOT_AGENT_FALLBACK !== "0"
      log("agent", "后端: sdk（已注入 Runtime）")
      return fallbackOn && print.backend === "print" ? new FallbackAgent(sdk, print, true) : sdk
    }
    const appId = env.SMBOT_AGENT_APP_ID || readSecret(input.baseDir, "agent_app_id") || String(cfg.agent_app_id || "")
    const apiKey = env.SMBOT_AGENT_API_KEY || readSecret(input.baseDir, "agent_api_key") || String(cfg.agent_api_key || "")
    if (!appId || !apiKey) log("agent", "缺少 agent_app_id / agent_api_key，回落 -p")
    else log("agent", "未注入 SDK Runtime（codeagent_sdk 未在本进程接入），回落 -p")
    return print
  }

  if (print.backend === "print") return print
  return new NullAgent("agent_not_configured")
}
