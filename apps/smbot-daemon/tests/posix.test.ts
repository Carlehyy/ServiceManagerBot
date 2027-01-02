import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { agentConfig } from "../src/agent-config.js"
import { inspectPosix, posixLaunch } from "../src/posix.js"
import { listDirs } from "../src/dirs.js"
import { parseDirectoryPage } from "../../smbot/src/agent/acp/directories.js"

describe("POSIX 目标机", () => {
  it.skipIf(process.platform === "win32")("Codex 只检测适配器，普通 codex CLI 和相对路径不可用", () => {
    const root = mkdtempSync(join(tmpdir(), "codex-test-"))
    try {
      const env = { PATH: root }
      symlinkSync(process.execPath, join(root, "codex"))
      expect(inspectPosix(env).installed).toEqual([])
      const file = join(root, "codex-acp")
      symlinkSync(process.execPath, file)
      expect(inspectPosix(env).installed).toEqual(["codex"])
      expect(inspectPosix(env).runtimes.codex).toEqual({ source: "adapter", desktop: process.platform === "darwin" ? "sync" : "off" })
      expect(inspectPosix({ ...env, SMBOT_CODEX_DESKTOP: "0" }).runtimes.codex?.desktop).toBe("off")
      expect(posixLaunch("codex", env)).toEqual({ file, args: [], env: {} })
      expect(() => posixLaunch("codex", { ...env, SMBOT_ACP_CODEX: "./codex" })).toThrow()
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it.skipIf(process.platform === "win32")("传递本地模型列表并拒绝空项与命令行选项", () => {
    const env = { SMBOT_ACP_DEEPSEEK: process.execPath, DSH_ACP_MODELS: "model-a, model-b,model-a" }
    expect(posixLaunch("deepseek", env).args).toEqual(["--models", "model-a,model-b"])
    for (const value of ["--host", "a,,b"]) {
      expect(() => posixLaunch("deepseek", { ...env, DSH_ACP_MODELS: value })).toThrow()
    }
  })

  it.skipIf(process.platform === "win32")("检测和启动使用同一个可执行文件，拒绝相对路径", () => {
    const env = { PATH: ".", SMBOT_ACP_ZCODE: process.execPath, SMBOT_ACP_CODEAGENT: "./codeagent" }
    expect(inspectPosix(env).installed).toEqual(["zcode"])
    expect(posixLaunch("zcode", env)).toMatchObject({ file: process.execPath, args: [] })
    expect(() => posixLaunch("codeagent", env)).toThrow()
    expect(posixLaunch("codeagent", { SMBOT_ACP_CODEAGENT: process.execPath }).args).toEqual(["--acp"])
  })

  it.skipIf(process.platform === "win32")("DeepSeek 在 Mac 使用桌面端的 dsh，保留显式指定的路径", () => {
    const root = mkdtempSync(join(tmpdir(), "dsh-test-"))
    try {
      const contents = join(root, "DeepSeek Harness.app/Contents")
      const electron = join(contents, "MacOS/DeepSeek Harness")
      mkdirSync(join(contents, "MacOS"), { recursive: true })
      mkdirSync(join(contents, "Resources"))
      writeFileSync(electron, "app", { mode: 0o700 })
      writeFileSync(join(contents, "Resources/app.asar"), "")
      const adapter = join(root, "dsh-acp")
      symlinkSync(process.execPath, adapter)
      const desktop = { applications: [root], shim: () => "shim.cjs" }
      expect(inspectPosix({ PATH: root }, desktop).runtimes.deepseek).toEqual({ source: "mixed", desktop: process.platform === "darwin" ? "sync" : "off" })
      expect(posixLaunch("deepseek", { PATH: root }, desktop)).toMatchObject({
        file: electron, args: ["--require", "shim.cjs", expect.any(String), "--dsh-path", join(contents, "Resources/app.asar/dsh")],
      })
      expect(posixLaunch("deepseek", { PATH: root, DSH_PATH: "/opt/dsh" }, desktop)).toMatchObject({ file: adapter, args: [] })
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it.skipIf(process.platform === "win32")("Mac 无外部命令时按完整桌面文件检测，首次启动才展开适配器", () => {
    const root = mkdtempSync(join(tmpdir(), "mac apps "))
    try {
      const env = { PATH: "." }
      const applications = [join(root, "Applications"), join(root, "user/Applications")]
      const zcode = join(applications[1]!, "ZCode.app/Contents")
      const deepseek = join(applications[0]!, "DeepSeek Harness.app/Contents")
      const cli = join(zcode, "Resources/glm/zcode.cjs")
      const archive = join(deepseek, "Resources/app.asar")
      const zexe = join(zcode, "MacOS/ZCode")
      const dexe = join(deepseek, "MacOS/DeepSeek Harness")
      for (const dir of [zcode, deepseek]) {
        mkdirSync(join(dir, "MacOS"), { recursive: true })
        mkdirSync(join(dir, "Resources/glm"), { recursive: true })
      }
      let expansions = 0
      const desktop = { applications, shim: () => "shim.cjs", adapters: () => { expansions++; return root } }
      writeFileSync(zexe, "app", { mode: 0o700 })
      writeFileSync(archive, "asar")
      writeFileSync(dexe, "app", { mode: 0o600 })
      expect(inspectPosix(env, desktop).installed).toEqual([])
      expect(() => posixLaunch("zcode", env, desktop)).toThrow()
      writeFileSync(cli, "cli")
      rmSync(dexe)
      writeFileSync(dexe, "app", { mode: 0o700 })
      expect(inspectPosix(env, { ...desktop, adapters: undefined }).installed).toEqual([])
      expect(inspectPosix(env, desktop).installed).toEqual(["zcode", "deepseek"])
      expect(expansions).toBe(0)
      const bridge = posixLaunch("zcode", env, desktop)
      const adapter = join(root, "zcode-acp-server/dist/cli.js")
      expect(bridge).toMatchObject({
        zcodePackages: join(zcode, "Resources/glm/packages"),
        env: { ZCODE_BIN: cli, ZCODE_NODE: process.execPath },
      })
      if (Number(process.versions.node.split(".")[0]) >= 24) {
        expect(bridge).toMatchObject({ file: process.execPath, args: [adapter, "server"] })
        expect(bridge.env.ELECTRON_RUN_AS_NODE).toBeUndefined()
      } else {
        expect(bridge).toMatchObject({ file: zexe, args: ["--require", "shim.cjs", adapter, "server"],
          env: { ELECTRON_RUN_AS_NODE: "1" } })
      }
      expect(posixLaunch("deepseek", env, desktop)).toMatchObject({
        file: dexe, args: ["--require", "shim.cjs", join(root, "@openma/deepseek-harness-acp/dist/bin.js"), "--dsh-path", join(archive, "dsh")],
        env: { ELECTRON_RUN_AS_NODE: "1" },
      })
      const cliFile = join(deepseek, "Resources/runtime/cli/bin/dsh")
      mkdirSync(join(deepseek, "Resources/runtime/cli/bin"), { recursive: true })
      writeFileSync(cliFile, "cli", { mode: 0o700 })
      expect(posixLaunch("deepseek", env, desktop)).toMatchObject({ dshDesktopCli: cliFile })
      expect(posixLaunch("deepseek", { ...env, SMBOT_ACP_DEEPSEEK: dexe }, desktop)).not.toHaveProperty("dshDesktopCli")
      const invalid = { ...env, SMBOT_ACP_ZCODE: "./bad", SMBOT_ACP_DEEPSEEK: "/missing/adapter" }
      expect(inspectPosix(invalid, desktop).installed).toEqual([])
      expect(() => posixLaunch("zcode", invalid, desktop)).toThrow()
      const override = { ...env, SMBOT_ACP_ZCODE: process.execPath }
      expect(posixLaunch("zcode", override, desktop).file).toBe(process.execPath)
      expect(posixLaunch("zcode", override, desktop).zcodePackages).toBeUndefined()
      const pathDir = join(root, "bin")
      mkdirSync(pathDir, { recursive: true })
      const wrapper = join(pathDir, "zcode-acp-server")
      const bin = join(root, "runtime/node_modules/.bin")
      writeFileSync(wrapper, `#!/bin/sh\nexec "${bin}/node" "${bin}/zcode-acp-server" "$@"\n`, { mode: 0o700 })
      expect(inspectPosix({ PATH: pathDir }, desktop).runtimes?.zcode?.source).toBe("desktop")
      expect(posixLaunch("zcode", { PATH: pathDir }, desktop).args).toContain(adapter)
      expect(posixLaunch("zcode", { PATH: pathDir, SMBOT_ACP_ZCODE: wrapper }, desktop).file).toBe(wrapper)
      rmSync(wrapper)
      symlinkSync(process.execPath, join(pathDir, "zcode-acp-server"))
      expect(posixLaunch("zcode", { PATH: pathDir }, desktop).zcodePackages).toBe(join(zcode, "Resources/glm/packages"))
      expect(posixLaunch("zcode", { PATH: pathDir, ZCODE_BIN: "/other" }, desktop).zcodePackages).toBeUndefined()
      expect(inspectPosix({ ...env, DSH_PATH: "/custom/dsh" }, desktop).installed).toEqual(["zcode"])
      rmSync(archive)
      expect(() => posixLaunch("deepseek", env, desktop)).toThrow()
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it("配置来源使用目标系统的路径分隔符", async () => {
    const result = await agentConfig({ preset: "zcode" }, { platform: "darwin", env: { ZCODE_HOME: "invalid" } })
    expect(result.mcpSource).toContain(".zcode/cli/config.json")
    expect(result.skillSource).toContain(".zcode/skills")
  })

  it("根目录和大小写不同的子目录可往返，越级路径和伪造条目被拒绝", async () => {
    const options = { posix: true, homedir: () => "/home/test", readdir: async () =>
      ["Test", "test"].map(name => ({ name, isDirectory: () => true })) }
    const root = { path: null, offset: 0, posix: true }
    expect(parseDirectoryPage(await listDirs(root, options), root).home).toBe("/home/test")
    const request = { ...root, path: "/home/test" }
    const page = await listDirs(request, options)
    expect(parseDirectoryPage(page, request).entries.map(entry => entry.path)).toEqual(["/home/test/Test", "/home/test/test"])
    await expect(listDirs({ path: "/home/../etc" }, options)).rejects.toThrow()
    expect(() => parseDirectoryPage({ ...page, entries: [{ name: "test", path: "/tmp/test" }] }, request)).toThrow()
  })
})
