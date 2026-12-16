/** 目标测试共用的 v2 SSH 工作区合成数据；只描述调用方临时目录中的合法配置。 */
import type { WorkspaceData } from "../src/agent/acp/workspace.js"

export const ADMIN_OWNER_ID = 1
export const MEMBER_OWNER_ID = 2

export interface AcpV2AgentFixture {
  id: string
  ownerId?: number
  name?: string
  hostId?: string
  target?: string
  cwd?: string
  preset?: "zcode" | "codeagent" | "deepseek"
  model?: string
}

/** 每个助手各绑定一台同归属的 Linux SSH 主机；运行 fake 所需的命令与环境不进入工作区。 */
export function acpV2Workspace(agents: AcpV2AgentFixture[], offlineAgentIds: string[] = []): WorkspaceData {
  const hosts: WorkspaceData["hosts"] = []
  const profiles: WorkspaceData["profiles"] = []
  agents.forEach((agent, index) => {
    const ownerId = agent.ownerId ?? ADMIN_OWNER_ID
    const hostId = agent.hostId ?? `host-${agent.id}`
    hosts.push({
      id: hostId,
      ownerId,
      name: `合成 SSH 主机 ${agent.id}`,
      kind: "ssh",
      os: "linux",
      target: agent.target ?? `builder@agent-${index}.example.test`,
      port: 2200 + index,
    })
    profiles.push({
      id: agent.id,
      ownerId,
      name: agent.name ?? `合成 Agent ${agent.id}`,
      preset: agent.preset ?? "zcode",
      hostId,
      cwd: agent.cwd ?? `/srv/${agent.id}`,
      ...(agent.model === undefined ? {} : { model: agent.model }),
    })
  })
  return { version: 2, hosts, profiles, ...(offlineAgentIds.length ? { offlineAgentIds } : {}) }
}

