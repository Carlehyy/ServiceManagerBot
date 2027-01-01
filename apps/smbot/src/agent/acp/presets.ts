/** 三端共享的纯数据。命令参数与文件定位只在 Daemon 实现，不接受网页覆盖。 */
export const ACP_PRESETS = {
  zcode: { name: "ZCode", posix: "zcode-acp-server", packages: [], localConfig: true },
  codeagent: { name: "CodeAgent 3.x", compactName: "CodeAgent3.x", posix: "codeagent", packages: [], localConfig: true },
  deepseek: { name: "DeepSeek", posix: "dsh-acp", packages: ["@openma/deepseek-harness-acp"], localConfig: true },
  codex: { name: "Codex", posix: "codex-acp", packages: ["@agentclientprotocol/codex-acp@2.18.0"], localConfig: false },
} as const

export type AcpPresetId = keyof typeof ACP_PRESETS
export const ACP_PRESET_IDS = Object.freeze(Object.keys(ACP_PRESETS) as AcpPresetId[])

export function isAcpPresetId(value: unknown): value is AcpPresetId {
  return typeof value === "string" && Object.hasOwn(ACP_PRESETS, value)
}

/** 仅在 Daemon 有只读解析器时开放配置入口。 */
export type LocalConfigPresetId = {
  [K in AcpPresetId]: (typeof ACP_PRESETS)[K]["localConfig"] extends true ? K : never
}[AcpPresetId]

export function supportsLocalConfig(id: unknown): id is LocalConfigPresetId {
  return isAcpPresetId(id) && ACP_PRESETS[id].localConfig
}

/** 新接入的预设必须声明探测和续聊策略。实际的文件和进程操作只在目标机执行。 */
export const SESSION_POLICY = {
  deepseek: { resume: "native", probe: "temporary-storage" },
  zcode: { resume: "verified-alias", probe: "serialized" },
  codex: { resume: "native", probe: "ephemeral" },
  codeagent: { resume: "optional", probe: "default" },
} as const satisfies Record<
  AcpPresetId,
  {
    resume: "native" | "verified-alias" | "optional"
    probe: "temporary-storage" | "serialized" | "ephemeral" | "default"
  }
>

export function sessionPolicy(id: string) {
  return isAcpPresetId(id) ? SESSION_POLICY[id] : undefined
}

// Only the digital employee turn protocol uses these adapter-defined session options.
export function employeeMode(preset: string | undefined) {
  switch (preset) {
    case "codex": return "agent-full-access"
    case "zcode": return "yolo"
    case "deepseek": return "danger-full-access"
    default: return undefined
  }
}

export function needsSessionGuards(id: string) {
  const probe = sessionPolicy(id)?.probe
  return probe === "temporary-storage" || probe === "serialized"
}

// ZCode's lazy catalog uses account IDs. Its runtime registry can return the
// equivalent builtin ID. Preserve the plan, provider family and full model ID.
function zcodeRegistryId(id: string) {
  return id.replace(/^account:([a-z0-9]+)-(start-plan|team-coding-plan|(?:individual-)?coding-plan)\\/, (_, family, plan) =>
    "builtin:" + family + "-" + (plan === "individual-coding-plan" ? "coding-plan" : plan) + "\\")
}

export function resolveModelId(preset: string | undefined, ids: readonly string[], model: string) {
  if (ids.includes(model)) return model
  if (preset !== "zcode") return
  const key = zcodeRegistryId(model)
  const matches = [...new Set(ids.filter(id => zcodeRegistryId(id) === key))]
  if (matches.length === 1) return matches[0]
}

export function safeModelProvider(label: unknown): label is string {
  return typeof label === "string" && /^[\p{L}\p{N}][\p{L}\p{N} ._():+-]{0,79}$/u.test(label) &&
    label.trim() === label &&
    !/sk-[\w-]{12}|bearer |password|secret|token|api[ _-]?key|口令|密码|密钥/i.test(label)
}
