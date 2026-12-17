/**
 * 助手工作区迁移（v2 SSH 版 → v3 Daemon 版）：dry-run 只出计划，apply 先备份再落地，重复执行不再改动。
 * 全部用临时目录里的合成旧配置（v2 工作区、机主登记、权限策略、WeLink 凭据密文、SSH 材料目录、会话库）。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it } from "vitest"
import { emptyAccessPolicy, newAccessRole } from "../src/acl/access-policy.js"
import { ACP_REGISTRY_FILE } from "../src/agent/acp/registry.js"
import { AcpSecretStore, ACP_SECRETS_FILE, serializeSecretDocument, type SecretDocument } from "../src/agent/acp/secrets.js"
import { applyAcpMigration, planAcpMigration } from "../src/agent/acp/migration.js"
import { parseMigrationArgs, runMigrationCli } from "../src/agent/acp/migrate-cli.js"
import { serializeWorkspace, type WorkspaceData } from "../src/agent/acp/workspace.js"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** 合成主密钥：迁移只读取/删除密文记录，从不解密。 */
const KEY = Buffer.alloc(32, 11)

/** 一份 v2（SSH）工作区：两台 SSH 主机，三个托管助手，两个下线助手。 */
const V2_WORKSPACE = {
  version: 2,
  hosts: [
    { id: "dev-linux", ownerId: 2, name: "旧 Linux 开发机", kind: "ssh", os: "linux", target: "dev@example", port: 22 },
    { id: "dev-win", ownerId: 2, name: "旧 Windows 开发机", kind: "ssh", os: "windows", target: "win@example" },
  ],
  profiles: [
    { id: "zcode-remote", ownerId: 2, name: "远端 ZCode", preset: "zcode", hostId: "dev-linux", cwd: "/home/dev/zcode" },
    { id: "deepseek-win", ownerId: 2, name: "Windows DeepSeek", preset: "deepseek", hostId: "dev-win", cwd: "C:\\work", model: "deepseek-chat" },
    { id: "codeagent-remote", ownerId: 2, name: "远端 CodeAgent", preset: "codeagent", hostId: "dev-linux", cwd: "/srv/ca" },
  ],
  offlineAgentIds: ["zcode-remote", "codeagent-remote"],
}

function secretsFile(configDir: string, ids: string[]): void {
  const store = new AcpSecretStore(configDir, { key: KEY })
  let doc: SecretDocument = { version: 1, records: {} }
  for (const id of ids) doc = store.put(doc, 2, id, { ak: `synthetic-ak-${id}`, sk: `synthetic-sk-${id}` })
  writeFileSync(path.join(configDir, ACP_SECRETS_FILE), serializeSecretDocument(doc), "utf8")
}

