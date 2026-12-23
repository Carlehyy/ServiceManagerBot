/**
 * ACP 预设与会话参数校验：只允许 登记的 ACP 预设，且只经目标机上的 Daemon 运行。
 * 本模块只校验、不执行：agent 进程由目标机上的 Daemon 启动，cwd/model 只经 ACP session/new 传递。
 * 全部使用合成主机与路径，不启动任何进程、不连接任何主机。
 */
import { describe, expect, it } from "vitest"
import {
  ACP_MODEL_ID,
  acpPreset,
  acpPresetIds,
  acpPresets,
  isHostAbsolute,
  isText,
  isWindowsAbsolute,
  planSession,
  validateHost,
  type AcpHost,
  type AcpProfile,
} from "../src/agent/acp/launch.js"

const ORDER = ["zcode", "codeagent", "deepseek", "codex"]
const WINDOWS_CWD = "D:\\工作 目录\\项目 ' `$HOME $(not-executed)"
const HOST: AcpHost = { id: "hwin", name: "Windows 构建机", kind: "daemon", os: "windows", ownerId: 7 }

function profile(overrides: Partial<AcpProfile> = {}): AcpProfile {
  return { id: "p1", ownerId: 7, name: "助手", preset: "zcode", hostId: "hwin", cwd: WINDOWS_CWD, model: "provider/model:test", ...overrides }
}

describe("预设清单", () => {
  it("只保留白名单预设，全部标记远端且不做本机 installed 误判", () => {
    expect(acpPresetIds()).toEqual(ORDER)
    expect(acpPresets().map(item => item.id)).toEqual(ORDER)
    expect(acpPresets().every(item => item.remote && !item.installed)).toBe(true)
    expect(acpPreset("zcode")).toEqual({ id: "zcode", name: "ZCode", remote: true })
    expect(acpPreset("codeagent")).toMatchObject({ name: "CodeAgent 3.x", remote: true })
    expect(acpPreset("codex")).toMatchObject({ name: "Codex", remote: true })
    expect(acpPreset("deepseek")).toMatchObject({ name: "DeepSeek", remote: true })
    // 预设只描述“选哪个 Agent”；启动命令与参数由目标机上的 Daemon 解析，平台不再保存。
    for (const id of ORDER) expect(acpPreset(id)).not.toHaveProperty("command")
    for (const removed of ["claude", "codex-cli", "opencode", "nga", "pi", "omp", "hermes"]) expect(acpPreset(removed)).toBeNull()
    expect(acpPreset("")).toBeNull()
    expect(acpPreset("ZCode")).toBeNull()
  })
})

describe("文本与 Windows 路径校验", () => {
  it("isText：非空、不超长、不含控制字符", () => {
    expect(isText("abc", 3)).toBe(true)
    expect(isText("working dir", 80)).toBe(true)
    expect(isText("", 80)).toBe(false)
    expect(isText("abcd", 3)).toBe(false)
    expect(isText("a\nb", 80)).toBe(false)
    expect(isText("a\u0000b", 80)).toBe(false)
    expect(isText("a\u007fb", 80)).toBe(false)
    expect(isText(42, 80)).toBe(false)
    expect(isText(undefined, 80)).toBe(false)
  })

  it("Windows cwd 要盘符或 UNC，允许空格中文但拒绝引号、通配符与根相对路径", () => {
    for (const value of [WINDOWS_CWD, "C:\\work", "D:/工作 目录/project", "\\\\server\\share\\目录", "\\\\server\\share"]) {
      expect(isWindowsAbsolute(value), value).toBe(true)
      expect(isHostAbsolute(value, "windows"), value).toBe(true)
    }
    for (const value of ["C:relative", "\\work", "/srv/work", "D:\\bad\"cwd", "D:\\bad*cwd", "\\\\server-only", "D:\\bad\ncwd", "", "D:\\bad?cwd", "D:\\bad|cwd", "D:\\bad<cwd"]) {
      expect(isWindowsAbsolute(value), value).toBe(false)
    }
    expect(isWindowsAbsolute(`C:\\${"d".repeat(4094)}`)).toBe(false)
  })
})

describe("模型 ID 规则保持兼容", () => {
  it("允许 provider/model、llama3:8b 与 CodeAgent 模型名中的括号", () => {
    expect(ACP_MODEL_ID.test("w3/GLM-5.3-Auto(Volcano-MaaS)")).toBe(true)
    expect(ACP_MODEL_ID.test("account:demo\\GLM-5.3-Flash")).toBe(true)
    expect(ACP_MODEL_ID.test("deepseek-chat")).toBe(true)
    expect(ACP_MODEL_ID.test("llama3:8b")).toBe(true)
    expect(ACP_MODEL_ID.test("bad model")).toBe(false)
    expect(ACP_MODEL_ID.test("-leading")).toBe(false)
    expect(ACP_MODEL_ID.test("")).toBe(false)
    expect(ACP_MODEL_ID.test("a".repeat(200))).toBe(true)
    expect(ACP_MODEL_ID.test("a".repeat(201))).toBe(false)
  })
})

