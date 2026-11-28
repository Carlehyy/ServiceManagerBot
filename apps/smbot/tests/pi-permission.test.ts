import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { ALLOW, DENY_NO_PERM, DENY_SILENT } from "../src/acl/index.js"
import { ConcurrencyGate } from "../src/agent/gate.js"
import { NullAgent } from "../src/agent/clients.js"
import { buildAgent } from "../src/agent/factory.js"
import {
  DEFAULT_PERMISSION_POLICY,
  FakePiRuntime,
  PI_GATE,
  PINNED_PERMISSION_EXTENSION,
  PiAgent,
  PiGateError,
  askEnabledForChannel,
  assertCanStartPi,
  assertForcedExtensionLocation,
  assertPermissionExtensionLoaded,
  deniedToolNames,
  isProjectExtensionDir,
  lockYoloRuntimeApi,
  normalizeExtensionConfig,
  parseJsonc,
  parsePolicyText,
  policyHasAsk,
  preparePiAgentDir,
  requesterFromAgentKey,
  resolvePermissionState,
} from "../src/agent/pi/index.js"

const temps: string[] = []
function tmp(): string {
  const d = mkdtempSync(path.join(os.tmpdir(), "smbot-pi-"))
  temps.push(d)
  return d
}
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true })
})

function stubExtension(root: string, version: string = PINNED_PERMISSION_EXTENSION.version): string {
  const dir = path.join(root, "pkg")
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({
    name: PINNED_PERMISSION_EXTENSION.package,
    version,
    description: "test stub, not the real package",
  }), "utf8")
  writeFileSync(path.join(dir, "index.ts"), "export default function () {}\n", "utf8")
  return dir
}


function expectCode(fn: () => unknown, code: string): void {
  try {
    fn()
  } catch (e) {
    expect(e).toBeInstanceOf(PiGateError)
    expect((e as PiGateError).code).toBe(code)
    return
  }
  throw new Error(`expected PiGateError(${code})`)
}

describe("pi policy fail-closed / ask=deny / no yolo", () => {
  it("把策略里的 ask 改写成 deny，建议只写 allow/deny", () => {
    const policy = parsePolicyText(`{
      // comment
      "defaultPolicy": { "tools": "ask", "bash": "ask", "mcp": "deny", "skills": "ask", "special": "ask" },
      "tools": { "read": "allow", "write": "ask", "nested": { "foo": "ask" } }
    }`)
    expect(policy.defaultPolicy.tools).toBe("deny")
    expect(policy.defaultPolicy.bash).toBe("deny")
    expect(policy.defaultPolicy.skills).toBe("deny")
    expect(policy.tools.write).toBe("deny")
    expect((policy.tools.nested as Record<string, string>).foo).toBe("deny")
    expect(policy.tools.read).toBe("allow")
    expect(policyHasAsk(policy)).toBe(false)
  })

  it("配置解析失败 fail-closed，不回退到 ask", () => {
    expect(() => parsePolicyText("{ not json")).toThrow(PiGateError)
    try {
      parsePolicyText("{ not json")
    } catch (e) {
      expect(e).toBeInstanceOf(PiGateError)
      expect((e as PiGateError).code).toBe(PI_GATE.POLICY_PARSE)
      expect((e as Error).message).toMatch(/fail-closed/)
    }
    expect(() => parsePolicyText(`{ "defaultPolicy": { "tools": "maybe" } }`)).toThrow(/fail-closed/)
    expect(parseJsonc("{}\n")).toEqual({})
  })

  it("yoloMode 为 true 或非法值时拒绝启动", () => {
    expect(() => normalizeExtensionConfig({ yoloMode: true })).toThrow(PiGateError)
    try { normalizeExtensionConfig({ yoloMode: true }) } catch (e) {
      expect((e as PiGateError).code).toBe(PI_GATE.YOLO_FORBIDDEN)
    }
    expectCode(() => normalizeExtensionConfig({ yoloMode: "yes" }), PI_GATE.POLICY_PARSE)
    expect(normalizeExtensionConfig({ enabled: true, yoloMode: false }).yoloMode).toBe(false)
  })

  it("无界面与第一期所有通道的 ask 都当 deny，且不启用 ask", () => {
    expect(askEnabledForChannel("welink")).toBe(false)
    expect(askEnabledForChannel("print")).toBe(false)
    expect(askEnabledForChannel("admin-ui")).toBe(false)
    expect(resolvePermissionState("ask", { hasUI: false, channel: "welink" })).toBe("deny")
    expect(resolvePermissionState("ask", { hasUI: false, channel: "print" })).toBe("deny")
    expect(resolvePermissionState("ask", { hasUI: true, channel: "welink" })).toBe("deny")
    expect(resolvePermissionState("ask", { hasUI: true, channel: "admin-ui" })).toBe("deny")
    expect(resolvePermissionState("allow", { hasUI: false, channel: "print" })).toBe("allow")
    expect(resolvePermissionState("deny", { hasUI: true, channel: "admin-ui" })).toBe("deny")
  })

  it("默认策略只读放行、危险操作与 Skill/MCP 默认 deny", () => {
    const denied = deniedToolNames(DEFAULT_PERMISSION_POLICY)
    expect(denied).toEqual(expect.arrayContaining(["write", "edit", "bash", "skill:*", "mcp:*"]))
    expect(DEFAULT_PERMISSION_POLICY.tools.read).toBe("allow")
    expect(DEFAULT_PERMISSION_POLICY.defaultPolicy.tools).toBe("deny")
    expect(DEFAULT_PERMISSION_POLICY.skills["*"]).toBe("deny")
  })
})

