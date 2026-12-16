/**
 * ACP 环境检测/安装（apps/smbot/src/agent/acp/environments.ts）的纯模拟验收。
 *
 * 不启动任何真实进程、不联网、不读写本机真实配置：远端检测与 npm 安装都经注入的假 runner 返回固定
 * 输出；本机检测沿用 launch 测试的临时目录夹具（只查文件存在）。断言依据 environments 的约定：
 * - 内置 npm 包清单与 WeLink-Bridge 的 catalog 对齐；无可靠安装方式的预设只给 instructions；
 * - inspect 本机复用 preset 的纯文件解析并给本机主目录；远端只在 validateTarget 通过的目标上、经与启动
 *   一致的 ssh/wsl 传输参数与固定常量脚本检测远端预设，defaultCwd 是远端已验证的绝对 home；输出只在
 *   标记对之间解析，格式对不上整体按固定错误码失败，不向调用方泄露原始输出；
 * - install 本地解析 npm 的 js 入口用启动器的 node 直跑（不运行 .cmd/.bat），远端执行
 *   remoteExecScript("npm", ["install", "-g", ...固定包名])；env 只含 launch 的白名单（无密钥）；
 * - 未知/不可安装/不支持远端/主机不合规/npm 缺失/非零退出/超时都按固定错误码拒绝。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  ACP_ENV_ERROR,
  ACP_ENV_INSPECT_MAX_BYTES,
  ACP_ENV_INSPECT_TIMEOUT_MS,
  ACP_ENV_INSTALL_MAX_BYTES,
  ACP_ENV_INSTALL_TIMEOUT_MS,
  AcpEnvironmentError,
  acpEnvironments,
  createAcpEnvironments,
  parseRemoteInspect,
  remoteInspectScript,
  type AcpEnvCommand,
  type AcpEnvRunner,
} from "../src/agent/acp/environments.js"
import { remoteExecScript, remoteTransportEnv, sshCommandArgs, wslCommandArgs, type AcpHost } from "../src/agent/acp/launch.js"

const IS_WINDOWS = process.platform === "win32"
const SSH_HOST: AcpHost = { id: "h1", name: "web", kind: "ssh", target: "user@web.example.com", port: 2222 }
const WSL_HOST: AcpHost = { id: "w1", name: "distro", kind: "wsl", target: "Ubuntu-22.04" }
const REMOTE_IDS = ["claude", "codex", "opencode", "codeagent"]
const REMOTE_COMMANDS = ["claude-agent-acp", "codex-acp", "opencode", "codeagent"]
const ALL_IDS = ["claude", "codex", "opencode", "zcode", "deepseek", "codeagent", "nga", "pi", "omp", "hermes"]

let root = ""

beforeAll(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "acp-env-"))
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

/** 在临时根下建一个目录，按相对路径（/ 分隔，可含子目录）写入文件，返回目录。 */
function binDir(name: string, files: Record<string, string>): string {
  const dir = path.join(root, name)
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(dir, ...file.split("/"))
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, content)
  }
  return dir
}

/** 临时替换 process.env 的这些项（undefined 表示删掉），异步跑完恢复原样。 */
async function withEnvAsync(values: Record<string, string | undefined>, run: () => Promise<void>): Promise<void> {
  const saved: Record<string, string | undefined> = {}
  for (const key of Object.keys(values)) saved[key] = process.env[key]
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    await run()
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

/** npm 风格的 .cmd 包装器（含 `%dp0%\<包内相对路径>.js` 那一行）。 */
const CMD_SHIM = (relative: string) =>
  [
    "@ECHO off",
    "GOTO start",
    ":find_dp0",
    "SET dp0=%~dp0",
    "EXIT /b",
    ":start",
    "SETLOCAL",
    "CALL :find_dp0",
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ") ELSE (",
    '  SET "_prog=node"',
    ")",
    `"%_prog%"  "%dp0%\\${relative}" %*`,
    "ENDLOCAL",
    "GOTO :EOF",
  ].join("\r\n")

/** 假执行器：记录收到的命令并返回固定输出，不启动任何进程。 */
function fakeRunner(output: string, code = 0): { calls: AcpEnvCommand[]; run: AcpEnvRunner } {
  const calls: AcpEnvCommand[] = []
  const run: AcpEnvRunner = async (command) => {
    calls.push({ ...command, args: [...command.args], env: { ...command.env } })
    return { code, stdout: output }
  }
  return { calls, run }
}

function throwingRunner(code: string): AcpEnvRunner {
  return async () => {
    throw new AcpEnvironmentError(code)
  }
}

/** 远端检测的固定输出格式（标记对 + home + 每命令 ok/missing）。 */
function inspectOutput(home: string, flags: readonly string[]): string {
  return ["__SMBOT_ACP_ENV__", home, ...flags, "__SMBOT_ACP_ENV__"].join("\n") + "\n"
}

async function errorOf(promise: Promise<unknown>): Promise<AcpEnvironmentError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(AcpEnvironmentError)
    return error as AcpEnvironmentError
  }
  throw new Error("应当按 AcpEnvironmentError 拒绝")
}

