/**
 * Agent 装配：按配置选择后端，密钥只从环境变量或 eabot_config/secrets.json 运行时读取。
 * 选择顺序（agent_backend=auto 时）：HTTP（有 base_url+model+key）→ codeagent CLI（可执行文件存在）→ NullAgent。
 * 现网 agent_backend=sdk：TS 版暂以 -p（print）承接，等价于 Python 的 SDK 降级路径。
 */
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { CONFIG_DIR_NAME } from "../paths.js"
import { HttpAgent, NullAgent, PrintAgent, type AgentClient, type FetchLike } from "./clients.js"
import { ConcurrencyGate } from "./gate.js"
import { codeagentEnv, runCmd, type CommandRunner } from "./runner.js"
import type { AgentSessionStore } from "./session-store.js"

export interface AgentFactoryInput {
  baseDir: string
  config: Record<string, unknown>
  env?: NodeJS.ProcessEnv
  store: AgentSessionStore | null
  callbackPort: number
  runner?: CommandRunner
  fetch?: FetchLike
  exists?: (p: string) => boolean
}

function readSecret(baseDir: string, key: string): string {
  const p = path.join(baseDir, CONFIG_DIR_NAME, "secrets.json")
  if (!existsSync(p)) return ""
  try {
    const v = (JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>)[key]
    return typeof v === "string" ? v : ""
  } catch {
    return ""
  }
}

export function buildAgent(input: AgentFactoryInput): AgentClient {
  const env = input.env ?? process.env
  const cfg = input.config
  const exists = input.exists ?? existsSync
  const want = String(env.SMBOT_AGENT_BACKEND || cfg.smbot_agent_backend || "auto").toLowerCase()
  if (want === "none" || env.SMBOT_AGENT_ENABLED === "0") return new NullAgent("agent_disabled")
  const gate = new ConcurrencyGate(Math.max(1, Number(cfg.agent_global_slots ?? 3) || 3))

  if (want === "http" || want === "auto") {
    const baseUrl = String(env.SMBOT_LLM_BASE_URL || cfg.smbot_llm_base_url || "")
    const model = String(env.SMBOT_LLM_MODEL || cfg.smbot_llm_model || "")
    const apiKey = String(env.SMBOT_LLM_API_KEY || readSecret(input.baseDir, "smbot_llm_api_key"))
    if (baseUrl && model && apiKey) return new HttpAgent({ baseUrl, model, apiKey, fetch: input.fetch }, input.store, gate)
    if (want === "http") return new NullAgent("http_agent_missing_config")
  }

  const codeagent = String(env.SMBOT_CODEAGENT || cfg.codeagent || "")
  if (codeagent && exists(codeagent)) {
    return new PrintAgent({
      codeagent,
      runner: input.runner ?? runCmd,
      cwd: String(cfg.codeagent_cwd || "") || input.baseDir,
      env: codeagentEnv(env, { caCert: String(cfg.codeagent_ca_cert || ""), callbackPort: input.callbackPort }),
    }, input.store, gate)
  }
  return new NullAgent("agent_not_configured")
}