function fixture(secrets: string[] = ["zcode-remote", "deepseek-win"]) {
  const baseDir = mkdtempSync(path.join(tmpdir(), "smbot-acp-migrate-"))
  dirs.push(baseDir)
  const configDir = path.join(baseDir, "eabot_config")
  mkdirSync(configDir)
  const write = (name: string, text: string) => {
    const file = path.join(configDir, name)
    writeFileSync(file, text, "utf8")
    return file
  }
  const policy = emptyAccessPolicy()
  policy.people = { a00001001: "writer", a00001002: "legacy" }
  policy.roles = {
    ...policy.roles,
    writer: { ...newAccessRole("写手"), agentId: "zcode-remote", capabilities: { agent: true, behaviorPrompt: "" } },
    // 旧版遗留绑定：助手已不在工作区里，同样要在迁移时解除。
    legacy: { ...newAccessRole("旧助手"), agentId: "claude-local", capabilities: { agent: true, behaviorPrompt: "" } },
    reader: newAccessRole("只读"),
  }
  write("acp-workspace.json", JSON.stringify(V2_WORKSPACE, null, 2))
  const registry = write(ACP_REGISTRY_FILE, JSON.stringify({ version: 1, agents: [
    { id: "owner-tool", name: "机主工具", command: "C:\\tools\\x.exe", args: ["/c", "dir"], cwd: "C:\\tools", env: { A: "1" } },
    { id: "reviewer", name: "代码复核", command: "node", args: [], cwd: "C:\\srv", env: {} },
  ] }, null, 2))
  const config = write("config.json", JSON.stringify({ bot_display_name: "合成机器人", access_policy: { ...policy, generation: "generation-before" } }, null, 2))
  secretsFile(configDir, secrets)
  // 平台为 SSH 主机生成的密钥与信任记录：新版不再使用，迁移时整体移入备份。
  const sshFile = path.join(configDir, "acp-ssh", "2", "dev-linux", "abc", "id_ed25519")
  mkdirSync(path.dirname(sshFile), { recursive: true })
  writeFileSync(sshFile, "synthetic-ssh-material", "utf8")
  const sessionsDb = path.join(baseDir, "smbot_sessions.db")
  const db = new DatabaseSync(sessionsDb)
  db.exec(`CREATE TABLE acp_sessions (
    conv_key TEXT PRIMARY KEY, session_id TEXT NOT NULL, person TEXT NOT NULL, agent_id TEXT NOT NULL,
    grant_fingerprint TEXT NOT NULL, config_fingerprint TEXT NOT NULL, created_at REAL NOT NULL, updated_at REAL NOT NULL, last_active_at REAL NOT NULL
  )`)
  const insert = db.prepare("INSERT INTO acp_sessions VALUES (?, ?, ?, ?, ?, ?, 1, 1, 1)")
  for (const [key, agent] of [["c1", "zcode-remote"], ["c2", "deepseek-win"], ["c3", "codeagent-remote"], ["c4", "owner-tool"], ["c5", "reviewer"]] as const) {
    insert.run(key, `s-${key}`, "a00001001", agent, "g", "f")
  }
  db.exec("CREATE TABLE session_map (conv_key TEXT PRIMARY KEY, value TEXT NOT NULL)")
  db.prepare("INSERT INTO session_map VALUES ('keep', 'x')").run()
  db.close()
  return {
    baseDir, configDir, registry, config, sessionsDb, sshFile,
    workspaceFile: path.join(configDir, "acp-workspace.json"),
    secretsFile: path.join(configDir, ACP_SECRETS_FILE),
    input: { configDir, sessionsDb },
    snapshot: () => [
      readFileSync(path.join(configDir, "acp-workspace.json"), "utf8"),
      readFileSync(registry, "utf8"),
      readFileSync(config, "utf8"),
      readFileSync(path.join(configDir, ACP_SECRETS_FILE), "utf8"),
    ],
  }
}

