/**
 * 助手工作区 v2 持久化口径与磁盘读取：归属必填、仅 SSH、主机系统必填、助手必须绑定主机、预设限三种。
 * 全部用临时目录里的合成配置。
 */
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { ACP_WORKSPACE_FILE, AcpWorkspace, parseWorkspace, serializeWorkspace, type WorkspaceData } from "../src/agent/acp/workspace.js"
import { journalPath } from "../src/agent/acp/workspace-journal.js"
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const HOST = { id: "dev", ownerId: 1, name: "开发机", kind: "ssh", os: "linux", target: "dev@example" }
const WIN_CWD = String.raw`C:\work`
const PROFILE = { id: "helper", ownerId: 1, name: "助手", preset: "deepseek", hostId: "dev", cwd: "/home/dev/work" }
const doc = (patch: Record<string, unknown> = {}): WorkspaceData => ({ version: 2, hosts: [HOST], profiles: [PROFILE], ...patch }) as WorkspaceData

function fixture() {
  const dir = mkdtempSync(path.join(tmpdir(), "smbot-acp-workspace-"))
  dirs.push(dir)
  return { dir, file: path.join(dir, ACP_WORKSPACE_FILE), workspace: new AcpWorkspace(dir) }
}

describe("parseWorkspace（v2）", () => {
  it("合法文档原样解析，序列化可往返", () => {
    expect(parseWorkspace(doc())).toEqual(doc())
    expect(parseWorkspace(JSON.parse(serializeWorkspace(doc())))).toEqual(doc())
  })

  it("旧版本一律无效并提示迁移，不隐式转换归属", () => {
    expect(() => parseWorkspace({ version: 1, hosts: [], profiles: [] })).toThrow("请先运行助手工作区迁移")
  })

  it("主机：归属账号必填，只能是 SSH，主机系统必填", () => {
    const bad = (host: unknown) => () => parseWorkspace({ version: 2, hosts: [host], profiles: [] })
    expect(bad({ ...HOST, ownerId: undefined })).toThrow("缺少有效的归属账号")
    expect(bad({ ...HOST, ownerId: 0 })).toThrow("缺少有效的归属账号")
    expect(bad({ ...HOST, kind: "wsl", target: "Ubuntu" })).toThrow("不再支持本机与 WSL")
    expect(bad({ ...HOST, os: undefined })).toThrow("请选择主机系统")
    expect(bad({ ...HOST, target: "-oProxyCommand=x" })).toThrow("SSH 主机")
    expect(bad({ ...HOST, command: "sh" })).toThrow("无效字段")
  })

  it("助手：必须绑定已登记的主机，归属与主机一致，预设限三种，工作目录按主机系统校验", () => {
    const bad = (profile: unknown) => () => parseWorkspace({ version: 2, hosts: [HOST], profiles: [profile] })
    expect(bad({ ...PROFILE, hostId: undefined })).toThrow("必须选择运行主机")
    expect(bad({ ...PROFILE, hostId: "nope" })).toThrow("引用的主机不存在")
    expect(bad({ ...PROFILE, ownerId: 2 })).toThrow("归属账号不一致")
    expect(bad({ ...PROFILE, ownerId: undefined })).toThrow("缺少有效的归属账号")
    expect(bad({ ...PROFILE, preset: "claude" })).toThrow("ZCode、CodeAgent 或 DeepSeek")
    expect(bad({ ...PROFILE, cwd: "C:\\work" })).toThrow("以 / 开头")
    expect(bad({ ...PROFILE, model: "bad model" })).toThrow("模型 ID")
    expect(bad({ ...PROFILE, args: ["--acp"] })).toThrow("无效字段")
    expect(() => parseWorkspace({ version: 2, hosts: [{ ...HOST, os: "windows" }], profiles: [{ ...PROFILE, cwd: "/work" }] })).toThrow("盘符或 UNC")
    expect(parseWorkspace({ version: 2, hosts: [{ ...HOST, os: "windows" }], profiles: [{ ...PROFILE, preset: "zcode", cwd: WIN_CWD }] }).profiles[0]!.cwd).toBe(WIN_CWD)
  })

  it("ID 规则、重复与下线清单", () => {
    expect(() => parseWorkspace(doc({ profiles: [PROFILE, PROFILE] }))).toThrow("已被使用")
    expect(() => parseWorkspace(doc({ offlineAgentIds: ["helper", "helper"] }))).toThrow("重复")
    expect(() => parseWorkspace(doc({ offlineAgentIds: ["Bad Id"] }))).toThrow("下线助手 ID")
    // 下线条目是否存在由保存接口对照最终清单校验，这里只做格式校验。
    expect(parseWorkspace(doc({ offlineAgentIds: ["gone"] })).offlineAgentIds).toEqual(["gone"])
  })
})

describe("AcpWorkspace 磁盘读取", () => {
  it("文件缺失是 missing；写入后 ready，revision 等于文件内容的 SHA-256", () => {
    const { file, workspace } = fixture()
    expect(workspace.read()).toMatchObject({ status: "missing", revision: "missing" })
    writeFileSync(file, serializeWorkspace(doc()), "utf8")
    const raw = readFileSync(file)
    expect(workspace.read()).toMatchObject({ status: "ready", revision: createHash("sha256").update(raw).digest("hex") })
  })

  it("旧版本或损坏文件按 invalid 处理，且不会被当成空白配置", () => {
    const { file, workspace } = fixture()
    writeFileSync(file, JSON.stringify({ version: 1, hosts: [], profiles: [] }), "utf8")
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
