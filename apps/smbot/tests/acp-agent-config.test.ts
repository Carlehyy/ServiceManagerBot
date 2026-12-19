/**
 * 查看 Agent 运行时配置的纯函数回归测试：Daemon 响应的严格解析、自洽性检查与错误映射。
 * 全部是进程内调用：不连接 Daemon，也不读取任何真实配置文件。
 */
import { describe, expect, it } from "vitest"
import {
  ACP_AGENT_CONFIG_ERROR, AcpAgentConfigError, agentConfigError, createAcpAgentConfig, parseAgentConfig,
} from "../src/agent/acp/agent-config.js"
import {
  DAEMON_AGENT_CONFIG_MAX_DESCRIPTION, DAEMON_AGENT_CONFIG_MAX_MCP, DAEMON_AGENT_CONFIG_MAX_NAME, DAEMON_AGENT_CONFIG_MAX_SKILLS,
} from "../src/agent/acp/daemon-protocol.js"
import type { AcpDaemonService } from "../src/agent/acp/daemon-service.js"

/** 与 acp-agent-config.ts 的「读取失败」同一句固定文案。 */
const FAILED = "无法读取这个 Agent 的配置，请查看这台电脑上的 Daemon 日志后重试。"
const PRESET = "zcode"

function failure(run: () => unknown): AcpAgentConfigError {
  try {
    run()
  } catch (error) {
    if (error instanceof AcpAgentConfigError) return error
    throw error
  }
  throw new Error("预期抛出 AcpAgentConfigError，但没有抛出")
}

async function asyncFailure(run: () => Promise<unknown>): Promise<AcpAgentConfigError> {
  try {
    await run()
  } catch (error) {
    if (error instanceof AcpAgentConfigError) return error
    throw error
  }
  throw new Error("预期抛出 AcpAgentConfigError，但没有抛出")
}

/** 只实现 agentConfig 的假通道：解析与映射测试不需要真实的 Daemon 服务。 */
function channel(agentConfig: (hostId: string, preset: string) => Promise<unknown>): AcpDaemonService {
  return { agentConfig } as unknown as AcpDaemonService
}

function server(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { name: "demo-mcp", transport: "stdio", enabled: true, target: "demo-mcp.cmd", hasSecrets: false, ...overrides }
}

function skill(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { name: "demo-skill", description: "演示用 Skill", modelInvocable: true, userInvocable: false, ...overrides }
}

function result(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    preset: PRESET,
    mcpSupported: true,
    mcpFound: true,
    mcpSource: "用户级 MCP 配置文件",
    mcp: [server()],
    skillFound: true,
    skillSource: "用户级 Skill 目录",
    skills: [skill()],
    ...overrides,
  }
}