describe("迁移计划（dry-run，v2 → v3）", () => {
  it("SSH 主机与绑定其上的助手全部淘汰，并列出机主登记、WeLink 凭据、SSH 材料、角色绑定与会话行；不改任何文件", () => {
    const f = fixture()
    const before = f.snapshot()
    const plan = planAcpMigration(f.input)
    expect(plan).toMatchObject({
      workspace: "v2", registry: "present", welinkIdentities: 2, secrets: "ready", staleSessions: 5, changes: true,
    })
    // SSH 主机无法自动变成 Daemon 主机：迁移后没有主机与助手，须在新电脑上重建。
    expect(plan.hosts).toEqual([])
    expect(plan.profiles).toEqual([])
    expect(plan.offlineAgentIds).toEqual([])
    expect(plan.retiredHosts.map((item) => item.id)).toEqual(["dev-linux", "dev-win"])
    expect(plan.retiredHosts.every((item) => item.reason.includes("Daemon"))).toBe(true)
    expect(plan.retiredProfiles.map((item) => item.id)).toEqual(["zcode-remote", "deepseek-win", "codeagent-remote"])
    expect(plan.retiredProfiles.every((item) => item.reason.includes("重建"))).toBe(true)
    expect(plan.retiredOfflineAgentIds).toEqual(["zcode-remote", "codeagent-remote"])
    expect(plan.retiredRegistryAgents.map((item) => item.id)).toEqual(["owner-tool", "reviewer"])
    expect(plan.unbindRoles.map((item) => `${item.role}:${item.agentId}`).sort()).toEqual(["legacy:claude-local", "writer:zcode-remote"])
    expect(plan.sshMaterialDir).toBe(path.join(f.configDir, "acp-ssh"))
    // 计划阶段只读：四个文件逐字节不变，也没有产生备份目录。
    expect(f.snapshot()).toEqual(before)
    expect(existsSync(path.join(f.configDir, "backups"))).toBe(false)
  })

  it("已是 v3 的工作区只做校验、保留现状；v1 判为无效", () => {
    const f = fixture()
    const v3: WorkspaceData = {
      version: 3,
      hosts: [{ id: "pc-a", ownerId: 2, name: "已配对电脑", kind: "daemon", os: "windows" }],
      profiles: [{ id: "helper", ownerId: 2, name: "助手", preset: "zcode", hostId: "pc-a", cwd: "C:\\srv\\helper" }],
    }
    writeFileSync(f.workspaceFile, serializeWorkspace(v3), "utf8")
    rmSync(f.registry)
    rmSync(f.secretsFile)
    rmSync(f.config)
    rmSync(path.join(f.configDir, "acp-ssh"), { recursive: true })
    const plan = planAcpMigration({ configDir: f.configDir })
    expect(plan).toMatchObject({ workspace: "v3", registry: "absent", secrets: "absent", changes: false })
    expect(plan.hosts).toEqual(v3.hosts)
    expect(plan.profiles).toEqual(v3.profiles)
    expect(plan.retiredHosts).toEqual([])

    writeFileSync(f.workspaceFile, JSON.stringify({ version: 1, hosts: [], profiles: [] }), "utf8")
    expect(planAcpMigration({ configDir: f.configDir })).toMatchObject({ workspace: "invalid", changes: false })
  })

  it("config.json 无法解析时在计划里如实提示，且不改动该文件（fail-closed）", () => {
    const f = fixture()
    writeFileSync(f.config, "{not json", "utf8")
    const before = readFileSync(f.config, "utf8")
    const plan = planAcpMigration(f.input)
    expect(plan.warnings.some((text) => text.includes("config.json"))).toBe(true)
    // 无法解析的策略不猜测角色绑定：不解绑任何角色。
    expect(plan.unbindRoles).toEqual([])

    const result = applyAcpMigration(f.input, plan)
    expect(result.ok).toBe(true)
    expect(result.plan.warnings).toEqual(plan.warnings)
    expect(readFileSync(f.config, "utf8")).toBe(before)
  })

  it("v3 工作区里残留的淘汰助手密文记为要清理的凭据，不影响现存助手", () => {
    const f = fixture(["helper", "ghost-helper"])
    writeFileSync(f.workspaceFile, serializeWorkspace({
      version: 3,
      hosts: [{ id: "pc-a", ownerId: 2, name: "已配对电脑", kind: "daemon", os: "windows" }],
      profiles: [{ id: "helper", ownerId: 2, name: "助手", preset: "zcode", hostId: "pc-a", cwd: "C:\\srv\\helper" }],
    }), "utf8")
    rmSync(f.registry)
    rmSync(path.join(f.configDir, "acp-ssh"), { recursive: true })
    const plan = planAcpMigration({ configDir: f.configDir })
    expect(plan).toMatchObject({ workspace: "v3", welinkIdentities: 1, changes: true })
    expect(plan.profiles.map((profile) => profile.id)).toEqual(["helper"])
  })
})

