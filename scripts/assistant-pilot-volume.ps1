#requires -Version 5.1
<#
.SYNOPSIS
  Check a dedicated SMBot workspace root under the Windows service identity.
  -Create may create the final directory only. Existing ACLs are never changed.
  Success writes one canonical path. Failure writes a diagnostic to stderr.
#>
[CmdletBinding(PositionalBinding = $false)]
param(
    [string]$Path, [switch]$Create,
    [int]$ListenerPort, [int]$ListenerPid, [long]$RecordedAt
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$failure = 'This check requires Windows and a local fixed NTFS volume.'
$pins = [System.Collections.Generic.List[System.IDisposable]]::new()
try {
    if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw $failure }
    $failure = 'Specify -Path as an unambiguous absolute local directory below a drive root.'
    if ($Path -cnotmatch '^[A-Za-z]:\\' -or $Path.Length -le 3) { throw $failure }
    if ($Path.EndsWith('\')) { $Path = $Path.Substring(0, $Path.Length - 1) }
    [string[]]$parts = $Path.Substring(3).Split([char]'\')
    foreach ($part in $parts) {
        if (!$part -or $part.Trim() -ne $part -or $part.EndsWith('.') -or
            $part -match '[<>:"/|?*~\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]' -or
            $part -match '^(con|prn|nul|aux|conin\$|conout\$|clock\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]) *(?:\.|$)') {
            throw $failure
        }
    }
    if (![string]::Equals([IO.Path]::GetFullPath($Path), $Path, [StringComparison]::OrdinalIgnoreCase)) { throw $failure }
    $failure = 'The drive must be a ready local fixed NTFS volume. Network shares and mapped drives are unsupported.'
    $root = $Path.Substring(0, 3).ToUpperInvariant()
    $drive = [IO.DriveInfo]::new($root)
    if ($drive.DriveType -ne [IO.DriveType]::Fixed -or !$drive.IsReady -or $drive.DriveFormat -ne 'NTFS') { throw $failure }

    # Keep the ancestors pinned, open each reparse point itself, and ask Windows
    # to install a protected DACL in the same call that creates the new leaf.
    $failure = 'Native Windows directory checks are unavailable. No ACL was changed.'
    if (-not ('Smbot.PilotVolume' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace Smbot {
    public static class PilotVolume {
        [StructLayout(LayoutKind.Sequential)]
        struct SecurityAttributes {
            public int Length;
            public IntPtr Descriptor;
            public int InheritHandle;
        }
        [StructLayout(LayoutKind.Sequential)]
        struct AttributeTag {
            public uint Attributes, ReparseTag;
        }
        [DllImport("kernel32.dll", ExactSpelling = true, CharSet = CharSet.Unicode, SetLastError = true)]
        static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr sa,
            uint disposition, uint flags, IntPtr template);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetFileInformationByHandleEx(SafeFileHandle file, int kind, out AttributeTag tag, uint size);
        [DllImport("kernel32.dll", ExactSpelling = true, CharSet = CharSet.Unicode, SetLastError = true)]
        static extern uint GetFinalPathNameByHandleW(SafeFileHandle file, StringBuilder buffer, uint length, uint flags);
        [DllImport("kernel32.dll", ExactSpelling = true, CharSet = CharSet.Unicode, SetLastError = true)]
        static extern uint GetFileAttributesW(string path);
        [DllImport("kernel32.dll", ExactSpelling = true, CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool CreateDirectoryW(string path, ref SecurityAttributes security);

        [DllImport("advapi32.dll", SetLastError = true)]
        static extern bool GetKernelObjectSecurity(SafeFileHandle handle, uint flags,
            [Out] byte[] descriptor, uint length, out uint needed);

        // Read owner and DACL from the pinned object. A second path lookup
        // would also depend on the PowerShell host's security module.
        public static byte[] Security(SafeFileHandle handle) {
            uint needed;
            GetKernelObjectSecurity(handle, 5, null, 0, out needed);
            if (needed == 0 || needed > 1048576) throw new IOException();
            var descriptor = new byte[needed];
            if (!GetKernelObjectSecurity(handle, 5, descriptor, (uint)descriptor.Length, out needed))
                throw new IOException();
            return descriptor;
        }

        public static string Canonical(SafeFileHandle handle) {
            var buffer = new StringBuilder(32768);
            uint count = GetFinalPathNameByHandleW(handle, buffer, (uint)buffer.Capacity, 0);
            if (count == 0 || count >= buffer.Capacity || !buffer.ToString().StartsWith(@"\\?\", StringComparison.Ordinal))
                throw new IOException();
            return buffer.ToString(4, (int)count - 4);
        }

        public static SafeFileHandle Pin(string path, bool readSecurity) {
            // READ_ATTRIBUTES | LIST_DIRECTORY, SHARE_READ | SHARE_WRITE, OPEN_EXISTING,
            // BACKUP_SEMANTICS | OPEN_REPARSE_POINT. No sharing deletion.
            var handle = CreateFileW(path, readSecurity ? 0x20081u : 0x81u, 3, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero);
            try {
                AttributeTag tag;
                if (handle.IsInvalid || !GetFileInformationByHandleEx(handle, 9, out tag, 8) ||
                    (tag.Attributes & 0x410) != 0x10 || tag.ReparseTag != 0 ||
                    !String.Equals(Canonical(handle).TrimEnd('\\'), path.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase))
                    throw new IOException();
                return handle;
            } catch {
                handle.Dispose();
                throw;
            }
        }

        public static void CreateLeaf(string path, byte[] descriptor) {
            if (GetFileAttributesW(path) != UInt32.MaxValue) return;
            if (Marshal.GetLastWin32Error() != 2) throw new IOException(); // ERROR_FILE_NOT_FOUND
            var data = GCHandle.Alloc(descriptor, GCHandleType.Pinned);
            try {
                var security = new SecurityAttributes {
                    Length = Marshal.SizeOf(typeof(SecurityAttributes)),
                    Descriptor = data.AddrOfPinnedObject()
                };
                // ERROR_ALREADY_EXISTS: leave it untouched and check it like any existing directory.
                if (!CreateDirectoryW(path, ref security) && Marshal.GetLastWin32Error() != 183)
                    throw new IOException();
            } finally { data.Free(); }
        }
    }
}
'@
    }
    $failure = 'A parent is missing, inaccessible, redirected, or a reparse point. Use an existing local parent.'
    $pins.Add([Smbot.PilotVolume]::Pin($root, $false))
    $current = $root
    for ($i = 0; $i -lt $parts.Length - 1; $i++) {
        $current = [IO.Path]::Combine($current, $parts[$i])
        $pins.Add([Smbot.PilotVolume]::Pin($current, $false))
    }
    $target = [IO.Path]::Combine($current, $parts[-1])
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    try { $user = $identity.User.Value } finally { $identity.Dispose() }
    $trusted = @($user, 'S-1-5-18', 'S-1-5-32-544' | Select-Object -Unique)
    if ($Create) {
        $failure = 'Cannot create the dedicated directory. Check the parent and the platform account permissions.'
        $sddl = 'O:' + $user + 'D:P'
        foreach ($sid in $trusted) { $sddl += '(A;OICI;FA;;;' + $sid + ')' }
        $security = [Security.AccessControl.RawSecurityDescriptor]::new($sddl)
        $bytes = [byte[]]::new($security.BinaryLength)
        $security.GetBinaryForm($bytes, 0)
        [Smbot.PilotVolume]::CreateLeaf($target, $bytes)
    }
    $failure = 'Directory missing, inaccessible, redirected, or a reparse point. Use -Create only for a new dedicated directory.'
    $leaf = [Smbot.PilotVolume]::Pin($target, $true)
    $pins.Add($leaf)
    $canonical = [Smbot.PilotVolume]::Canonical($leaf)

    # Inspect the raw DACL so that unusual or conditional ACEs cannot be dropped
    # by a high-level rules filter. Do not update or walk existing directories.
    $failure = 'Cannot read the directory security descriptor. No existing ACL was changed.'
    $raw = [Security.AccessControl.RawSecurityDescriptor]::new([Smbot.PilotVolume]::Security($leaf), 0)
    $protected = $raw.ControlFlags -band [Security.AccessControl.ControlFlags]::DiscretionaryAclProtected
    $failure = 'Unsafe owner or ACL. Require a protected ACL granting inheritable FullControl only to the platform account, SYSTEM and local Administrators. Extra principals are forbidden. No existing ACL was changed.'
    $dacl = $raw.DiscretionaryAcl
    if ($raw.Owner.Value -notin $trusted -or !$protected -or $null -eq $dacl -or
        $dacl.Count -ne $trusted.Count) { throw $failure }
    $required = [Security.AccessControl.AceFlags]'ObjectInherit, ContainerInherit'
    $seen = @{}
    foreach ($ace in $dacl) {
        if ($ace.AceType -ne [Security.AccessControl.AceType]::AccessAllowed -or $ace.AceFlags -ne $required -or
            $ace.AccessMask -ne [int][Security.AccessControl.FileSystemRights]::FullControl -or
            $ace.SecurityIdentifier.Value -notin $trusted) { throw $failure }
        $seen[$ace.SecurityIdentifier.Value] = $true
    }
    if ($seen.Count -ne $trusted.Count) { throw $failure }
    if ($ListenerPort) {
        $failure = 'The UI listener does not match the running pilot. Check the service, port and startup configuration.'
        # Reject stale receipts even after Windows has reused an old process ID.
        $listeners = @(Get-NetTCPConnection -State Listen -LocalPort $ListenerPort)
        if (!$listeners.Count -or $ListenerPid -le 0) { throw $failure }
        foreach ($listener in $listeners) {
            if ($listener.OwningProcess -ne $ListenerPid) { throw $failure }
        }
        $service = [Diagnostics.Process]::GetProcessById($ListenerPid)
        try {
            $started = [DateTimeOffset]::new($service.StartTime)
            if ($started.ToUnixTimeMilliseconds() -gt $RecordedAt) { throw $failure }
        } finally { $service.Dispose() }
    }
    Write-Output $canonical
} catch {
    [Console]::Error.WriteLine($failure)
    exit 1
} finally {
    for ($i = $pins.Count - 1; $i -ge 0; $i--) { $pins[$i].Dispose() }
}
exit 0
