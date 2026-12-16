/** Windows 生成脚本的执行级回环：只跑函数与合成 Node 探针，不执行真实 Agent 或 SSH；清理进程只针对合成批处理在本机隐藏窗口执行。 */
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { gunzipSync } from "node:zlib"
import { afterEach, describe, expect, it } from "vitest"
import { encodePowerShell, windowsInspectCommand, windowsLaunchCommand } from "../src/agent/acp/windows.js"

const IS_WINDOWS = process.platform === "win32"
const SYSTEM_ROOT = process.env.SystemRoot || "C:\\Windows"
const POWERSHELL = path.join(SYSTEM_ROOT, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
const CMD = path.join(SYSTEM_ROOT, "System32", "cmd.exe")
const describeWindows = IS_WINDOWS ? describe : describe.skip
const roots: string[] = []

interface RunResult { code: number | null; stdout: string; stderr: string }

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function safeEnvironment(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const key of ["PATH", "SystemRoot", "WINDIR", "ComSpec", "SystemDrive", "PATHEXT", "PSModulePath", "USERPROFILE"]) {
    const value = process.env[key]
    if (value !== undefined) env[key] = value
  }
  return env
}

function runHidden(file: string, args: readonly string[], env: Record<string, string>, verbatim = false): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, [...args], {
      env, shell: false, windowsHide: true, windowsVerbatimArguments: verbatim, stdio: ["ignore", "pipe", "pipe"],
    })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill()
      reject(new Error(`本机执行级测试超时；stdout=${Buffer.concat(stdout).toString("utf8").slice(-2000)}；stderr=${Buffer.concat(stderr).toString("utf8").slice(-2000)}`))
    }, 10_000)
    child.stdout.on("data", chunk => stdout.push(Buffer.from(chunk)))
    child.stderr.on("data", chunk => stderr.push(Buffer.from(chunk)))
    child.on("error", error => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })
    child.on("close", code => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") })
    })
  })
}

function runPowerShell(source: string, env = safeEnvironment()): Promise<RunResult> {
  return runHidden(POWERSHELL, [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encodePowerShell(source),
  ], env)
}

function decodeRemote(remote: string): string {
  const marker = "-EncodedCommand "
  const encoded = remote.slice(remote.lastIndexOf(marker) + marker.length).match(/^[A-Za-z0-9+/=]+/)?.[0]
  if (!encoded) throw new Error("生成命令缺少 EncodedCommand")
  const gzip = /set SMBOT_ACP_GZIP=([A-Za-z0-9+/=]+)&&/.exec(remote)?.[1]
  return gzip ? gunzipSync(Buffer.from(gzip, "base64")).toString("utf8") : Buffer.from(encoded, "base64").toString("utf16le")
}

function takeFunction(source: string, name: string): string {
  const definition = new RegExp(`function ${name}\\b[\\s\\S]*?\\n}`).exec(source)?.[0]
  if (!definition) throw new Error(`生成脚本缺少函数 ${name}`)
  return definition
}

function psLiteral(value: string): string { return `'${value.replaceAll("'", "''")}'` }
function testValue(value: string): string { return psLiteral(Buffer.from(value, "utf8").toString("base64")) }
function decodePowerShellArgument(line: string): string {
  const encoded = /-EncodedCommand ([A-Za-z0-9+/=]+)/.exec(line)?.[1]
  if (!encoded) throw new Error("生成的清理命令缺少 EncodedCommand")
  return Buffer.from(encoded, "base64").toString("utf16le")
}

