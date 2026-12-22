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
$desktop=[Environment]::GetFolderPath('Desktop')
$link=(New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $desktop 'SMBot-Island.lnk'))
$link.TargetPath=$exe
$link.Arguments='"'+(Join-Path $dir 'main.cjs')+'"'
$link.WorkingDirectory=$dir
$link.Save()
if (!(Test-Path (Join-Path $root 'startup-off'))) {
  try {
    $startup=[Environment]::GetFolderPath('Startup')
    $auto=(New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $startup 'SMBot-Island.lnk'))
    $auto.TargetPath=$exe
    $auto.Arguments=$link.Arguments+' --background'
    $auto.WorkingDirectory=$dir
    $auto.Save()
  } catch { Write-Warning 'Startup shortcut unavailable. Please use the desktop shortcut.' }
}
if ($mode -ne 'update') { Start-Process -FilePath $exe -ArgumentList $link.Arguments }
