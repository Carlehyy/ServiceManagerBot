import { describe, expect, it } from "vitest"
import { acpFailureReply } from "../src/features/context.js"

describe("acpFailureReply", () => {
  it("个人助手归属或权限变化时提示重新配置", () => {
    expect(acpFailureReply("acp_agent_personal")).toEqual({
      answer: "当前角色绑定的 ACP Agent 归属或权限已变更，请联系管理员重新配置。",
      fromKb: false,
      agentFailed: true,
    })
  })

  it("Daemon 电脑离线、被撤销与会话已满分别给出不同提示，不落到通用文案", () => {
    expect(acpFailureReply("acp_host_offline").answer).toBe("当前角色绑定的 ACP Agent 所在的电脑未连接，请确认那台电脑上的 Daemon 正在运行。")
    expect(acpFailureReply("acp_host_revoked").answer).toBe("当前角色绑定的 ACP Agent 所在的电脑连接已撤销，请联系管理员重新配对。")
    expect(acpFailureReply("acp_host_busy").answer).toBe("当前角色绑定的 ACP Agent 所在的电脑上同时运行的会话已满，请稍后重试。")
    expect(acpFailureReply("acp_host_busy")).toMatchObject({ fromKb: false, agentFailed: true })
    expect(acpFailureReply("unknown_code").answer).toBe("当前角色绑定的 ACP Agent 未能完成本轮请求，请稍后重试。")
  })
})