const ACCEPT_ROOT = "D:\\Agent 安装"
const PATH_CASES: Array<{ id: string; value: string; expected: string | null }> = [
  { id: "plain", value: "D:\\Agent 安装\\DeepSeek Harness.exe", expected: "D:\\Agent 安装\\DeepSeek Harness.exe" },
  { id: "icon-tail", value: "D:\\Agent 安装\\DeepSeek Harness.exe,0", expected: "D:\\Agent 安装\\DeepSeek Harness.exe" },
  { id: "negative-icon-tail", value: "D:\\Agent 安装\\DeepSeek Harness.exe,-1", expected: "D:\\Agent 安装\\DeepSeek Harness.exe" },
  { id: "quoted", value: '"D:\\Agent 安装\\CodeAgentCLI\\bin\\codeagentcli.exe"', expected: "D:\\Agent 安装\\CodeAgentCLI\\bin\\codeagentcli.exe" },
  { id: "quoted-icon", value: '"D:\\Agent 安装\\CodeAgentCLI\\bin\\codeagentcli.exe",0', expected: "D:\\Agent 安装\\CodeAgentCLI\\bin\\codeagentcli.exe" },
  { id: "environment", value: "%SMBOT_TEST_ROOT%\\ZCode.exe", expected: `${ACCEPT_ROOT}\\ZCode.exe` },
  { id: "quote", value: "D:\\bad\"quote\\app.exe", expected: null },
  { id: "less-than", value: "D:\\bad<angle\\app.exe", expected: null },
  { id: "greater-than", value: "D:\\bad>angle\\app.exe", expected: null },
  { id: "pipe", value: "D:\\bad|pipe\\app.exe", expected: null },
  { id: "question", value: "D:\\bad?wild\\app.exe", expected: null },
  { id: "star", value: "D:\\bad*wild\\app.exe", expected: null },
  { id: "newline", value: "D:\\bad\nline\\app.exe", expected: null },
  { id: "control", value: "D:\\bad\u0001control\\app.exe", expected: null },
  { id: "nul", value: "D:\\bad\0nul\\app.exe", expected: null },
  { id: "relative", value: "relative\\app.exe", expected: null },
  { id: "drive-relative", value: "C:relative\\app.exe", expected: null },
  { id: "unc", value: "\\\\server\\share\\app.exe", expected: null },
  { id: "unterminated-quote", value: '"D:\\bad\\app.exe', expected: null },
  { id: "quoted-suffix", value: '"D:\\bad\\app.exe" trailing', expected: null },
]

