/**
 * 助手工作区迁移：dry-run 只出计划，apply 备份后落地，重复执行不再改动。
 * 全部用临时目录里的合成旧配置（v1 工作区、机主登记、权限策略、会话库）。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it } from "vitest"
import { emptyAccessPolicy, newAccessRole } from "../src/acl/access-policy.js"
import { ACP_REGISTRY_FILE } from "../src/agent/acp/registry.js"
import { applyAcpMigration, planAcpMigration, resolveInitialAdminId } from "../src/agent/acp/migration.js"
import { parseMigrationArgs, runMigrationCli } from "../src/agent/acp/migrate-cli.js"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const LEGACY_WORKSPACE = {
  version: 1,
  hosts: [
    { id: "dev-linux", name: "Linux 开发机", kind: "ssh", target: "dev@example", port: 22 },
    { id: "dev-win", name: "Windows 开发机", kind: "ssh", target: "win@example", os: "windows" },
    { id: "local-wsl", name: "本机 WSL", kind: "wsl", target: "Ubuntu" },
    { id: "bad-target", name: "坏地址", kind: "ssh", target: "-oProxyCommand=x" },
  ],
  profiles: [
    { id: "zcode-remote", name: "远端 ZCode", preset: "zcode", hostId: "dev-linux", cwd: "/home/dev/zcode" },
    { id: "deepseek-win", name: "Windows DeepSeek", preset: "deepseek", hostId: "dev-win", cwd: "C:\\work", model: "deepseek-chat" },
    { id: "codeagent-remote", name: "远端 CodeAgent", preset: "codeagent", hostId: "dev-linux", cwd: "/srv/ca" },
    { id: "claude-local", name: "本机 Claude", preset: "claude", cwd: "C:\\acp-work\\claude" },
    { id: "opencode-wsl", name: "WSL OpenCode", preset: "opencode", hostId: "local-wsl", cwd: "/home/dev/oc" },
    { id: "codex-remote", name: "远端 Codex", preset: "codex", hostId: "dev-linux", cwd: "/home/dev/codex" },
    { id: "broken-cwd", name: "目录不合法", preset: "deepseek", hostId: "dev-linux", cwd: "relative/path" },
    { id: "on-bad-host", name: "主机已淘汰", preset: "zcode", hostId: "bad-target", cwd: "/x" },
  ],
  offlineAgentIds: ["zcode-remote", "claude-local", "codeagent-remote"],
}

function fixture() {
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
    legacy: { ...newAccessRole("旧助手"), agentId: "claude-local", capabilities: { agent: true, behaviorPrompt: "" } },
  }
  write("acp-workspace.json", JSON.stringify(LEGACY_WORKSPACE, null, 2))
  const registry = write(ACP_REGISTRY_FILE, JSON.stringify({ version: 1, agents: [
    { id: "owner-tool", name: "机主工具", command: "C:\\tools\\x.exe", args: ["/c", "dir"], cwd: "C:\\tools", env: { A: "1" } },
    { id: "reviewer", name: "代码复核", command: "node", args: [], cwd: "C:\\srv", env: {} },
  ] }, null, 2))
  const config = write("config.json", JSON.stringify({ bot_display_name: "合成机器人", access_policy: { ...policy, generation: "generation-before" } }, null, 2))
  const sessionsDb = path.join(baseDir, "smbot_sessions.db")
  const db = new DatabaseSync(sessionsDb)
  db.exec(`CREATE TABLE acp_sessions (
    conv_key TEXT PRIMARY KEY, session_id TEXT NOT NULL, person TEXT NOT NULL, agent_id TEXT NOT NULL,
    grant_fingerprint TEXT NOT NULL, config_fingerprint TEXT NOT NULL, created_at REAL NOT NULL, updated_at REAL NOT NULL, last_active_at REAL NOT NULL
  )`)
  const insert = db.prepare("INSERT INTO acp_sessions VALUES (?, ?, ?, ?, ?, ?, 1, 1, 1)")
  for (const [key, agent] of [["c1", "zcode-remote"], ["c2", "claude-local"], ["c3", "owner-tool"], ["c4", "reviewer"], ["c5", "codex-remote"]] as const) insert.run(key, `s-${key}`, "a00001001", agent, "g", "f")
  db.exec("CREATE TABLE session_map (conv_key TEXT PRIMARY KEY, value TEXT NOT NULL)")
  db.prepare("INSERT INTO session_map VALUES ('keep', 'x')").run()
  db.close()
  return {
    baseDir, configDir, registry, config, sessionsDb,
    input: { configDir, sessionsDb, adminId: 7 },
    snapshot: () => [readFileSync(path.join(configDir, "acp-workspace.json"), "utf8"), readFileSync(registry, "utf8"), readFileSync(config, "utf8")],
  }
}

describe("迁移计划（dry-run）", () => {
  it("保留合法 SSH 主机与三白名单助手并归到指定管理员，其余淘汰；不改任何文件", () => {
    const f = fixture()
    const before = f.snapshot()
    const plan = planAcpMigration(f.input)
    expect(plan).toMatchObject({ adminId: 7, workspace: "v1", registry: "present", changes: true })
    expect(plan.hosts).toEqual([
      { id: "dev-linux", ownerId: 7, name: "Linux 开发机", kind: "ssh", os: "linux", target: "dev@example", port: 22 },
      { id: "dev-win", ownerId: 7, name: "Windows 开发机", kind: "ssh", os: "windows", target: "win@example" },
    ])
    expect(plan.profiles).toEqual([
      { id: "zcode-remote", ownerId: 7, name: "远端 ZCode", preset: "zcode", hostId: "dev-linux", cwd: "/home/dev/zcode" },
      { id: "deepseek-win", ownerId: 7, name: "Windows DeepSeek", preset: "deepseek", hostId: "dev-win", cwd: "C:\\work", model: "deepseek-chat" },
      { id: "codeagent-remote", ownerId: 7, name: "远端 CodeAgent", preset: "codeagent", hostId: "dev-linux", cwd: "/srv/ca" },
    ])
    expect(plan.offlineAgentIds).toEqual(["zcode-remote", "codeagent-remote"])
    expect(plan.retiredHosts.map((item) => [item.id, item.reason])).toEqual([["local-wsl", "WSL 主机已淘汰"], ["bad-target", "SSH 地址无效"]])
    expect(plan.retiredProfiles.map((item) => [item.id, item.reason])).toEqual([
      ["claude-local", "本机运行已淘汰"], ["opencode-wsl", "运行主机已淘汰"], ["codex-remote", "预设不在白名单"],
      ["broken-cwd", "工作目录不是 Linux 绝对路径"], ["on-bad-host", "运行主机已淘汰"],
    ])
    expect(plan.retiredOfflineAgentIds).toEqual(["claude-local"])
    expect(plan.retiredRegistryAgents.map((item) => item.id)).toEqual(["owner-tool", "reviewer"])
    expect(plan.unbindRoles).toEqual([{ role: "legacy", agentId: "claude-local" }])
    expect(plan.staleSessions).toBe(4)
    expect(f.snapshot()).toEqual(before)
    expect(readdirSync(f.configDir)).not.toContain("backups")
  })

  it("归属账号缺省从账号文件解析初始管理员；解析不出就拒绝，不猜", () => {
    const f = fixture()
    writeFileSync(path.join(f.configDir, "smbot_admin_users.json"), JSON.stringify({ version: 1, users: [
      { id: 3, username: "a00001009", role: "admin", enabled: true }, { id: 9, username: "admin", role: "admin", enabled: true },
    ] }))
    expect(resolveInitialAdminId(f.configDir)).toBe(9)
    expect(planAcpMigration({ configDir: f.configDir }).adminId).toBe(9)
    writeFileSync(path.join(f.configDir, "smbot_admin_users.json"), JSON.stringify({ version: 1, users: [{ id: 4, username: "admin", role: "admin", enabled: false }] }))
    expect(resolveInitialAdminId(f.configDir)).toBeNull()
    expect(() => planAcpMigration({ configDir: f.configDir })).toThrow("--admin-id")
  })

  it("初始管理员按运行时同一规则解析：enabled 缺省视为启用，未显式写角色时唯一 admin 用户名即管理员", () => {
    const f = fixture()
    const file = path.join(f.configDir, "smbot_admin_users.json")
    // 现网账号文件的常见形态：角色与启用状态都没有显式落盘。
    writeFileSync(file, JSON.stringify({ version: 1, users: [{ id: 1, username: "admin" }, { id: 2, username: "h00100001" }] }))
    expect(resolveInitialAdminId(f.configDir)).toBe(1)
    const before = readFileSync(file, "utf8")
    expect(planAcpMigration({ configDir: f.configDir }).adminId).toBe(1)
    // 计划阶段只读：解析账号不回写角色、不补种、不清理会话。
    expect(readFileSync(file, "utf8")).toBe(before)
    writeFileSync(file, JSON.stringify({ version: 1, users: [
      { id: 2, username: "h00100002", role: "admin" }, { id: 5, username: "admin", enabled: false }, { id: 8, username: "admin", enabled: true },
    ] }))
    // 显式停用的管理员不参与；两个 admin 用户名时不再有“唯一 admin”规则，显式 admin 角色里取最小 ID。
    expect(resolveInitialAdminId(f.configDir)).toBe(2)
    writeFileSync(file, JSON.stringify({ version: 1, users: [{ id: 2, username: "admin" }, { id: 5, username: "admin" }] }))
    expect(resolveInitialAdminId(f.configDir)).toBeNull()
    writeFileSync(file, JSON.stringify({ version: 1, users: [{ id: 3, username: "admin", role: "user" }, { id: 6, username: "a00001001", role: "administrator" }] }))
    // 显式 user 不是管理员；无效角色值按缺省规则处理，非 admin 用户名得不到管理员。
    expect(resolveInitialAdminId(f.configDir)).toBeNull()
  })
})

describe("执行迁移（apply）", () => {
  it("备份后落地：工作区升级、机主登记删除、角色解绑换代、恢复行清理；其它表与文件不动", () => {
    const f = fixture()
    const registryBefore = readFileSync(f.registry, "utf8")
    const result = applyAcpMigration(f.input)
    expect(result).toMatchObject({ ok: true, changed: true, removedSessions: 4, unboundRoles: 1 })
    const workspace = JSON.parse(readFileSync(path.join(f.configDir, "acp-workspace.json"), "utf8"))
    expect(workspace).toMatchObject({ version: 2, offlineAgentIds: ["zcode-remote", "codeagent-remote"] })
    expect(workspace.profiles.map((p: { ownerId: number }) => p.ownerId)).toEqual([7, 7, 7])
    expect(existsSync(f.registry)).toBe(false)
    const policy = JSON.parse(readFileSync(f.config, "utf8")).access_policy
    expect(policy.roles.legacy.agentId).toBeUndefined()
    expect(policy.roles.writer.agentId).toBe("zcode-remote")
    expect(policy.generation).not.toBe("generation-before")
    expect(JSON.parse(readFileSync(f.config, "utf8")).bot_display_name).toBe("合成机器人")
    const db = new DatabaseSync(f.sessionsDb, { readOnly: true })
    expect(db.prepare("SELECT agent_id FROM acp_sessions").all()).toEqual([{ agent_id: "zcode-remote" }])
    expect(db.prepare("SELECT value FROM session_map").all()).toEqual([{ value: "x" }])
    db.close()
    // 备份里能找回被改写的三个文件与被删除的恢复行。
    expect(result.backupDir).not.toBeNull()
    expect(readFileSync(path.join(result.backupDir!, ACP_REGISTRY_FILE), "utf8")).toBe(registryBefore)
    expect(existsSync(path.join(result.backupDir!, "acp-workspace.json"))).toBe(true)
    expect(existsSync(path.join(result.backupDir!, "config.json"))).toBe(true)
    const dump = readdirSync(result.backupDir!).find((name) => name.startsWith("acp-sessions-removed"))
    expect(JSON.parse(readFileSync(path.join(result.backupDir!, dump!), "utf8"))).toHaveLength(4)
  })

  it("重复执行不再改动任何内容，也不再产生备份", () => {
    const f = fixture()
    const first = applyAcpMigration(f.input)
    const backups = path.join(f.configDir, "backups")
    const workspaceAfter = readFileSync(path.join(f.configDir, "acp-workspace.json"), "utf8")
    const count = readdirSync(backups).length
    const again = applyAcpMigration(f.input)
    expect(again).toMatchObject({ ok: true, changed: false, backupDir: null })
    expect(readdirSync(backups)).toHaveLength(count)
    expect(readFileSync(path.join(f.configDir, "acp-workspace.json"), "utf8")).toBe(workspaceAfter)
    expect(first.changed).toBe(true)
  })

  it("工作区既不是旧版本也不是有效现行版本时拒绝执行", () => {
    const f = fixture()
    writeFileSync(path.join(f.configDir, "acp-workspace.json"), JSON.stringify({ version: 3, hosts: [] }), "utf8")
    const result = applyAcpMigration(f.input)
    expect(result.ok).toBe(false)
    expect(existsSync(f.registry)).toBe(true)
  })

  it("迁移后的内容超过读取上限时拒绝执行，不产生备份也不清理会话行", () => {
    const f = fixture()
    const crowded = {
      version: 1,
      hosts: [{ id: "dev-linux", name: "开发机", kind: "ssh", target: "dev@example" }],
      // 旧文件本身没有大小限制；补上归属账号并排版后会超过 256 KB，这样的文件写下去整个工作区都会判为无效。
      profiles: Array.from({ length: 70 }, (_, index) => ({ id: `helper-${index}`, name: `助手 ${index}`, preset: "zcode", hostId: "dev-linux", cwd: `/srv/${index}/` + "d".repeat(4000) })),
    }
    writeFileSync(path.join(f.configDir, "acp-workspace.json"), JSON.stringify(crowded), "utf8")
    const before = f.snapshot()
    expect(applyAcpMigration(f.input)).toMatchObject({ ok: false, changed: false, backupDir: null, removedSessions: 0 })
    expect(f.snapshot()).toEqual(before)
    expect(readdirSync(f.configDir)).not.toContain("backups")
    const db = new DatabaseSync(f.sessionsDb, { readOnly: true })
    expect(db.prepare("SELECT COUNT(*) AS n FROM acp_sessions").get()).toEqual({ n: 5 })
    db.close()
  })

  it("从未有过工作区与机主登记时无事可做", () => {
    const f = fixture()
    rmSync(path.join(f.configDir, ACP_REGISTRY_FILE))
    rmSync(path.join(f.configDir, "acp-workspace.json"))
    rmSync(f.config)
    // 没有传会话库时不去碰会话行。
    expect(applyAcpMigration({ configDir: f.configDir, adminId: 7 })).toMatchObject({ ok: true, changed: false, backupDir: null })
  })
})

describe("命令行", () => {
  it("缺省只输出计划；--apply 才修改；参数不合法给出用法", () => {
    const f = fixture()
    const lines: string[] = []
    const log = (text: string) => lines.push(text)
    const args = ["--base-dir", f.baseDir, "--admin-id", "7", "--sessions-db", f.sessionsDb]
    expect(runMigrationCli(args, log)).toBe(0)
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ mode: "dry-run", adminId: 7, changes: true })
    expect(existsSync(f.registry)).toBe(true)
    expect(runMigrationCli([...args, "--apply"], log)).toBe(0)
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ mode: "apply", ok: true, changed: true })
    expect(existsSync(f.registry)).toBe(false)
    expect(runMigrationCli([], log)).toBe(2)
    expect(runMigrationCli(["--base-dir"], log)).toBe(2)
    expect(parseMigrationArgs(["--base-dir", "x", "--apply"])).toEqual({ baseDir: expect.stringContaining("x"), apply: true, help: false })
  })
})
