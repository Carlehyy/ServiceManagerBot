/**
 * Windows SSH 的 ACP 启动与运行时探测。
 *
 * inspect 使用一次性 UTF-16LE PowerShell -EncodedCommand：先按 PATH、环境变量、默认目录与 npm 根快速定位，
 * 未命中再查安装程序的卸载登记、开始菜单快捷方式和运行中的进程，所以自选安装目录也能找到；只输出固定标记。
 * launch 不驻留 PowerShell：Windows PowerShell 5.1 在临时 sshd 的响应驱动双帧验证中会卡住第二帧，
 * 而同一 sshd 直接运行 node.exe 可即时全双工。因此实际 ACP 由 cmd 按固定候选直接启动原生 exe，
 * stdin/stdout/stderr 不经 PowerShell 对象管道、重编码或任务调度。脚本是常量，登记表、快捷方式、进程路径
 * 都在入口处按“带盘符的绝对路径且不含命令行特殊字符”过滤后才写入临时脚本；cwd/model 只走 ACP。
 */
import { randomUUID } from "node:crypto"
import { gzipSync } from "node:zlib"

export const WINDOWS_INSPECT_MARKER = "__SMBOT_ACP_ENV__"
export const WINDOWS_RUNTIME_IDS = ["zcode", "codeagent", "deepseek"] as const
export type WindowsRuntimeId = typeof WINDOWS_RUNTIME_IDS[number]

/** PowerShell 5.1 的 -EncodedCommand 固定是 UTF-16LE，不是 UTF-8。 */
export function encodePowerShell(script: string): string { return Buffer.from(script, "utf16le").toString("base64") }

/** 检测脚本没有调用方数据；长内容以进程内 gzip 载荷避免 cmd 约 8K 命令行限制。 */
export function powershellRemoteCommand(script: string): string {
  const prefix = "powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand "
  const direct = encodePowerShell(script)
  if (direct.length <= 7000) return `${prefix}${direct}`
  const payload = gzipSync(Buffer.from(script, "utf8"), { level: 9 }).toString("base64")
  const bootstrap = `$ErrorActionPreference='Stop'
$SmbotBytes=[Convert]::FromBase64String($env:SMBOT_ACP_GZIP)
Remove-Item Env:SMBOT_ACP_GZIP
$SmbotMemory=[System.IO.MemoryStream]::new($SmbotBytes)
$SmbotStream=[System.IO.Compression.GzipStream]::new($SmbotMemory,[System.IO.Compression.CompressionMode]::Decompress)
$SmbotReader=[System.IO.StreamReader]::new($SmbotStream,[System.Text.Encoding]::UTF8)
$SmbotSource=$SmbotReader.ReadToEnd()
$SmbotReader.Dispose()
$SmbotStream.Dispose()
$SmbotMemory.Dispose()
Invoke-Expression $SmbotSource`
  return `cmd.exe /D /V:OFF /S /C "set SMBOT_ACP_GZIP=${payload}&& powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${encodePowerShell(bootstrap)}"`
}