describe("主机字段校验", () => {
  it("只接受支持的 Daemon 主机与协议系统名", () => {
    expect(validateHost(HOST)).toBe(true)
    expect(validateHost({ ...HOST, default: true })).toBe(true)
    for (const host of [
      { ...HOST, kind: "ssh" },
      { ...HOST, kind: "wsl" },
      { ...HOST, os: "unix" },
      { ...HOST, os: "darwin" },
      { ...HOST, default: false },
      { ...HOST, default: "yes" },
    ]) expect(validateHost(host as unknown as AcpHost), JSON.stringify(host)).toBe(false)
  })

  it("id 与名称必填且不超长，ownerId 出现时必须是正整数", () => {
    expect(validateHost({ ...HOST, id: "" })).toBe(false)
    expect(validateHost({ ...HOST, id: "a".repeat(65) })).toBe(false)
    expect(validateHost({ ...HOST, name: "" })).toBe(false)
    expect(validateHost({ ...HOST, name: "n".repeat(121) })).toBe(false)
    expect(validateHost({ ...HOST, ownerId: 0 })).toBe(false)
    expect(validateHost({ ...HOST, ownerId: 1.5 })).toBe(false)
    expect(validateHost({ ...HOST, ownerId: "7" } as unknown as AcpHost)).toBe(false)
    expect(validateHost(null as unknown as AcpHost)).toBe(false)
    expect(validateHost("host" as unknown as AcpHost)).toBe(false)
  })
})

describe("planSession", () => {
  it("校验通过时只产出 sessionCwd 与 model，供 Daemon 启动 agent", () => {
    expect(planSession(profile(), HOST)).toEqual({ sessionCwd: WINDOWS_CWD, model: "provider/model:test" })
    expect(planSession(profile({ cwd: "C:\\work" }), HOST)).toEqual({ sessionCwd: "C:\\work", model: "provider/model:test" })
    const unset = planSession(profile(), HOST)!
    expect(Object.keys(unset)).toEqual(["sessionCwd", "model"])
  })

  it("未指定模型时不带 model 键；非字符串模型按未指定处理", () => {
    const noModel = { ...profile() }
    delete noModel.model
    expect(planSession(noModel, HOST)).toEqual({ sessionCwd: WINDOWS_CWD })
    expect(planSession(profile({ model: 42 as unknown as string }), HOST)).toEqual({ sessionCwd: WINDOWS_CWD })
  })

  it("拒绝其他预设、非主机绝对路径的 cwd 与非法模型", () => {
    expect(planSession(profile({ preset: "claude" }), HOST)).toBeNull()
    expect(planSession(profile({ preset: "" }), HOST)).toBeNull()
    expect(planSession(profile({ cwd: "relative\\path" }), HOST)).toBeNull()
    expect(planSession(profile({ cwd: "/srv/work" }), HOST)).toBeNull()
    expect(planSession(profile({ cwd: "C:\\work\" & calc #" }), HOST)).toBeNull()
    expect(planSession(profile({ cwd: "" }), HOST)).toBeNull()
    expect(planSession(profile({ model: "bad model" }), HOST)).toBeNull()
    expect(planSession(null as unknown as AcpProfile, HOST)).toBeNull()
  })

  it("拒绝主机缺失、hostId 不匹配与归属不一致", () => {
    expect(planSession(profile(), undefined)).toBeNull()
    expect(planSession(profile({ hostId: "other" }), HOST)).toBeNull()
    expect(planSession(profile({ hostId: "" }), HOST)).toBeNull()
    expect(planSession(profile({ hostId: undefined as unknown as string }), HOST)).toBeNull()
    expect(planSession(profile({ ownerId: 8 }), HOST)).toBeNull()
    expect(planSession(profile({ ownerId: 0 }), HOST)).toBeNull()
    expect(planSession(profile({ ownerId: 1.5 }), HOST)).toBeNull()
    expect(planSession(profile({ ownerId: undefined as unknown as number }), HOST)).toBeNull()
  })

  it("主机记录本身无效时整体失败，不退回任何本机入口", () => {
    expect(planSession(profile(), { ...HOST, kind: "ssh" } as unknown as AcpHost)).toBeNull()
    expect(planSession(profile(), { ...HOST, os: "linux" } as unknown as AcpHost)).toBeNull()
    expect(planSession(profile(), { ...HOST, ownerId: 0 })).toBeNull()
  })
})
