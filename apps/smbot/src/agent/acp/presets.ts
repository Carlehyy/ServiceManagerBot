/** 三端共享的纯数据。命令参数与文件定位只在 Daemon 实现，不接受网页覆盖。 */
export const ACP_PRESETS = {
  zcode: { name: "ZCode", posix: "zcode-acp-server", packages: [], localConfig: true },
  codeagent: { name: "CodeAgent 3.x", compactName: "CodeAgent3.x", posix: "codeagent", packages: [], localConfig: true },
  deepseek: { name: "DeepSeek", posix: "dsh-acp", packages: ["@openma/deepseek-harness-acp"], localConfig: true },
  codex: { name: "Codex", posix: "codex-acp", packages: ["@agentclientprotocol/codex-acp"], localConfig: false },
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
