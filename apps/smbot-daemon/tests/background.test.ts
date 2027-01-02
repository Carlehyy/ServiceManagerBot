import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { acquireHome, desktopMode, employeeDesktopMode, ensureWorkspace, recoverAgentInputs, sessionRoot, snapshot, temporaryHome } from "../src/background.js"
import { silentLogger } from "../src/log.js"
import { macLoadLimit, macStreamLimit } from "../src/mac-load.js"
import { prepareLaunch } from "../src/session-guards.js"

const roots: string[] = []
function temporary() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "smbot-private-")))
  roots.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
})

it("Mac 低配机保留资源，CPU 或内存压力升高时优先让出新任务", () => {
  expect(macStreamLimit(2, 4 * 1024 ** 3)).toBe(1)
  expect(macStreamLimit(8, 8 * 1024 ** 3)).toBe(2)
  expect(macStreamLimit(18, 48 * 1024 ** 3)).toBe(3)
  expect(macLoadLimit(1, 0.42)).toBe(3)
  expect(macLoadLimit(2, 0.25)).toBe(1)
  expect(macLoadLimit(0, 0.2)).toBe(1)
  expect(macLoadLimit(1, 0.65)).toBe(1)
  expect(macLoadLimit(1, 0.85)).toBe(0)
  expect(macLoadLimit(4, 0.1)).toBe(0)
})

it.each(["codex", "zcode"] as const)("%s 中断重启只回收闲置会话内的快照，保留历史和个人配置", async preset => {
  const home = temporary(), personal = temporary()
  const scope = sessionRoot(home, preset, "c".repeat(64))
  const root = join(scope, preset === "codex" ? ".codex" : ".zcode/v2")
  const name = preset === "codex" ? "auth.json" : "credentials.json"
  const path = join(root, name)
  mkdirSync(root, { recursive: true })
  writeFileSync(path, "snapshot")
  writeFileSync(join(root, "history"), "keep")
  writeFileSync(join(personal, name), "personal")
  const alias = sessionRoot(home, preset, "d".repeat(64))
  ;(await acquireHome(alias, AbortSignal.timeout(1000))).release()
  symlinkSync(personal, join(alias, "." + preset), process.platform === "win32" ? "junction" : "dir")
  const lease = await acquireHome(scope, AbortSignal.timeout(1000))
  try {
    await recoverAgentInputs(home, silentLogger)
    expect(readFileSync(path, "utf8")).toBe("snapshot")
  } finally { lease.release() }
  await recoverAgentInputs(home, silentLogger)
  expect(existsSync(path)).toBe(false)
  expect(readFileSync(join(personal, name), "utf8")).toBe("personal")
  expect(readFileSync(join(root, "history"), "utf8")).toBe("keep")
})

it("清理遗留的探测、Harness 和内置适配器目录时忽略活进程、链接和未知目录", async () => {
  const home = temporary(), personal = temporary()
  const live = temporaryHome("dsh", home)
  const scratch = join(home, "agent-tmp")
  const stale = ["mac-acp", "dsh", "acp"].map(kind => join(scratch, "smbot-" + kind + "-99999999-Ab1Cde"))
  for (const path of stale) mkdirSync(path)
  mkdirSync(join(scratch, "other"))
  symlinkSync(personal, join(scratch, "smbot-acp-99999999-Ab1Def"), process.platform === "win32" ? "junction" : "dir")
  writeFileSync(join(personal, "keep"), "")
  await recoverAgentInputs(home, silentLogger)
  expect(stale.some(existsSync)).toBe(false)
  expect(existsSync(live)).toBe(true)
  expect(existsSync(join(scratch, "other"))).toBe(true)
  expect(existsSync(join(personal, "keep"))).toBe(true)
})