describeWindows("Windows 生成脚本执行级验证", () => {
  it("路径清洗、异常环境变量与文件型候选在 PowerShell 5.1 中实际执行", async () => {
    const inspect = decodeRemote(windowsInspectCommand())
    const prelude = inspect.slice(0, inspect.indexOf("function Test-SmbotFile"))
    const functions = [prelude, ...[
      "Test-SmbotFile", "Get-SmbotFirstFile", "Get-SmbotCommandFile", "Get-SmbotNpmRoots", "Get-SmbotPackageEntry",
      "Get-SmbotNode", "Get-SmbotDiscoveredPath", "Get-SmbotCandidateRoots", "Get-SmbotZcodeBin",
      "Get-SmbotCodeagentRoots", "Get-SmbotCodeagentRuntime", "Get-SmbotDeepseekDesktop",
    ].map(name => takeFunction(inspect, name))].join("\n")
    expect(functions).toContain("function Get-SmbotDiscoveredPath")
    const malformedEnvironment = {
      NVM_SYMLINK: "D:\\bad\"quote",
      APPDATA: "D:\\bad<angle",
      ProgramFiles: "D:\\bad|pipe",
      LOCALAPPDATA: "D:\\bad\nline",
      CLI_INSTALL_DIR: "D:\\bad>angle",
    }
    const suffix = `
function Read-TestValue([string]$Value) { return [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Value)) }
$env:SMBOT_TEST_ROOT = Read-TestValue ${testValue(ACCEPT_ROOT)}
${Object.entries(malformedEnvironment).map(([key, value]) => `$env:${key} = Read-TestValue ${testValue(value)}`).join("\n")}
$Cases = @(
${PATH_CASES.map(item => `  @{ Id = ${psLiteral(item.id)}; Value = (Read-TestValue ${testValue(item.value)}) }`).join(",\n")}
)
$Results = @()
$FileCheckCount = 0
foreach ($Case in $Cases) {
  $Actual = Get-SmbotDiscoveredPath $Case.Value
  $Results += @{ Id = $Case.Id; Actual = $Actual }
  # UNC 只验证入口处拒绝，不做会触发网络访问的文件存在性检查。
  if ($Case.Id -ne 'unc') {
    $Ignored = Test-SmbotFile $Case.Value
    $FileCheckCount++
  }
}
$NpmRoots = @(Get-SmbotNpmRoots)
$Ignored = Get-SmbotNode $NpmRoots
$Ignored = Get-SmbotPackageEntry $NpmRoots 'zcode-acp-server\\dist\\cli.js'
$Ignored = Get-SmbotZcodeBin
$CodeRoots = @(Get-SmbotCodeagentRoots)
$Ignored = Get-SmbotCodeagentRuntime $CodeRoots
$Ignored = Get-SmbotDeepseekDesktop @($env:LOCALAPPDATA)
$Icon = Get-SmbotDiscoveredPath (Read-TestValue ${testValue('"C:\\Apps\\ZCode\\app.ico",0')})
$IconRoots = @(Get-SmbotCandidateRoots @($Icon))
$Bin = Get-SmbotDiscoveredPath (Read-TestValue ${testValue('C:\\Apps\\CodeAgentCLI\\bin\\codeagentcli.exe')})
$BinRoots = @(Get-SmbotCandidateRoots @($Bin))
$Output = @{
  Cases = $Results; FileCheckCount = $FileCheckCount; ValidFile = [bool](Test-SmbotFile (Read-TestValue ${testValue(process.execPath)}))
  NpmRootCount = $NpmRoots.Count; HelpersCompleted = $true; IconRoots = $IconRoots; BinRoots = $BinRoots
}
$Json = $Output | ConvertTo-Json -Depth 5 -Compress
[Console]::Out.WriteLine('__SMBOT_WINDOWS_EXEC__')
[Console]::Out.WriteLine([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($Json)))
`
    const result = await runPowerShell(functions + suffix)
    expect(result.code).toBe(0)
    const lines = result.stdout.split(/\r?\n/)
    const marker = lines.indexOf("__SMBOT_WINDOWS_EXEC__")
    expect(marker).toBeGreaterThanOrEqual(0)
    const output = JSON.parse(Buffer.from(lines[marker + 1]!, "base64").toString("utf8")) as {
      Cases: Array<{ Id: string; Actual: string | null }>
      FileCheckCount: number
      ValidFile: boolean
      NpmRootCount: number
      HelpersCompleted: boolean
      IconRoots: string[]
      BinRoots: string[]
    }
    expect(Object.fromEntries(output.Cases.map(item => [item.Id, item.Actual]))).toEqual(
      Object.fromEntries(PATH_CASES.map(item => [item.id, item.expected])),
    )
    expect(output.FileCheckCount).toBe(PATH_CASES.length - 1)
    expect(output.ValidFile).toBe(true)
    expect(output.NpmRootCount).toBeGreaterThan(0)
    expect(output.HelpersCompleted).toBe(true)
    expect(output.IconRoots).toEqual(expect.arrayContaining(["C:\\Apps\\ZCode\\app.ico", "C:\\Apps\\ZCode"]))
    expect(output.BinRoots).toEqual(expect.arrayContaining([
      "C:\\Apps\\CodeAgentCLI\\bin\\codeagentcli.exe", "C:\\Apps\\CodeAgentCLI\\bin", "C:\\Apps\\CodeAgentCLI",
    ]))
  }, 15_000)

  /** 让真实的写入段落盘一份批处理：运行时换成合成 Node 探针，安装目录带空格、中文、`%` 与批处理元字符。 */
  async function generateBatch(): Promise<{
    cmdFile: string; file: string; generated: string; cleanupLine: string; env: Record<string, string>
    temp: string; zcodeBin: string; certFile: string; maliciousArgument: string
  }> {
    const root = mkdtempSync(path.join(os.tmpdir(), "smbot-windows-exec-"))
    roots.push(root)
    const temp = path.join(root, "A B^&()%!x", "100%", "中文 目录")
    const certFile = path.join(temp, "custom", "cert.pem")
    mkdirSync(path.dirname(certFile), { recursive: true })
    writeFileSync(certFile, "synthetic-certificate", "utf8")
    const zcodeBin = path.join(temp, "node.exe")
    const maliciousArgument = `参数 ^&()%! 100% ${temp}`
    // 探针源码不含引号，避免把测试目标扩大到生产参数之外的嵌入引号语义。
    const probe = "process.stdout.write(JSON.stringify({argv:process.argv,zcode:process.env.ZCODE_BIN,install:process.env.CLI_INSTALL_DIR,cert:process.env.NODE_EXTRA_CA_CERTS,ssl:process.env.SSL_CERT_FILE,gzip:process.env.SMBOT_ACP_GZIP===undefined?null:process.env.SMBOT_ACP_GZIP}));process.exitCode=37"
    const launch = decodeRemote(windowsLaunchCommand("zcode")!)
    const file = /\$CmdFile = Join-Path \$env:TEMP '([^']+\.cmd)'/.exec(launch)?.[1]
    expect(file).toBeTruthy()
    const resolveLine = "$Runtime = Resolve-SmbotRuntime 'zcode'"
    expect(launch).toContain(resolveLine)
    const runtime = [
      "$Runtime = @{",
      `  File = ${psLiteral(process.execPath)}`,
      `  Arguments = @(${["-e", probe, maliciousArgument].map(psLiteral).join(", ")})`,
      `  InstallDir = ${psLiteral(temp)}`,
      `  CertFile = ${psLiteral(certFile)}`,
      `  ZcodeBin = ${psLiteral(zcodeBin)}`,
      "}",
    ].join("\n")
    const writerBody = launch.slice(launch.indexOf(resolveLine)).replace(resolveLine, runtime)
    const writer = `$ErrorActionPreference = 'Stop'\n${takeFunction(decodeRemote(windowsInspectCommand()), "Test-SmbotFile")}\n${writerBody}`
    const env = { ...safeEnvironment(), TEMP: temp, TMP: temp, SMBOT_ACP_GZIP: "synthetic-payload-must-be-cleared" }
    const written = await runPowerShell(writer, env)
    expect(written.code).toBe(0)
    const cmdFile = path.join(temp, file!)
    const generated = readFileSync(cmdFile, "utf8")
    const cleanupLine = generated.split(/\r?\n/).find(line => line.startsWith("powershell.exe "))
    expect(cleanupLine).toBeTruthy()
    return { cmdFile, file: file!, generated, cleanupLine: cleanupLine!, env, temp, zcodeBin, certFile, maliciousArgument }
  }

  it("合成批处理原样回环元字符、参数与退出码，载荷不泄漏", async () => {
    const { cmdFile, file, generated, cleanupLine, env, temp, zcodeBin, certFile, maliciousArgument } = await generateBatch()
    expect(generated).toContain("set SMBOT_ACP_GZIP=")

    // 先解码核对真实清理内容；本用例的批处理回环不执行 WMI 创建，清理调用由下一个用例真实执行。
    const createScript = decodePowerShellArgument(cleanupLine)
    expect(createScript).toContain("Invoke-CimMethod -ClassName Win32_Process -MethodName Create")
    expect(createScript).toContain("powershell.exe -NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand")
    expect(createScript).not.toContain("Win32_ProcessStartup")
    const cleanupScript = decodePowerShellArgument(createScript)
    expect(cleanupScript).toContain(psLiteral(cmdFile))
    expect(cleanupScript).toContain("Remove-Item -LiteralPath")
    writeFileSync(cmdFile, generated.split(/\r?\n/).filter(line => line !== cleanupLine).join("\r\n"), "utf8")

    const executed = await runHidden(CMD, ["/D", "/V:OFF", "/S", "/C", `""%TEMP%\\${file}""`], env, true)
    expect(executed.stderr).toBe("")
    expect(executed.code).toBe(37)
    const output = JSON.parse(executed.stdout) as {
      argv: string[]
      zcode: string
      install: string
      cert: string
      ssl: string
      gzip: string | null
    }
    expect(output.argv.at(-1)).toBe(maliciousArgument)
    expect(output.zcode).toBe(zcodeBin)
    expect(output.install).toBe(temp)
    expect(output.cert).toBe(certFile)
    expect(output.ssl).toBe(certFile)
    expect(output.gzip).toBeNull()
  }, 15_000)

  it("批处理末尾的清理调用真实拉起清理进程，延迟后删除含元字符路径的临时脚本", async () => {
    const { cmdFile, cleanupLine, env, temp } = await generateBatch()
    const runner = "run-cleanup.cmd"
    // 只放与真实生成物逐字相同的清理行：Agent 探针与退出码不影响清理，这里不重复执行。
    writeFileSync(path.join(temp, runner), ["@echo off", cleanupLine, ""].join("\r\n"), "utf8")
    const started = Date.now()
    const executed = await runHidden(CMD, ["/D", "/V:OFF", "/S", "/C", `""%TEMP%\\${runner}""`], env, true)
    // 清理行里的 PowerShell 若抛出终止性错误（例如 WMI 参数不被接受），批处理以它的退出码结束。
    expect(executed.code).toBe(0)
    // 清理进程独立于批处理，延迟 1 秒后删除；WMI 创建与启动另有开销，轮询等待而不是固定睡眠。
    for (let waited = 0; existsSync(cmdFile) && waited < 12_000; waited += 250) {
      await new Promise(resolve => setTimeout(resolve, 250))
    }
    expect(existsSync(cmdFile)).toBe(false)
    expect(Date.now() - started).toBeLessThan(15_000)
  }, 20_000)
})
