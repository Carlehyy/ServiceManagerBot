#requires -Version 5.1
# Standalone Windows tests. All directory creation and ACL changes are confined
# to a disposable fixture. Run once under powershell.exe and once under pwsh.
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw 'Windows only' }
$checker = Join-Path $PSScriptRoot 'assistant-pilot-volume.ps1'

function Assert-PilotVolume {
    param([string]$Target, [switch]$Create, [string]$Reject)
    $stderr = [Console]::Error
    $diagnostics = [IO.StringWriter]::new()
    try {
        [Console]::SetError($diagnostics)
        $lines = @(& $checker -Path $Target -Create:$Create)
        $status = $LASTEXITCODE
        $message = $diagnostics.ToString()
    } finally {
        [Console]::SetError($stderr)
        $diagnostics.Dispose()
    }
    if ($Reject) {
        if ($status -eq 0 -or $lines.Count -ne 0 -or $message -notmatch $Reject) {
            throw "Expected rejection matching '$Reject', got status $status and message $message"
        }
    } elseif ($status -ne 0 -or $lines.Count -ne 1 -or $message -or
        $lines[0] -ne [IO.Path]::GetFullPath($Target).TrimEnd([char]'\')) {
        throw "Expected only the canonical path, got status $status and message $message"
    }
}

function Get-PilotAclText([string]$Target) {
    return (Get-Acl -LiteralPath $Target).GetSecurityDescriptorSddlForm(
        [Security.AccessControl.AccessControlSections]'Access, Owner, Group')
}

$temporary = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [IO.Path]::GetTempPath() }
$fixture = Join-Path $temporary ('assistant-volume-' + [guid]::NewGuid().ToString('N'))
$leaf = Join-Path $fixture ('service ' + (-join [char[]](0x76ee, 0x5f55)))
$junction = Join-Path $fixture 'jump'
$unsafe = Join-Path $fixture 'unsafe'
$null = [IO.Directory]::CreateDirectory($fixture)
try {
    $drive = [IO.Path]::GetPathRoot($fixture)
    foreach ($bad in @(
        '', '.', 'relative', $drive, ($drive.Substring(0, 2) + 'relative'),
        '\\invalid\share\test', '\\?\C:\test', '\\.\C:\test', ($fixture + '\x:y'),
        ($fixture + '\..\test'), ($fixture + '\.\test'), ($fixture + '\\test'),
        ($fixture + '\trailing.'), ($fixture + '\trailing '), ($fixture + '\bad*'),
        ($fixture + '\aux.txt'), ($fixture + '\COM1'), ($fixture + '\abc~1')
    )) {
        Assert-PilotVolume -Target $bad -Reject 'absolute local directory'
    }
    Assert-PilotVolume -Target $leaf -Reject 'Directory missing'
    if ([IO.Directory]::Exists($leaf)) { throw 'Check-only mode created the directory' }
    Assert-PilotVolume -Target (Join-Path $fixture 'absent\leaf') -Create -Reject 'parent'
    if ([IO.Directory]::Exists((Join-Path $fixture 'absent'))) { throw 'An ancestor was created' }

    $before = Get-PilotAclText $fixture
    Assert-PilotVolume -Target $leaf -Create
    if ([IO.Directory]::GetFileSystemEntries($leaf).Length -ne 0) { throw 'New directory is not empty' }
    if ($before -ne (Get-PilotAclText $fixture)) { throw 'Parent ACL changed' }
    $acl = Get-Acl -LiteralPath $leaf
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    try { $user = $identity.User.Value } finally { $identity.Dispose() }
    $expected = @($user, 'S-1-5-18', 'S-1-5-32-544' | Select-Object -Unique)
    $entries = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
    if (!$acl.AreAccessRulesProtected -or $entries.Count -ne $expected.Count) { throw 'Unexpected DACL' }
    foreach ($id in $expected) {
        $rules = @($entries | Where-Object { $_.IdentityReference.Value -eq $id })
        if ($rules.Count -ne 1 -or $rules[0].AccessControlType -ne 'Allow' -or $rules[0].IsInherited -or
            $rules[0].FileSystemRights -ne [Security.AccessControl.FileSystemRights]::FullControl -or
            $rules[0].InheritanceFlags -ne [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit' -or
            $rules[0].PropagationFlags -ne [Security.AccessControl.PropagationFlags]::None) {
            throw 'Expected one full, inheritable grant per trusted principal'
        }
    }
    Assert-PilotVolume -Target ($leaf + '\')
    $nested = Join-Path $leaf 'sample.txt'
    [IO.File]::WriteAllText($nested, 'synthetic')
    $leafAcl = Get-PilotAclText $leaf
    $fileAcl = Get-PilotAclText $nested
    Assert-PilotVolume -Target $leaf -Create
    if ((Get-PilotAclText $leaf) -ne $leafAcl -or (Get-PilotAclText $nested) -ne $fileAcl -or
        [IO.File]::ReadAllText($nested) -ne 'synthetic') { throw 'Existing content or permissions changed' }
    Assert-PilotVolume -Target $nested -Create -Reject 'Directory missing|Cannot create'

    # Introduce an extra read grant on a second synthetic root, including the
    # empty-directory case where a careless initializer might replace its ACL.
    Assert-PilotVolume -Target $unsafe -Create
    $acl = Get-Acl -LiteralPath $unsafe
    $extra = [Security.AccessControl.FileSystemAccessRule]::new(
        [Security.Principal.SecurityIdentifier]::new('S-1-1-0'),
        [Security.AccessControl.FileSystemRights]::ReadAndExecute,
        [Security.AccessControl.AccessControlType]::Allow)
    $acl.AddAccessRule($extra)
    Set-Acl -LiteralPath $unsafe -AclObject $acl
    $before = Get-PilotAclText $unsafe
    Assert-PilotVolume -Target $unsafe -Reject 'Extra principals'
    Assert-PilotVolume -Target $unsafe -Create -Reject 'Extra principals'
    if ($before -ne (Get-PilotAclText $unsafe)) { throw 'Existing unsafe ACL was changed' }

    $null = New-Item -ItemType Junction -Path $junction -Target $leaf
    Assert-PilotVolume -Target $junction -Reject 'reparse point'
    Assert-PilotVolume -Target (Join-Path $junction 'unexpected') -Create -Reject 'reparse point'
    if ([IO.Directory]::Exists((Join-Path $leaf 'unexpected'))) { throw 'Followed a junction' }
} finally {
    if ([IO.Directory]::Exists($junction)) { [IO.Directory]::Delete($junction, $false) }
    [IO.Directory]::Delete($fixture, $true)
}
Write-Output 'assistant-pilot-volume checks passed'
exit 0
