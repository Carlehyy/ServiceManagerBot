/**
 * 助手工作区 v3 持久化口径与磁盘读取：归属必填、主机只能是 Daemon、助手必须绑定主机、
 * 仅接受白名单预设、每人至多一台默认主机；旧版本（v1 本机/WSL、v2 SSH）一律按无效处理。
 * 全部用临时目录里的合成配置。
 */
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import { ACP_WORKSPACE_FILE, AcpWorkspace, WORKSPACE_VERSION, parseWorkspace, serializeWorkspace, type WorkspaceData } from "../src/agent/acp/workspace.js"
import { journalPath } from "../src/agent/acp/workspace-journal.js"
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..")
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const HOST = { id: "dev", ownerId: 1, name: "开发电脑", kind: "daemon", os: "windows" }
const WIN_CWD = String.raw`C:\work`
const PROFILE = { id: "helper", ownerId: 1, name: "助手", preset: "deepseek", hostId: "dev", cwd: WIN_CWD }
const doc = (patch: Record<string, unknown> = {}): WorkspaceData => ({ version: WORKSPACE_VERSION, hosts: [HOST], profiles: [PROFILE], ...patch }) as WorkspaceData

function fixture() {
  const dir = mkdtempSync(path.join(tmpdir(), "smbot-acp-workspace-"))
  dirs.push(dir)
  return { dir, file: path.join(dir, ACP_WORKSPACE_FILE), workspace: new AcpWorkspace(dir) }
}