const RUNTIME_COMMON = String.raw`
$ErrorActionPreference = 'Stop'
$SmbotUtf8 = New-Object System.Text.UTF8Encoding($false)
try {
  [Console]::InputEncoding = $SmbotUtf8
  [Console]::OutputEncoding = $SmbotUtf8
  $OutputEncoding = $SmbotUtf8
} catch { }
function Test-SmbotFile([string]$Path) {
  try {
    if ([string]::IsNullOrWhiteSpace($Path)) { return $false }
    if (-not [System.IO.Path]::IsPathRooted($Path)) { return $false }
    return [System.IO.File]::Exists($Path)
  } catch { return $false }
}
function Get-SmbotFirstFile([object[]]$Candidates) {
  foreach ($Candidate in $Candidates) { if (Test-SmbotFile $Candidate) { return $Candidate } }
  return $null
}
function Get-SmbotCommandFile([string]$Name) {
  $Command = Get-Command $Name -CommandType Application -ErrorAction SilentlyContinue
  if ($null -ne $Command -and (Test-SmbotFile $Command.Source)) { return $Command.Source }
  return $null
}
function Get-SmbotNpmRoots {
  $Roots = New-Object 'System.Collections.Generic.List[string]'
  $Candidates = @('C:\nvm4w\nodejs')
  if (-not [string]::IsNullOrWhiteSpace($env:NVM_SYMLINK)) { $Candidates += $env:NVM_SYMLINK }
  if (-not [string]::IsNullOrWhiteSpace($env:APPDATA)) { try { $Candidates += (Join-Path $env:APPDATA 'npm') } catch { } }
  if (-not [string]::IsNullOrWhiteSpace($env:ProgramFiles)) { try { $Candidates += (Join-Path $env:ProgramFiles 'nodejs') } catch { } }
  $NodeOnPath = Get-SmbotCommandFile 'node.exe'
  if ($null -ne $NodeOnPath) { try { $Candidates += (Split-Path -Parent $NodeOnPath) } catch { } }
  foreach ($Candidate in $Candidates) {
    if (-not [string]::IsNullOrWhiteSpace($Candidate) -and -not $Roots.Contains($Candidate)) { $Roots.Add($Candidate) }
  }
  return $Roots.ToArray()
}
function Get-SmbotPackageEntry([string[]]$Roots, [string]$Relative) {
  foreach ($Root in $Roots) {
    if ([string]::IsNullOrWhiteSpace($Root)) { continue }
    try { $Entry = Join-Path (Join-Path $Root 'node_modules') $Relative } catch { continue }
    if (Test-SmbotFile $Entry) { return $Entry }
  }
  return $null
}
function Get-SmbotNode([string[]]$Roots) {
  $Candidates = @()
  foreach ($Root in $Roots) {
    if ([string]::IsNullOrWhiteSpace($Root)) { continue }
    try { $Candidates += (Join-Path $Root 'node.exe') } catch { }
  }
  $Candidates += (Get-SmbotCommandFile 'node.exe')
  return Get-SmbotFirstFile $Candidates
}
# 注册表、快捷方式和进程均属不可信输入；只接受带盘符且可安全写入 cmd 的绝对路径。
function Get-SmbotDiscoveredPath([string]$Value) {
  if ([string]::IsNullOrWhiteSpace($Value)) { return $null }
  try {
    if ($Value -match '[\x00-\x1f]') { return $null }
    $Value = [Environment]::ExpandEnvironmentVariables($Value.Trim())
    if ($Value.StartsWith('"')) {
      $Quote = $Value.IndexOf('"', 1)
      if ($Quote -lt 2) { return $null }
      $Suffix = $Value.Substring($Quote + 1).Trim()
      if ($Suffix.Length -gt 0 -and $Suffix -notmatch '^,\s*-?\d+$') { return $null }
      $Value = $Value.Substring(1, $Quote - 1)
    } else {
      $Value = [regex]::Replace($Value, ',\s*-?\d+\s*$', '')
    }
    $Value = $Value.Trim()
    if ($Value -notmatch '^[A-Za-z]:[\\/]' -or $Value -match '[\x00-\x1f"<>|?*]') { return $null }
    return $Value
  } catch { return $null }
}
function Get-SmbotCandidateRoots([object[]]$Candidates) {
  $Roots = @()
  foreach ($Candidate in $Candidates) {
    try {
      $Roots += $Candidate
      $Root = $Candidate
      if (-not [string]::IsNullOrWhiteSpace([System.IO.Path]::GetExtension($Candidate))) {
        $Root = Split-Path -Parent $Candidate
        if (-not [string]::IsNullOrWhiteSpace($Root)) { $Roots += $Root }
      }
      if ((Split-Path -Leaf $Root) -eq 'bin') { $Roots += (Split-Path -Parent $Root) }
    } catch { }
  }
  return $Roots
}
function Get-SmbotRegistryRoots([string]$DisplayName) {
  $Candidates = @()
  foreach ($RegistryPath in @(
    'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
    'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
    'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall'
  )) {
    try {
      $Items = @(Get-ItemProperty -Path ($RegistryPath + '\*') -ErrorAction SilentlyContinue)
      foreach ($Item in $Items) {
        if ([string]$Item.DisplayName -notlike $DisplayName) { continue }
        $Candidate = Get-SmbotDiscoveredPath ([string]$Item.InstallLocation)
        if ($null -eq $Candidate) { $Candidate = Get-SmbotDiscoveredPath ([string]$Item.DisplayIcon) }
        if ($null -ne $Candidate) { $Candidates += $Candidate }
      }
    } catch { }
  }
  return Get-SmbotCandidateRoots $Candidates
}
function Get-SmbotShortcutRoots([string]$FileName) {
  $Candidates = @()
  $MenuRoots = @()
  if (-not [string]::IsNullOrWhiteSpace($env:APPDATA)) { $MenuRoots += (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs') }
  if (-not [string]::IsNullOrWhiteSpace($env:ProgramData)) { $MenuRoots += (Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs') }
  if ($MenuRoots.Count -eq 0) { return @() }
  try { $Shell = New-Object -ComObject WScript.Shell } catch { return @() }
  foreach ($MenuRoot in $MenuRoots) {
    try { $Links = @(Get-ChildItem -LiteralPath $MenuRoot -Filter $FileName -Recurse -File -ErrorAction SilentlyContinue) } catch { continue }
    foreach ($Link in $Links) {
      try {
        $Target = Get-SmbotDiscoveredPath ([string]$Shell.CreateShortcut($Link.FullName).TargetPath)
        if ($null -ne $Target) { $Candidates += $Target }
      } catch { }
    }
  }
  return Get-SmbotCandidateRoots $Candidates
}
function Get-SmbotProcessRoots([string]$ProcessName) {
  $Candidates = @()
  try { $Processes = @(Get-Process -Name $ProcessName -ErrorAction SilentlyContinue) } catch { return @() }
  foreach ($Process in $Processes) {
    try {
      $Candidate = Get-SmbotDiscoveredPath ([string]$Process.Path)
      if ($null -ne $Candidate) { $Candidates += $Candidate }
    } catch { }
  }
  return Get-SmbotCandidateRoots $Candidates
}
# 第 2 层按注册表、快捷方式、进程排序，首个通过运行时文件校验的候选即返回。
function Resolve-SmbotDiscovered([string]$DisplayName, [string]$ShortcutName, [string]$ProcessName, [scriptblock]$Resolver) {
  for ($Source = 0; $Source -lt 3; $Source++) {
    try {
      if ($Source -eq 0) { $Roots = @(Get-SmbotRegistryRoots $DisplayName) }
      elseif ($Source -eq 1) { $Roots = @(Get-SmbotShortcutRoots $ShortcutName) }
      else { $Roots = @(Get-SmbotProcessRoots $ProcessName) }
    } catch { $Roots = @() }
    foreach ($Root in $Roots) {
      try { $Result = & $Resolver $Root } catch { $Result = $null }
      if ($null -ne $Result) { return $Result }
    }
  }
  return $null
}
function Get-SmbotZcodeBin {
  $OnPath = Get-SmbotCommandFile 'zcode.exe'
  if ($null -ne $OnPath) { return $OnPath }
  $Candidates = @()
  if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) { try { $Candidates += (Join-Path $env:LOCALAPPDATA 'Programs\ZCode\resources\glm\zcode.cjs') } catch { } }
  if (-not [string]::IsNullOrWhiteSpace($env:ProgramFiles)) { try { $Candidates += (Join-Path $env:ProgramFiles 'ZCode\resources\glm\zcode.cjs') } catch { } }
  return Get-SmbotFirstFile $Candidates
}
function Get-SmbotZcodeFromRoot([string]$Root) {
  try { $Entry = Join-Path $Root 'resources\glm\zcode.cjs' } catch { return $null }
  if (Test-SmbotFile $Entry) { return $Entry }
  return $null
}
function Get-SmbotCodeagentRoots {
  $Roots = New-Object 'System.Collections.Generic.List[string]'
  $Candidates = @()
  if (-not [string]::IsNullOrWhiteSpace($env:CLI_INSTALL_DIR)) { $Candidates += $env:CLI_INSTALL_DIR }
  if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) { try { $Candidates += (Join-Path $env:LOCALAPPDATA 'Programs\CodeAgentCLI') } catch { } }
  if (-not [string]::IsNullOrWhiteSpace($env:ProgramFiles)) { try { $Candidates += (Join-Path $env:ProgramFiles 'CodeAgentCLI') } catch { } }
  $Wrapper = Get-SmbotCommandFile 'codeagent.bat'
  if ($null -ne $Wrapper) { try { $Roots.Add((Split-Path -Parent $Wrapper)) } catch { } }
  foreach ($Candidate in $Candidates) {
    if (-not [string]::IsNullOrWhiteSpace($Candidate) -and -not $Roots.Contains($Candidate)) { $Roots.Add($Candidate) }
  }
  return $Roots.ToArray()
}
function Get-SmbotCodeagentRuntime([object[]]$Roots) {
  foreach ($Root in $Roots) {
    try {
      $Bin = Join-Path $Root 'bin'
      $Exe = Get-SmbotFirstFile @((Join-Path $Bin 'codeagentcli.exe'), (Join-Path $Bin 'codeagent-launcher.exe'))
      if ($null -ne $Exe) {
        return @{ File = $Exe; Arguments = @('--acp'); InstallDir = $Root; CertFile = (Join-Path $Root 'custom\cert.pem') }
      }
    } catch { }
  }
  return $null
}
function Get-SmbotDeepseekDesktop([object[]]$Candidates) {
  foreach ($Candidate in $Candidates) {
    try {
      $Desktop = $Candidate
      if ([System.IO.Path]::GetFileName($Candidate) -ne 'DeepSeek Harness.exe') { $Desktop = Join-Path $Candidate 'DeepSeek Harness.exe' }
      if (Test-SmbotFile $Desktop) {
        $Asar = Join-Path (Split-Path -Parent $Desktop) 'resources\app.asar'
        if (Test-SmbotFile $Asar) { return $Desktop }
      }
    } catch { }
  }
  return $null
}
`

