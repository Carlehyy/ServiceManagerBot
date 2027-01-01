export const PLATFORM_NAME = "企业智能协作平台"
export const ASSISTANT_NAME = "团队助手"

// 旧版本曾将这些默认名称写入配置。读取时更新展示，保留磁盘值和群聊提及配置。
const LEGACY_TEAM_NAME = "服务经理智能团队"
const LEGACY_ASSISTANT_NAMES = new Set([LEGACY_TEAM_NAME, "服务经理Bot", "ServiceManagerBot"])

export function displayTeamName(name: string): string {
  return name === LEGACY_TEAM_NAME ? PLATFORM_NAME : name
}

export function displayAssistantName(value: unknown): string {
  const name = String(value ?? "").trim()
  return !name || LEGACY_ASSISTANT_NAMES.has(name) ? ASSISTANT_NAME : name
}