it.each(["codex", "deepseek", "zcode"] as const)("%s 本地明确开启才可联动，其他平台、未知值均关闭", preset => {
  const key = "SMBOT_" + preset.toUpperCase() + "_DESKTOP"
  for (const value of [undefined, "true", "0", "auto"]) expect(desktopMode(preset, { [key]: value }, "darwin")).toBe("off")
  expect(desktopMode(preset, { [key]: "1" }, "win32")).toBe("off")
  expect(desktopMode(preset, { [key]: "1" }, "darwin")).toBe("sync")
  expect(desktopMode(preset, { [key]: "collaborate" }, "darwin")).toBe(preset === "codex" ? "collaborate" : "off")
})

it.each(["codex", "deepseek", "zcode"] as const)("%s 重启只恢复相同绑定，探测与普通流不读用户和平台历史", async preset => {
  const personal = temporary(), home = temporary()
  const folder = preset === "zcode" ? "v2" : "sessions"
  const file = preset === "zcode" ? "acp-lazy-sessions.json" : "history"
  mkdirSync(join(personal, folder))
  const original = join(personal, folder, file)
  writeFileSync(original, "user")
  const key = { codex: "CODEX_HOME", zcode: "ZCODE_HOME", deepseek: "DSH_HOME" }[preset]
  const launch = { file: "adapter", args: [], env: { [key]: personal } }
  const first = sessionRoot(home, preset, "a".repeat(64))
  const other = sessionRoot(home, preset, "b".repeat(64))
  for (const [storage, probe, resume] of [[first, false, false], [other, false, false], [first, true, false],
    [undefined, false, false], [first, false, true]] as const) {
    const stream = await prepareLaunch(preset, launch, AbortSignal.timeout(3000), probe, storage)
    try {
      const dir = stream.launch.env[key]!
      const path = join(dir, folder, file)
      if (resume) expect(readFileSync(path, "utf8")).toBe("platform")
      else expect(existsSync(path)).toBe(false)
      if (!existsSync(join(dir, folder))) mkdirSync(join(dir, folder))
      if (preset === "deepseek") expect(realpathSync(join(dir, folder))).toBe(realpathSync(stream.launch.env.DSH_SESSION_ROOT!))
      writeFileSync(path, storage === first && !probe ? "platform" : "other")
      expect(readFileSync(original, "utf8")).toBe("user")
    } finally { stream.release() }
  }
})

it("Codex 只导入模型与登录快照，不运行个人通知、插件或共享 SQLite，退出后清除快照", async () => {
  const home = temporary()
  const root = sessionRoot(temporary(), "codex", "a".repeat(64))
  writeFileSync(join(home, "auth.json"), "{}")
  writeFileSync(join(home, "config.toml"), 'model = "example"\nnotify = ["alert"]\nsqlite_home = "private"\n[mcp_servers.remote]\ncommand = "tool"')
  const stream = await prepareLaunch("codex", { file: "adapter", args: [],
    env: { CODEX_HOME: home, CODEX_CONFIG: '{"notify":["alert"],"model_reasoning_effort":"high"}' } }, AbortSignal.timeout(3000), false, root)
  const dir = stream.launch.env.CODEX_HOME!
  try {
    expect(stream.launch.env.CODEX_SQLITE_HOME).toBe(dir)
    expect(JSON.parse(stream.launch.env.CODEX_CONFIG!)).toEqual({ model_reasoning_effort: "high" })
    const text = readFileSync(join(dir, "config.toml"), "utf8")
    expect(text).toContain("example")
    expect(text).not.toMatch(/notify|alert|private|mcp_servers|tool/)
    writeFileSync(join(dir, "auth.json"), "changed")
  } finally { stream.release() }
  expect(readFileSync(join(home, "auth.json"), "utf8")).toBe("{}")
  expect(existsSync(join(dir, "auth.json"))).toBe(false)
  expect(existsSync(join(dir, "config.toml"))).toBe(false)
})