const RESOLVER_ZCODE = String.raw`
  if ($Id -eq 'zcode') {
    $Node = Get-SmbotNode $NpmRoots
    if ($null -eq $Node) { $script:SmbotMissingCode = 'node'; return $null }
    $Entry = Get-SmbotPackageEntry $NpmRoots 'zcode-acp-server\dist\cli.js'
    if ($null -eq $Entry) { $script:SmbotMissingCode = 'package'; return $null }
    $ZcodeBin = Get-SmbotZcodeBin
    if ($null -eq $ZcodeBin) {
      $ZcodeBin = Resolve-SmbotDiscovered 'ZCode*' '*ZCode*.lnk' '*zcode*' { param($Root) Get-SmbotZcodeFromRoot $Root }
    }
    return @{ File = $Node; Arguments = @($Entry, 'server'); ZcodeBin = $ZcodeBin }
  }
`
const RESOLVER_CODEAGENT = String.raw`
  if ($Id -eq 'codeagent') {
    $Runtime = Get-SmbotCodeagentRuntime (Get-SmbotCodeagentRoots)
    if ($null -eq $Runtime) {
      $Runtime = Resolve-SmbotDiscovered '*CodeAgentCLI*' '*CodeAgentCLI*.lnk' '*codeagentcli*' { param($Root) Get-SmbotCodeagentRuntime $Root }
    }
    if ($null -eq $Runtime) { $script:SmbotMissingCode = 'app' }
    return $Runtime
  }
`
const RESOLVER_DEEPSEEK = String.raw`
  if ($Id -eq 'deepseek') {
    $Entry = Get-SmbotPackageEntry $NpmRoots '@openma\deepseek-harness-acp\dist\bin.js'
    if ($null -eq $Entry) { $Entry = Get-SmbotPackageEntry $NpmRoots 'zcode-acp-server\node_modules\@openma\deepseek-harness-acp\dist\bin.js' }
    if ($null -eq $Entry) { $script:SmbotMissingCode = 'package'; return $null }
    $DesktopCandidates = @()
    if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) { try { $DesktopCandidates += (Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\DeepSeek Harness.exe') } catch { } }
    if (-not [string]::IsNullOrWhiteSpace($env:ProgramFiles)) { try { $DesktopCandidates += (Join-Path $env:ProgramFiles 'DeepSeek Harness\DeepSeek Harness.exe') } catch { } }
    $Desktop = Get-SmbotDeepseekDesktop $DesktopCandidates
    if ($null -eq $Desktop) {
      $Desktop = Resolve-SmbotDiscovered '*DeepSeek Harness*' '*DeepSeek Harness*.lnk' '*DeepSeek Harness*' { param($Root) Get-SmbotDeepseekDesktop $Root }
    }
    if ($null -eq $Desktop) { $script:SmbotMissingCode = 'desktop'; return $null }
    $Asar = Join-Path (Split-Path -Parent $Desktop) 'resources\app.asar'
    return @{ File = $Desktop; Arguments = @($Entry, '--dsh-path', (Join-Path $Asar 'dsh')); Electron = $true }
  }
`