describe("Daemon 配置结果的严格解析", () => {
  it("正常形状通过校验，并原样保留字段", () => {
    expect(parseAgentConfig(result(), PRESET)).toEqual(result())
    // 不读本机 MCP 的运行时：mcp 恒为空、来源说明为 null，三者必须同时自洽。
    const withoutMcp = result({ mcpSupported: false, mcpFound: false, mcpSource: null, mcp: [] })
    expect(parseAgentConfig(withoutMcp, PRESET)).toEqual(withoutMcp)
    // 空清单与可缺省的 null 字段都是合法形状。
    expect(parseAgentConfig(result({ mcp: [], skills: [] }), PRESET)).toEqual(result({ mcp: [], skills: [] }))
    expect(parseAgentConfig(result({ mcp: [server({ transport: null, target: null })], skills: [skill({ description: null })] }), PRESET))
      .toEqual(result({ mcp: [server({ transport: null, target: null })], skills: [skill({ description: null })] }))
    // 长度恰好到上限的文本仍然合法：上限是「不超过」，不是「小于」。
    expect(parseAgentConfig(result({ mcp: [server({ name: "n".repeat(DAEMON_AGENT_CONFIG_MAX_NAME) })] }), PRESET).mcp[0]?.name)
      .toBe("n".repeat(DAEMON_AGENT_CONFIG_MAX_NAME))
    expect(parseAgentConfig(result({ skills: [skill({ description: "d".repeat(DAEMON_AGENT_CONFIG_MAX_DESCRIPTION) })] }), PRESET)
      .skills[0]?.description).toBe("d".repeat(DAEMON_AGENT_CONFIG_MAX_DESCRIPTION))
  })

  it("任何一项不符合协议都按读取失败处理", () => {
    const cases: [string, unknown][] = [
      ["整体不是对象", []],
      ["整体是 null", null],
      ["整体是字符串", "agent-config"],
      ["整体是数字", 7],
      ["缺少 preset", result({ preset: undefined })],
      ["preset 与请求不一致", result({ preset: "deepseek" })],
      ["preset 不是字符串", result({ preset: 7 })],
      ["mcpSupported 不是布尔", result({ mcpSupported: "true" })],
      ["mcpFound 不是布尔", result({ mcpFound: 1 })],
      ["skillFound 不是布尔", result({ skillFound: null })],
      ["mcp 不是数组", result({ mcp: "nope" })],
      ["mcp 条目不是对象", result({ mcp: ["demo-mcp"] })],
      ["mcp 条目超过上限", result({ mcp: Array.from({ length: DAEMON_AGENT_CONFIG_MAX_MCP + 1 }, (_, index) => server({ name: `mcp-${index}` })) })],
      ["mcp 条目名称为空", result({ mcp: [server({ name: "" })] })],
      ["mcp 条目名称超长", result({ mcp: [server({ name: "n".repeat(DAEMON_AGENT_CONFIG_MAX_NAME + 1) })] })],
      ["mcp 条目名称含控制字符", result({ mcp: [server({ name: "demo\u0001mcp" })] })],
      ["mcp 条目 transport 不是字符串", result({ mcp: [server({ transport: 7 })] })],
      ["mcp 条目 transport 超长", result({ mcp: [server({ transport: "t".repeat(DAEMON_AGENT_CONFIG_MAX_NAME + 1) })] })],
      ["mcp 条目 target 不是字符串", result({ mcp: [server({ target: {} })] })],
      ["mcp 条目 target 超长", result({ mcp: [server({ target: "t".repeat(DAEMON_AGENT_CONFIG_MAX_NAME + 1) })] })],
      ["mcp 条目 enabled 不是布尔", result({ mcp: [server({ enabled: "yes" })] })],
      ["mcp 条目 hasSecrets 不是布尔", result({ mcp: [server({ hasSecrets: 0 })] })],
      ["skills 不是数组", result({ skills: "nope" })],
      ["skills 条目不是对象", result({ skills: [null] })],
      ["skills 条目超过上限", result({ skills: Array.from({ length: DAEMON_AGENT_CONFIG_MAX_SKILLS + 1 }, (_, index) => skill({ name: `skill-${index}` })) })],
      ["skills 条目名称为空", result({ skills: [skill({ name: "" })] })],
      ["skills 条目名称超长", result({ skills: [skill({ name: "n".repeat(DAEMON_AGENT_CONFIG_MAX_NAME + 1) })] })],
      ["skills 条目名称含控制字符", result({ skills: [skill({ name: "demo\u007fskill" })] })],
      ["skills 条目 description 既不是字符串也不是 null", result({ skills: [skill({ description: 7 })] })],
      ["skills 条目 description 超长", result({ skills: [skill({ description: "d".repeat(DAEMON_AGENT_CONFIG_MAX_DESCRIPTION + 1) })] })],
      ["skills 条目 modelInvocable 不是布尔", result({ skills: [skill({ modelInvocable: "true" })] })],
      ["skills 条目 userInvocable 不是布尔", result({ skills: [skill({ userInvocable: null })] })],
      ["skillSource 不是字符串", result({ skillSource: null })],
      ["skillSource 为空串", result({ skillSource: "" })],
      ["skillSource 超长", result({ skillSource: "s".repeat(201) })],
      ["mcpSource 既不是 null 也不是字符串", result({ mcpSource: 7 })],
      ["mcpSource 为空串", result({ mcpSource: "" })],
      ["mcpSource 超长", result({ mcpSource: "s".repeat(201) })],
      ["mcpSource 含控制字符", result({ mcpSource: "用户级\u0000MCP 配置" })],
    ]
    for (const [name, value] of cases) {
      const error = failure(() => parseAgentConfig(value, PRESET))
      expect([name, error.status, error.code]).toEqual([name, 502, "agent_config_failed"])
    }
  })

  it("声明不读本机 MCP 时不得带出任何条目、找到标记或来源说明", () => {
    const inconsistent: [string, Record<string, unknown>][] = [
      ["带了 mcp 条目", { mcp: [server()] }],
      ["声明找到了 MCP 配置", { mcpFound: true }],
      ["带出了 MCP 来源说明", { mcpSource: "用户级 MCP 配置文件" }],
    ]
    for (const [name, overrides] of inconsistent) {
      const error = failure(() => parseAgentConfig(
        result({ mcpSupported: false, mcpFound: false, mcpSource: null, mcp: [], ...overrides }), PRESET,
      ))
      expect([name, error.status, error.code]).toEqual([name, 502, "agent_config_failed"])
    }
    // 三者都自洽时才是合法的「这个运行时不读本机 MCP」，不能误判成没有配置。
    expect(parseAgentConfig(result({ mcpSupported: false, mcpFound: false, mcpSource: null, mcp: [] }), PRESET))
      .toMatchObject({ mcpSupported: false, mcpFound: false, mcpSource: null, mcp: [] })
  })
})