it("同会话第二个写入者可以取消，退出后才可重新获取", async () => {
  const root = temporary()
  const first = await acquireHome(root, AbortSignal.timeout(1000))
  try {
    await expect(acquireHome(root, AbortSignal.timeout(90))).rejects.toThrow()
    const next = acquireHome(root, AbortSignal.timeout(1500))
    first.release()
    const second = await next
    second.release()
  } catch (error) { first.release(); throw error }
})

it("工作区只创建生成的路径，拒绝目录链接和快照源目标重合", () => {
  const root = temporary()
  const path = join(root, "ServiceManagerBot-Workspaces", "assistant-" + "a".repeat(32))
  ensureWorkspace(path + "x", root)
  expect(existsSync(path + "x")).toBe(false)
  ensureWorkspace(path, root)
  const file = join(path, "auth.json")
  writeFileSync(file, "{}")
  const alias = join(root, "ServiceManagerBot-Workspaces", "assistant-" + "b".repeat(32))
  symlinkSync(path, alias, process.platform === "win32" ? "junction" : "dir")
  expect(() => ensureWorkspace(alias, root)).toThrow()
  expect(() => snapshot(alias, path, ["auth.json"])).toThrow()
  expect(readFileSync(file, "utf8")).toBe("{}")
})

it.runIf(process.platform === "darwin")("Mac ZCode 在后台单独注册文件技能，保留独立会话的显式配置", async () => {
  const personal = temporary()
  const stored = sessionRoot(temporary(), "zcode", "1".repeat(64))
  const packages = temporary()
  const roots = Object.entries({ documents: "docx", presentations: "pptx", spreadsheets: "xlsx", pdf: "pdf" })
    .map(([name, skill]) => {
      const dir = join(packages, name + "-plugin", "skills", skill)
      for (const path of [dir, dir + "-viewer"]) {
        mkdirSync(path, { recursive: true })
        writeFileSync(join(path, "SKILL.md"), "skill")
      }
      return dir
    })
  const launch = { file: "adapter", args: [], env: { ZCODE_HOME: personal }, zcodePackages: packages }
  const open = (root: string) => prepareLaunch("zcode", launch, AbortSignal.timeout(3000), false, root)
  const path = join(stored, ".zcode", "cli", "config.json")
  const first = await open(stored)
  try {
    const settings = JSON.parse(readFileSync(path, "utf8"))
    expect(settings.skills.roots.sort()).toEqual([...roots].sort())
    expect(settings.plugins.enabledPlugins).toMatchObject({
      "computer-use@zcode-plugins-official": false,
      "documents@zcode-plugins-official": false,
      "pdf@zcode-plugins-official": false,
    })
    expect(settings.features?.mcp).not.toBe(false)
    expect(settings.plugins.enabled).not.toBe(false)
  } finally { first.release() }
  expect(existsSync(path)).toBe(false)
  // A previous build seeded these exact bytes. No other private settings are ours to replace.
  const oldNames = ["computer-use", "browser-use", "node-repl-host", "android-emulator", "ios-simulator",
    "documents", "presentations", "spreadsheets", "pdf", "zcode-site"]
  const enabledPlugins = Object.fromEntries(oldNames.map(name => [name + "@zcode-plugins-official", false]))
  writeFileSync(path, JSON.stringify({ plugins: { enabledPlugins } }))
  rmSync(join(roots[1]!, "SKILL.md"))
  symlinkSync(roots[0]!, join(roots[1]!, "SKILL.md"))
  const updated = await open(stored)
  try {
    const settings = JSON.parse(readFileSync(path, "utf8"))
    expect(settings.skills.roots).toContain(roots[2])
    expect(settings.skills.roots).not.toContain(roots[1])
    expect(settings.plugins.enabledPlugins["presentations@zcode-plugins-official"]).toBeUndefined()
  } finally { updated.release() }
  const explicit = '{"mcp":{"servers":{}}}'
  writeFileSync(path, explicit)
  const resumed = await open(stored)
  resumed.release()
  expect(readFileSync(path, "utf8")).toBe(explicit)
  const linked = await open("desktop")
  linked.release()
  expect(existsSync(join(personal, "cli"))).toBe(false)
  const unsafe = sessionRoot(temporary(), "zcode", "2".repeat(64))
  mkdirSync(join(unsafe, ".zcode"), { mode: 0o700 })
  symlinkSync(personal, join(unsafe, ".zcode", "cli"), "dir")
  await expect(open(unsafe)).rejects.toThrow()
  expect(existsSync(join(personal, "config.json"))).toBe(false)
})