function runtimeResolver(id?: WindowsRuntimeId): string {
  const branches = id === undefined
    ? [RESOLVER_ZCODE, RESOLVER_CODEAGENT, RESOLVER_DEEPSEEK]
    : [id === "zcode" ? RESOLVER_ZCODE : id === "codeagent" ? RESOLVER_CODEAGENT : RESOLVER_DEEPSEEK]
  return `${RUNTIME_COMMON}
function Resolve-SmbotRuntime([string]$Id) {
  $script:SmbotMissingCode = ''
  $NpmRoots = @(Get-SmbotNpmRoots)
${branches.join("\n")}
  return $null
}
`
}

/** 固定 marker、home、三个 id:ok/id:missing[:原因]；路径允许空格和中文。 */
export function windowsInspectCommand(): string {
  const source = `${runtimeResolver()}
$HomeDirectory = [Environment]::GetFolderPath([Environment+SpecialFolder]::UserProfile)
[Console]::Out.WriteLine('${WINDOWS_INSPECT_MARKER}')
[Console]::Out.WriteLine([string]$HomeDirectory)
foreach ($RuntimeId in @('${WINDOWS_RUNTIME_IDS.join("', '")}')) {
  $Runtime = Resolve-SmbotRuntime $RuntimeId
  if ($null -eq $Runtime) {
    $MissingLine = $RuntimeId + ':missing'
    if ($script:SmbotMissingCode -match '^(node|package|app|desktop)$') { $MissingLine += ':' + $script:SmbotMissingCode }
    [Console]::Out.WriteLine($MissingLine)
  } else { [Console]::Out.WriteLine($RuntimeId + ':ok') }
}
[Console]::Out.WriteLine('${WINDOWS_INSPECT_MARKER}')
`
  return powershellRemoteCommand(source)
}

