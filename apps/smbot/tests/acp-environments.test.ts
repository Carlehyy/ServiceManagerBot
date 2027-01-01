/**
 * ACP 环境检测与安装的测试：Daemon 只返回原始事实，这里校验解析、文案映射与通道错误归类。
 * 全部用假通道，不启动进程、不联网。
 */
import { describe, expect, it } from "vitest"
import {
  ACP_ENV_ERROR, AcpEnvironmentError, createAcpEnvironments, parseInspectResult, toEnvironment,
  type AcpEnvironmentChannel,
} from "../src/agent/acp/environments.js"
import { acpPreset, type AcpPresetSpec } from "../src/agent/acp/launch.js"
import type { DaemonInspectResult } from "../src/agent/acp/daemon-protocol.js"
import { AcpDaemonError } from "../src/agent/acp/daemon-service.js"
import { DaemonHubError } from "../src/agent/acp/daemon-hub.js"

it("运行方式只保留已安装预设的允许值，丢弃路径和不支持的协同方式", () => {
  const inspected = parseInspectResult({
    home: null, installed: ["codex", "zcode"], missing: [], runtimes: {
      codex: { source: "adapter", desktop: "off", path: "/example" },
      zcode: { source: "mixed", desktop: "collaborate" },
      deepseek: { source: "mixed", desktop: "off" },
    },
  })
  expect(inspected.runtimes).toEqual({ codex: { source: "adapter", desktop: "off" } })
})

const ZCODE = acpPreset("zcode")!
const CODEAGENT = acpPreset("codeagent")!
const DEEPSEEK = acpPreset("deepseek")!

interface Call { op: "inspect" | "install"; hostId: string; preset?: string }

function fakeChannel(options: {
  inspect?: unknown
  inspectError?: unknown
  installError?: unknown
} = {}): { channel: AcpEnvironmentChannel; calls: Call[] } {
  const calls: Call[] = []
  return {
    calls,
    channel: {
      async inspect(hostId) {
        calls.push({ op: "inspect", hostId })
        if (options.inspectError !== undefined) throw options.inspectError
        return (options.inspect ?? { home: null, installed: [], missing: [] }) as DaemonInspectResult
      },
      async install(hostId, preset) {
        calls.push({ op: "install", hostId, preset })
        if (options.installError !== undefined) throw options.installError
        return { tail: "" }
      },
    },
  }
}

async function errorOf(promise: Promise<unknown>): Promise<AcpEnvironmentError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(AcpEnvironmentError)
    return error as AcpEnvironmentError
  }
  throw new Error("期望按 AcpEnvironmentError 拒绝")
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  return (await errorOf(promise)).code
}

describe("parseInspectResult", () => {
  it("只保留已知预设与已知缺失码，未知条目丢弃、code 归一为 null", () => {
    const result = parseInspectResult({
      home: "C:\\Users\\张三",
      installed: ["zcode", "deepseek", "future", 7],
      missing: [
        { id: "deepseek", code: "desktop" },
        { id: "zcode", code: "unknown-code" },
        { id: "future", code: "x" },
        { id: "codeagent" },
        { id: "zcode", code: 42 },
        null,
      ],
      extra: "ignored",
    })
    expect(result).toEqual({
      home: "C:\\Users\\张三",
      installed: ["zcode", "deepseek"],
      missing: [
        { id: "deepseek", code: "desktop" },
        { id: "zcode", code: null },
        { id: "codeagent", code: null },
        { id: "zcode", code: null },
      ],
    })
  })

  it("home 接受 POSIX 和 Windows 绝对路径（含 UNC），其余为 null", () => {
    expect(parseInspectResult({ home: "\\\\server\\share\\dir", installed: [], missing: [] }).home).toBe("\\\\server\\share\\dir")
    expect(parseInspectResult({ home: "D:/work", installed: [], missing: [] }).home).toBe("D:/work")
    expect(parseInspectResult({ home: "/home/user", installed: [], missing: [] }).home).toBe("/home/user")
    for (const home of [ "relative", "C:relative", "", 42, null, "C:\\bad\npath"]) {
      expect(parseInspectResult({ home, installed: [], missing: [] }).home, String(home)).toBeNull()
    }
    expect(parseInspectResult({ installed: [], missing: [] }).home).toBeNull()
  })

  it("形状不对按检测失败处理（INSPECT_FAILED）", () => {
    const invalid: unknown[] = [
      null,
      [],
      {},
      { installed: "zcode", missing: [] },
      { installed: [], missing: "none" },
      { installed: [], missing: Array.from({ length: 33 }, () => ({ id: "zcode", code: "node" })) },
    ]
    for (const value of invalid) {
      let caught: unknown = null
      try {
        parseInspectResult(value)
      } catch (error) {
        caught = error
      }
      expect(caught, JSON.stringify(value)).toBeInstanceOf(AcpEnvironmentError)
      expect((caught as AcpEnvironmentError).code).toBe(ACP_ENV_ERROR.INSPECT_FAILED)
    }
  })

  it("missing 里的非对象条目与非法 id 被丢弃", () => {
    expect(parseInspectResult({
      home: null,
      installed: [],
      missing: [{ id: 1 }, { code: "node" }, "zcode", { id: "zcode", code: "node" }],
    }).missing).toEqual([{ id: "zcode", code: "node" }])
  })
})

