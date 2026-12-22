param([string]$origin,[string]$mode)
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$base="$origin/api/island/@TARGET@"
$root=Join-Path $env:LOCALAPPDATA 'SMBot-Island'
$dir=Join-Path $root ('build-@VERSION@-'+[guid]::NewGuid())
New-Item -ItemType Directory -Force $dir | Out-Null
function Get-IslandFile($name,$expected) {
  $out=Join-Path $dir $name
  Invoke-WebRequest -UseBasicParsing "$base/$name" -OutFile $out
  if ((Get-FileHash -Algorithm SHA256 $out).Hash -ne $expected) { throw 'Invalid download' }
}
Get-IslandFile main.cjs '@MAIN@'
Get-IslandFile runtime.zip '@RUNTIME@'
$zip=Join-Path $dir 'runtime.zip'
Expand-Archive -Path $zip -DestinationPath $dir
Remove-Item $zip
Set-Content -Encoding Ascii -Path (Join-Path $dir 'origin') -Value $origin
$exe=Join-Path $dir 'electron.exe'
$arguments='"'+(Join-Path $dir 'main.cjs')+'"'
$shortcuts=New-Object -ComObject WScript.Shell
function Set-IslandShortcut($folder,$name) {
  $link=$shortcuts.CreateShortcut((Join-Path $folder $name))
  $link.TargetPath=$exe
  $link.Arguments=$arguments
  $link.WorkingDirectory=$dir
  $link.Save()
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
    $auto=(New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $startup 'SMBot-Island.lnk'))
    $auto.TargetPath=$exe
    $auto.Arguments=$arguments+' --background'
    $auto.WorkingDirectory=$dir
    $auto.Save()
  } catch { Write-Warning 'Startup shortcut unavailable. Please use the desktop shortcut.' }
}
if ($mode -ne 'update') { Start-Process -FilePath $exe -ArgumentList $arguments }