describe("执行迁移（apply）", () => {
  it("先备份再落地：工作区升到 v3、机主登记删除、淘汰助手的密文清除、角色解绑换代、会话行清理、SSH 材料移入备份", () => {
    const f = fixture()
    const originals = {
      workspace: readFileSync(f.workspaceFile, "utf8"),
      registry: readFileSync(f.registry, "utf8"),
      config: readFileSync(f.config, "utf8"),
      secrets: readFileSync(f.secretsFile, "utf8"),
    }
    const result = applyAcpMigration(f.input)
    expect(result).toMatchObject({ ok: true, changed: true, removedSessions: 5, unboundRoles: 2 })
    expect(result.backupDir).not.toBeNull()
    const backupDir = result.backupDir!

    // 工作区：v3，主机与助手都为空（SSH 主机不能自动转成 Daemon 主机）。
    const workspace = JSON.parse(readFileSync(f.workspaceFile, "utf8"))
    expect(workspace).toEqual({ version: 3, hosts: [], profiles: [] })
    // 机主登记整体删除；淘汰助手的密文一条不剩，文件随之删除。
    expect(existsSync(f.registry)).toBe(false)
    expect(existsSync(f.secretsFile)).toBe(false)
    // 角色绑定解除并换代；没绑定助手的角色与其它配置不动。
    const config = JSON.parse(readFileSync(f.config, "utf8"))
    expect(config.bot_display_name).toBe("合成机器人")
    expect(config.access_policy.roles.writer.agentId).toBeUndefined()
    expect(config.access_policy.roles.legacy.agentId).toBeUndefined()
    expect(config.access_policy.roles.reader).not.toHaveProperty("agentId")
    expect(config.access_policy.generation).not.toBe("generation-before")
    expect(config.access_policy.people).toEqual({ a00001001: "writer", a00001002: "legacy" })
    // 会话库：ACP 恢复行清空，其它表不动。
    const db = new DatabaseSync(f.sessionsDb, { readOnly: true })
    expect(db.prepare("SELECT COUNT(*) AS n FROM acp_sessions").get()).toEqual({ n: 0 })
    expect(db.prepare("SELECT value FROM session_map").all()).toEqual([{ value: "x" }])
    db.close()
    // SSH 材料整体移入本次备份目录，配置目录里不再有 acp-ssh。
    expect(existsSync(path.join(f.configDir, "acp-ssh"))).toBe(false)
    expect(readFileSync(path.join(backupDir, "acp-ssh", "2", "dev-linux", "abc", "id_ed25519"), "utf8")).toBe("synthetic-ssh-material")
    // 备份里有四个原文件（逐字节等于迁移前）、被删除的会话行与迁移计划报告。
    expect(readFileSync(path.join(backupDir, "acp-workspace.json"), "utf8")).toBe(originals.workspace)
    expect(readFileSync(path.join(backupDir, ACP_REGISTRY_FILE), "utf8")).toBe(originals.registry)
    expect(readFileSync(path.join(backupDir, "config.json"), "utf8")).toBe(originals.config)
    expect(readFileSync(path.join(backupDir, ACP_SECRETS_FILE), "utf8")).toBe(originals.secrets)
    const dump = readdirSync(backupDir).find((name) => name.startsWith("acp-sessions-removed"))
    expect(JSON.parse(readFileSync(path.join(backupDir, dump!), "utf8"))).toHaveLength(5)
    expect(JSON.parse(readFileSync(path.join(backupDir, "report.json"), "utf8"))).toEqual(result.plan)
    expect(result.plan).toMatchObject({ workspace: "v2", changes: true })
  })

  it("v3 工作区只清掉残留的淘汰助手密文，现存助手与工作区内容不变", () => {
    const f = fixture(["helper", "ghost-helper"])
    const workspace: WorkspaceData = {
      version: 3,
      hosts: [{ id: "pc-a", ownerId: 2, name: "已配对电脑", kind: "daemon", os: "windows" }],
      profiles: [{ id: "helper", ownerId: 2, name: "助手", preset: "zcode", hostId: "pc-a", cwd: "C:\\srv\\helper" }],
    }
    writeFileSync(f.workspaceFile, serializeWorkspace(workspace), "utf8")
    rmSync(f.registry)
    rmSync(f.config)
    rmSync(path.join(f.configDir, "acp-ssh"), { recursive: true })
    const result = applyAcpMigration({ configDir: f.configDir })
    expect(result).toMatchObject({ ok: true, changed: true, removedSessions: 0, unboundRoles: 0 })
    expect(readFileSync(f.workspaceFile, "utf8")).toBe(serializeWorkspace(workspace))
    expect(Object.keys(JSON.parse(readFileSync(f.secretsFile, "utf8")).records)).toEqual(["helper"])
    expect(readdirSync(result.backupDir!)).toEqual(expect.arrayContaining(["acp-workspace.json", ACP_SECRETS_FILE, "report.json"]))
  })

  it("重复执行不再改动任何内容，也不再产生备份", () => {
    const f = fixture()
    const first = applyAcpMigration(f.input)
    const backups = path.join(f.configDir, "backups")
    const workspaceAfter = readFileSync(f.workspaceFile, "utf8")
    const count = readdirSync(backups).length
    const again = applyAcpMigration(f.input)
    expect(again).toMatchObject({ ok: true, changed: false, backupDir: null, removedSessions: 0, unboundRoles: 0 })
    expect(again.plan).toMatchObject({ workspace: "v3", changes: false })
    expect(readdirSync(backups)).toHaveLength(count)
    expect(readFileSync(f.workspaceFile, "utf8")).toBe(workspaceAfter)
    expect(first.changed).toBe(true)
  })

  it("v1 工作区（不是可迁移的 v2）拒绝执行，不产生备份也不清理任何东西", () => {
    const f = fixture()
    writeFileSync(f.workspaceFile, JSON.stringify({ version: 1, hosts: [], profiles: [] }), "utf8")
    const before = [readFileSync(f.workspaceFile, "utf8"), readFileSync(f.registry, "utf8")]
    const result = applyAcpMigration(f.input)
    expect(result.ok).toBe(false)
    expect(result.error).toContain("不是有效的现行版本")
    expect(result.backupDir).toBeNull()
    expect(existsSync(f.registry)).toBe(true)
    expect(readFileSync(f.workspaceFile, "utf8")).toBe(before[0])
    expect(existsSync(path.join(f.configDir, "backups"))).toBe(false)
    const db = new DatabaseSync(f.sessionsDb, { readOnly: true })
    expect(db.prepare("SELECT COUNT(*) AS n FROM acp_sessions").get()).toEqual({ n: 5 })
    db.close()
  })

  it("只有无效工作区、没有其它待迁移内容时也拒绝，不把「无事可做」报成成功", () => {
    const f = fixture()
    rmSync(f.registry)
    rmSync(f.secretsFile)
    rmSync(f.config)
    rmSync(path.join(f.configDir, "acp-ssh"), { recursive: true })
    const invalid = JSON.stringify({ version: 1, hosts: [], profiles: [] })
    writeFileSync(f.workspaceFile, invalid, "utf8")
    const plan = planAcpMigration({ configDir: f.configDir })
    expect(plan).toMatchObject({ workspace: "invalid", changes: false })
    const result = applyAcpMigration({ configDir: f.configDir }, plan)
    expect(result.ok).toBe(false)
    expect(result.error).toContain("不是有效的现行版本")
    expect(result.changed).toBe(false)
    expect(result.backupDir).toBeNull()
    expect(readFileSync(f.workspaceFile, "utf8")).toBe(invalid)
    expect(existsSync(path.join(f.configDir, "backups"))).toBe(false)
    // 命令行同样以非零退出码报告失败，脚本不会把未升级当成成功。
    const lines: string[] = []
    expect(runMigrationCli(["--base-dir", f.baseDir, "--apply"], (text) => lines.push(text))).toBe(1)
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ mode: "apply", ok: false, changed: false })
  })

  it("凭据密文读不了时拒绝执行：工作区与会话行都不动", () => {
    const f = fixture()
    rmSync(f.secretsFile)
    // 用目录占住密文文件名：读取失败但不是“不存在”。
    mkdirSync(f.secretsFile)
    const workspaceBefore = readFileSync(f.workspaceFile, "utf8")
    const plan = planAcpMigration(f.input)
    expect(plan.secrets).toBe("unavailable")
    const result = applyAcpMigration(f.input, plan)
    expect(result.ok).toBe(false)
    expect(result.error).toContain("无法读取")
    expect(result.backupDir).toBeNull()
    expect(readFileSync(f.workspaceFile, "utf8")).toBe(workspaceBefore)
    expect(existsSync(f.registry)).toBe(true)
    expect(statSync(f.secretsFile).isDirectory()).toBe(true)
    const db = new DatabaseSync(f.sessionsDb, { readOnly: true })
    expect(db.prepare("SELECT COUNT(*) AS n FROM acp_sessions").get()).toEqual({ n: 5 })
    db.close()
  })

  it("从未有过工作区与会话库时无事可做，也不凭空创建文件", () => {
    const f = fixture()
    rmSync(f.registry)
    rmSync(f.workspaceFile)
    rmSync(f.config)
    rmSync(f.secretsFile)
    rmSync(path.join(f.configDir, "acp-ssh"), { recursive: true })
    // 没有传会话库时不去碰会话行。
    expect(applyAcpMigration({ configDir: f.configDir })).toMatchObject({ ok: true, changed: false, backupDir: null })
    expect(existsSync(f.workspaceFile)).toBe(false)
    expect(existsSync(path.join(f.configDir, ACP_REGISTRY_FILE))).toBe(false)
    expect(existsSync(path.join(f.configDir, "backups"))).toBe(false)
  })
})