describe("toEnvironment", () => {
  it("四种预设的启动命令、安装包与说明固定", () => {
    const zcode = toEnvironment(ZCODE, true)
    expect(zcode).toMatchObject({
      id: "zcode", name: "ZCode", installed: true, command: "zcode-acp", installPackages: [],
    })
    expect(zcode.instructions).toContain("zcode-acp-server")
    expect(zcode).not.toHaveProperty("missing")

    expect(toEnvironment(CODEAGENT, false)).toMatchObject({
      id: "codeagent", name: "CodeAgent 3.x", command: "codeagent", installPackages: [],
    })
    expect(toEnvironment(DEEPSEEK, false)).toMatchObject({
      id: "deepseek", name: "DeepSeek", command: "dsh-acp", installPackages: ["@openma/deepseek-harness-acp"],
    })
    for (const item of [toEnvironment(ZCODE, false), toEnvironment(CODEAGENT, false), toEnvironment(DEEPSEEK, false)]) {
      expect(item.instructions.length).toBeGreaterThan(0)
      expect(item).not.toHaveProperty("missing")
    }
  })

  it("缺失码按预设映射为固定中文说明，未知码与已安装不产生 missing", () => {
    expect(toEnvironment(ZCODE, false, "node").missing).toContain("Node.js 22")
    expect(toEnvironment(ZCODE, false, "package").missing).toContain("npm install -g zcode-acp-server")
    expect(toEnvironment(CODEAGENT, false, "app").missing).toContain("bin\\codeagentcli.exe")
    expect(toEnvironment(DEEPSEEK, false, "package").missing).toContain("@openma/deepseek-harness-acp")
    expect(toEnvironment(DEEPSEEK, false, "desktop").missing).toContain("DeepSeek Harness 桌面端")
    expect(toEnvironment(DEEPSEEK, false, "future")).not.toHaveProperty("missing")
    expect(toEnvironment(DEEPSEEK, true, "desktop")).not.toHaveProperty("missing")
    expect(toEnvironment(ZCODE, false, null)).not.toHaveProperty("missing")
    expect(toEnvironment(ZCODE, false, undefined)).not.toHaveProperty("missing")
  })

  it("未收录的预设只回原始 id，不带命令与安装说明", () => {
    const future: AcpPresetSpec = { id: "future", name: "Future Agent", remote: true }
    expect(toEnvironment(future, false)).toEqual({
      id: "future", name: "Future Agent", installed: false, command: "future", installPackages: [], instructions: "",
    })
  })
})

