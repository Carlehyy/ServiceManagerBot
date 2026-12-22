param([string]$origin,[string]$mode,[string]$archive)
# SMBOT-UPDATE @UPDATE@
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
function Show-Stage($message) {
  if ($mode -ne 'update') { Write-Host $message }
}
$base="$origin/api/island/@TARGET@"
$root=Join-Path $env:LOCALAPPDATA 'SMBot-Island'
$dir=Join-Path $root ('build-@VERSION@-'+[guid]::NewGuid())
New-Item -ItemType Directory -Force $dir | Out-Null
function Get-IslandFile($name,$expected) {
  $out=Join-Path $dir $name
  if ($name -eq 'runtime.zip' -and $archive) {
    Move-Item -LiteralPath $archive -Destination $out
  } elseif ($name -eq 'runtime.zip' -and $mode -ne 'update' -and (Test-Path "$env:SystemRoot\System32\curl.exe")) {
    & "$env:SystemRoot\System32\curl.exe" -fS --progress-bar --max-time 600 "$base/$name" -o $out
    if ($LASTEXITCODE -ne 0) { throw 'SMBot download failed' }
  } else {
    if ($mode -ne 'update') { $ProgressPreference='Continue' }
    Invoke-WebRequest -UseBasicParsing "$base/$name" -OutFile $out
  }
  if ($name -eq 'runtime.zip') { Show-Stage '[3/5] 正在校验安装包…' }
  if ((Get-FileHash -Algorithm SHA256 $out).Hash -ne $expected) { throw 'Invalid download' }
}
try {
Show-Stage '[1/5] 正在下载并校验 SMBot…'
Get-IslandFile main.cjs '@MAIN@'
Show-Stage '[2/5] 正在下载运行环境…'
Get-IslandFile runtime.zip '@RUNTIME@'
$zip=Join-Path $dir 'runtime.zip'
Show-Stage '[4/5] 正在解压安装包…'
Expand-Archive -Path $zip -DestinationPath $dir
Remove-Item $zip
Set-Content -Encoding Ascii -Path (Join-Path $dir 'origin') -Value $origin
Rename-Item -LiteralPath (Join-Path $dir 'electron.exe') -NewName 'SMBot.exe'
$exe=Join-Path $dir 'SMBot.exe'
} catch {
  Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue
  throw
}
Show-Stage '[5/5] 正在创建启动入口…'
$arguments='"'+(Join-Path $dir 'main.cjs')+'"'
$shortcuts=New-Object -ComObject WScript.Shell
function Remove-LegacyShortcut($folder,$legacy) {
  $old=Join-Path $folder $legacy
  if (Test-Path -LiteralPath $old) {
    $target=$shortcuts.CreateShortcut($old).TargetPath
    if ($target.StartsWith(($root+'\build-'),[StringComparison]::OrdinalIgnoreCase) -and [IO.Path]::GetFileName($target) -eq 'electron.exe') { Remove-Item -LiteralPath $old }
  }
}
function Set-IslandShortcut($folder,$legacy) {
  $link=$shortcuts.CreateShortcut((Join-Path $folder 'SMBot.lnk'))
  if ($link.TargetPath -and !$link.TargetPath.StartsWith(($root+'\build-'),[StringComparison]::OrdinalIgnoreCase)) {
    throw 'The SMBot shortcut already belongs to another application.'
  }
  $link.TargetPath=$exe
  $link.Arguments=$arguments
  $link.WorkingDirectory=$dir
  $link.Save()
  Remove-LegacyShortcut $folder $legacy
}
# Spell the Chinese app name with code points for Windows PowerShell 5.1 on non-UTF8 systems.
$name=-join [char[]](0x7075,0x52A8,0x5C9B)
$programs=[Environment]::GetFolderPath('Programs')
$desktop=[Environment]::GetFolderPath('DesktopDirectory')
$menuReady=$false
try {
  Set-IslandShortcut $programs ($name+' SMBot-Island.lnk')
  $menuReady=$true
} catch { Write-Warning 'Start menu shortcut unavailable. Use the desktop shortcut.' }
try {
  Set-IslandShortcut $desktop 'SMBot-Island.lnk'
} catch {
  if (!$menuReady) { throw }
  Write-Warning 'Desktop shortcut unavailable. Use the Start menu.'
}
if (!(Test-Path (Join-Path $root 'startup-off'))) {
  try {
    $startup=[Environment]::GetFolderPath('Startup')
    $auto=(New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $startup 'SMBot.lnk'))
    $auto.TargetPath=$exe
    $auto.Arguments=$arguments+' --background'
    $auto.WorkingDirectory=$dir
    $auto.Save()
    Remove-LegacyShortcut $startup 'SMBot-Island.lnk'
  } catch { Write-Warning 'Startup shortcut unavailable. Please use the desktop shortcut.' }
}
if ($mode -ne 'update') {
  Start-Process -FilePath $exe -ArgumentList $arguments
  Write-Host 'SMBot 安装完成，正在启动。关闭窗口后，可从任务栏右侧托盘恢复。'
  if ($menuReady) { Write-Host '彻底退出后，按 Win 键搜索 SMBot。' }
} else {
  Write-Output ('SMBOT_BUILD='+(Split-Path $dir -Leaf))
}