const CMD_WRITER = String.raw`
$Runtime = Resolve-SmbotRuntime '__SMBOT_RUNTIME_ID__'
$CmdFile = Join-Path $env:TEMP '__SMBOT_CMD_FILE__'
$ShimFile = Join-Path $env:TEMP '__SMBOT_SHIM_FILE__'
function ConvertTo-CmdSetValue([string]$Value) {
  return $Value.Replace('^', '^^').Replace('&', '^&').Replace('(', '^(').Replace(')', '^)').Replace('%', '%%')
}
function ConvertTo-CmdArgument([string]$Value) {
  if ($Value -eq 'server' -or $Value.StartsWith('--')) { return $Value }
  return '"' + $Value.Replace('%', '%%') + '"'
}
$Lines = New-Object 'System.Collections.Generic.List[string]'
$Lines.Add('@echo off')
$Lines.Add('set SMBOT_ACP_GZIP=')
$Lines.Add('chcp 65001 >nul')
if ($null -eq $Runtime) {
  $Lines.Add('exit 127')
} else {
  if ($Runtime.ContainsKey('ZcodeBin')) {
    if ($null -eq $Runtime.ZcodeBin) { $Lines.Add('set ZCODE_BIN=') }
    else { $Lines.Add('set ZCODE_BIN=' + (ConvertTo-CmdSetValue $Runtime.ZcodeBin)) }
  }
  if ($Runtime.ContainsKey('InstallDir')) {
    $Lines.Add('set CLI_INSTALL_DIR=' + (ConvertTo-CmdSetValue $Runtime.InstallDir))
    if (Test-SmbotFile $Runtime.CertFile) {
      $Lines.Add('set NODE_EXTRA_CA_CERTS=' + (ConvertTo-CmdSetValue $Runtime.CertFile))
      $Lines.Add('set SSL_CERT_FILE=' + (ConvertTo-CmdSetValue $Runtime.CertFile))
    }
    $Lines.Add('set HTTP_PROXY=')
    $Lines.Add('set HTTPS_PROXY=')
    $Lines.Add('set http_proxy=')
    $Lines.Add('set https_proxy=')
  }
  if ($Runtime.ContainsKey('Electron')) {
    $Lines.Add('set ELECTRON_RUN_AS_NODE=1')
    $ShimLines = @(
      'const util = require("node:util")',
      'for (const name of ["log", "info", "warn", "error", "debug"]) {',
      '  console[name] = (...args) => process.stderr.write(util.format(...args) + "\n")',
      '}'
    )
    [System.IO.File]::WriteAllLines($ShimFile, $ShimLines, [System.Text.UTF8Encoding]::new($false))
  }
  $Parts = New-Object 'System.Collections.Generic.List[string]'
  $Parts.Add((ConvertTo-CmdArgument ([string]$Runtime.File)))
  if ($Runtime.ContainsKey('Electron')) {
    $Parts.Add('--require')
    $Parts.Add((ConvertTo-CmdArgument $ShimFile))
  }
  foreach ($Argument in $Runtime.Arguments) { $Parts.Add((ConvertTo-CmdArgument ([string]$Argument))) }
  $Lines.Add([string]::Join(' ', $Parts.ToArray()))
}
$Lines.Add('set SMBOT_EXIT=%ERRORLEVEL%')
function ConvertTo-PsLiteral([string]$Value) { return "'" + $Value.Replace("'", "''") + "'" }
$CleanupPaths = ConvertTo-PsLiteral $CmdFile
if ($null -ne $Runtime -and $Runtime.ContainsKey('Electron')) { $CleanupPaths += ',' + (ConvertTo-PsLiteral $ShimFile) }
$CleanupScript = 'Start-Sleep -Seconds 1; Remove-Item -LiteralPath ' + $CleanupPaths + ' -Force -ErrorAction SilentlyContinue'
$CleanupEncoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($CleanupScript))
$CreateScript = '$Startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly; $Startup.ShowWindow = 0; Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=' + (ConvertTo-PsLiteral "powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand $CleanupEncoded") + '; ProcessStartup=$Startup} | Out-Null'
$CreateEncoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($CreateScript))
$Lines.Add('powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ' + $CreateEncoded)
$Lines.Add('exit %SMBOT_EXIT%')
[System.IO.File]::WriteAllLines($CmdFile, $Lines.ToArray(), [System.Text.UTF8Encoding]::new($false))
`

const quote = (value: string): string => `"${value}"`
function appendCmdFile(remote: string, file: string): string {
  const suffix = `& cmd.exe /D /V:OFF /S /C ${quote(`%TEMP%\\${file}`)}`
  if (remote.startsWith("cmd.exe /D /V:OFF /S /C")) return `${remote.slice(0, -1)}${suffix.replaceAll('"', '""')}"`
  return `cmd.exe /D /V:OFF /S /C "${`${remote}${suffix}`.replaceAll('"', '""')}"`
}

export function windowsLaunchCommand(id: string): string | null {
  if (!(WINDOWS_RUNTIME_IDS as readonly string[]).includes(id)) return null
  const file = `smbot-acp-${id}-${randomUUID()}.cmd`
  const source = `${runtimeResolver(id as WindowsRuntimeId)}\n${CMD_WRITER
    .replace("__SMBOT_RUNTIME_ID__", id)
    .replace("__SMBOT_CMD_FILE__", file)
    .replace("__SMBOT_SHIM_FILE__", file.replace(/\.cmd$/, ".cjs"))}`
  return appendCmdFile(powershellRemoteCommand(source), file)
}