describe("pi forced extension load", () => {
  it("把钉死的 0.8.0 装进受控 PI_CODING_AGENT_DIR，拒绝项目目录与错误版本", () => {
    const root = tmp()
    const agentDir = path.join(root, "pi-agent")
    const src = stubExtension(root, "0.8.0")
    const env = preparePiAgentDir({ agentDir, cwd: path.join(root, "project"), extensionSourceDir: src })
    expect(env.version).toBe("0.8.0")
    expect(env.extensionDir).toBe(path.join(agentDir, "extensions", "pi-permission-system"))
    expect(JSON.parse(readFileSync(env.extensionConfigPath, "utf8")).yoloMode).toBe(false)
    expect(env.policy.tools.read).toBe("allow")
    expect(isProjectExtensionDir(env.extensionDir, path.join(root, "project"))).toBe(false)

    const projectExt = path.join(root, "project", ".pi", "extensions", "pi-permission-system")
    expect(isProjectExtensionDir(projectExt, path.join(root, "project"))).toBe(true)
    expectCode(() => assertForcedExtensionLocation(projectExt, agentDir, path.join(root, "project")), PI_GATE.EXTENSION_LOCATION)

    const bad = stubExtension(path.join(root, "bad"), "0.9.0")
    expect(() => preparePiAgentDir({
      agentDir: path.join(root, "pi-agent-bad"),
      cwd: path.join(root, "project"),
      extensionSourceDir: bad,
    })).toThrow(/0\.8\.0/)
  })

  it("已有损坏策略或 yolo 配置时 fail-closed / 禁 yolo", () => {
    const root = tmp()
    const agentDir = path.join(root, "pi-agent")
    const src = stubExtension(root)
    mkdirSync(agentDir, { recursive: true })
    writeFileSync(path.join(agentDir, "pi-permissions.jsonc"), "{ broken", "utf8")
    expectCode(() => preparePiAgentDir({ agentDir, cwd: root, extensionSourceDir: src }), PI_GATE.POLICY_PARSE)

    const agentDir2 = path.join(root, "pi-agent-2")
    const envPrep = () => preparePiAgentDir({
      agentDir: agentDir2,
      cwd: root,
      extensionSourceDir: src,
      extensionConfigText: `{ "enabled": true, "yoloMode": true }`,
    })
    expectCode(envPrep, PI_GATE.YOLO_FORBIDDEN)
  })

  it("扩展未出现在已加载列表时拒绝跑 Agent", () => {
    const root = tmp()
    const env = preparePiAgentDir({
      agentDir: path.join(root, "pi-agent"),
      cwd: root,
      extensionSourceDir: stubExtension(root),
    })
    expectCode(() => assertPermissionExtensionLoaded(env, { loadedNames: [] }), PI_GATE.EXTENSION_NOT_LOADED)
    expectCode(() => assertPermissionExtensionLoaded(env, { loadedNames: ["pi-permission-system"], yoloMode: true }), PI_GATE.YOLO_FORBIDDEN)
    expect(() => assertPermissionExtensionLoaded(env, { loadedNames: ["pi-permission-system"], yoloMode: false })).not.toThrow()
  })
})