describe("createAcpEnvironments.inspect", () => {
  it("把 Daemon 事实展开为四种预设的安装状态，home 作为 defaultCwd", async () => {
    const fake = fakeChannel({
      inspect: {
        home: "C:\\Users\\Builder",
        installed: ["zcode"],
        missing: [{ id: "deepseek", code: "desktop" }, { id: "codeagent", code: null }],
      },
    })
    const result = await createAcpEnvironments(fake.channel).inspect("h1")
    expect(fake.calls).toEqual([{ op: "inspect", hostId: "h1" }])
    expect(result.defaultCwd).toBe("C:\\Users\\Builder")
    expect(result.environments.map((item) => [item.id, item.installed])).toEqual([
      ["zcode", true], ["codeagent", false], ["deepseek", false], ["codex", false],
    ])
    expect(result.environments.find((item) => item.id === "deepseek")?.missing).toContain("DeepSeek Harness 桌面端")
    expect(result.environments.find((item) => item.id === "codeagent")).not.toHaveProperty("missing")
  })

  it("Mac 提示识别两个桌面端，Linux 仍需手动准备适配器", async () => {
    const service = createAcpEnvironments(fakeChannel({ inspect: {
      installed: [], missing: [{ id: "zcode", code: null }, { id: "deepseek", code: null }],
    } }).channel)
    const mac = await service.inspect("h1", "macos")
    const linux = await service.inspect("h2", "linux")
    for (const [id, app] of [["zcode", "ZCode.app"], ["deepseek", "DeepSeek Harness.app"]] as const) {
      const entry = mac.environments.find(item => item.id === id)!
      expect(entry.instructions).toContain(app)
      expect(entry.instructions).toContain("~/Applications")
      expect(entry.installPackages).toEqual([])
      expect(linux.environments.find(item => item.id === id)!.instructions).toContain("加入 PATH")
    }
  })

  it("Codex 按目标系统提供安装方式，未报告新预设时引导升级", async () => {
    const service = createAcpEnvironments(fakeChannel({ inspect: {
      home: null, installed: [], missing: [{ id: "codex", code: "package" }],
    } }).channel)
    for (const os of ["windows", "macos", "linux"] as const) {
      const entry = (await service.inspect("h1", os)).environments.find(e => e.id === "codex")!
      expect(entry.command).toBe("codex-acp")
      expect(entry.instructions).toContain("codex-acp cli login")
      expect(entry.installPackages).toEqual(os === "windows" ? ["@agentclientprotocol/codex-acp@2.18.0"] : [])
    }
    expect(toEnvironment(acpPreset("codex")!, false, "node").installPackages).toEqual([])
    const legacy = createAcpEnvironments(fakeChannel({ inspect: { home: null, installed: ["zcode"], missing: [] } }).channel)
    expect((await legacy.inspect("h1")).environments.find(e => e.id === "codex")).toMatchObject({
      installed: false, installPackages: [], missing: expect.stringContaining("升级 Daemon"),
    })
  })

  it("取不到用户目录时省略 defaultCwd", async () => {
    const fake = fakeChannel({ inspect: { home: null, installed: [], missing: [] } })
    const result = await createAcpEnvironments(fake.channel).inspect("h2")
    expect(result.environments).toHaveLength(4)
    expect(result).not.toHaveProperty("defaultCwd")
  })

  it("通道错误映射为固定 ACP_ENV_ERROR：离线/超时/启动失败/不允许，其余归为检测失败", async () => {
    const cases: Array<{ error: unknown; code: string }> = [
      { error: new AcpDaemonError(409, "daemon_host_offline", "offline"), code: ACP_ENV_ERROR.HOST_OFFLINE },
      { error: new AcpDaemonError(409, "daemon_host_revoked", "revoked"), code: ACP_ENV_ERROR.HOST_OFFLINE },
      { error: new DaemonHubError("daemon_offline"), code: ACP_ENV_ERROR.HOST_OFFLINE },
      { error: new DaemonHubError("daemon_timeout"), code: ACP_ENV_ERROR.TIMEOUT },
      { error: new DaemonHubError("daemon_spawn_failed"), code: ACP_ENV_ERROR.SPAWN_FAILED },
      { error: new DaemonHubError("daemon_task_not_allowed"), code: ACP_ENV_ERROR.NOT_ALLOWED },
      { error: new DaemonHubError("daemon_not_supported"), code: ACP_ENV_ERROR.NOT_ALLOWED },
      { error: new DaemonHubError("daemon_busy"), code: ACP_ENV_ERROR.BUSY },
      { error: new DaemonHubError("daemon_failed"), code: ACP_ENV_ERROR.INSPECT_FAILED },
      { error: new Error("boom"), code: ACP_ENV_ERROR.INSPECT_FAILED },
    ]
    for (const { error, code } of cases) {
      const service = createAcpEnvironments(fakeChannel({ inspectError: error }).channel)
      expect(await codeOf(service.inspect("h3")), String((error as { code?: string }).code)).toBe(code)
    }
    const offline = await errorOf(createAcpEnvironments(fakeChannel({
      inspectError: new AcpDaemonError(409, "daemon_host_offline", "offline"),
    }).channel).inspect("h3"))
    expect(offline.message).toBe("这台电脑未连接，请确认 Daemon 正在运行")
    expect(offline.name).toBe("AcpEnvironmentError")
  })

  it("列目录等请求占用同一 RPC 槽位时按 acp_env_busy 拒绝，而不是检测/安装失败", async () => {
    const expected = "这台电脑正在处理其它请求（例如浏览目录），请稍后重试。"
    const inspectError = await errorOf(createAcpEnvironments(fakeChannel({
      inspectError: new DaemonHubError("daemon_busy"),
    }).channel).inspect("h5"))
    expect([inspectError.code, inspectError.message]).toEqual([ACP_ENV_ERROR.BUSY, expected])
    const installError = await errorOf(createAcpEnvironments(fakeChannel({
      installError: new DaemonHubError("daemon_busy"),
    }).channel).install("h5", "deepseek"))
    expect([installError.code, installError.message]).toEqual([ACP_ENV_ERROR.BUSY, expected])
  })

  it("Daemon 返回的形状不合法时按检测失败处理，不生成半份环境列表", async () => {
    const service = createAcpEnvironments(fakeChannel({
      inspect: { home: "C:\\Users\\X", installed: "zcode", missing: [] },
    }).channel)
    expect(await codeOf(service.inspect("h4"))).toBe(ACP_ENV_ERROR.INSPECT_FAILED)
  })
})

