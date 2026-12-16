/**
 * ACP 启动规划（apps/smbot/src/agent/acp/launch.ts）的纯配置验收。
 *
 * 全部使用临时目录与合成数据：不启动任何 agent/ssh/wsl 进程、不联网、不读写本机真实配置，
 * 「本机检测」经注入 PATH/SystemRoot 的临时夹具目录完成。断言依据是 launch 的约定：
 * - 十种预设的命令/参数固定（远端只有 claude/codex/opencode/codeagent），不带 --yolo 或跳过批准参数；
 * - validateTarget 只接受干净的 ssh 目标与 WSL 发行版名：拒绝选项注入与控制字符；
 * - 远端脚本是纯常量模板（不含会话路径/模型），ssh/wsl 的传输参数固定；
 * - 环境变量只按基础白名单 + 预设的精确名非凭据变量透传：ANTHROPIC_*、OPENAI_* 等 `*` 前缀
 *   一律不透传（可能带密钥），密钥走各 CLI 已登录的自身配置；
 * - Windows 的 .cmd/.ps1/npm 无扩展名 sh 包装器不直接运行：解析出包里的 js/.mjs/.cjs 入口用启动器的
 *   node 跑；PATH 只认绝对目录，本机路径要求真正的盘符绝对路径。固定 opencode 命令的包装器明确引用
 *   node_modules\@opencode\cli\bin\opencode.exe 且存在时直用该包内 exe（仅此一例，不放开其它 .exe）。
 * - 官方安装程序装的 CodeAgent 3.x / 2.x（codeagent、nga）：PATH 上的入口是安装器自带的启动脚本，同样不运行，
 *   只用它定位安装目录、直接拉起安装目录 bin 里的可执行文件，启动脚本里的环境变量照补。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  ACP_MODEL_ID,
  acpPreset,
  acpPresets,
  localAgentEnv,
  planLaunch,
  presetInstalled,
  remoteExecScript,
  remoteTransportEnv,
  resolveCommandFile,
  sshCommandArgs,
  validateTarget,
  wslCommandArgs,
  type AcpHost,
  type AcpProfile,
} from "../src/agent/acp/launch.js"

const IS_WINDOWS = process.platform === "win32"
/** worker 线程里 process.chdir 不可用（vitest 默认 forks 池可用），先探测再决定是否跑该用例。 */
const CAN_CHDIR = (() => {
  try {
    process.chdir(process.cwd())
    return true
  } catch {
    return false
  }
})()

let root = ""

beforeAll(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "acp-launch-"))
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