describe("pi agent start guards", () => {
  it("名单拒绝时不拉起 Pi 会话", async () => {
    const root = tmp()
    const env = preparePiAgentDir({
      agentDir: path.join(root, "pi-agent"),
      cwd: root,
      extensionSourceDir: stubExtension(root),
    })
    const runtime = new FakePiRuntime()
    const agent = new PiAgent({ env, runtime, gate: new ConcurrencyGate(1) })
    expectCode(() => assertCanStartPi(DENY_NO_PERM), PI_GATE.ACL_DENIED)
    expectCode(() => assertCanStartPi(DENY_SILENT), PI_GATE.ACL_DENIED)
    expect(() => assertCanStartPi(ALLOW)).not.toThrow()

    const denied = await agent.ask("hello", {
      chatKey: "chat|dm_z00100001|public|main",
      timeoutSec: 5,
      allowed: false,
      aclDecision: DENY_NO_PERM,
      requesterId: "z00100001",
    })
    expect(denied.ok).toBe(false)
    expect(denied.error).toBe(PI_GATE.ACL_DENIED)
    expect(denied.accepted).toBe(false)
    expect(runtime.started).toBe(false)
    expect(runtime.sessions.size).toBe(0)
  })

  it("扩展未加载或运行中打开 yolo 时拒绝启动，不创建会话", async () => {
    const root = tmp()
    const env = preparePiAgentDir({
      agentDir: path.join(root, "pi-agent"),
      cwd: root,
      extensionSourceDir: stubExtension(root),
    })
    const missing = new FakePiRuntime()
    missing.extensions = []
    const a = new PiAgent({ env, runtime: missing, gate: new ConcurrencyGate(1) })
    const r1 = await a.ask("hi", { chatKey: "chat|dm_h00914276|public|main", timeoutSec: 5, requesterId: "h00914276" })
    expect(r1.ok).toBe(false)
    expect(r1.error).toBe(PI_GATE.EXTENSION_NOT_LOADED)
    expect(missing.sessions.size).toBe(0)

    const yolo = new FakePiRuntime()
    yolo.yolo = true
    const b = new PiAgent({ env, runtime: yolo, gate: new ConcurrencyGate(1) })
    const r2 = await b.ask("hi", { chatKey: "chat|dm_h00914276|public|main", timeoutSec: 5, requesterId: "h00914276" })
    expect(r2.error).toBe(PI_GATE.YOLO_FORBIDDEN)
    expect(yolo.sessions.size).toBe(0)
  })

  it("允许对话后沿用会话键并把工号传给 Pi", async () => {
    const root = tmp()
    const env = preparePiAgentDir({
      agentDir: path.join(root, "pi-agent"),
      cwd: root,
      extensionSourceDir: stubExtension(root),
    })
    const runtime = new FakePiRuntime()
    const agent = new PiAgent({ env, runtime, gate: new ConcurrencyGate(1) })
    const key = "chat|group_1022_h00914276|public|main"
    expect(requesterFromAgentKey(key)).toBe("h00914276")
    expect(requesterFromAgentKey("dm_z00100001")).toBe("z00100001")
    const res = await agent.ask("hello", { chatKey: key, timeoutSec: 5 })
    expect(res.ok).toBe(true)
    expect(res.text).toBe("PI:hello")
    expect(runtime.started).toBe(true)
    const sess = [...runtime.sessions.values()][0]
    expect(sess?.requesterId).toBe("h00914276")
    expect(sess?.convKey).toBe(key)
    expect(runtime.prompts[0]?.requesterId).toBe("h00914276")
    expect(agent.hasSession(key)).toBe(true)
  })

  it("运行时 API 无法打开 yoloMode", () => {
    lockYoloRuntimeApi()
    const api = (globalThis as { __piPermissionSystem?: { setYoloMode(v: boolean): { error?: string; yoloMode: boolean }; getYoloMode(): boolean } }).__piPermissionSystem
    expect(api?.getYoloMode()).toBe(false)
    expect(api?.setYoloMode(true).error).toMatch(/forbidden/)
    expect(api?.getYoloMode()).toBe(false)
  })
})

describe("buildAgent pi backend", () => {
  it("backend=pi 时权限门失败返回 NullAgent，不回落到 print", () => {
    const root = tmp()
    const client = buildAgent({
      baseDir: root,
      config: { agent_backend: "pi", codeagent: path.join(root, "codeagent.exe") },
      env: { SMBOT_AGENT_BACKEND: "pi" },
      store: null,
      callbackPort: 14081,
      exists: () => true,
    })
    expect(client.backend).toBe("none")
    expect(client).toBeInstanceOf(NullAgent)
  })

  it("backend=pi 且权限门通过时使用 PiAgent，CodeAgent 仅显式 codeagent 时按 -p 装配", async () => {
    const root = tmp()
    const runtime = new FakePiRuntime()
    const pi = buildAgent({
      baseDir: root,
      config: { agent_backend: "pi" },
      env: { SMBOT_PI_AGENT_DIR: path.join(root, "pi-agent") },
      store: null,
      callbackPort: 14081,
      piRuntime: runtime,
      piExtensionSourceDir: stubExtension(root),
    })
    expect(pi.backend).toBe("pi")
    const res = await pi.ask("ping", { chatKey: "chat|dm_h00914276|public|main", timeoutSec: 5 })
    expect(res.ok).toBe(true)

    const print = buildAgent({
      baseDir: root,
      config: { agent_backend: "codeagent", codeagent: path.join(root, "codeagent.exe") },
      env: { SMBOT_AGENT_BACKEND: "codeagent" },
      store: null,
      callbackPort: 14081,
      exists: () => true,
      runner: async () => "ok",
    })
    expect(print.backend).toBe("print")
  })
})
