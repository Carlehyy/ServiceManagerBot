/** ACP SSH 环境检测：假 runner 记录命令，不启动真实进程、不联网、不读取真实 SSH 材料。 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { gunzipSync } from "node:zlib"
import {
  ACP_ENV_ERROR,
  ACP_ENV_INSPECT_MAX_BYTES,
  ACP_ENV_INSPECT_TIMEOUT_MS,
  ACP_ENV_INSTALL_MAX_BYTES,
  ACP_ENV_INSTALL_TIMEOUT_MS,
  AcpEnvironmentError,
  createAcpEnvironments,
  parseRemoteInspect,
  parseWindowsInspect,
  remoteInspectScript,
  toEnvironment,
  type AcpEnvCommand,
  type AcpEnvRunner,
} from "../src/agent/acp/environments.js"
import {
  acpPreset,
  remoteExecScript,
  remoteTransportEnv,
  sshCommandArgs,
  type AcpHost,
  type AcpLaunchContext,
} from "../src/agent/acp/launch.js"

const IS_WINDOWS = process.platform === "win32"
const IDS = ["zcode", "codeagent", "deepseek"]
const COMMANDS = ["zcode-acp", "codeagent", "dsh-acp"]
const IDENTITY: AcpLaunchContext = IS_WINDOWS
  ? { identityFile: "D:\\材料 中文\\id_ed25519", knownHostsFile: "D:\\材料 中文\\known_hosts" }
  : { identityFile: "/tmp/材料 中文/id_ed25519", knownHostsFile: "/tmp/材料 中文/known_hosts" }
const WINDOWS_HOST: AcpHost = { id: "hwin", name: "Windows", kind: "ssh", target: "user@win.example.com", port: 2222, os: "windows", ownerId: 9 }
const LINUX_HOST: AcpHost = { id: "hlinux", name: "Linux", kind: "ssh", target: "user@linux.example.com", port: 2222, ownerId: 9 }
const WINDOWS_HOME = "C:\\Users\\构建 用户\\中文 目录"
const LINUX_HOME = "/home/build"

let root = ""
beforeAll(() => { root = mkdtempSync(path.join(os.tmpdir(), "acp-env-")) })
afterAll(() => { rmSync(root, { recursive: true, force: true }) })

async function withEnv(values: Record<string, string | undefined>, run: () => Promise<void>): Promise<void> {
  const saved: Record<string, string | undefined> = {}
  for (const key of Object.keys(values)) saved[key] = process.env[key]
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try { await run() } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

let fixtureCounter = 0
async function withTransport(run: (ssh: string) => Promise<void>): Promise<void> {
  const dir = path.join(root, `transport-${fixtureCounter++}`)
  if (IS_WINDOWS) {
    const bin = path.join(dir, "System32", "OpenSSH")
    mkdirSync(bin, { recursive: true })
    const ssh = path.join(bin, "ssh.exe")
    writeFileSync(ssh, "")
    await withEnv({ SystemRoot: dir, PATH: "", ANTHROPIC_API_KEY: "must-not-leak" }, () => run(ssh))
  } else {
    mkdirSync(dir, { recursive: true })
    const ssh = path.join(dir, "ssh")
    writeFileSync(ssh, "")
    await withEnv({ PATH: dir, ANTHROPIC_API_KEY: "must-not-leak" }, () => run(ssh))
  }
}

function fakeRunner(output: string, code = 0): { calls: AcpEnvCommand[]; run: AcpEnvRunner } {
  const calls: AcpEnvCommand[] = []
  const run: AcpEnvRunner = async command => {
    calls.push({ ...command, args: [...command.args], env: { ...command.env } })
    return { code, stdout: output }
  }
  return { calls, run }
}

function windowsOutput(home: string, flags: readonly string[] = ["ok", "missing", "ok"]): string {
  return ["banner", "__SMBOT_ACP_ENV__", home, ...IDS.map((id, index) => `${id}:${flags[index]}`), "__SMBOT_ACP_ENV__", "tail"].join("\r\n") + "\r\n"
}

function linuxOutput(home: string, flags: readonly string[] = ["ok", "missing", "ok"]): string {
  return ["banner", "__SMBOT_ACP_ENV__", home, ...flags, "__SMBOT_ACP_ENV__", "tail"].join("\n") + "\n"
}

async function errorOf(promise: Promise<unknown>): Promise<AcpEnvironmentError> {
  try { await promise } catch (error) {
    expect(error).toBeInstanceOf(AcpEnvironmentError)
    return error as AcpEnvironmentError
  }
  throw new Error("应当按 AcpEnvironmentError 拒绝")
}
async function errorCodeOf(promise: Promise<unknown>): Promise<string> { return (await errorOf(promise)).code }

function decodeWindowsScript(call: AcpEnvCommand): string {
  const remote = call.args.at(-1)!
  const marker = "-EncodedCommand "
  const encoded = remote.slice(remote.lastIndexOf(marker) + marker.length).match(/^[A-Za-z0-9+/=]+/)?.[0]!
  const decoded = Buffer.from(encoded, "base64").toString("utf16le")
  const gzip = /\$SmbotGzip='([A-Za-z0-9+/=]+)'/.exec(decoded)?.[1]
    ?? /set SMBOT_ACP_GZIP=([A-Za-z0-9+/=]+)&&/.exec(remote)?.[1]
  return gzip === undefined ? decoded : gunzipSync(Buffer.from(gzip, "base64")).toString("utf8")
}

describe("检测输出解析", () => {
  it("Linux 保持 home + ok/missing 格式，marker 外输出忽略", () => {
    expect(parseRemoteInspect(linuxOutput(LINUX_HOME, ["ok", "missing", "ok"]), COMMANDS)).toEqual({ home: LINUX_HOME, installed: [true, false, true] })
    expect(parseRemoteInspect(linuxOutput("relative/home", ["ok"]), ["a"])).toEqual({ home: null, installed: [true] })
    expect(parseRemoteInspect(linuxOutput(LINUX_HOME, ["bad"]), ["a"])).toBeNull()
    expect(parseRemoteInspect("no marker", COMMANDS)).toBeNull()
  })

  it("Windows 支持带空格中文的绝对 home，按 ID 精确匹配三种运行时", () => {
    expect(parseWindowsInspect(windowsOutput(WINDOWS_HOME))).toEqual({ home: WINDOWS_HOME, installed: [true, false, true], missing: [null, null, null] })
    expect(parseWindowsInspect(windowsOutput("relative/home"))).toEqual({ home: null, installed: [true, false, true], missing: [null, null, null] })
    expect(parseWindowsInspect(windowsOutput("D:\\bad\"home"))).toEqual({ home: null, installed: [true, false, true], missing: [null, null, null] })
    expect(parseWindowsInspect(windowsOutput(WINDOWS_HOME, ["missing", "ok", "ok"]))).toEqual({ home: WINDOWS_HOME, installed: [false, true, true], missing: [null, null, null] })
    expect(parseWindowsInspect(["__SMBOT_ACP_ENV__", WINDOWS_HOME, "codeagent:ok", "zcode:ok", "deepseek:ok", "__SMBOT_ACP_ENV__"].join("\n"))).toBeNull()
    expect(parseWindowsInspect(windowsOutput(WINDOWS_HOME, ["ok", "bad", "ok"]))).toBeNull()
  })

  it("Windows 缺失码保持兼容：已知码保留、未知码忽略，ok 后缀与非法形态整体无效", () => {
    expect(parseWindowsInspect(windowsOutput(WINDOWS_HOME, ["missing:node", "missing:app", "missing:desktop"])))
      .toEqual({ home: WINDOWS_HOME, installed: [false, false, false], missing: ["node", "app", "desktop"] })
    expect(parseWindowsInspect(windowsOutput(WINDOWS_HOME, ["missing:package", "missing:future", "missing:desktop"])))
      .toEqual({ home: WINDOWS_HOME, installed: [false, false, false], missing: ["package", null, "desktop"] })
    expect(parseWindowsInspect(windowsOutput(WINDOWS_HOME, ["ok:xx", "missing", "ok"]))).toBeNull()
    expect(parseWindowsInspect(windowsOutput(WINDOWS_HOME, ["missing:BAD!", "missing", "ok"]))).toBeNull()
    expect(parseWindowsInspect(["__SMBOT_ACP_ENV__", WINDOWS_HOME, "zcode:ok", "codeagent:missing", "__SMBOT_ACP_ENV__"].join("\n"))).toBeNull()
    expect(parseWindowsInspect(["__SMBOT_ACP_ENV__", WINDOWS_HOME, "zcode:ok", "codeagent:missing", "deepseek:ok", "deepseek:ok", "__SMBOT_ACP_ENV__"].join("\n"))).toBeNull()
  })

  it("toEnvironment 只把当前预设已知的缺失码映射为中文说明", () => {
    expect(toEnvironment(acpPreset("zcode")!, false, "node").missing).toBe("未找到 Node.js。请安装 Node.js 22 或更高版本，并确认安装目录在 PATH 中。")
    expect(toEnvironment(acpPreset("zcode")!, false, "package").missing).toContain("npm install -g zcode-acp-server")
    expect(toEnvironment(acpPreset("codeagent")!, false, "app").missing).toContain("bin\\codeagentcli.exe")
    expect(toEnvironment(acpPreset("deepseek")!, false, "package").missing).toContain("@openma/deepseek-harness-acp")
    expect(toEnvironment(acpPreset("deepseek")!, false, "desktop").missing).toContain("未找到 DeepSeek Harness 桌面端")
    expect(toEnvironment(acpPreset("deepseek")!, false, "future")).not.toHaveProperty("missing")
    expect(toEnvironment(acpPreset("deepseek")!, true, "desktop")).not.toHaveProperty("missing")
  })

  it("Linux 脚本固定为登录 shell command -v，不含 Windows 或用户数据", () => {
    const script = remoteInspectScript(COMMANDS)
    expect(script).toContain("$SHELL")
    for (const command of COMMANDS) expect(script).toContain(command)
    expect(script).not.toContain("EncodedCommand")
    expect(script).not.toContain(WINDOWS_HOME)
  })
})

describe("inspect SSH", () => {
  it("Windows 三种运行时与默认 cwd：使用与启动相同的 identity、严格 SSH 选项和 UTF16LE 探测脚本", async () => {
    await withTransport(async ssh => {
      const fake = fakeRunner(windowsOutput(WINDOWS_HOME))
      const result = await createAcpEnvironments(fake.run).inspect(WINDOWS_HOST, IDENTITY)
      expect(result.defaultCwd).toBe(WINDOWS_HOME)
      expect(result.environments.map(item => [item.id, item.installed])).toEqual([["zcode", true], ["codeagent", false], ["deepseek", true]])
      expect(fake.calls).toHaveLength(1)
      const call = fake.calls[0]!
      expect(call.command).toBe(ssh)
      expect(call.cwd).toBe(os.homedir())
      expect(call.timeoutMs).toBe(ACP_ENV_INSPECT_TIMEOUT_MS)
      expect(call.maxBytes).toBe(ACP_ENV_INSPECT_MAX_BYTES)
      expect(call.args).toEqual(sshCommandArgs(WINDOWS_HOST.target, WINDOWS_HOST.port, call.args.at(-1)!, IDENTITY))
      expect(call.args).toContain(IDENTITY.identityFile)
      const knownHosts = IS_WINDOWS ? IDENTITY.knownHostsFile.replaceAll("\\", "/") : IDENTITY.knownHostsFile
      expect(call.args).toContain(`UserKnownHostsFile="${knownHosts}"`)
      expect(call.env).toEqual(remoteTransportEnv(process.env))
      expect(call.env.ANTHROPIC_API_KEY).toBeUndefined()
      const script = decodeWindowsScript(call)
      for (const id of IDS) expect(script).toContain(`'${id}'`)
      expect(script).toContain("function Resolve-SmbotRuntime")
      expect(script).toContain("zcode-acp-server\\dist\\cli.js")
      expect(script).toContain("HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall")
      expect(script).not.toContain("D:\\Software")
    })
  })

  it("Windows inspect 透传已知原因，无原因和未知码都不新增 missing 字段", async () => {
    await withTransport(async () => {
      const known = await createAcpEnvironments(fakeRunner(windowsOutput(WINDOWS_HOME, ["missing:node", "missing:app", "missing:desktop"])).run).inspect(WINDOWS_HOST, IDENTITY)
      expect(known.environments.map(item => item.missing)).toEqual([
        "未找到 Node.js。请安装 Node.js 22 或更高版本，并确认安装目录在 PATH 中。",
        "未找到 CodeAgent 程序文件（安装目录下的 bin\\codeagentcli.exe）。请确认已安装 CodeAgent 3.x；解压即用的版本请改为使用安装程序安装。",
        "已找到 ACP 适配包，但未找到 DeepSeek Harness 桌面端。桌面端可以安装在任意目录；解压即用的版本请改为使用安装程序安装后重新检测。",
      ])
      const compatible = await createAcpEnvironments(fakeRunner(windowsOutput(WINDOWS_HOME, ["missing", "missing:future", "missing:unknown"])).run).inspect(WINDOWS_HOST, IDENTITY)
      for (const item of compatible.environments) expect(item).not.toHaveProperty("missing")
    })
  })

  it("旧 Linux SSH 缺省 os=linux，defaultCwd 与 installed 顺序稳定", async () => {
    await withTransport(async ssh => {
      const fake = fakeRunner(linuxOutput(LINUX_HOME))
      const result = await createAcpEnvironments(fake.run).inspect(LINUX_HOST, IDENTITY)
      expect(result.defaultCwd).toBe(LINUX_HOME)
      expect(result.environments.map(item => item.id)).toEqual(IDS)
      expect(result.environments.map(item => item.installed)).toEqual([true, false, true])
      expect(fake.calls[0]?.command).toBe(ssh)
      expect(fake.calls[0]?.args.at(-1)).toBe(remoteInspectScript(COMMANDS))
      expect(fake.calls[0]?.args).toContain(IDENTITY.identityFile)
    })
  })

  it("Windows 不合规 home 只是不返回 defaultCwd，不泄露原始输出", async () => {
    await withTransport(async () => {
      const fake = fakeRunner(windowsOutput("relative"))
      const result = await createAcpEnvironments(fake.run).inspect(WINDOWS_HOST, IDENTITY)
      expect(result.defaultCwd).toBeUndefined()
      expect(result.environments).toHaveLength(3)
    })
  })

  it("本机、WSL、非法 identity 都在 runner 前拒绝", async () => {
    const fake = fakeRunner("")
    const service = createAcpEnvironments(fake.run)
    expect(await errorCodeOf(service.inspect(undefined, IDENTITY))).toBe(ACP_ENV_ERROR.HOST_INVALID)
    expect(await errorCodeOf(service.inspect(LINUX_HOST))).toBe(ACP_ENV_ERROR.HOST_INVALID)
    expect(await errorCodeOf(service.install("deepseek", LINUX_HOST))).toBe(ACP_ENV_ERROR.HOST_INVALID)
    expect(await errorCodeOf(service.inspect({ ...LINUX_HOST, kind: "wsl" } as unknown as AcpHost, IDENTITY))).toBe(ACP_ENV_ERROR.HOST_INVALID)
    expect(await errorCodeOf(service.inspect(LINUX_HOST, { identityFile: "relative", knownHostsFile: IDENTITY.knownHostsFile }))).toBe(ACP_ENV_ERROR.HOST_INVALID)
    expect(fake.calls).toHaveLength(0)
  })

  it("非零退出、格式错误、runner 错误均为固定错误码，不包含远端敏感文本", async () => {
    await withTransport(async () => {
      for (const fake of [fakeRunner("secret-remote-output", 1), fakeRunner("secret-remote-output", 0)]) {
        const error = await errorOf(createAcpEnvironments(fake.run).inspect(LINUX_HOST, IDENTITY))
        expect(error.code).toBe(ACP_ENV_ERROR.INSPECT_FAILED)
        expect(error.message).not.toContain("secret-remote-output")
      }
      const throwing: AcpEnvRunner = async () => { throw new AcpEnvironmentError(ACP_ENV_ERROR.TIMEOUT) }
      expect(await errorCodeOf(createAcpEnvironments(throwing).inspect(LINUX_HOST, IDENTITY))).toBe(ACP_ENV_ERROR.TIMEOUT)
    })
  })

  it("找不到 ssh 是 TRANSPORT_MISSING，不回退本机检测", async () => {
    await withEnv(IS_WINDOWS ? { SystemRoot: path.join(root, "none"), PATH: "" } : { PATH: "" }, async () => {
      const fake = fakeRunner("")
      expect(await errorCodeOf(createAcpEnvironments(fake.run).inspect(LINUX_HOST, IDENTITY))).toBe(ACP_ENV_ERROR.TRANSPORT_MISSING)
      expect(fake.calls).toHaveLength(0)
    })
  })
})

describe("固定安装与拒绝项", () => {
  it("预设说明只保留三种，ZCode/CodeAgent 手动，DeepSeek Linux 可用固定 npm 包", async () => {
    await withTransport(async () => {
      const result = await createAcpEnvironments(fakeRunner(linuxOutput(LINUX_HOME)).run).inspect(LINUX_HOST, IDENTITY)
      expect(result.environments.map(item => item.id)).toEqual(IDS)
      for (const item of result.environments) {
        expect(item.instructions.length).toBeGreaterThan(0)
        expect(item.instructions).not.toContain("标准 npm 目录")
      }
      expect(result.environments.find(item => item.id === "codeagent")?.instructions).toContain("卸载登记")
      expect(result.environments.find(item => item.id === "deepseek")?.instructions).toContain("嵌套依赖")
      expect(result.environments.find(item => item.id === "zcode")?.installPackages).toEqual([])
      expect(result.environments.find(item => item.id === "codeagent")?.installPackages).toEqual([])
      expect(result.environments.find(item => item.id === "deepseek")?.installPackages).toEqual(["@openma/deepseek-harness-acp"])
    })
  })

  it("DeepSeek Linux 安装使用同一 identity、固定包名、白名单 env 和安装限额", async () => {
    await withTransport(async ssh => {
      const fake = fakeRunner("", 0)
      await createAcpEnvironments(fake.run).install("deepseek", LINUX_HOST, IDENTITY)
      expect(fake.calls).toHaveLength(1)
      const call = fake.calls[0]!
      expect(call.command).toBe(ssh)
      expect(call.args.at(-1)).toBe(remoteExecScript("npm", ["install", "-g", "@openma/deepseek-harness-acp"]))
      expect(call.args).toContain(IDENTITY.identityFile)
      expect(call.timeoutMs).toBe(ACP_ENV_INSTALL_TIMEOUT_MS)
      expect(call.maxBytes).toBe(ACP_ENV_INSTALL_MAX_BYTES)
      expect(call.env.ANTHROPIC_API_KEY).toBeUndefined()
    })
  })

  it("Windows 自动安装、无包预设、未知预设、本机安装均明确拒绝", async () => {
    const fake = fakeRunner("")
    const service = createAcpEnvironments(fake.run)
    expect(await errorCodeOf(service.install("deepseek", WINDOWS_HOST, IDENTITY))).toBe(ACP_ENV_ERROR.NOT_REMOTE_CAPABLE)
    for (const id of ["zcode", "codeagent"]) expect(await errorCodeOf(service.install(id, LINUX_HOST, IDENTITY))).toBe(ACP_ENV_ERROR.NOT_INSTALLABLE)
    expect(await errorCodeOf(service.install("claude", LINUX_HOST, IDENTITY))).toBe(ACP_ENV_ERROR.UNKNOWN)
    expect(await errorCodeOf(service.install("deepseek", undefined, IDENTITY))).toBe(ACP_ENV_ERROR.HOST_INVALID)
    expect(fake.calls).toHaveLength(0)
  })

  it("Linux 安装非零退出按 INSTALL_FAILED，不携带远端输出", async () => {
    await withTransport(async () => {
      const fake = fakeRunner("sensitive npm output", 1)
      const error = await errorOf(createAcpEnvironments(fake.run).install("deepseek", LINUX_HOST, IDENTITY))
      expect(error.code).toBe(ACP_ENV_ERROR.INSTALL_FAILED)
      expect(error.message).not.toContain("sensitive")
    })
  })
})
