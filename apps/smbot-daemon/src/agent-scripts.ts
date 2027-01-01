/**
 * Windows ACP 运行时的定位脚本（从 `apps/smbot/src/agent/acp/windows.ts` 迁入）。
 *
 * 平台侧以前通过 SSH 在目标机上跑这些脚本；现在 Daemon 就在目标机上，直接以
 * `powershell.exe -EncodedCommand` 执行。每个预设提供固定定位分支，输出以下内容：
 *   - inspect：固定 marker + `home` + 每个预设的 `id:ok` / `id:missing[:原因]`（与平台原格式一致）；
 *   - resolve：单个预设的运行时事实（可执行文件、参数、需要设置/清空的环境变量）；
 *   - install：用定位到的 node 执行 `npm install -g <包>`。
 *
 * 为什么不复用 `windowsLaunchCommand`：那条路径写 .cmd 再用 cmd.exe 启动，而 Daemon 要求
 * `shell:false` 直接拉起原生可执行文件。环境变量语义仍按原 `CMD_WRITER` 逐条对应。
 */
import { ACP_PRESETS, ACP_PRESET_IDS, isAcpPresetId, type AcpPresetId } from "../../smbot/src/agent/acp/presets.js"
import { gzipSync } from "node:zlib"

export const WINDOWS_INSPECT_MARKER = "__SMBOT_ACP_ENV__"
export const WINDOWS_RESOLVE_MARKER = "__SMBOT_ACP_RUNTIME__"
export const WINDOWS_NPM_MISSING_MARKER = "__SMBOT_NPM_MISSING__"
export const WINDOWS_RUNTIME_IDS = ACP_PRESET_IDS
export type WindowsRuntimeId = AcpPresetId
export const isWindowsRuntimeId = isAcpPresetId

/** PowerShell 5.1 的 -EncodedCommand 固定是 UTF-16LE，不是 UTF-8。 */
export function encodePowerShell(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64")
}

/**
 * CreateProcess 的命令行上限是 32767 个 UTF-16 单元；base64 后长度约是脚本字节数的 2.67 倍，
 * 所以 24000 字符以内的编码命令可以直接传，更长的走 gzip 载荷 + 短引导脚本。
 */
const DIRECT_ENCODED_LIMIT = 24_000

export interface PowerShellInvocation {
  file: string
  args: string[]
  env: NodeJS.Dict<string>
}

export function powerShellInvocation(script: string, env: NodeJS.Dict<string> = process.env): PowerShellInvocation {
  const prefix = ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand"]
  const direct = encodePowerShell(script)
  if (direct.length <= DIRECT_ENCODED_LIMIT) return { file: "powershell.exe", args: [...prefix, direct], env }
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
  return { file: "powershell.exe", args: [...prefix, encodePowerShell(bootstrap)], env: { ...env, SMBOT_ACP_GZIP: payload } }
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
  if ($null -ne $OnPath) {
    # A desktop installation on PATH can also be named zcode.exe. Never launch its GUI.
    $Root = Split-Path -Parent $OnPath
    $Embedded = Get-SmbotZcodeFromRoot $Root
    if ($null -ne $Embedded) { return $Embedded }
    if (-not (Test-SmbotFile (Join-Path $Root 'resources\app.asar'))) { return $OnPath }
  }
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
    if ($null -eq $ZcodeBin) { $script:SmbotMissingCode = 'app'; return $null }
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

const RESOLVER_CODEX = String.raw`
  if ($Id -eq 'codex') {
    $Node = Get-SmbotNode $NpmRoots
    if ($null -eq $Node) { $script:SmbotMissingCode = 'node'; return $null }
    $Entry = Get-SmbotPackageEntry $NpmRoots '@agentclientprotocol\codex-acp\dist\index.js'
    if ($null -eq $Entry) { $script:SmbotMissingCode = 'package'; return $null }
    return @{ File = $Node; Arguments = @($Entry) }
  }
`

const RESOLVERS: Record<WindowsRuntimeId, string> = {
  zcode: RESOLVER_ZCODE,
  codeagent: RESOLVER_CODEAGENT,
  deepseek: RESOLVER_DEEPSEEK,
  codex: RESOLVER_CODEX,
}

function runtimeResolver(id?: WindowsRuntimeId): string {
  const branches = id === undefined ? WINDOWS_RUNTIME_IDS.map(key => RESOLVERS[key]) : [RESOLVERS[id]]
  return `${RUNTIME_COMMON}
function Resolve-SmbotRuntime([string]$Id) {
  $script:SmbotMissingCode = ''
  $NpmRoots = @(Get-SmbotNpmRoots)
${branches.join("\n")}
  return $null
}
`
}

/** 固定 marker、home、各预设 id:ok/id:missing[:原因]；路径允许空格和中文。 */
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
  } else {
    $Source = ''
    if ($RuntimeId -eq 'codex') { $Source = ':adapter' }
    if ($RuntimeId -eq 'deepseek') { $Source = ':mixed' }
    if ($RuntimeId -eq 'zcode') {
      if ($Runtime.ZcodeBin -like '*.cjs') { $Source = ':mixed' } else { $Source = ':cli' }
    }
    [Console]::Out.WriteLine($RuntimeId + ':ok' + $Source)
  }
}
[Console]::Out.WriteLine('${WINDOWS_INSPECT_MARKER}')
`
  return source
}

/**
 * 单个预设的运行时事实。`arg=` 可重复且保序；`zcodebin`/`installdir`/`certfile`/`electron`
 * 只在哈希表里真的存在该键时输出，用来区分「空值」与「不适用」。
 */
export function windowsResolveCommand(id: WindowsRuntimeId): string {
  return `${runtimeResolver(id)}