describe("命令行", () => {
  it("缺省只输出计划；--apply 才修改；不再接受 --admin-id", () => {
    const f = fixture()
    const lines: string[] = []
    const log = (text: string) => lines.push(text)
    const args = ["--base-dir", f.baseDir, "--sessions-db", f.sessionsDb]
    expect(runMigrationCli(args, log)).toBe(0)
    const plan = JSON.parse(lines.at(-1)!)
    expect(plan).toMatchObject({ mode: "dry-run", workspace: "v2", changes: true, staleSessions: 5 })
    expect(plan).not.toHaveProperty("adminId")
    expect(existsSync(f.registry)).toBe(true)
    expect(existsSync(f.secretsFile)).toBe(true)
    expect(runMigrationCli([...args, "--apply"], log)).toBe(0)
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ mode: "apply", ok: true, changed: true, removedSessions: 5 })
    expect(existsSync(f.registry)).toBe(false)
    expect(existsSync(f.secretsFile)).toBe(false)
    // 归属账号已不再由命令行指定：旧参数按未知参数拒绝，退出码 2。
    expect(() => parseMigrationArgs(["--admin-id", "7"])).toThrow("未知参数 --admin-id")
    expect(runMigrationCli(["--base-dir", f.baseDir, "--admin-id", "7"], log)).toBe(2)
    expect(lines.at(-1)).toContain("未知参数 --admin-id")
    expect(lines.at(-1)).toContain("用法：migrate-cli")
    expect(runMigrationCli([], log)).toBe(2)
    expect(runMigrationCli(["--base-dir"], log)).toBe(2)
    expect(runMigrationCli(["--help"], log)).toBe(0)
    expect(parseMigrationArgs(["--base-dir", "x", "--apply"])).toEqual({ baseDir: expect.stringContaining("x"), apply: true, help: false })
  })
})