/** 临时替换 process.env 的这些项（undefined 表示删掉），跑完恢复原样。 */
function withEnv(values: Record<string, string | undefined>, run: () => void): void {
  const saved: Record<string, string | undefined> = {}
  for (const key of Object.keys(values)) saved[key] = process.env[key]
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    run()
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

/** npm 风格的 .ps1 包装器。 */
const PS1_SHIM = (relative: string) =>
  `#!/usr/bin/env pwsh\r\n$basedir=Split-Path $MyInvocation.MyCommand.Path -Parent\r\n& "$basedir/${relative}" $args\r\n`

/** npm 风格的无扩展名 sh shim（给 bash/MSYS 用，Windows 上不能直接运行）。 */
const SH_SHIM = (relative: string) =>
  [
    "#!/bin/sh",
    `basedir=$(dirname "$(echo "$0" | sed -e 's,\\\\,/,g')")`,
    "",
    "case `uname` in",
    '    *CYGWIN*|*MINGW*|*MSYS*) basedir=`cygpath -w "$basedir"`;;',
    "esac",
    "",
    'if [ -x "$basedir/node.exe" ]; then',
    `  exec "$basedir/node.exe"  "$basedir/${relative}" "$@"`,
    "else",
    `  exec node  "$basedir/${relative}" "$@"`,
    "fi",
  ].join("\n")

/** @opencode/cli 的 npm .cmd 包装器（公开 bin opencode -> bin/opencode.exe 是非脚本的 exe：无 node 探测，直接调用包内 exe）。 */
const OC_CMD_SHIM_EXE = (relative: string) =>
  [
    "@ECHO off",
    "GOTO start",
    ":find_dp0",
    "SET dp0=%~dp0",
    "EXIT /b",
    ":start",
    "SETLOCAL",
    "CALL :find_dp0",
    `"%dp0%\\${relative}"  %*`,
  ].join("\r\n")

/** 手写 %~dp0 直引形式的 .cmd 包装器（同样要认）。 */
const OC_CMD_SHIM_EXE_TILDE = (relative: string) => `@echo off\r\n"%~dp0\\${relative}" %*\r\n`

/** @opencode/cli 的 npm .ps1 包装器（bin 是包内原生 exe）。 */
const OC_PS1_SHIM_EXE = (relative: string) =>
  [
    "#!/usr/bin/env pwsh",
    "$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent",
    "",
    '$exe=""',
    'if ($PSVersionTable.PSVersion -lt "6.0" -or $IsWindows) {',
    '  $exe=".exe"',
    "}",
    "# Support pipeline input",
    "if ($MyInvocation.ExpectingInput) {",
    `  $input | & "$basedir/${relative}" $args`,
    "} else {",
    `  & "$basedir/${relative}" $args`,
    "}",
    "exit $LASTEXITCODE",
  ].join("\r\n")

/** @opencode/cli 的 npm 无扩展名 sh shim（bin 是包内原生 exe）。 */
const OC_SH_SHIM_EXE = (relative: string) =>
  [
    "#!/bin/sh",
    `basedir=$(dirname "$(echo "$0" | sed -e 's,\\\\,/,g')")`,
    "",
    "case `uname` in",
    "    *CYGWIN*|*MINGW*|*MSYS*)",
    "        if command -v cygpath > /dev/null 2>&1; then",
    '            basedir=`cygpath -w "$basedir"`',
    "        fi",
    "    ;;",
    "esac",
    "",
    `exec "$basedir/${relative}" "$@"`,
  ].join("\n")

const SSH_HOST: AcpHost = { id: "h1", name: "web", kind: "ssh", target: "user@web.example.com", port: 2222 }
const WSL_HOST: AcpHost = { id: "w1", name: "distro", kind: "wsl", target: "Ubuntu-22.04" }

function sshHost(overrides: Partial<AcpHost> = {}): AcpHost {
  return { id: "h1", name: "web", kind: "ssh", target: "web", ...overrides }
}

function wslHost(overrides: Partial<AcpHost> = {}): AcpHost {
  return { id: "w1", name: "distro", kind: "wsl", target: "Ubuntu-22.04", ...overrides }
}

function profile(overrides: Partial<AcpProfile> = {}): AcpProfile {
  return { id: "pf1", name: "plan", preset: "claude", cwd: IS_WINDOWS ? "D:\\work" : "/srv/work", ...overrides }
}

const ORDER = ["claude", "codex", "opencode", "zcode", "deepseek", "codeagent", "nga", "pi", "omp", "hermes"]

describe("预设表", () => {
  it("十种预设：顺序、命令与参数固定", () => {
    expect(acpPreset("claude")).toMatchObject({ command: "claude-agent-acp", args: [], remote: true, envWhitelist: ["MAX_THINKING_TOKENS"] })
    expect(acpPreset("codex")).toMatchObject({ command: "codex-acp", args: [], remote: true, envWhitelist: [] })
    expect(acpPreset("opencode")).toMatchObject({ command: "opencode", args: ["acp"], remote: true, envWhitelist: [] })
    expect(acpPreset("zcode")).toMatchObject({ command: "zcode-acp", args: [], remote: false, envWhitelist: ["NODE_EXTRA_CA_CERTS"] })
    expect(acpPreset("deepseek")).toMatchObject({ command: "dsh-acp", args: [], remote: false, envWhitelist: [] })
    expect(acpPreset("codeagent")).toMatchObject({ name: "CodeAgent 3.x", command: "codeagent", args: ["--acp"], remote: true, envWhitelist: ["CLI_INSTALL_DIR"] })
    // 2.x 要用的几个精确名变量（安装器设的 CODEAGENT_CONFIG_DIR / CODEAGENT_CONFIG、数据目录）；刻意不含 CODEAGENT_* 前缀
    expect(acpPreset("nga")).toMatchObject({ name: "CodeAgent 2.x", command: "nga", args: ["acp"], remote: false, envWhitelist: ["CODEAGENT_CONFIG_DIR", "CODEAGENT_CONFIG", "NGA_DATA_HOME", "XDG_DATA_HOME", "NODE_EXTRA_CA_CERTS", "OMO_SEND_ANONYMOUS_TELEMETRY"] })
    expect(acpPreset("pi")).toMatchObject({ command: "pi-acp", args: [], remote: false, envWhitelist: [] })
    expect(acpPreset("omp")).toMatchObject({ command: "omp", args: ["acp"], remote: false, envWhitelist: [] })
    expect(acpPreset("hermes")).toMatchObject({ command: "hermes", args: ["acp"], remote: false, envWhitelist: [] })
    // 预设只透传精确名变量（不带 `*` 前缀），参数里没有 --yolo 等跳过批准的
    for (const id of ORDER) {
      expect(acpPreset(id)?.envWhitelist.every((name) => !name.includes("*"))).toBe(true)
      expect(acpPreset(id)?.args.join(" ")).not.toMatch(/yolo|dangerously|skip-permission/i)
    }
    expect(acpPreset("nope")).toBeNull()
  })

  it("acpPresets：清单、远端标记与布尔 installed", () => {
    const list = acpPresets()
    expect(list.map((p) => p.id)).toEqual(ORDER)
    expect(list.map((p) => p.remote)).toEqual([true, true, true, false, false, true, false, false, false, false])
    for (const item of list) {
      expect(typeof item.installed).toBe("boolean")
      expect(item.name.length).toBeGreaterThan(0)
    }
    expect(new Set(list.map((p) => p.name)).size).toBe(list.length)
  })

  it("presetInstalled：注入 PATH 的纯文件检测", () => {
    // 两种平台各放一个入口，检测在哪个平台跑都能命中
    const dir = binDir("installed-bin", { "claude-agent-acp.exe": "", "claude-agent-acp": "" })
    expect(presetInstalled("claude", { PATH: dir })).toBe(true)
    expect(presetInstalled("claude", { PATH: "" })).toBe(false)
    expect(presetInstalled("nope", {})).toBe(false)
  })

  it("ACP_MODEL_ID：允许常见模型名里的冒号、斜杠与 CodeAgent 3.x 模型名里的括号", () => {
    for (const model of ["gpt-5", "claude-sonnet-4", "provider/model", "llama3:8b", "deepseek-chat/1.0", "Qwen3-Coder-4.5B", "o3+mini", "w3/GLM-5.3-Auto(Volcano-MaaS)"]) {
      expect(ACP_MODEL_ID.test(model), model).toBe(true)
    }
    for (const model of ["", "bad model!", "a b", "a\nb", "a\tb", " x", "-x", "a".repeat(200) + "b"]) {
      expect(ACP_MODEL_ID.test(model), JSON.stringify(model)).toBe(false)
    }
  })
})

describe("validateTarget 主机目标校验", () => {
  it("接受别名、主机名、常规 IPv4 与 user@host，端口 1-65535", () => {
    for (const target of ["web", "web.example.com", "10.1.2.3", "user@web", "ci@github.com", "dev_1@10.0.0.8"]) {
      expect(validateTarget(sshHost({ target })), target).toBe(true)
    }
    expect(validateTarget(sshHost())).toBe(true)
    expect(validateTarget(sshHost({ port: 1 }))).toBe(true)
    expect(validateTarget(sshHost({ port: 22 }))).toBe(true)
    expect(validateTarget(sshHost({ port: 65535 }))).toBe(true)
    expect(validateTarget(sshHost({ port: undefined }))).toBe(true)
  })

  it("拒绝选项注入、控制字符与不合规的 ssh 目标", () => {
    for (const target of [
      "-oProxyCommand=evil", "--", "web;rm -rf /", "web|x", "web #", "web\\", "a=b", "'web'", '"web"',
      "web\r", "web\n", "web\t", "web\u0000", "web ", "999.1.2.3", "user@@host", "@host", "user@",
      "user@host extra", "", "a.b.c.d.e.",
    ]) {
      expect(validateTarget(sshHost({ target })), JSON.stringify(target)).toBe(false)
    }
  })

  it("端口只收整数", () => {
    expect(validateTarget(sshHost({ port: 0 }))).toBe(false)
    expect(validateTarget(sshHost({ port: 65536 }))).toBe(false)
    expect(validateTarget(sshHost({ port: 22.5 }))).toBe(false)
    expect(validateTarget(sshHost({ port: Number.NaN }))).toBe(false)
    expect(validateTarget(sshHost({ port: "22" as unknown as number }))).toBe(false)
  })

  it("WSL 发行版名：字符集受限、不带端口", () => {
    expect(validateTarget(wslHost())).toBe(true)
    expect(validateTarget(wslHost({ target: "ubuntu" }))).toBe(true)
    expect(validateTarget(wslHost({ port: 22 }))).toBe(false)
    for (const target of ["", "-evil", "Ubuntu 22.04", "Ubuntu;rm", "Ubuntu\n2", "..", ".", "a\\b", "--cd"]) {
      expect(validateTarget(wslHost({ target })), JSON.stringify(target)).toBe(false)
    }
  })

  it("kind 只认 ssh/wsl；id/name 不带控制字符", () => {
    expect(validateTarget({ ...sshHost(), kind: "docker" as unknown as AcpHost["kind"] })).toBe(false)
    expect(validateTarget({ ...sshHost(), id: "" })).toBe(false)
    expect(validateTarget({ ...sshHost(), id: "a\nb" })).toBe(false)
    expect(validateTarget({ ...sshHost(), name: "x\u0007y" })).toBe(false)
    expect(validateTarget(null as unknown as AcpHost)).toBe(false)
    expect(validateTarget(5 as unknown as AcpHost)).toBe(false)
  })
})

describe("远端脚本与传输参数（纯函数）", () => {
  it("远端脚本是固定常量模板（不含调用方数据）", () => {
    expect(remoteExecScript("claude-agent-acp", [])).toBe(String.raw`exec "$SHELL" -lic 'exec '\''claude-agent-acp'\'''`)
    expect(remoteExecScript("opencode", ["acp"])).toBe(String.raw`exec "$SHELL" -lic 'exec '\''opencode'\'' '\''acp'\'''`)
    expect(remoteExecScript("codeagent", ["--acp"])).toBe(String.raw`exec "$SHELL" -lic 'exec '\''codeagent'\'' '\''--acp'\'''`)
  })

  it("ssh 参数固定：无提示登录、严格已知主机、目标在 -- 之后", () => {
    expect(sshCommandArgs("user@web", 2222, "SCRIPT")).toEqual([
      "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=15",
      "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", "-p", "2222", "--", "user@web", "SCRIPT",
    ])
    expect(sshCommandArgs("web", undefined, "S")).toEqual([
      "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=15",
      "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", "--", "web", "S",
    ])
  })

  it("wsl 参数固定：发行版、主目录、sh 执行同一脚本", () => {
    expect(wslCommandArgs("Ubuntu-22.04", "S")).toEqual(["-d", "Ubuntu-22.04", "--cd", "~", "-e", "sh", "-c", "S"])
  })
})

describe("环境变量白名单（纯函数）", () => {
  it("本机 env：基础白名单 + 预设的精确名变量，`*` 前缀与密钥一律不透传", () => {
    const env = { PATH: "/p", HOME: "/h", MAX_THINKING_TOKENS: "4096", ANTHROPIC_API_KEY: "k", OPENAI_API_KEY: "o", CLAUDE_CODE_THINKING: "1" }
    expect(localAgentEnv("claude", env, "linux")).toEqual({ PATH: "/p", HOME: "/h", MAX_THINKING_TOKENS: "4096" })
    expect(localAgentEnv("codex", env, "linux")).toEqual({ PATH: "/p", HOME: "/h" })
    expect(localAgentEnv("zcode", { PATH: "/p", NODE_EXTRA_CA_CERTS: "cert.pem", ZCODE_API_KEY: "k" }, "linux"))
      .toEqual({ PATH: "/p", NODE_EXTRA_CA_CERTS: "cert.pem" })
    expect(localAgentEnv("nga", { PATH: "/p", CODEAGENT_CONFIG_DIR: "/c", NODE_EXTRA_CA_CERTS: "cert.pem", NGA_DATA_HOME: "/d", CODEAGENT_API_KEY: "k", OPENAI_API_KEY: "o" }, "linux"))
      .toEqual({ PATH: "/p", CODEAGENT_CONFIG_DIR: "/c", NODE_EXTRA_CA_CERTS: "cert.pem", NGA_DATA_HOME: "/d" })
    expect(localAgentEnv("codeagent", { path: "p", cli_install_dir: "D:\\cg" }, "win32")).toEqual({ path: "p", cli_install_dir: "D:\\cg" })
    expect(localAgentEnv("nope", { ANYTHING: "x" }, "linux")).toEqual({})
  })

  it("远端传输只带基础白名单；WSL 另加 WSL_UTF8=1", () => {
    expect(remoteTransportEnv({ PATH: "p", ANTHROPIC_API_KEY: "k", SMBOT_TEST_SECRET: "s" }, "win32", false)).toEqual({ PATH: "p" })
    expect(remoteTransportEnv({ PATH: "p", ANTHROPIC_API_KEY: "k" }, "linux", true)).toEqual({ PATH: "p", WSL_UTF8: "1" })
  })
})

describe("启动入口解析（只查文件，不执行）", () => {
  const NAME = "zcode-acp"

  it("win32：.exe 优先于包装器", () => {
    const exeDir = binDir("exe-bin", { [`${NAME}.exe`]: "" })
    expect(resolveCommandFile(NAME, { PATH: exeDir }, "win32")).toEqual({ kind: "direct", file: path.win32.join(exeDir, `${NAME}.exe`) })

    const both = binDir("both-bin", { [`${NAME}.exe`]: "", [`${NAME}.cmd`]: CMD_SHIM("node_modules/x/a.js") })
    expect(resolveCommandFile(NAME, { PATH: both }, "win32")).toEqual({ kind: "direct", file: path.win32.join(both, `${NAME}.exe`) })
  })

  it("win32：.cmd/.ps1 包装器解析出 js 入口（存在才算，可含 .. 段）", () => {
    const cmdDir = binDir("cmd-bin", {
      [`${NAME}.cmd`]: CMD_SHIM("node_modules\\@p\\cli.js"),
      "node_modules/@p/cli.js": "",
    })
    expect(resolveCommandFile(NAME, { PATH: cmdDir }, "win32")).toEqual({ kind: "node", js: path.win32.resolve(cmdDir, "node_modules\\@p\\cli.js") })

    const climb = binDir("climb-root", { [`bin/${NAME}.cmd`]: CMD_SHIM("..\\pkg\\bin.js"), "pkg/bin.js": "" })
    expect(resolveCommandFile(NAME, { PATH: path.join(climb, "bin") }, "win32"))
      .toEqual({ kind: "node", js: path.win32.resolve(path.join(climb, "bin"), "..\\pkg\\bin.js") })

    const ps1Dir = binDir("ps1-bin", {
      [`${NAME}.ps1`]: PS1_SHIM("pkg/bin.js"),
      "pkg/bin.js": "",
    })
    expect(resolveCommandFile(NAME, { PATH: ps1Dir }, "win32")).toEqual({ kind: "node", js: path.win32.resolve(ps1Dir, "pkg/bin.js") })

    // 解析不出 js 入口的包装器当没有：继续找后面的目录，全都没有就是 null
    const brokenDir = binDir("broken-bin", { [`${NAME}.cmd`]: "@echo off\r\necho hi\r\n" })
    expect(resolveCommandFile(NAME, { PATH: brokenDir }, "win32")).toBeNull()
    expect(resolveCommandFile(NAME, { PATH: "" }, "win32")).toBeNull()
  })

  it("win32：包的 bin 是 .mjs/.cjs 时包装器同样解析出入口", () => {
    const mjsDir = binDir("mjs-bin", {
      [`${NAME}.cmd`]: CMD_SHIM("node_modules\\x\\cli.mjs"),
      "node_modules/x/cli.mjs": "",
    })
    expect(resolveCommandFile(NAME, { PATH: mjsDir }, "win32")).toEqual({ kind: "node", js: path.win32.resolve(mjsDir, "node_modules\\x\\cli.mjs") })

    const cjsDir = binDir("cjs-bin", {
      [`${NAME}.ps1`]: PS1_SHIM("pkg/bin.cjs"),
      "pkg/bin.cjs": "",
    })
    expect(resolveCommandFile(NAME, { PATH: cjsDir }, "win32")).toEqual({ kind: "node", js: path.win32.resolve(cjsDir, "pkg/bin.cjs") })
  })

  it("win32：npm 的无扩展名 sh shim 解析出 js 入口；普通文件与 .bat 不算已装", () => {
    const shDir = binDir("sh-bin", {
      [NAME]: SH_SHIM("node_modules/@p/bin/cli.mjs"),
      "node_modules/@p/bin/cli.mjs": "",
    })
    expect(resolveCommandFile(NAME, { PATH: shDir }, "win32")).toEqual({ kind: "node", js: path.win32.resolve(shDir, "node_modules/@p/bin/cli.mjs") })

    // 无扩展名的普通文件（不是 shim）、.bat 包装器都不据此判定已装，也不直接运行
    expect(resolveCommandFile(NAME, { PATH: binDir("plain-bin", { [NAME]: "just some data\n" }) }, "win32")).toBeNull()
    expect(resolveCommandFile(NAME, { PATH: binDir("bat-bin", { [`${NAME}.bat`]: "@echo off\r\n" }) }, "win32")).toBeNull()
  })

  it("executableOnly 时只要可执行文件（cmd 包装器不算）", () => {
    const cmdDir = binDir("exe-only-bin", {
      [`${NAME}.cmd`]: CMD_SHIM("node_modules/@p/cli.js"),
      "node_modules/@p/cli.js": "",
    })
    expect(resolveCommandFile(NAME, { PATH: cmdDir }, "win32", { executableOnly: true })).toBeNull()
  })

  it.skipIf(IS_WINDOWS)("linux：直接用 PATH 上的入口文件", () => {
    const dir = binDir("posix-bin", { [NAME]: "" })
    expect(resolveCommandFile(NAME, { PATH: dir }, "linux")).toEqual({ kind: "direct", file: path.posix.join(dir, NAME) })
  })

  it.skipIf(!IS_WINDOWS)("linux 平台不认 Windows 盘符路径的 PATH 目录", () => {
    // 临时目录是盘符路径，对 linux 平台不是绝对路径：按约定跳过，不据此判定已安装
    const dir = binDir("posix-ignore-bin", { [`${NAME}.exe`]: "" })
    expect(resolveCommandFile(NAME, { PATH: dir }, "linux")).toBeNull()
  })

  it("名字只收不带分隔符的裸名", () => {
    for (const name of ["../evil", "a/b", "a\\b", "C:\\x", "", "-x", ".x"]) {
      expect(resolveCommandFile(name, { PATH: "" }, "win32"), JSON.stringify(name)).toBeNull()
    }
  })

  it.skipIf(!CAN_CHDIR)("不从 cwd/相对 PATH 目录查找", () => {
    // 命令文件就在当前目录、PATH 里只有 "."：相对目录一律跳过，不据此判定已安装
    const dir = binDir("cwd-bin", { [`${NAME}.exe`]: "" })
    const previous = process.cwd()
    process.chdir(dir)
    try {
      expect(resolveCommandFile(NAME, { PATH: `.${path.sep}` }, process.platform)).toBeNull()
      expect(resolveCommandFile(NAME, { PATH: path.join("..", path.basename(dir)) }, process.platform)).toBeNull()
    } finally {
      process.chdir(previous)
    }
  })
})

describe("win32：@opencode/cli 的 npm 包装器指向包内 bin/opencode.exe", () => {
  const OC_CMD_REL = "node_modules\\@opencode\\cli\\bin\\opencode.exe"
  const OC_BASE_REL = "node_modules/@opencode/cli/bin/opencode.exe"
  const pkgExe = (dir: string) => path.win32.resolve(dir, OC_CMD_REL)

  it("正向：.cmd（%dp0% 与 %~dp0）、.ps1、无扩展名 sh shim 都解析为包内 exe 的 direct", () => {
    const cmdDir = binDir("oc-cmd-bin", { "opencode.cmd": OC_CMD_SHIM_EXE(OC_CMD_REL), "node_modules/@opencode/cli/bin/opencode.exe": "" })
    expect(resolveCommandFile("opencode", { PATH: cmdDir }, "win32")).toEqual({ kind: "direct", file: pkgExe(cmdDir) })

    const tildeDir = binDir("oc-tilde-bin", { "opencode.cmd": OC_CMD_SHIM_EXE_TILDE(OC_CMD_REL), "node_modules/@opencode/cli/bin/opencode.exe": "" })
    expect(resolveCommandFile("opencode", { PATH: tildeDir }, "win32")).toEqual({ kind: "direct", file: pkgExe(tildeDir) })

    const ps1Dir = binDir("oc-ps1-bin", { "opencode.ps1": OC_PS1_SHIM_EXE(OC_BASE_REL), "node_modules/@opencode/cli/bin/opencode.exe": "" })
    expect(resolveCommandFile("opencode", { PATH: ps1Dir }, "win32")).toEqual({ kind: "direct", file: pkgExe(ps1Dir) })

    const shDir = binDir("oc-sh-bin", { opencode: OC_SH_SHIM_EXE(OC_BASE_REL), "node_modules/@opencode/cli/bin/opencode.exe": "" })
    expect(resolveCommandFile("opencode", { PATH: shDir }, "win32")).toEqual({ kind: "direct", file: pkgExe(shDir) })
  })

  it("负向：包内 exe 不存在、路径不是固定的 @opencode/cli/bin/opencode.exe、缺基目录标记都不认", () => {
    // 引用了固定路径但包内 exe 实际不存在
    const missingDir = binDir("oc-missing-bin", { "opencode.cmd": OC_CMD_SHIM_EXE(OC_CMD_REL) })
    expect(resolveCommandFile("opencode", { PATH: missingDir }, "win32")).toBeNull()
    // 指向别的 .exe：不放开任意路径
    const evilDir = binDir("oc-evil-bin", { "opencode.cmd": OC_CMD_SHIM_EXE("node_modules\\evil\\bin\\opencode.exe"), "node_modules/evil/bin/opencode.exe": "" })
    expect(resolveCommandFile("opencode", { PATH: evilDir }, "win32")).toBeNull()
    // ../ 上跳到包装器目录之外的 exe 也不认
    const upRoot = binDir("oc-up-root", { "bin/opencode.cmd": OC_CMD_SHIM_EXE("..\\..\\opencode.exe"), "opencode.exe": "" })
    expect(resolveCommandFile("opencode", { PATH: path.join(upRoot, "bin") }, "win32")).toBeNull()
    // 没有基目录标记的裸引用无从定位，不认
    const bareDir = binDir("oc-bare-bin", { "opencode.ps1": `& "${OC_BASE_REL}" $args\r\n`, "node_modules/@opencode/cli/bin/opencode.exe": "" })
    expect(resolveCommandFile("opencode", { PATH: bareDir }, "win32")).toBeNull()
  })

  it("负向：例外只给固定 opencode 命令，其它命令同样的包装器不认", () => {
    const dir = binDir("oc-other-bin", { "zcode-acp.cmd": OC_CMD_SHIM_EXE(OC_CMD_REL), "node_modules/@opencode/cli/bin/opencode.exe": "" })
    expect(resolveCommandFile("zcode-acp", { PATH: dir }, "win32")).toBeNull()
  })

  it("原有 js 分支保留：包装器指向 js 入口（@opencode/cli 旧版）仍用启动器的 node 跑", () => {
    const dir = binDir("oc-js-bin", {
      "opencode.cmd": CMD_SHIM("node_modules\\@opencode\\cli\\bin\\opencode.js"),
      "node_modules/@opencode/cli/bin/opencode.js": "",
    })
    expect(resolveCommandFile("opencode", { PATH: dir }, "win32"))
      .toEqual({ kind: "node", js: path.win32.resolve(dir, "node_modules\\@opencode\\cli\\bin\\opencode.js") })
  })

  it("executableOnly（ssh/wsl 传输检测）时 npm 包装器仍不算可执行", () => {
    const dir = binDir("oc-exeonly-bin", { "opencode.cmd": OC_CMD_SHIM_EXE(OC_CMD_REL), "node_modules/@opencode/cli/bin/opencode.exe": "" })
    expect(resolveCommandFile("opencode", { PATH: dir }, "win32", { executableOnly: true })).toBeNull()
  })

  it.skipIf(!IS_WINDOWS)("planLaunch：opencode 经 npm 包装器直用包内 exe，参数固定 acp", () => {
    const dir = binDir("oc-plan-bin", { "opencode.cmd": OC_CMD_SHIM_EXE(OC_CMD_REL), "node_modules/@opencode/cli/bin/opencode.exe": "" })
    withEnv({ PATH: dir }, () => {
      expect(presetInstalled("opencode", { PATH: dir })).toBe(true)
      const plan = planLaunch(profile({ preset: "opencode" }))
      expect(plan?.command).toBe(pkgExe(dir))
      expect(plan?.args).toEqual(["acp"])
      expect(plan?.cwd).toBe("D:\\work")
      expect(plan?.sessionCwd).toBe("D:\\work")
    })
  })
})

/** CodeAgent 3.x 官方安装器放在安装目录的启动脚本（照本机 1.2615 的实物精简）。 */
const CODEAGENT_BAT = (exe: string) => [
  "@ECHO off",
  'SET "NODE_EXTRA_CA_CERTS=%~dp0custom\\cert.pem"',
  'SET "SSL_CERT_FILE=%~dp0custom\\cert.pem"',
  `"%~dp0bin\\${exe}" %*`,
].join("\r\n")

describe("win32：官方安装程序装的 CodeAgent 3.x / 2.x", () => {
  let seq = 0
  /** 3.x 安装目录：启动脚本 + bin 里的可执行文件 + 自带证书；sh 是给 bash 用的那个启动脚本（负向用例传一份不含引用的）。 */
  function codeagentDir(exe: string, bat = CODEAGENT_BAT(exe), sh = `#!/bin/bash\ndp0=$(cd "$(dirname "$0")"; pwd)\n"$dp0/bin/${exe}" "$@"\n`) {
    return binDir(`ca3-${++seq}`, {
      "codeagent.bat": bat,
      "codeagent": sh,
      [`bin/${exe}`]: "",
      "custom/cert.pem": "cert",
    })
  }
  /** 2.x 安装目录：nga.cmd 只是转调 ngagent.cmd；本机不经它，直接用 bin\\codeagent.exe。 */
  function ngaDir() {
    return binDir("ca2-dir", { "nga.cmd": '@ECHO off\r\ncall "%~dp0ngagent.cmd" %*\r\n', "nga": "#!/bin/bash\n", "bin/codeagent.exe": "", "cert.pem": "cert" })
  }
  type Plan = ReturnType<typeof planLaunch>
  const planOf = (dir: string, preset: string, env: Record<string, string | undefined> = {}): Plan => {
    let plan: Plan = null
    withEnv({ PATH: dir, ...env }, () => { plan = planLaunch(profile({ preset })) })
    return plan
  }

  it.skipIf(!IS_WINDOWS)("3.x（1.2615 布局）：不经 codeagent.bat，直接拉起 bin\\codeagentcli.exe --acp，证书变量与 CLI_INSTALL_DIR 照补", () => {
    const dir = codeagentDir("codeagentcli.exe")
    // 通用规则认不出安装器的启动脚本（.bat 不算、sh 脚本里没有 js 入口），靠安装目录规则检测
    expect(resolveCommandFile("codeagent", { PATH: dir }, "win32")).toBeNull()
    expect(presetInstalled("codeagent", { PATH: dir })).toBe(true)
    const plan = planOf(dir, "codeagent", { CLI_INSTALL_DIR: undefined, NODE_EXTRA_CA_CERTS: "C:\\other.pem", CODEAGENT_CONFIG_DIR: "C:\\2x", HTTP_PROXY: "http://proxy:8080" })
    expect(plan?.command).toBe(path.win32.join(dir, "bin", "codeagentcli.exe"))
    expect(plan?.args).toEqual(["--acp"])
    expect(plan?.env.CLI_INSTALL_DIR).toBe(dir)
    const cert = path.win32.join(dir, "custom", "cert.pem")
    expect(plan?.env.NODE_EXTRA_CA_CERTS).toBe(cert)
    expect(plan?.env.SSL_CERT_FILE).toBe(cert)
    // 2.x 安装器设的用户级变量不带进 3.x；代理照官方脚本清空（不在白名单里）
    expect(plan?.env.CODEAGENT_CONFIG_DIR).toBeUndefined()
    expect(plan?.env.HTTP_PROXY).toBeUndefined()
    // 机主自己设过 CLI_INSTALL_DIR 的优先
    expect(planOf(dir, "codeagent", { CLI_INSTALL_DIR: "D:\\Custom" })?.env.CLI_INSTALL_DIR).toBe("D:\\Custom")
    // 安装目录里没有证书文件就不设置这两个变量
    const noCert = binDir("ca3-nocert", { "codeagent.bat": CODEAGENT_BAT("codeagentcli.exe"), "bin/codeagentcli.exe": "" })
    expect(planOf(noCert, "codeagent", { CLI_INSTALL_DIR: undefined })?.env.NODE_EXTRA_CA_CERTS).toBeUndefined()
  })

  it.skipIf(!IS_WINDOWS)("3.x：可执行文件名随版本变化，取启动脚本明确引用的那一个（.bat、.cmd、只有 sh 脚本都认）", () => {
    // 1.2616 起是 codeagent-launcher.exe
    const launcherDir = codeagentDir("codeagent-launcher.exe")
    expect(planOf(launcherDir, "codeagent", { CLI_INSTALL_DIR: undefined })?.command).toBe(path.win32.join(launcherDir, "bin", "codeagent-launcher.exe"))
    // 只有 .cmd（%dp0% 写法）
    const cmdDir = binDir("ca3-cmd", { "codeagent.cmd": `@ECHO off\r\n"%dp0%\\bin\\codeagent-launcher.exe" %*\r\n`, "bin/codeagent-launcher.exe": "" })
    expect(presetInstalled("codeagent", { PATH: cmdDir })).toBe(true)
    expect(planOf(cmdDir, "codeagent", { CLI_INSTALL_DIR: undefined })).toMatchObject({ command: path.win32.join(cmdDir, "bin", "codeagent-launcher.exe"), env: { CLI_INSTALL_DIR: cmdDir } })
    // 安装目录里只有给 bash 用的 sh 脚本
    const shDir = binDir("ca3-sh", { "codeagent": `#!/bin/bash\ndp0=$(cd "$(dirname "$0")"; pwd)\n"$dp0/bin/codeagentcli.exe" "$@"\n`, "bin/codeagentcli.exe": "" })
    expect(presetInstalled("codeagent", { PATH: shDir })).toBe(true)
    expect(planOf(shDir, "codeagent", { CLI_INSTALL_DIR: undefined })?.command).toBe(path.win32.join(shDir, "bin", "codeagentcli.exe"))
  })

  it.skipIf(!IS_WINDOWS)("3.x 负向：只认安装目录 bin 下的裸文件名，引用别处或文件不存在就是没装", () => {
    const plain = "#!/bin/bash\n"
    // 上跳到安装目录之外
    expect(presetInstalled("codeagent", { PATH: codeagentDir("codeagentcli.exe", '@ECHO off\r\n"%~dp0..\\evil.exe" %*\r\n', plain) })).toBe(false)
    expect(presetInstalled("codeagent", { PATH: codeagentDir("codeagentcli.exe", '@ECHO off\r\n"%~dp0bin\\..\\evil.exe" %*\r\n', plain) })).toBe(false)
    // 绝对路径指向别处
    expect(presetInstalled("codeagent", { PATH: codeagentDir("codeagentcli.exe", '@ECHO off\r\n"C:\\Windows\\System32\\cmd.exe" %*\r\n', plain) })).toBe(false)
    // 引用的 exe 不存在
    expect(presetInstalled("codeagent", { PATH: codeagentDir("codeagentcli.exe", CODEAGENT_BAT("missing.exe"), plain) })).toBe(false)
    // sh 脚本里同样不认上跳
    expect(presetInstalled("codeagent", { PATH: codeagentDir("codeagentcli.exe", '@ECHO off\r\n', '#!/bin/bash\n"$dp0/../evil.exe" "$@"\n') })).toBe(false)
    // 只有启动脚本、没有可执行文件
    expect(presetInstalled("codeagent", { PATH: binDir("ca3-empty", { "codeagent.bat": CODEAGENT_BAT("codeagentcli.exe") }) })).toBe(false)
    // 没有基目录标记的裸引用无从定位
    expect(presetInstalled("codeagent", { PATH: codeagentDir("codeagentcli.exe", '@ECHO off\r\n"bin\\codeagentcli.exe" %*\r\n', plain) })).toBe(false)
  })

  it.skipIf(!IS_WINDOWS)("3.x：.bat 认不出时退回同一目录的 sh 启动脚本", () => {
    const dir = codeagentDir("codeagentcli.exe", "@ECHO off\r\n")
    expect(presetInstalled("codeagent", { PATH: dir })).toBe(true)
    expect(planOf(dir, "codeagent", { CLI_INSTALL_DIR: undefined })?.command).toBe(path.win32.join(dir, "bin", "codeagentcli.exe"))
  })

  it.skipIf(!IS_WINDOWS)("3.x：PATH 上是能解析出 js 入口的 npm 包装器时仍走通用规则，不补安装目录的变量", () => {
    const dir = binDir("ca3-npm", { "codeagent.cmd": CMD_SHIM("node_modules\\x\\cli.js"), "node_modules/x/cli.js": "", "custom/cert.pem": "cert" })
    const plan = planOf(dir, "codeagent", { CLI_INSTALL_DIR: undefined })
    expect(plan?.command).toBe(process.execPath)
    expect(plan?.args).toEqual([path.win32.resolve(dir, "node_modules\\x\\cli.js"), "--acp"])
    expect(plan?.env.NODE_EXTRA_CA_CERTS).toBeUndefined()
  })

  it.skipIf(!IS_WINDOWS)("2.x：不经每次弹 UAC 的 nga.cmd，直接拉起 bin\\codeagent.exe acp，环境变量照 ngagent.cmd 补", () => {
    const dir = ngaDir()
    expect(resolveCommandFile("nga", { PATH: dir }, "win32")).toBeNull()
    expect(presetInstalled("nga", { PATH: dir })).toBe(true)
    const plan = planOf(dir, "nga", { NGA_DATA_HOME: undefined, XDG_DATA_HOME: undefined, USERPROFILE: "C:\\Users\\u", NODE_EXTRA_CA_CERTS: "C:\\other.pem", OC_INSTALL_DIR: "D:\\elsewhere" })
    expect(plan?.command).toBe(path.win32.join(dir, "bin", "codeagent.exe"))
    expect(plan?.args).toEqual(["acp"])
    expect(plan?.env).toMatchObject({
      package_tag: "undefined",
      CODEAGENT_USE_MESSAGE_FEEDBACK: "false",
      CODEAGENT_AI_BLAME_ENABLED: "true",
      OMO_SEND_ANONYMOUS_TELEMETRY: "0",
      NODE_EXTRA_CA_CERTS: path.win32.join(dir, "cert.pem"),
      XDG_DATA_HOME: path.win32.join("C:\\Users\\u", ".local", "share"),
    })
    // OC_INSTALL_DIR 不在白名单，代理照官方脚本清空
    expect(plan?.env.OC_INSTALL_DIR).toBeUndefined()
    expect(plan?.env.HTTPS_PROXY).toBeUndefined()
    // 数据目录：NGA_DATA_HOME 优先，其次已有的 XDG_DATA_HOME
    expect(planOf(dir, "nga", { NGA_DATA_HOME: "D:\\nga-data", XDG_DATA_HOME: "D:\\xdg", USERPROFILE: "C:\\Users\\u" })?.env.XDG_DATA_HOME).toBe("D:\\nga-data")
    expect(planOf(dir, "nga", { NGA_DATA_HOME: undefined, XDG_DATA_HOME: "D:\\xdg", USERPROFILE: "C:\\Users\\u" })?.env.XDG_DATA_HOME).toBe("D:\\xdg")
    // Windows 变量名不分大小写（白名单复制时保留原始拼写）
    expect(planOf(dir, "nga", { NGA_DATA_HOME: undefined, nga_data_home: "D:\\nga-data", USERPROFILE: "C:\\Users\\u" })?.env.XDG_DATA_HOME).toBe("D:\\nga-data")
  })

  it.skipIf(!IS_WINDOWS)("2.x 负向：PATH 上有 nga 但安装目录里没有 bin\\codeagent.exe 就是没装；不放开到别的预设", () => {
    const noExe = binDir("ca2-noexe", { "nga.cmd": "@ECHO off\r\n" })
    expect(presetInstalled("nga", { PATH: noExe })).toBe(false)
    expect(planOf(noExe, "nga")).toBeNull()
    // 同样布局的 claude-agent-acp 启动脚本不给认（规则只给这两种 CodeAgent）
    const other = binDir("ca2-other", { "claude-agent-acp.cmd": "@ECHO off\r\n", "bin/claude-agent-acp.exe": "" })
    expect(presetInstalled("claude", { PATH: other })).toBe(false)
  })
})

describe("planLaunch 启动规划", () => {
  it.skipIf(!IS_WINDOWS)("本机直启（Windows）：入口文件、固定参数、白名单 env、sessionCwd 与 model", () => {
    const dir = binDir("local-win-bin", { "claude-agent-acp.exe": "" })
    withEnv({ PATH: dir, MAX_THINKING_TOKENS: "8192", ANTHROPIC_API_KEY: "k", SMBOT_TEST_SECRET: "s" }, () => {
      const plan = planLaunch(profile({ model: "claude-sonnet-4" }))
      expect(plan?.command).toBe(path.win32.join(dir, "claude-agent-acp.exe"))
      expect(plan?.args).toEqual([])
      expect(plan?.cwd).toBe("D:\\work")
      expect(plan?.sessionCwd).toBe("D:\\work")
      expect(plan?.model).toBe("claude-sonnet-4")
      expect(plan?.env.PATH).toBe(dir)
      expect(plan?.env.MAX_THINKING_TOKENS).toBe("8192")
      expect(plan?.env.ANTHROPIC_API_KEY).toBeUndefined()
      expect(plan?.env.SMBOT_TEST_SECRET).toBeUndefined()
    })
  })

  it.skipIf(IS_WINDOWS)("本机直启（POSIX）", () => {
    const dir = binDir("local-posix-bin", { "claude-agent-acp": "" })
    withEnv({ PATH: dir, MAX_THINKING_TOKENS: "8192", ANTHROPIC_API_KEY: "k", SMBOT_TEST_SECRET: "s" }, () => {
      const plan = planLaunch(profile())
      expect(plan?.command).toBe(path.posix.join(dir, "claude-agent-acp"))
      expect(plan?.args).toEqual([])
      expect(plan?.cwd).toBe("/srv/work")
      expect(plan?.sessionCwd).toBe("/srv/work")
      expect(plan?.model).toBeUndefined()
      expect(plan?.env.PATH).toBe(dir)
      expect(plan?.env.MAX_THINKING_TOKENS).toBe("8192")
      expect(plan?.env.ANTHROPIC_API_KEY).toBeUndefined()
      expect(plan?.env.SMBOT_TEST_SECRET).toBeUndefined()
    })
  })

  it.skipIf(!IS_WINDOWS)("本机直启（Windows）：npm bin 的 js 入口用启动器的 node 运行", () => {
    const dir = binDir("local-js-bin", {
      "zcode-acp.cmd": CMD_SHIM("node_modules\\@p\\bin.js"),
      "node_modules/@p/bin.js": "",
    })
    withEnv({ PATH: dir }, () => {
      const plan = planLaunch(profile({ preset: "zcode" }))
      expect(plan?.command).toBe(process.execPath)
      expect(plan?.args).toEqual([path.win32.resolve(dir, "node_modules\\@p\\bin.js")])
      expect(plan?.sessionCwd).toBe("D:\\work")
    })
  })

  it.skipIf(!IS_WINDOWS)("codeagent：按入口所在目录补 CLI_INSTALL_DIR，机主设过的优先", () => {
    const dir = binDir("codeagent-bin", { "codeagent.exe": "" })
    // 清掉机主自己设的 CLI_INSTALL_DIR（本机真实装有 CodeAgent），验证按入口目录补的逻辑
    withEnv({ PATH: dir, CLI_INSTALL_DIR: undefined }, () => {
      const plan = planLaunch(profile({ preset: "codeagent" }))
      expect(plan?.command).toBe(path.win32.join(dir, "codeagent.exe"))
      expect(plan?.args).toEqual(["--acp"])
      expect(plan?.env.CLI_INSTALL_DIR).toBe(dir)
    })
    withEnv({ PATH: dir, CLI_INSTALL_DIR: "D:\\Custom" }, () => {
      expect(planLaunch(profile({ preset: "codeagent" }))?.env.CLI_INSTALL_DIR).toBe("D:\\Custom")
    })
  })

  it.skipIf(!IS_WINDOWS)("ssh 远端（Windows）：系统 ssh、固定传输参数，会话路径与模型不进命令行", () => {
    const fakeRoot = binDir("plan-ssh-root", { "System32/OpenSSH/ssh.exe": "" })
    withEnv({ SystemRoot: fakeRoot, PATH: "", ANTHROPIC_API_KEY: "k", SMBOT_TEST_SECRET: "s" }, () => {
      const plan = planLaunch(profile({ hostId: SSH_HOST.id, cwd: "/srv/work", model: "gpt-5" }), SSH_HOST)
      expect(plan?.command).toBe(path.join(fakeRoot, "System32", "OpenSSH", "ssh.exe"))
      expect(plan?.args).toEqual(sshCommandArgs("user@web.example.com", 2222, remoteExecScript("claude-agent-acp", [])))
      expect(plan?.cwd).toBe(os.homedir())
      expect(plan?.sessionCwd).toBe("/srv/work")
      expect(plan?.model).toBe("gpt-5")
      expect(plan?.env.ANTHROPIC_API_KEY).toBeUndefined()
      expect(plan?.env.SMBOT_TEST_SECRET).toBeUndefined()
      expect(plan?.env.WSL_UTF8).toBeUndefined()
      // 远端脚本与传输参数里不出现会话路径、模型或包装路径
      expect(plan?.args.join(" ")).not.toContain("/srv/work")
      expect(plan?.args.join(" ")).not.toContain("gpt-5")
      expect(plan?.args.join(" ")).not.toContain("System32")
    })
  })

  it.skipIf(IS_WINDOWS)("ssh 远端（POSIX）：PATH 上的 ssh", () => {
    const dir = binDir("plan-ssh-posix", { ssh: "" })
    withEnv({ PATH: dir, SMBOT_TEST_SECRET: "s" }, () => {
      const plan = planLaunch(profile({ hostId: SSH_HOST.id, cwd: "/srv/work" }), SSH_HOST)
      expect(plan?.command).toBe(path.posix.join(dir, "ssh"))
      expect(plan?.args).toEqual(sshCommandArgs("user@web.example.com", 2222, remoteExecScript("claude-agent-acp", [])))
      expect(plan?.sessionCwd).toBe("/srv/work")
      expect(plan?.env.SMBOT_TEST_SECRET).toBeUndefined()
    })
  })

  it.skipIf(!IS_WINDOWS)("WSL 远端（Windows）：wsl.exe、WSL_UTF8=1 与固定参数", () => {
    const fakeRoot = binDir("plan-wsl-root", { "System32/OpenSSH/ssh.exe": "", "System32/wsl.exe": "" })
    withEnv({ SystemRoot: fakeRoot, PATH: "" }, () => {
      const plan = planLaunch(profile({ hostId: WSL_HOST.id, cwd: "/srv/work", model: "gpt-5" }), WSL_HOST)
      expect(plan?.command).toBe(path.join(fakeRoot, "System32", "wsl.exe"))
      expect(plan?.args).toEqual(wslCommandArgs("Ubuntu-22.04", remoteExecScript("claude-agent-acp", [])))
      expect(plan?.sessionCwd).toBe("/srv/work")
      expect(plan?.model).toBe("gpt-5")
      expect(plan?.env.WSL_UTF8).toBe("1")
      expect(plan?.args.join(" ")).not.toContain("/srv/work")
    })
  })

  it.skipIf(IS_WINDOWS)("POSIX 上没有 wsl.exe：WSL 远端返回 null", () => {
    withEnv({ PATH: "" }, () => {
      expect(planLaunch(profile({ hostId: WSL_HOST.id, cwd: "/srv/work" }), WSL_HOST)).toBeNull()
    })
  })

  it.skipIf(!IS_WINDOWS)("远端 codeagent 同样只有固定参数", () => {
    const fakeRoot = binDir("plan-cg-root", { "System32/OpenSSH/ssh.exe": "" })
    const host: AcpHost = { id: "h2", name: "box", kind: "ssh", target: "10.0.0.9" }
    withEnv({ SystemRoot: fakeRoot, PATH: "" }, () => {
      const plan = planLaunch(profile({ preset: "codeagent", hostId: "h2", cwd: "/home/dev/ops" }), host)
      expect(plan?.args).toEqual(sshCommandArgs("10.0.0.9", undefined, remoteExecScript("codeagent", ["--acp"])))
      expect(plan?.sessionCwd).toBe("/home/dev/ops")
      expect(plan?.env.CLI_INSTALL_DIR).toBeUndefined()
    })
  })

  it("找不到程序或不支持的组合返回 null", () => {
    // 未知预设
    expect(planLaunch(profile({ preset: "nope" }))).toBeNull()
    // 远端不支持的预设（pi 只有本机）
    expect(planLaunch(profile({ preset: "pi", hostId: SSH_HOST.id, cwd: "/srv/work" }), SSH_HOST)).toBeNull()
    // 绑定主机但没传 host，或 host 对不上
    expect(planLaunch(profile({ hostId: SSH_HOST.id, cwd: "/srv/work" }))).toBeNull()
    expect(planLaunch(profile({ hostId: SSH_HOST.id, cwd: "/srv/work" }), { ...SSH_HOST, id: "other" })).toBeNull()
    // 未绑定主机却传了 host
    expect(planLaunch(profile(), SSH_HOST)).toBeNull()
    // 主机目标不合规
    expect(planLaunch(profile({ hostId: SSH_HOST.id, cwd: "/srv/work" }), { ...SSH_HOST, target: "-oProxyCommand=x" })).toBeNull()
    expect(planLaunch(profile({ hostId: SSH_HOST.id, cwd: "/srv/work" }), { ...SSH_HOST, port: 0 })).toBeNull()
    expect(planLaunch(profile({ hostId: WSL_HOST.id, cwd: "/srv/work" }), { ...WSL_HOST, port: 22 })).toBeNull()
    // 本机会话路径必须是本机平台的真盘符绝对路径
    expect(planLaunch(profile({ cwd: "work/rel" }))).toBeNull()
    expect(planLaunch(profile({ cwd: "a\tb" }))).toBeNull()
    expect(planLaunch(profile({ cwd: IS_WINDOWS ? "/srv/work" : "C:\\work" }))).toBeNull()
    expect(planLaunch(profile({ cwd: "C:work" }))).toBeNull()
    // 远端会话路径必须是远端机器上的绝对路径
    expect(planLaunch(profile({ hostId: SSH_HOST.id, cwd: "D:\\work" }), SSH_HOST)).toBeNull()
    expect(planLaunch(profile({ hostId: WSL_HOST.id, cwd: "C:\\work" }), WSL_HOST)).toBeNull()
    // model 只收干净的标识符（允许冒号、斜杠）
    expect(planLaunch(profile({ model: "bad model!" }))).toBeNull()
    expect(planLaunch(profile({ model: "" }))).toBeNull()
  })

  it("本机入口找不到时返回 null（注入空 PATH）", () => {
    withEnv({ PATH: "" }, () => {
      expect(planLaunch(profile({ preset: "deepseek" }))).toBeNull()
      expect(planLaunch(profile())).toBeNull()
    })
  })

  it.skipIf(!IS_WINDOWS)("找不到传输程序时返回 null（系统目录没有，PATH 也空）", () => {
    withEnv({ SystemRoot: root, PATH: "" }, () => {
      expect(planLaunch(profile({ hostId: SSH_HOST.id, cwd: "/srv/work" }), SSH_HOST)).toBeNull()
    })
  })
})