describe("parseWorkspace（v3）", () => {
  it.each(["macos", "linux"])("%s 保留系统与 POSIX 目录，拒绝相对路径和盘符", os => {
    const data = (cwd: string) => doc({ hosts: [{ ...HOST, os }], profiles: [{ ...PROFILE, cwd }] })
    const valid = data("/home/成员/项目 A")
    expect(parseWorkspace(JSON.parse(serializeWorkspace(valid)))).toEqual(valid)
    for (const cwd of [WIN_CWD, "relative", "~/work"]) expect(() => parseWorkspace(data(cwd))).toThrow("绝对工作目录")
  })

  it("合法文档原样解析，序列化可往返", () => {
    expect(parseWorkspace(doc())).toEqual(doc())
    expect(parseWorkspace(JSON.parse(serializeWorkspace(doc())))).toEqual(doc())
    expect(WORKSPACE_VERSION).toBe(3)
  })

  it("旧版本（v1 本机/WSL、v2 SSH）一律无效并提示迁移，不隐式转换归属", () => {
    expect(() => parseWorkspace({ version: 1, hosts: [], profiles: [] })).toThrow("请先运行助手工作区迁移")
    expect(() => parseWorkspace({ version: 2, hosts: [], profiles: [] })).toThrow("请先运行助手工作区迁移")
    expect(() => parseWorkspace({ version: "3", hosts: [], profiles: [] })).toThrow("请先运行助手工作区迁移")
  })

  it("主机：归属账号必填，kind 只能是 daemon，os 只能是支持的系统", () => {
    const bad = (host: unknown) => () => parseWorkspace({ version: 3, hosts: [host], profiles: [] })
    expect(bad({ ...HOST, ownerId: undefined })).toThrow("缺少有效的归属账号")
    expect(bad({ ...HOST, ownerId: 0 })).toThrow("缺少有效的归属账号")
    expect(bad({ ...HOST, ownerId: 1.5 })).toThrow("缺少有效的归属账号")
    expect(bad({ ...HOST, kind: "ssh" })).toThrow("Daemon")
    expect(bad({ ...HOST, kind: "wsl" })).toThrow("Daemon")
    expect(bad({ ...HOST, kind: undefined })).toThrow("Daemon")
    expect(bad({ ...HOST, os: undefined })).toThrow("电脑系统无效")
    expect(bad({ ...HOST, os: "unix" })).toThrow("电脑系统无效")
    expect(bad({ ...HOST, target: "dev@example" })).toThrow("无效字段")
    expect(bad({ ...HOST, command: "sh" })).toThrow("无效字段")
    expect(bad({ ...HOST, name: "" })).toThrow("不能为空")
  })

  it("默认主机标记只能是 true：每人至多一台，false 与其它值都拒绝", () => {
    const hosts = (list: unknown[]) => () => parseWorkspace({ version: 3, hosts: list, profiles: [] })
    expect(parseWorkspace({ version: 3, hosts: [{ ...HOST, default: true }], profiles: [] }).hosts[0]!.default).toBe(true)
    expect(hosts([{ ...HOST, default: false }])).toThrow("默认主机标记无效")
    expect(hosts([{ ...HOST, default: "true" }])).toThrow("默认主机标记无效")
    expect(hosts([{ ...HOST, default: true }, { ...HOST, id: "dev2", default: true }])).toThrow("每位用户只能有一台默认电脑")
    // 不同归属账号各有一台默认电脑是允许的。
    expect(parseWorkspace({
      version: 3,
      hosts: [{ ...HOST, default: true }, { ...HOST, id: "dev2", ownerId: 2, default: true }],
      profiles: [],
    }).hosts).toHaveLength(2)
  })

  it("助手：必须绑定已登记的主机，归属与主机一致，仅接受白名单预设，工作目录是 Windows 绝对路径", () => {
    const bad = (profile: unknown) => () => parseWorkspace({ version: 3, hosts: [HOST], profiles: [profile] })
    expect(bad({ ...PROFILE, hostId: undefined })).toThrow("必须选择运行主机")
    expect(bad({ ...PROFILE, hostId: "" })).toThrow("必须选择运行主机")
    expect(bad({ ...PROFILE, hostId: "nope" })).toThrow("引用的主机不存在")
    expect(bad({ ...PROFILE, ownerId: 2 })).toThrow("归属账号不一致")
    expect(bad({ ...PROFILE, ownerId: undefined })).toThrow("缺少有效的归属账号")
    const codex = doc({ profiles: [{ ...PROFILE, preset: "codex" }] })
    expect(parseWorkspace(JSON.parse(serializeWorkspace(codex)))).toEqual(codex)
    expect(bad({ ...PROFILE, preset: "codex", command: "other" })).toThrow("无效字段")
    expect(bad({ ...PROFILE, preset: "claude" })).toThrow("受支持的 ACP 预设")
    expect(bad({ ...PROFILE, preset: undefined })).toThrow("受支持的 ACP 预设")
    expect(bad({ ...PROFILE, cwd: "relative" })).toThrow("盘符或 UNC")
    expect(bad({ ...PROFILE, cwd: "/srv/work" })).toThrow("盘符或 UNC")
    expect(bad({ ...PROFILE, cwd: "" })).toThrow("不能为空")
    const depth = doc({ profiles: [{ ...PROFILE, preset: "codex", model: "demo/fast", thought: "high" }] })
    expect(parseWorkspace(JSON.parse(serializeWorkspace(depth)))).toEqual(depth)
    expect(bad({ ...PROFILE, thought: "low" })).toThrow("思考深度")
    expect(bad({ ...PROFILE, model: "demo/fast", thought: "invalid value" })).toThrow("思考深度")
    expect(bad({ ...PROFILE, model: "bad model" })).toThrow("模型 ID")
    expect(bad({ ...PROFILE, args: ["--acp"] })).toThrow("无效字段")
    expect(bad({ ...PROFILE, owner: 1 })).toThrow("无效字段")
    expect(parseWorkspace({ version: 3, hosts: [HOST], profiles: [{ ...PROFILE, cwd: "\\\\server\\share" }] }).profiles[0]!.cwd)
      .toBe("\\\\server\\share")
    expect(parseWorkspace({ version: 3, hosts: [HOST], profiles: [{ ...PROFILE, preset: "zcode", model: "w3/GLM-5.3-Auto(Volcano-MaaS)" }] }).profiles[0]!.model)
      .toBe("w3/GLM-5.3-Auto(Volcano-MaaS)")
  })

  it("共享标记仅接受布尔值，缺省与 false 均保持旧格式，true 可往返", () => {
    expect(parseWorkspace(doc()).profiles[0]).not.toHaveProperty("shared")
    expect(parseWorkspace(doc({ profiles: [{ ...PROFILE, shared: false }] })).profiles[0]).not.toHaveProperty("shared")
    const shared = parseWorkspace(doc({ profiles: [{ ...PROFILE, shared: true }] }))
    expect(shared.profiles[0]!.shared).toBe(true)
    expect(parseWorkspace(JSON.parse(serializeWorkspace(shared))).profiles[0]!.shared).toBe(true)
    expect(() => parseWorkspace(doc({ profiles: [{ ...PROFILE, shared: "yes" }] }))).toThrow("共享状态格式错误")
  })

  it("ID 规则、重复与下线清单", () => {
    expect(parseWorkspace(doc({ offlineAgentIds: ["helper"] })).offlineAgentIds).toEqual(["helper"])
    expect(() => parseWorkspace(doc({ profiles: [PROFILE, PROFILE] }))).toThrow("已被使用")
    expect(() => parseWorkspace(doc({ profiles: [{ ...PROFILE, id: "Bad Id" }] }))).toThrow("ID 须以小写字母开头")
    expect(() => parseWorkspace(doc({ hosts: [HOST, { ...HOST }] }))).toThrow("已被使用")
    expect(() => parseWorkspace(doc({ offlineAgentIds: ["helper", "helper"] }))).toThrow("重复")
    expect(() => parseWorkspace(doc({ offlineAgentIds: ["Bad Id"] }))).toThrow("下线助手 ID")
    expect(() => parseWorkspace(doc({ offlineAgentIds: "helper" as unknown as string[] }))).toThrow("下线助手清单格式错误")
    expect(() => parseWorkspace(doc({ offlineAgentIds: Array.from({ length: 201 }, (_, i) => `agent-${i}`) }))).toThrow("最多 200 个")
    // 下线条目是否存在由保存接口对照最终清单校验，这里只做格式校验。
    expect(parseWorkspace(doc({ offlineAgentIds: ["gone"] })).offlineAgentIds).toEqual(["gone"])
    // 未给出下线清单时不产出该键（序列化也据此省略）。
    expect(parseWorkspace(doc())).not.toHaveProperty("offlineAgentIds")
  })

  it("主机与助手各最多 100 个", () => {
    expect(() => parseWorkspace({ version: 3, hosts: Array.from({ length: 101 }, (_, i) => ({ ...HOST, id: `host-${i}` })), profiles: [] })).toThrow("各最多 100 个")
    expect(() => parseWorkspace({ version: 3, hosts: [HOST], profiles: Array.from({ length: 101 }, (_, i) => ({ ...PROFILE, id: `agent-${i}` })) })).toThrow("各最多 100 个")
  })
})