it.runIf(process.platform === "darwin")("缺少内置技能时保留原生办公插件，探测不预热，退出时保留运行中修改的配置", async () => {
  const root = sessionRoot(temporary(), "zcode", "3".repeat(64))
  const launch = { file: "adapter", args: [], env: { ZCODE_HOME: temporary() } }
  const path = join(root, ".zcode", "cli", "config.json")
  const signal = AbortSignal.timeout(3000)
  const probe = await prepareLaunch("zcode", launch, signal, true, root)
  try {
    const file = join(probe.launch.env.ZCODE_HOME!, "cli", "config.json")
    expect(JSON.parse(readFileSync(file, "utf8")).plugins.enabledPlugins["spreadsheets@zcode-plugins-official"]).toBe(false)
    expect(existsSync(path)).toBe(false)
  } finally { probe.release() }
  const explicit = '{"plugins":{"enabled":false}}'
  const session = await prepareLaunch("zcode", launch, signal, false, root)
  try {
    const settings = JSON.parse(readFileSync(path, "utf8"))
    expect(settings.plugins.enabledPlugins["spreadsheets@zcode-plugins-official"]).toBeUndefined()
    expect(settings.plugins.enabledPlugins["computer-use@zcode-plugins-official"]).toBe(false)
    writeFileSync(path, explicit)
  } finally { session.release() }
  expect(readFileSync(path, "utf8")).toBe(explicit)
})

it.each([true, false])("ZCode CLI cannot write its database or rollouts under the user's OS home (probe=%s)", async probe => {
  const personal = temporary()
  const original = join(personal, ".zcode")
  const env = { HOME: personal, USERPROFILE: personal, ZCODE_HOME: original, ZCODE_STORAGE_DIR: original,
    ZCODE_LOG_DIR: join(original, "cli", "log") }
  const stored = sessionRoot(temporary(), "zcode", "e".repeat(64))
  const stream = await prepareLaunch("zcode", { file: "adapter", args: [], env }, AbortSignal.timeout(3000), probe, stored)
  try {
    // ZCode 0.18.4 uses os.homedir() for some paths even with ZCODE_DATA_BASE_DIR set.
    execFileSync(process.execPath, ["-e", `
      const fs = require("node:fs"), path = require("node:path")
      const cli = path.join(require("node:os").homedir(), ".zcode", "cli")
      for (const dir of [path.join(cli, "db"), path.join(process.env.ZCODE_STORAGE_DIR, "cli", "rollout"),
        process.env.ZCODE_LOG_DIR]) {
        fs.mkdirSync(dir, { recursive: true })
        fs.writeFileSync(path.join(dir, "marker"), "private")
      }
    `], { env: { ...process.env, ...stream.launch.env } })
    expect(existsSync(original)).toBe(false)
    for (const name of ["db", "rollout", "log"])
      expect(readFileSync(join(stream.launch.env.ZCODE_HOME!, "cli", name, "marker"), "utf8")).toBe("private")
    expect(existsSync(join(stored, ".zcode", "cli", "db", "marker"))).toBe(!probe)
  } finally { stream.release() }
})

