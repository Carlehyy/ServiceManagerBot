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
})
