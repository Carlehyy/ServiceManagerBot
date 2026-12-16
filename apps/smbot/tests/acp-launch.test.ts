/** SSH-only ACP 启动规划：全部使用合成路径与假 ssh 文件，不启动 SSH/Agent、不读取真实凭据。 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { gunzipSync } from "node:zlib"
import {
  ACP_MODEL_ID,
  acpPreset,
  acpPresets,
  acpPresetSpecs,
  isHostAbsolute,
  isWindowsAbsolute,
  planLaunch,
  remoteExecScript,
  remoteTransportEnv,
  shQuote,
  sshCommandArgs,
  validateLaunchContext,
  validateTarget,
  type AcpHost,
  type AcpLaunchContext,
  type AcpProfile,
} from "../src/agent/acp/launch.js"
import {
  encodePowerShell,
  powershellRemoteCommand,
  windowsInspectCommand,
  windowsLaunchCommand,
} from "../src/agent/acp/windows.js"

const IS_WINDOWS = process.platform === "win32"
const ORDER = ["zcode", "codeagent", "deepseek"]
const WINDOWS_CWD = "D:\\工作 目录\\项目 ' `$HOME $(not-executed)"
const LINUX_CWD = "/srv/work"
const IDENTITY: AcpLaunchContext = IS_WINDOWS
  ? { identityFile: "D:\\SSH 材料 中文\\id_ed25519", knownHostsFile: "D:\\SSH 材料 中文\\known_hosts" }
  : { identityFile: "/tmp/ssh 材料 中文/id_ed25519", knownHostsFile: "/tmp/ssh 材料 中文/known_hosts" }
const WINDOWS_HOST: AcpHost = { id: "hwin", name: "Windows 构建机", kind: "ssh", target: "build@win.example.com", port: 2222, os: "windows", ownerId: 7 }
const LINUX_HOST: AcpHost = { id: "hlinux", name: "Linux 构建机", kind: "ssh", target: "build@linux.example.com", os: "linux", ownerId: 7 }
const LEGACY_LINUX_HOST: AcpHost = { id: "hlinux", name: "旧 Linux 主机", kind: "ssh", target: "build@linux.example.com", ownerId: 7 }

let root = ""
beforeAll(() => { root = mkdtempSync(path.join(os.tmpdir(), "acp-launch-")) })
afterAll(() => { rmSync(root, { recursive: true, force: true }) })

function withEnv(values: Record<string, string | undefined>, run: () => void): void {
  const saved: Record<string, string | undefined> = {}
  for (const key of Object.keys(values)) saved[key] = process.env[key]
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try { run() } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

function withSsh(run: (ssh: string) => void): void {
  const dir = path.join(root, IS_WINDOWS ? "sysroot" : "bin")
  if (IS_WINDOWS) {
    const openSsh = path.join(dir, "System32", "OpenSSH")
    mkdirSync(openSsh, { recursive: true })
    const ssh = path.join(openSsh, "ssh.exe")
    writeFileSync(ssh, "")
    withEnv({ SystemRoot: dir, PATH: "" }, () => run(ssh))
  } else {
    mkdirSync(dir, { recursive: true })
    const ssh = path.join(dir, "ssh")
    writeFileSync(ssh, "")
    withEnv({ PATH: dir }, () => run(ssh))
  }
}

function profile(overrides: Partial<AcpProfile> = {}): AcpProfile {
  return { id: "p1", ownerId: 7, name: "助手", preset: "zcode", hostId: "hwin", cwd: WINDOWS_CWD, model: "provider/model:test", ...overrides }
}

function remoteCommand(command: ReturnType<typeof planLaunch>): string {
  expect(command).not.toBeNull()
  return command!.args.at(-1)!
}

function decodeRemoteCommand(command: string): string {
  if (!command.includes("-EncodedCommand ")) return command
  expect(command).toContain("-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ")
  const marker = "-EncodedCommand "
  const encoded = command.slice(command.indexOf(marker) + marker.length).match(/^[A-Za-z0-9+/=]+/)?.[0]
  expect(encoded).toMatch(/^[A-Za-z0-9+/]+={0,2}$/)
  const decoded = Buffer.from(encoded!, "base64").toString("utf16le")
  const gzip = /\$SmbotGzip='([A-Za-z0-9+/=]+)'/.exec(decoded)?.[1]
    ?? /set SMBOT_ACP_GZIP=([A-Za-z0-9+/=]+)&&/.exec(command)?.[1]
  return gzip === undefined ? decoded : gunzipSync(Buffer.from(gzip, "base64")).toString("utf8")
}

describe("SSH-only 预设与主机", () => {
  it("只保留 zcode/codeagent/deepseek，全部标记远端且不做本机 installed 误判", () => {
    expect(acpPresetSpecs(true).map(item => item.id)).toEqual(ORDER)
    expect(acpPresetSpecs(false)).toEqual([])
    expect(acpPresets().map(item => item.id)).toEqual(ORDER)
    expect(acpPresets().every(item => item.remote && !item.installed)).toBe(true)
    expect(acpPreset("zcode")).toMatchObject({ command: "zcode-acp", args: ["server"], remote: true })
    expect(acpPreset("codeagent")).toMatchObject({ command: "codeagent", args: ["--acp"], remote: true })
    expect(acpPreset("deepseek")).toMatchObject({ command: "dsh-acp", args: [], remote: true })
    for (const removed of ["claude", "codex", "opencode", "nga", "pi", "omp", "hermes"]) expect(acpPreset(removed)).toBeNull()
    for (const id of ORDER) expect(acpPreset(id)?.args.join(" ")).not.toMatch(/yolo|dangerously|skip-permission/i)
  })

  it("validateTarget 只收干净 SSH，拒绝 WSL、选项注入、非法 owner/os/port", () => {
    expect(validateTarget(WINDOWS_HOST)).toBe(true)
    expect(validateTarget(LEGACY_LINUX_HOST)).toBe(true)
    for (const host of [
      { ...WINDOWS_HOST, kind: "wsl" },
      { ...WINDOWS_HOST, os: "darwin" },
      { ...WINDOWS_HOST, ownerId: 0 },
      { ...WINDOWS_HOST, ownerId: 1.5 },
      { ...WINDOWS_HOST, target: "-oProxyCommand=calc" },
      { ...WINDOWS_HOST, target: "user@host\n-x" },
      { ...WINDOWS_HOST, target: "user@256.1.1.1" },
      { ...WINDOWS_HOST, port: 0 },
      { ...WINDOWS_HOST, port: 65536 },
    ]) expect(validateTarget(host as AcpHost)).toBe(false)
  })

  it("Windows cwd 要盘符或 UNC，允许空格中文但拒绝引号、通配符与根相对路径；Linux 保持 POSIX", () => {
    for (const value of [WINDOWS_CWD, "C:\\work", "D:/工作 目录/project", "\\\\server\\share\\目录"]) {
      expect(isWindowsAbsolute(value)).toBe(true)
      expect(isHostAbsolute(value, "windows")).toBe(true)
    }
    for (const value of ["C:relative", "\\work", "/srv/work", "D:\\bad\"cwd", "D:\\bad*cwd", "\\\\server-only", "D:\\bad\ncwd"]) {
      expect(isWindowsAbsolute(value)).toBe(false)
    }
    expect(isHostAbsolute("/srv/work", "linux")).toBe(true)
    expect(isHostAbsolute("D:\\work", "linux")).toBe(false)
    expect(isHostAbsolute("relative", "linux")).toBe(false)
  })

  it("模型 ID 规则保持兼容", () => {
    expect(ACP_MODEL_ID.test("w3/GLM-5.3-Auto(Volcano-MaaS)")).toBe(true)
    expect(ACP_MODEL_ID.test("bad model")).toBe(false)
    expect(ACP_MODEL_ID.test("-leading")).toBe(false)
  })
})

describe("SSH 隔离与显式材料", () => {
  it("identityFile/knownHostsFile 含空格中文时仍是独立 argv，固定空 config、严格信任与唯一身份", () => {
    const args = sshCommandArgs("build@win.example.com", 2222, "constant-script", IDENTITY)
    expect(args[0]).toBe("-F")
    expect(args[1]).toBe(IS_WINDOWS ? "NUL" : "/dev/null")
    expect(args).toContain(IDENTITY.identityFile)
    const knownHosts = IS_WINDOWS ? IDENTITY.knownHostsFile.replaceAll("\\", "/") : IDENTITY.knownHostsFile
    expect(args).toContain(`UserKnownHostsFile="${knownHosts}"`)
    for (const option of ["IdentitiesOnly=yes", "IdentityAgent=none", "GlobalKnownHostsFile=none", "StrictHostKeyChecking=yes", "BatchMode=yes"]) {
      expect(args).toContain(option)
    }
    expect(args.slice(-3)).toEqual(["--", "build@win.example.com", "constant-script"])
    expect(args.join(" ")).not.toContain("accept-new")
  })

  it("无显式 identity 也隔绝服务 SSH config；模拟 POSIX 使用 /dev/null", () => {
    const args = sshCommandArgs("host", undefined, "script", undefined, "linux")
    expect(args.slice(0, 2)).toEqual(["-F", "/dev/null"])
    expect(args).not.toContain("-i")
    expect(args).toContain("StrictHostKeyChecking=yes")
  })

  it("上下文必须成对且为本机绝对路径，拒绝引号路径注入和控制字符", () => {
    expect(validateLaunchContext(IDENTITY)).toBe(true)
    expect(validateLaunchContext(undefined)).toBe(true)
    const relative = IS_WINDOWS ? "keys\\id" : "tmp/id"
    expect(validateLaunchContext({ identityFile: relative, knownHostsFile: IDENTITY.knownHostsFile })).toBe(false)
    expect(validateLaunchContext({ ...IDENTITY, identityFile: `${IDENTITY.identityFile}\n-o evil` })).toBe(false)
    expect(validateLaunchContext({ ...IDENTITY, knownHostsFile: `${IDENTITY.knownHostsFile}" -o ProxyCommand=calc` })).toBe(false)
    expect(validateLaunchContext({ identityFile: IDENTITY.identityFile } as AcpLaunchContext)).toBe(false)
  })

  it("传输环境不透传 API key、SSH agent 或任意自定义变量", () => {
    const env = remoteTransportEnv({ PATH: "safe", HOME: "/home/service", SSH_AUTH_SOCK: "secret-agent", ANTHROPIC_API_KEY: "secret", CUSTOM: "secret" }, "linux")
    expect(env).toEqual({ PATH: "safe", HOME: "/home/service" })
  })

  it("Linux 登录 shell 脚本只含固定命令，shQuote 可安全引用常量", () => {
    expect(shQuote("a'b")).toBe(`'a'\\''b'`)
    const script = remoteExecScript("zcode-acp", ["server"])
    expect(script).toContain("exec \"$SHELL\" -lic")
    expect(script).toContain("zcode-acp")
    expect(script).toContain("server")
    expect(script).not.toContain(LINUX_CWD)
  })
})

describe("Windows PowerShell 与三种运行时", () => {
  it("EncodedCommand 是 UTF-16LE Base64，不是可直接拼接的明文命令", () => {
    const encoded = encodePowerShell("中文 ACP\r\n")
    expect(Buffer.from(encoded, "base64").toString("utf16le")).toBe("中文 ACP\r\n")
    expect(decodeRemoteCommand(powershellRemoteCommand("Write-Output 'constant'"))).toBe("Write-Output 'constant'")
    const commands = [windowsInspectCommand(), ...ORDER.map(id => windowsLaunchCommand(id)!)]
    for (const command of commands) {
      // cmd.exe 的命令行上限约为 8191 字符，预留至少 1191 字符给外层包装与后续维护。
      expect(command.length, "Windows OpenSSH 默认 cmd.exe /c 的 8191 字符限制").toBeLessThanOrEqual(7000)
      expect(command).toContain("cmd.exe /D /V:OFF /S /C")
      expect(decodeRemoteCommand(command)).toContain("Resolve-SmbotRuntime")
      expect(command).not.toContain("D:\\Software")
    }
    for (const command of commands.slice(1)) expect(decodeRemoteCommand(command)).toContain("WriteAllLines")
  })

  it("ZCode 从 npm 包直启 cli.js server，并显式定位 headless zcode CLI", () => {
    const script = decodeRemoteCommand(windowsLaunchCommand("zcode")!)
    expect(script).toContain("zcode-acp-server\\dist\\cli.js")
    expect(script).toContain("node.exe")
    expect(script).toContain("$env:NVM_SYMLINK")
    expect(script).toContain("server")
    expect(script).toContain("ZCODE_BIN")
    expect(script).toContain("resources\\glm\\zcode.cjs")
    expect(script).not.toContain(WINDOWS_CWD)
  })

  it("CodeAgent 绕过 bat/UAC，直启 bin exe --acp 并补 cert 与 CLI_INSTALL_DIR", () => {
    const script = decodeRemoteCommand(windowsLaunchCommand("codeagent")!)
    expect(script).not.toContain("D:\\Software")
    expect(script).toContain("codeagentcli.exe")
    expect(script).toContain("codeagent-launcher.exe")
    expect(script).toContain("--acp")
    expect(script).toContain("CLI_INSTALL_DIR")
    expect(script).toContain("custom\\cert.pem")
    expect(script).toContain("NODE_EXTRA_CA_CERTS")
    expect(script).not.toContain("Start-Process")
    expect(script).not.toContain("-Verb RunAs")
  })

  it("DeepSeek 用桌面 Electron + dsh-acp + --dsh-path app.asar\\dsh，不写死安装目录", () => {
    const script = decodeRemoteCommand(windowsLaunchCommand("deepseek")!)
    expect(script).not.toContain("D:\\Software")
    expect(script).toContain("@openma\\deepseek-harness-acp\\dist\\bin.js")
    expect(script).toContain("zcode-acp-server\\node_modules\\@openma\\deepseek-harness-acp\\dist\\bin.js")
    expect(script).toContain("ELECTRON_RUN_AS_NODE")
    expect(script).toContain("--dsh-path")
    expect(script).toContain("resources\\app.asar")
    expect(script).toContain("Join-Path $Asar 'dsh'")
  })

  it("慢速来源覆盖三种注册表视图、两处开始菜单和进程，候选先清洗再校验", () => {
    const scripts = [windowsInspectCommand(), ...ORDER.map(id => windowsLaunchCommand(id)!)].map(decodeRemoteCommand)
    for (const script of scripts) {
      for (const registry of [
        "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
        "HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
        "HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
      ]) expect(script).toContain(registry)
      expect(script).toContain("Join-Path $env:APPDATA 'Microsoft\\Windows\\Start Menu\\Programs'")
      expect(script).toContain("Join-Path $env:ProgramData 'Microsoft\\Windows\\Start Menu\\Programs'")
      expect(script).toContain("New-Object -ComObject WScript.Shell")
      expect(script).toContain("Get-ChildItem -LiteralPath $MenuRoot -Filter $FileName")
      expect(script).toContain("Get-Process -Name $ProcessName")
      expect(script).toContain("ExpandEnvironmentVariables")
      expect(script).toContain("$Item.InstallLocation")
      expect(script).toContain("$Item.DisplayIcon")
      expect(script).toContain("Resolve-SmbotDiscovered")
      expect(script).not.toContain("D:\\Software")
    }
  })

  it("一次性 PowerShell 写唯一临时 cmd，原生 stdio 不经 PowerShell 且文件自删除", () => {
    for (const id of ORDER) {
      const command = windowsLaunchCommand(id)!
      const script = decodeRemoteCommand(command)
      expect(command).toContain("cmd.exe /D /V:OFF /S /C")
      expect(script).toContain("@echo off")
      expect(script).toContain("set SMBOT_ACP_GZIP=")
      expect(script).toContain("chcp 65001 >nul")
      expect(script).toContain("ConvertTo-CmdArgument")
      expect(script).toContain("ConvertTo-CmdSetValue")
      expect(script).toContain("WriteAllLines")
      expect(script).toContain("set SMBOT_EXIT=%ERRORLEVEL%")
      expect(script).toContain("Invoke-CimMethod -ClassName Win32_Process -MethodName Create")
      // 清理进程一启动就隐藏自己的控制台窗口；不传 Win32_ProcessStartup：
      // PowerShell 5.1 的 New-CimInstance -ClientOnly 造出的对象没有可写的 ShowWindow，整行会抛异常而静默不清理。
      expect(script).toContain("powershell.exe -NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand")
      expect(script).not.toContain("Win32_ProcessStartup")
      expect(script).toContain("Remove-Item -LiteralPath")
      expect(script).toContain("exit 127")
      expect(script).not.toContain("if not defined SMBOT_SELECTED")
      expect(script).not.toContain("System.Diagnostics.Process")
      expect(script).not.toContain(".CopyToAsync(")
      expect(script).not.toContain("GetAwaiter().GetResult()")
      expect(script).not.toMatch(/\|\s*(?:Out-String|ForEach-Object|Write-Output|&)/)
    }
  })

  it("临时文件唯一且转义规则覆盖空格中文路径所需的批处理元字符与 PowerShell 字面量", () => {
    const first = windowsLaunchCommand("deepseek")!
    const second = windowsLaunchCommand("deepseek")!
    expect(first).not.toBe(second)
    expect(first).toMatch(/smbot-acp-deepseek-[a-f0-9-]+\.cmd/)
    const script = decodeRemoteCommand(first)
    expect(script).toMatch(/smbot-acp-deepseek-[a-f0-9-]+\.cjs/)
    expect(script).toContain(".Replace('^', '^^').Replace('&', '^&').Replace('(', '^(').Replace(')', '^)').Replace('%', '%%')")
    expect(script).toContain("$Value.Replace('%', '%%')")
    expect(script).toContain("$Value.Replace(\"'\", \"''\")")
    expect(script).not.toContain("$Value.Replace(\"'\", \"''\").Replace('%', '%%')")
    expect(script).toContain("--require")
    expect(script).toContain("console[name] = (...args) => process.stderr.write")
    expect(script).toContain("Invoke-CimMethod -ClassName Win32_Process -MethodName Create")
  })

  it("Windows 环境探测复用同一运行时解析器并输出三个固定 ID 与缺失码", () => {
    const script = decodeRemoteCommand(windowsInspectCommand())
    for (const id of ORDER) expect(script).toContain(`'${id}'`)
    expect(script).toContain("$RuntimeId + ':ok'")
    expect(script).toContain("$RuntimeId + ':missing'")
    expect(script).toContain("'^(node|package|app|desktop)$'")
    expect(script).toContain("Resolve-SmbotRuntime $RuntimeId")
  })

  it("不支持预设不能生成 Windows 命令", () => {
    expect(windowsLaunchCommand("claude")).toBeNull()
    expect(windowsLaunchCommand("__SMBOT_RUNTIME_ID__' ; calc #")).toBeNull()
  })
})

describe("planLaunch", () => {
  it("Windows：真实 SSH argv、UTF16LE 远端常量、Windows sessionCwd、model 与 identity 全部生效", () => {
    withSsh(ssh => {
      const plan = planLaunch(profile(), WINDOWS_HOST, IDENTITY)
      expect(plan).not.toBeNull()
      expect(plan?.command).toBe(ssh)
      expect(plan?.cwd).toBe(os.homedir())
      expect(plan?.sessionCwd).toBe(WINDOWS_CWD)
      expect(plan?.model).toBe("provider/model:test")
      expect(plan?.args).toContain(IDENTITY.identityFile)
      const script = decodeRemoteCommand(remoteCommand(plan))
      expect(script).not.toContain(WINDOWS_CWD)
      expect(script).not.toContain("provider/model:test")
      expect(script).not.toContain("win.example.com")
    })
  })

  it("Linux 与旧 SSH 缺省 os=linux 保持可运行，三种预设均走固定 POSIX 脚本", () => {
    withSsh(() => {
      for (const [preset, command] of [["zcode", "zcode-acp"], ["codeagent", "codeagent"], ["deepseek", "dsh-acp"]] as const) {
        const plan = planLaunch(profile({ preset, hostId: "hlinux", cwd: LINUX_CWD }), LEGACY_LINUX_HOST, IDENTITY)
        expect(plan?.sessionCwd).toBe(LINUX_CWD)
        expect(remoteCommand(plan)).toContain(command)
        expect(remoteCommand(plan)).not.toContain("EncodedCommand")
      }
      expect(remoteCommand(planLaunch(profile({ hostId: "hlinux", cwd: LINUX_CWD }), LINUX_HOST, IDENTITY))).toBe(remoteExecScript("zcode-acp", ["server"]))
    })
  })

  it("拒绝本机入口、WSL、其他预设、host 不匹配与跨 OS cwd", () => {
    withSsh(() => {
      expect(planLaunch(profile({ hostId: undefined } as Partial<AcpProfile>))).toBeNull()
      expect(planLaunch(profile({ ownerId: 8 }), WINDOWS_HOST, IDENTITY)).toBeNull()
      expect(planLaunch(profile(), undefined, IDENTITY)).toBeNull()
      expect(planLaunch(profile(), WINDOWS_HOST)).toBeNull()
      expect(planLaunch(profile(), LINUX_HOST, IDENTITY)).toBeNull()
      expect(planLaunch(profile({ preset: "claude" }), WINDOWS_HOST, IDENTITY)).toBeNull()
      expect(planLaunch(profile({ cwd: LINUX_CWD }), WINDOWS_HOST, IDENTITY)).toBeNull()
      expect(planLaunch(profile({ hostId: "hlinux", cwd: WINDOWS_CWD }), LINUX_HOST, IDENTITY)).toBeNull()
      expect(planLaunch(profile({ hostId: "hlinux", cwd: LINUX_CWD }), { ...LINUX_HOST, kind: "wsl" } as unknown as AcpHost, IDENTITY)).toBeNull()
    })
  })

  it("引号注入直接拒绝；PowerShell 元字符形态 cwd 只经 sessionCwd，不进入远端脚本", () => {
    withSsh(() => {
      expect(planLaunch(profile({ cwd: "D:\\work\" & calc #" }), WINDOWS_HOST, IDENTITY)).toBeNull()
      const plan = planLaunch(profile(), WINDOWS_HOST, IDENTITY)
      expect(plan?.sessionCwd).toContain("$(not-executed)")
      expect(decodeRemoteCommand(remoteCommand(plan))).not.toContain("not-executed")
    })
  })

  it("缺失传输或无效 identity 整体失败，不退回本机/WSL", () => {
    withEnv(IS_WINDOWS ? { SystemRoot: path.join(root, "missing"), PATH: "" } : { PATH: "" }, () => {
      expect(planLaunch(profile(), WINDOWS_HOST, IDENTITY)).toBeNull()
    })
    withSsh(() => {
      expect(planLaunch(profile(), WINDOWS_HOST, { identityFile: "relative", knownHostsFile: IDENTITY.knownHostsFile })).toBeNull()
    })
  })
})