/** 断言固定错误码（错误对象另见 errorOf）。 */
async function errorCodeOf(promise: Promise<unknown>): Promise<string> {
  return (await errorOf(promise)).code
}

/** 让 locateExecutable 找到确定性的传输程序（Windows 用假 SystemRoot，POSIX 用假 PATH），并临时替换 env。 */
let fixtureCounter = 0
async function withTransport(run: (paths: { ssh: string; wsl: string | null }) => Promise<void>): Promise<void> {
  const name = `transport-${fixtureCounter++}`
  if (IS_WINDOWS) {
    const fakeRoot = binDir(name, { "System32/OpenSSH/ssh.exe": "", "System32/wsl.exe": "" })
    await withEnvAsync({ SystemRoot: fakeRoot, PATH: "" }, () =>
      run({ ssh: path.join(fakeRoot, "System32", "OpenSSH", "ssh.exe"), wsl: path.join(fakeRoot, "System32", "wsl.exe") }))
    return
  }
  const dir = binDir(name, { ssh: "" })
  await withEnvAsync({ PATH: dir }, () => run({ ssh: path.posix.join(dir, "ssh"), wsl: null }))
}

describe("内置安装目录", () => {
  it("十个预设都有条目，installPackages 与 WeLink-Bridge catalog 对齐", async () => {
    const { environments } = await acpEnvironments.inspect()
    expect(environments.map((item) => item.id)).toEqual(ALL_IDS)
    const byId = new Map(environments.map((item) => [item.id, item]))
    expect(byId.get("claude")).toMatchObject({ command: "claude-agent-acp", installPackages: ["@anthropic-ai/claude-code", "@agentclientprotocol/claude-agent-acp"] })
    expect(byId.get("codex")).toMatchObject({ command: "codex-acp", installPackages: ["@openai/codex", "@agentclientprotocol/codex-acp"] })
    expect(byId.get("opencode")).toMatchObject({ command: "opencode", installPackages: ["@opencode/cli"] })
    expect(byId.get("deepseek")?.installPackages).toEqual(["@openma/deepseek-harness-acp"])
    expect(byId.get("pi")?.installPackages).toEqual(["@earendil-works/pi-coding-agent", "pi-acp"])
    expect(byId.get("omp")?.installPackages).toEqual(["@oh-my-pi/pi-coding-agent"])
    for (const id of ["zcode", "codeagent", "nga", "hermes"]) {
      expect(byId.get(id)?.installPackages).toEqual([])
      expect(byId.get(id)?.instructions.length).toBeGreaterThan(0)
    }
    // 主机管理里显示的名称与 WeLink-Bridge 一致：命令名是 codeagent / nga，显示的是版本
    expect(byId.get("codeagent")).toMatchObject({ name: "CodeAgent 3.x", command: "codeagent" })
    expect(byId.get("nga")).toMatchObject({ name: "CodeAgent 2.x", command: "nga" })
    for (const item of environments) {
      expect(typeof item.installed).toBe("boolean")
      expect(item.name.length).toBeGreaterThan(0)
      expect(item.instructions.length).toBeGreaterThan(0)
      // 包名只收 npm 名（无空白/引号/路径分隔符），不可能注入 shell
      for (const pkg of item.installPackages) expect(pkg, pkg).toMatch(/^(?:@[^/\s"']+\/)?[^/\s"']+$/)
    }
  })
})

describe("inspect 本机", () => {
  it("installed 复用 preset 的纯文件解析，defaultCwd 是本机主目录", async () => {
    // 两种平台各放一个入口；win32 上无扩展名且无 shim 内容的 opencode 不算已装（防误判）
    const dir = binDir("local-bin", { "pi-acp.exe": "", "pi-acp": "", opencode: "not a shim\n" })
    await withEnvAsync({ PATH: dir }, async () => {
      const { environments, defaultCwd } = await createAcpEnvironments().inspect()
      expect(defaultCwd).toBe(os.homedir())
      expect(environments.map((item) => item.id)).toEqual(ALL_IDS)
      expect(environments.find((item) => item.id === "pi")).toMatchObject({ command: "pi-acp", installed: true })
      expect(environments.find((item) => item.id === "opencode")?.installed).toBe(!IS_WINDOWS)
      expect(environments.find((item) => item.id === "claude")?.installed).toBe(false)
    })
  })
})

describe("远端检测脚本与输出解析", () => {
  it("脚本是固定常量模板（登录 shell、标记对、逐命令 command -v，无调用方数据）", () => {
    const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`
    const inner = [
      `printf '%s\\n' __SMBOT_ACP_ENV__`,
      `cd "$HOME" 2>/dev/null && pwd || printf '%s\\n' HOME-UNAVAILABLE`,
      `command -v 'claude-agent-acp' >/dev/null 2>&1 && printf 'ok\\n' || printf 'missing\\n'`,
      `command -v 'codex-acp' >/dev/null 2>&1 && printf 'ok\\n' || printf 'missing\\n'`,
      `printf '%s\\n' __SMBOT_ACP_ENV__`,
    ].join("\n")
    expect(remoteInspectScript(["claude-agent-acp", "codex-acp"])).toBe(`"$SHELL" -lic ${quote(inner)}`)
  })

  it("parseRemoteInspect：标记对之间 home + ok/missing，标记外的内容忽略", () => {
    const out = ["banner", "__SMBOT_ACP_ENV__", "/home/dev", "ok", "missing", "__SMBOT_ACP_ENV__", "tail"].join("\n")
    expect(parseRemoteInspect(out, ["a", "b"])).toEqual({ home: "/home/dev", installed: [true, false] })
  })

  it("home 不合规只是不给 defaultCwd；结构不对整体失败", () => {
    expect(parseRemoteInspect(inspectOutput("HOME-UNAVAILABLE", ["ok"]), ["a"])).toEqual({ home: null, installed: [true] })
    expect(parseRemoteInspect(inspectOutput("relative/home", ["ok"]), ["a"])).toEqual({ home: null, installed: [true] })
    expect(parseRemoteInspect(inspectOutput("/home/has space", ["ok"]), ["a"])?.home).toBeNull()
    expect(parseRemoteInspect("no markers\n", ["a"])).toBeNull()
    expect(parseRemoteInspect("__SMBOT_ACP_ENV__\n/home/dev\n__SMBOT_ACP_ENV__\n", ["a"])).toBeNull()
    expect(parseRemoteInspect(inspectOutput("/home/dev", ["weird"]), ["a"])).toBeNull()
  })
})

describe("inspect 远端（假 runner）", () => {
  it("ssh：固定传输参数与白名单 env，解析 installed 与远端 home", async () => {
    const { calls, run } = fakeRunner(inspectOutput("/home/dev", ["ok", "missing", "ok", "missing"]))
    await withTransport(async (paths) => {
      const result = await createAcpEnvironments(run).inspect(SSH_HOST)
      expect(result.environments.map((item) => item.id)).toEqual(REMOTE_IDS)
      expect(result.environments.map((item) => item.installed)).toEqual([true, false, true, false])
      expect(result.defaultCwd).toBe("/home/dev")
      expect(calls.length).toBe(1)
      const script = remoteInspectScript(REMOTE_COMMANDS)
      expect(calls[0]?.command).toBe(paths.ssh)
      expect(calls[0]?.args).toEqual(sshCommandArgs("user@web.example.com", 2222, script))
      expect(calls[0]?.cwd).toBe(os.homedir())
      expect(calls[0]?.timeoutMs).toBe(ACP_ENV_INSPECT_TIMEOUT_MS)
      expect(calls[0]?.maxBytes).toBe(ACP_ENV_INSPECT_MAX_BYTES)
      expect(calls[0]?.env).toEqual(remoteTransportEnv(process.env, process.platform, false))
      expect(calls[0]?.env.SMBOT_TEST_SECRET).toBeUndefined()
    })
  })

  it.skipIf(!IS_WINDOWS)("wsl：wsl.exe、WSL_UTF8 与固定参数", async () => {
    const { calls, run } = fakeRunner(inspectOutput("/home/wsl", ["ok", "ok", "ok", "ok"]))
    await withTransport(async (paths) => {
      const result = await createAcpEnvironments(run).inspect(WSL_HOST)
      expect(calls[0]?.command).toBe(paths.wsl)
      expect(calls[0]?.args).toEqual(wslCommandArgs("Ubuntu-22.04", remoteInspectScript(REMOTE_COMMANDS)))
      expect(calls[0]?.env.WSL_UTF8).toBe("1")
      expect(result.environments.every((item) => item.installed)).toBe(true)
      expect(result.defaultCwd).toBe("/home/wsl")
    })
  })

  it("解析失败与非零退出都归为检测失败，不泄露原始输出", async () => {
    await withTransport(async () => {
      const garbage = createAcpEnvironments(fakeRunner("totally unexpected output").run)
      const error = await errorOf(garbage.inspect(SSH_HOST))
      expect(error.code).toBe(ACP_ENV_ERROR.INSPECT_FAILED)
      expect(error.message).not.toContain("unexpected")
      expect(await errorCodeOf(createAcpEnvironments(fakeRunner("", 255).run).inspect(SSH_HOST))).toBe(ACP_ENV_ERROR.INSPECT_FAILED)
      expect(await errorCodeOf(createAcpEnvironments(throwingRunner(ACP_ENV_ERROR.TIMEOUT)).inspect(SSH_HOST))).toBe(ACP_ENV_ERROR.TIMEOUT)
    })
  })

  it("不合规主机先于一切被拒绝", async () => {
    const env = createAcpEnvironments(fakeRunner("").run)
    for (const host of [
      { ...SSH_HOST, target: "-oProxyCommand=evil" },
      { ...SSH_HOST, port: 0 },
      { ...WSL_HOST, port: 22 },
      null as unknown as AcpHost,
    ]) {
      expect(await errorCodeOf(env.inspect(host)), JSON.stringify(host)).toBe(ACP_ENV_ERROR.HOST_INVALID)
    }
  })

  it("找不到传输程序按固定错误码失败", async () => {
    await withEnvAsync(IS_WINDOWS ? { SystemRoot: root, PATH: "" } : { PATH: "" }, async () => {
      expect(await errorCodeOf(createAcpEnvironments(fakeRunner("").run).inspect(SSH_HOST))).toBe(ACP_ENV_ERROR.TRANSPORT_MISSING)
    })
  })
})

describe("install（假 runner）", () => {
  it.skipIf(!IS_WINDOWS)("本机：解析 npm 的 js 入口用启动器的 node 直跑（不运行 .cmd/.bat）", async () => {
    const dir = binDir("npm-win", { "npm.cmd": CMD_SHIM("node_modules\\npm\\bin\\npm-cli.js"), "node_modules/npm/bin/npm-cli.js": "" })
    const { calls, run } = fakeRunner("")
    await withEnvAsync({ PATH: dir, ANTHROPIC_API_KEY: "k", SMBOT_TEST_SECRET: "s" }, async () => {
      await createAcpEnvironments(run).install("pi")
      expect(calls.length).toBe(1)
      expect(calls[0]?.command).toBe(process.execPath)
      expect(calls[0]?.args).toEqual([path.win32.resolve(dir, "node_modules\\npm\\bin\\npm-cli.js"), "install", "-g", "@earendil-works/pi-coding-agent", "pi-acp"])
      expect(calls[0]?.cwd).toBe(os.homedir())
      expect(calls[0]?.timeoutMs).toBe(ACP_ENV_INSTALL_TIMEOUT_MS)
      expect(calls[0]?.maxBytes).toBe(ACP_ENV_INSTALL_MAX_BYTES)
      expect(calls[0]?.env.PATH ?? calls[0]?.env.Path).toBe(dir)
      expect(calls[0]?.env.ANTHROPIC_API_KEY).toBeUndefined()
      expect(calls[0]?.env.SMBOT_TEST_SECRET).toBeUndefined()
    })
  })

  it.skipIf(IS_WINDOWS)("本机（POSIX）：PATH 上的 npm", async () => {
    const dir = binDir("npm-posix", { npm: "" })
    const { calls, run } = fakeRunner("")
    await withEnvAsync({ PATH: dir, ANTHROPIC_API_KEY: "k" }, async () => {
      await createAcpEnvironments(run).install("opencode")
      expect(calls[0]?.command).toBe(path.posix.join(dir, "npm"))
      expect(calls[0]?.args).toEqual(["install", "-g", "@opencode/cli"])
      expect(calls[0]?.env.PATH).toBe(dir)
      expect(calls[0]?.env.ANTHROPIC_API_KEY).toBeUndefined()
    })
  })

  it("远端：经同一 ssh 传输执行固定的 npm install -g 脚本", async () => {
    const { calls, run } = fakeRunner("")
    await withTransport(async (paths) => {
      await createAcpEnvironments(run).install("claude", SSH_HOST)
      expect(calls.length).toBe(1)
      expect(calls[0]?.command).toBe(paths.ssh)
      expect(calls[0]?.args).toEqual(
        sshCommandArgs("user@web.example.com", 2222, remoteExecScript("npm", ["install", "-g", "@anthropic-ai/claude-code", "@agentclientprotocol/claude-agent-acp"])),
      )
      expect(calls[0]?.env).toEqual(remoteTransportEnv(process.env, process.platform, false))
    })
  })

  it.skipIf(!IS_WINDOWS)("远端 WSL：wsl.exe 传输", async () => {
    const { calls, run } = fakeRunner("")
    await withTransport(async (paths) => {
      await createAcpEnvironments(run).install("opencode", WSL_HOST)
      expect(calls[0]?.command).toBe(paths.wsl)
      expect(calls[0]?.args).toEqual(wslCommandArgs("Ubuntu-22.04", remoteExecScript("npm", ["install", "-g", "@opencode/cli"])))
      expect(calls[0]?.env.WSL_UTF8).toBe("1")
    })
  })

  it("未知、不可安装、不支持远端与不合规主机都拒绝", async () => {
    const env = createAcpEnvironments(fakeRunner("").run)
    expect(await errorCodeOf(env.install("nope"))).toBe(ACP_ENV_ERROR.UNKNOWN)
    expect(await errorCodeOf(env.install("codeagent"))).toBe(ACP_ENV_ERROR.NOT_INSTALLABLE)
    expect(await errorCodeOf(env.install("nga"))).toBe(ACP_ENV_ERROR.NOT_INSTALLABLE)
    expect(await errorCodeOf(env.install("pi", SSH_HOST))).toBe(ACP_ENV_ERROR.NOT_REMOTE_CAPABLE)
    expect(await errorCodeOf(env.install("claude", { ...SSH_HOST, target: "-oProxyCommand=x" }))).toBe(ACP_ENV_ERROR.HOST_INVALID)
  })

  it("本机找不到 npm 按固定错误码失败", async () => {
    await withEnvAsync(IS_WINDOWS ? { SystemRoot: root, PATH: "" } : { PATH: "" }, async () => {
      expect(await errorCodeOf(createAcpEnvironments(fakeRunner("").run).install("pi"))).toBe(ACP_ENV_ERROR.NPM_MISSING)
    })
  })

  it("非零退出归为安装失败，错误消息不含子进程原始输出", async () => {
    const dir = binDir("npm-fail", IS_WINDOWS ? { "npm.cmd": CMD_SHIM("node_modules\\npm\\bin\\npm-cli.js"), "node_modules/npm/bin/npm-cli.js": "" } : { npm: "" })
    await withEnvAsync({ PATH: dir }, async () => {
      const error = await errorOf(createAcpEnvironments(fakeRunner("PRIVATE-OUTPUT-CONTENT", 1).run).install("pi"))
      expect(error.code).toBe(ACP_ENV_ERROR.INSTALL_FAILED)
      expect(error.message).not.toContain("PRIVATE-OUTPUT-CONTENT")
      expect(await errorCodeOf(createAcpEnvironments(throwingRunner(ACP_ENV_ERROR.OUTPUT_TOO_LARGE)).install("pi"))).toBe(ACP_ENV_ERROR.OUTPUT_TOO_LARGE)
    })
  })
})

describe("默认实例", () => {
  it("acpEnvironments 暴露 inspect/install（真实执行器，测试不调用）", () => {
    expect(typeof acpEnvironments.inspect).toBe("function")
    expect(typeof acpEnvironments.install).toBe("function")
  })
})