$Runtime = Resolve-SmbotRuntime '${id}'
[Console]::Out.WriteLine('${WINDOWS_RESOLVE_MARKER}')
if ($null -eq $Runtime) {
  [Console]::Out.WriteLine('missing=' + [string]$script:SmbotMissingCode)
} else {
  [Console]::Out.WriteLine('file=' + [string]$Runtime.File)
  foreach ($Argument in $Runtime.Arguments) { [Console]::Out.WriteLine('arg=' + [string]$Argument) }
  if ($Runtime.ContainsKey('ZcodeBin')) {
    if ($null -eq $Runtime.ZcodeBin) { [Console]::Out.WriteLine('zcodebin=') }
    else { [Console]::Out.WriteLine('zcodebin=' + [string]$Runtime.ZcodeBin) }
  }
  if ($Runtime.ContainsKey('InstallDir')) {
    [Console]::Out.WriteLine('installdir=' + [string]$Runtime.InstallDir)
    if (Test-SmbotFile $Runtime.CertFile) { [Console]::Out.WriteLine('certfile=' + [string]$Runtime.CertFile) }
  }
  if ($Runtime.ContainsKey('Electron')) { [Console]::Out.WriteLine('electron=1') }
}
[Console]::Out.WriteLine('${WINDOWS_RESOLVE_MARKER}')
`
}

/** 只允许预设指定的 Codex 精确版本，其他包仍然只接受普通 npm 包名。 */
const PACKAGE_NAME_RE = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i

export function windowsNpmInstallCommand(packages: readonly string[]): string {
  const escaped = packages.map((name) => {
    if (name !== ACP_PRESETS.codex.packages[0] && !PACKAGE_NAME_RE.test(name)) throw new Error(`非法的 npm 包名: ${name}`)
    return `'${name.replace(/'/g, "''")}'`
  })
  return `${RUNTIME_COMMON}
$NpmRoots = @(Get-SmbotNpmRoots)
$Node = Get-SmbotNode $NpmRoots
if ($null -eq $Node) { [Console]::Out.WriteLine('${WINDOWS_NPM_MISSING_MARKER}'); exit 127 }
$NpmCli = Join-Path (Split-Path -Parent $Node) 'node_modules\\npm\\bin\\npm-cli.js'
if (-not (Test-SmbotFile $NpmCli)) {
  $Wrapper = Get-SmbotCommandFile 'npm.cmd'
  if ($null -eq $Wrapper) { [Console]::Out.WriteLine('${WINDOWS_NPM_MISSING_MARKER}'); exit 127 }
  $NpmCli = Join-Path (Split-Path -Parent $Wrapper) 'node_modules\\npm\\bin\\npm-cli.js'
}
if (-not (Test-SmbotFile $NpmCli)) { [Console]::Out.WriteLine('${WINDOWS_NPM_MISSING_MARKER}'); exit 127 }
& $Node $NpmCli install -g ${escaped.join(" ")}
exit $LASTEXITCODE
`
}

/**
 * DeepSeek Harness 桌面端是 Electron：`console.*` 会写 stdout，把 ACP 帧冲散。
 * 用 `--require` 注入这段 shim 把 console 改到 stderr（与平台原 CMD_WRITER 行为一致）。
 */
export const ELECTRON_CONSOLE_SHIM = [
  "const util = require(\"node:util\")",
  "for (const name of [\"log\", \"info\", \"warn\", \"error\", \"debug\"]) {",
  "  console[name] = (...args) => process.stderr.write(util.format(...args) + \"\\n\")",
  "}",
  "",
].join("\n")