describe("仓库示例配置", () => {
  it("eabot_config/acp-workspace.example.json 是现行 v3 Daemon 模板，parseWorkspace 能直接接受", () => {
    const example = JSON.parse(readFileSync(path.join(REPO_ROOT, "eabot_config", "acp-workspace.example.json"), "utf8")) as unknown
    const parsed = parseWorkspace(example)
    expect(parsed.version).toBe(WORKSPACE_VERSION)
    expect(parsed.hosts.length).toBeGreaterThan(0)
    expect(parsed.hosts.every((host) => host.kind === "daemon" && host.os === "windows")).toBe(true)
    expect(parsed.profiles.length).toBeGreaterThan(0)
    // 助手必须绑定同归属的示例电脑，且工作目录是 Windows 绝对路径。
    for (const profile of parsed.profiles) {
      const host = parsed.hosts.find((item) => item.id === profile.hostId)
      expect(host?.ownerId).toBe(profile.ownerId)
      expect(profile.cwd).toMatch(/^[A-Za-z]:\\/)
    }
  })
})

describe("AcpWorkspace 磁盘读取", () => {
  it("文件缺失是 missing；写入后 ready，revision 等于文件内容的 SHA-256", () => {
    const { file, workspace } = fixture()
    expect(workspace.read()).toMatchObject({ status: "missing", revision: "missing" })
    writeFileSync(file, serializeWorkspace(doc()), "utf8")
    const raw = readFileSync(file)
    expect(workspace.read()).toMatchObject({ status: "ready", revision: createHash("sha256").update(raw).digest("hex") })
    expect(workspace.read().offlineAgentIds).toEqual([])
  })

  it("旧版本或损坏文件按 invalid 处理，且不会被当成空白配置", () => {
    const { file, workspace } = fixture()
    writeFileSync(file, JSON.stringify({ version: 2, hosts: [], profiles: [] }), "utf8")
    expect(workspace.read().status).toBe("invalid")
    writeFileSync(file, "{ broken", "utf8")
    expect(workspace.read()).toMatchObject({ status: "invalid", hosts: [], profiles: [] })
    expect(existsSync(file)).toBe(true)
  })

  it("外部改写文件后下一次读取立即反映（含 A→B→A）", () => {
    const { file, workspace } = fixture()
    const future = new Date(Date.UTC(2026, 0, 1))
    const write = (name: string, tick: number) => {
      writeFileSync(file, serializeWorkspace(doc({ profiles: [{ ...PROFILE, name }] })), "utf8")
      const at = new Date(future.getTime() + tick * 1000)
      // 让修改时间严格递增，保证读取侧的文件戳失效。
      utimesSync(file, at, at)
    }
    write("A", 1)
    expect(workspace.read().profiles[0]!.name).toBe("A")
    write("B", 2)
    expect(workspace.read().profiles[0]!.name).toBe("B")
    write("A", 3)
    expect(workspace.read().profiles[0]!.name).toBe("A")
  })

  it("上次保存留有事务日志：读取前自动恢复旧内容，再按恢复后的状态读取", () => {
    const { dir, file, workspace } = fixture()
    const secrets = path.join(dir, "acp-secrets.json")
    const before = serializeWorkspace(doc())
    const after = serializeWorkspace(doc({ profiles: [{ ...PROFILE, name: "改过的名字" }] }))
    // 模拟“工作区已替换、密文文件尚未写入、事务没收尾”的中断状态。
    writeFileSync(file, after, "utf8")
    writeFileSync(journalPath(dir), JSON.stringify({
      version: 1, id: "synthetic",
      files: [
        { path: file, staging: null, before: Buffer.from(before).toString("base64"), after: Buffer.from(after).toString("base64") },
        { path: secrets, staging: null, before: null, after: Buffer.from("secrets-after").toString("base64") },
      ],
    }), "utf8")
    expect(workspace.read().profiles[0]!.name).toBe("助手")
    expect(existsSync(secrets)).toBe(false)
    expect(existsSync(journalPath(dir))).toBe(false)
  })

  it("日志无法收尾时按 invalid 处理，不带着不确定的状态继续", () => {
    const { dir, file, workspace } = fixture()
    writeFileSync(file, serializeWorkspace(doc()), "utf8")
    writeFileSync(journalPath(dir), "{ broken", "utf8")
    expect(workspace.read().status).toBe("invalid")
  })
})