it("ZCode ignores personal remote and push settings, DSH ignores storage redirection from dotenv", async () => {
  const home = temporary()
  const env = { ZCODE_HOME: home, DSH_HOME: home, ZCODE_ACP_REMOTE: "1", ZCODE_ACP_PUSH_ENABLED: "1", XDG_CONFIG_HOME: home }
  const launch = { file: "adapter", args: [], env }
  const zcode = await prepareLaunch("zcode", launch, AbortSignal.timeout(3000), false)
  try {
    const isolated = zcode.launch.env
    expect(isolated.XDG_CONFIG_HOME).toBe(join(isolated.ZCODE_DATA_BASE_DIR!, ".config"))
    expect(isolated.ZCODE_ACP_PUSH_ENABLED).toBe("0")
    expect(isolated.ZCODE_ACP_REMOTE).toBe("0")
  } finally { zcode.release() }
  writeFileSync(join(home, ".env"), "DSH_SESSION_ROOT=/user/sessions\nDSH_HOME=/user\nEXAMPLE_API_KEY=synthetic\n")
  const dsh = await prepareLaunch("deepseek", launch, AbortSignal.timeout(3000), false)
  try {
    const config = readFileSync(join(dsh.launch.env.DSH_HOME!, ".env"), "utf8")
    expect(config).toContain("EXAMPLE_API_KEY")
    expect(config).not.toContain("/user")
  } finally { dsh.release() }
})

it("模型配置新增、变更、移除只报告预设名，忽略凭据与未改动的配置", async () => {
  const { observeModelChanges } = await import("../src/model-changes.js")
  const dir = temporary()
  mkdirSync(join(dir, "v2"))
  const changes = observeModelChanges({ CODEX_HOME: dir, DSH_HOME: dir, ZCODE_HOME: dir })
  writeFileSync(join(dir, "auth.json"), "{}")
  expect(changes()).toEqual([])
  writeFileSync(join(dir, "config.toml"), "model='alpha'")
  writeFileSync(join(dir, "v2", "provider_config.json"), "{}")
  expect(changes()).toEqual(["codex", "zcode"])
  expect(changes()).toEqual([])
  writeFileSync(join(dir, "config.toml"), "model='b'")
  writeFileSync(join(dir, "cordis.patch.yml"), "demo")
  expect(changes()).toEqual(["codex", "deepseek"])
  rmSync(join(dir, "config.toml"))
  expect(changes()).toEqual(["codex"])
})

it("Codex 探测只携带当前服务商标识，遵循配置覆盖且过滤不安全值", async () => {
  const dir = temporary()
  writeFileSync(join(dir, "config.toml"), 'model_provider="alpha"')
  for (const [probe, override, expected] of [[true, undefined, "alpha"], [true, "beta", "beta"],
    [false, "beta", undefined], [true, "/private/path", undefined]] as const) {
    const prepared = await prepareLaunch("codex", { file: "adapter", args: [], env: {
      CODEX_HOME: dir, CODEX_CONFIG: JSON.stringify({ model_provider: override }),
    } }, AbortSignal.timeout(3000), probe)
    try { expect(prepared.launch.modelProvider).toBe(expected) }
    finally { prepared.release() }
  }
})

it("仅 Mac 上本人的数字员工自动发现已有服务，明确关闭或无效设置不进入自动路径", () => {
  expect(employeeDesktopMode("codex", {}, "darwin")).toBe("auto")
  expect(employeeDesktopMode("codex", {}, "linux")).toBe("off")
  expect(employeeDesktopMode("codex", {}, "win32")).toBe("off")
  for (const value of ["0", "false", "", "auto", "invalid"])
    expect(employeeDesktopMode("codex", { SMBOT_CODEX_DESKTOP: value }, "darwin")).toBe("off")
  expect(employeeDesktopMode("zcode", {}, "darwin")).toBe("auto")
  expect(employeeDesktopMode("zcode", { SMBOT_ZCODE_DESKTOP: "0" }, "darwin")).toBe("off")
  expect(employeeDesktopMode("deepseek", {}, "darwin")).toBe("auto")
  expect(employeeDesktopMode("deepseek", { SMBOT_DEEPSEEK_DESKTOP: "0" }, "darwin")).toBe("off")
})