describe("createAcpEnvironments.install", () => {
  it("可安装预设原样传给通道", async () => {
    const fake = fakeChannel()
    await expect(createAcpEnvironments(fake.channel).install("h1", "deepseek")).resolves.toBeUndefined()
    expect(fake.calls).toEqual([{ op: "install", hostId: "h1", preset: "deepseek" }])
  })

  it("未知预设与无 npm 包的预设直接拒绝，不调用通道", async () => {
    const fake = fakeChannel()
    const service = createAcpEnvironments(fake.channel)
    expect(await codeOf(service.install("h1", "claude"))).toBe(ACP_ENV_ERROR.UNKNOWN)
    expect(await codeOf(service.install("h1", "zcode"))).toBe(ACP_ENV_ERROR.NOT_INSTALLABLE)
    expect(await codeOf(service.install("h1", "codeagent"))).toBe(ACP_ENV_ERROR.NOT_INSTALLABLE)
    expect(fake.calls).toHaveLength(0)
  })

  it("通道错误映射：离线/超时/启动失败/不允许，其余归为安装失败", async () => {
    const cases: Array<{ error: unknown; code: string }> = [
      { error: new AcpDaemonError(409, "daemon_host_offline", "offline"), code: ACP_ENV_ERROR.HOST_OFFLINE },
      { error: new DaemonHubError("daemon_offline"), code: ACP_ENV_ERROR.HOST_OFFLINE },
      { error: new DaemonHubError("daemon_timeout"), code: ACP_ENV_ERROR.TIMEOUT },
      { error: new DaemonHubError("daemon_spawn_failed"), code: ACP_ENV_ERROR.SPAWN_FAILED },
      { error: new DaemonHubError("daemon_not_supported"), code: ACP_ENV_ERROR.NOT_ALLOWED },
      { error: new AcpDaemonError(400, "invalid_preset", "bad"), code: ACP_ENV_ERROR.INSTALL_FAILED },
      { error: new Error("npm failed"), code: ACP_ENV_ERROR.INSTALL_FAILED },
    ]
    for (const { error, code } of cases) {
      const service = createAcpEnvironments(fakeChannel({ installError: error }).channel)
      expect(await codeOf(service.install("h1", "deepseek")), String((error as { code?: string }).code)).toBe(code)
    }
  })

  it("错误文案只由固定错误码决定", async () => {
    const service = createAcpEnvironments(fakeChannel({ installError: new Error("secret npm output") }).channel)
    const error = await errorOf(service.install("h1", "deepseek"))
    expect(error.code).toBe(ACP_ENV_ERROR.INSTALL_FAILED)
    expect(error.message).toBe("npm 安装未成功完成，请检查这台电脑的网络与 npm 配置后重试")
    expect(error.message).not.toContain("secret")
  })
})

describe("ACP_ENV_ERROR 常量", () => {
  it("错误码稳定，供管理接口与前端共用", () => {
    expect(ACP_ENV_ERROR).toEqual({
      UNKNOWN: "acp_env_unknown",
      NOT_INSTALLABLE: "acp_env_not_installable",
      HOST_OFFLINE: "acp_env_host_offline",
      BUSY: "acp_env_busy",
      NOT_ALLOWED: "acp_env_not_allowed",
      SPAWN_FAILED: "acp_env_spawn_failed",
      TIMEOUT: "acp_env_timeout",
      INSPECT_FAILED: "acp_env_inspect_failed",
      INSTALL_FAILED: "acp_env_install_failed",
    })
  })
})
