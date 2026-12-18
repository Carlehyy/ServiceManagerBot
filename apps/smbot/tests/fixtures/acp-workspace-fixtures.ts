/** 目标测试共用的现行工作区合成数据；只描述调用方临时目录中的合法配置。 */
import type { WorkspaceData } from "../../src/agent/acp/workspace.js"

export const ADMIN_OWNER_ID = 1
export const MEMBER_OWNER_ID = 2

export interface AcpAgentFixture {
  id: string
  ownerId?: number
  name?: string
  hostId?: string
  /** 主机名称；缺省「合成 Windows 电脑 <助手 ID>」。 */
  hostName?: string
  cwd?: string
  preset?: "zcode" | "codeagent" | "deepseek"
  model?: string
}

/**
 * 每个助手各绑定一台同归属的 Windows 电脑（已配对的 Daemon 主机）；运行 fake 所需的命令与环境不进入工作区。
 * 主机 ID 与助手 ID 一一对应，便于测试按 `host-<助手 ID>` 找到主机。
 */
export function acpWorkspace(agents: AcpAgentFixture[], offlineAgentIds: string[] = []): WorkspaceData {
  const hosts: WorkspaceData["hosts"] = []
  const profiles: WorkspaceData["profiles"] = []
  agents.forEach((agent) => {
    const ownerId = agent.ownerId ?? ADMIN_OWNER_ID
    const hostId = agent.hostId ?? `host-${agent.id}`
    hosts.push({
      id: hostId,
      ownerId,
      name: agent.hostName ?? `合成 Windows 电脑 ${agent.id}`,
      kind: "daemon",
      os: "windows",
    })
    profiles.push({
      id: agent.id,
      ownerId,
      name: agent.name ?? `合成 Agent ${agent.id}`,
      preset: agent.preset ?? "zcode",
      hostId,
      cwd: agent.cwd ?? `C:\\srv\\${agent.id}`,
      ...(agent.model === undefined ? {} : { model: agent.model }),
    })
  })
  return { version: 3, hosts, profiles, ...(offlineAgentIds.length ? { offlineAgentIds } : {}) }
}