describe("Daemon 错误到平台固定码的映射", () => {
  it("每种 Daemon 错误都有固定的状态码与机器码", async () => {
    const cases: [string, number, string][] = [
      ["daemon_offline", 409, "daemon_host_offline"],
      ["daemon_host_offline", 409, "daemon_host_offline"],
      ["daemon_host_revoked", 409, "daemon_host_offline"],
      ["daemon_not_supported", 409, "daemon_upgrade_required"],
      ["daemon_task_not_allowed", 400, "agent_config_unknown_preset"],
      ["invalid_preset", 400, "agent_config_unknown_preset"],
      ["daemon_access_denied", 403, "agent_config_denied"],
      ["daemon_too_large", 400, "agent_config_too_large"],
      ["daemon_timeout", 502, "daemon_timeout"],
      ["daemon_busy", 429, "daemon_busy"],
      ["daemon_host_busy", 429, "daemon_busy"],
      ["daemon_failed", 502, "agent_config_failed"],
      ["daemon_unknown_code", 502, "agent_config_failed"],
    ]
    for (const [daemonCode, status, code] of cases) {
      const error = await asyncFailure(() => createAcpAgentConfig(channel(async () => {
        throw Object.assign(new Error("sensitive-daemon-message"), { code: daemonCode })
      })).read("pc-a", PRESET))
      expect([daemonCode, error.status, error.code]).toEqual([daemonCode, status, code])
      // Daemon 的原始文本绝不进平台文案。
      expect(error.message).not.toContain("sensitive")
      expect(error.message).not.toContain("daemon_")
    }
  })

  it("旧 Daemon 不认识这个方法时说「请先升级 Daemon」，而不是「没有配置」", async () => {
    const error = await asyncFailure(() => createAcpAgentConfig(channel(async () => {
      throw Object.assign(new Error("unknown method"), { code: "daemon_not_supported" })
    })).read("pc-a", PRESET))
    expect([error.status, error.code]).toEqual([409, "daemon_upgrade_required"])
    expect(error.message).toContain("升级 Daemon")
    // 升级缺失与「这台电脑没有配置」是两种不同的事实，不能混为一谈。
    expect(error.message).not.toContain("没有配置")
  })

  it("没有错误码的异常、非字符串的错误码都归到读取失败", async () => {
    const thrown = await asyncFailure(() => createAcpAgentConfig(channel(async () => {
      throw new Error("sensitive-daemon-message")
    })).read("pc-a", PRESET))
    expect([thrown.status, thrown.code]).toEqual([502, "agent_config_failed"])
    expect(thrown.message).not.toContain("sensitive")

    const notAString = await asyncFailure(() => createAcpAgentConfig(channel(async () => {
      throw { code: 500, message: "sensitive-daemon-message" }
    })).read("pc-a", PRESET))
    expect([notAString.status, notAString.code]).toEqual([502, "agent_config_failed"])
    expect(notAString.message).not.toContain("sensitive")
  })

  it("未知机器码归到读取失败，已知码保留固定的状态码与文案", () => {
    const unknown = agentConfigError("daemon_whatever")
    expect([unknown.status, unknown.code, unknown.message]).toEqual([502, "agent_config_failed", FAILED])
    expect(ACP_AGENT_CONFIG_ERROR.FAILED).toBe("agent_config_failed")
    for (const [code, status] of [
      [ACP_AGENT_CONFIG_ERROR.UNKNOWN_PRESET, 400],
      [ACP_AGENT_CONFIG_ERROR.OFFLINE, 409],
      [ACP_AGENT_CONFIG_ERROR.UPGRADE, 409],
      [ACP_AGENT_CONFIG_ERROR.BUSY, 429],
      [ACP_AGENT_CONFIG_ERROR.TIMEOUT, 502],
      [ACP_AGENT_CONFIG_ERROR.DENIED, 403],
      [ACP_AGENT_CONFIG_ERROR.TOO_LARGE, 400],
    ] as const) {
      expect([code, agentConfigError(code).status, agentConfigError(code).code]).toEqual([code, status, code])
    }
  })
})

describe("读取通道的组装", () => {
  it("把主机与预设原样交给 Daemon，并把正常结果校验后返回", async () => {
    const calls: Array<{ hostId: string; preset: string }> = []
    const config = createAcpAgentConfig(channel(async (hostId, preset) => {
      calls.push({ hostId, preset })
      return result()
    }))
    expect(await config.read("pc-a", PRESET)).toEqual(result())
    expect(calls).toEqual([{ hostId: "pc-a", preset: PRESET }])
    // 响应里的额外字段不会被带出：Daemon 不能借这个方法往页面塞别的内容。
    const extra = await createAcpAgentConfig(channel(async () => result({ note: "sensitive-daemon-message" }))).read("pc-a", PRESET)
    expect(extra).not.toHaveProperty("note")
    expect(JSON.stringify(extra)).not.toContain("sensitive")
  })

  it("畸形响应按读取失败处理，已经映射过的错误对象原样抛出", async () => {
    const malformed = await asyncFailure(() => createAcpAgentConfig(channel(async () => ({
      preset: PRESET, mcpSupported: true, mcpFound: true, mcp: [], skillFound: true, skills: [],
    }))).read("pc-a", PRESET))
    expect([malformed.status, malformed.code]).toEqual([502, "agent_config_failed"])
    expect(malformed.message).toBe(FAILED)

    // 服务层已经给出固定码时不再二次映射：状态与文案保持原样。
    const mapped = new AcpAgentConfigError(403, ACP_AGENT_CONFIG_ERROR.DENIED, "Daemon 的运行账号无权读取这个 Agent 的配置文件。")
    await expect(createAcpAgentConfig(channel(async () => { throw mapped })).read("pc-a", PRESET)).rejects.toBe(mapped)
  })
})
