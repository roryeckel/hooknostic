# Trace one session-end package-exit-0 run with the kernel's file and process
# providers, so each write, rename, delete and link during it can be
# attributed to the process that made it: the runner's own tree, or anything
# else on the host. It cannot attribute a write from before the trace began.
# For the owner: the Start and Stop phases need an elevated shell (kernel file
# tracing is refused otherwise, even to Performance Log Users); the other
# phases refuse one. See README.md, "Who can write the real home".
#
#   elevated:  powershell -NoProfile -ExecutionPolicy Bypass -File .\trace-real-home.ps1 -Phase Start  -Out C:\hkn-trace
#   normal:    powershell -NoProfile -ExecutionPolicy Bypass -File .\trace-real-home.ps1 -Phase Run    -Out C:\hkn-trace
#   elevated:  powershell -NoProfile -ExecutionPolicy Bypass -File .\trace-real-home.ps1 -Phase Stop   -Out C:\hkn-trace
#   normal:    powershell -NoProfile -ExecutionPolicy Bypass -File .\trace-real-home.ps1 -Phase Export -Out C:\hkn-trace
#   normal:    powershell -NoProfile -ExecutionPolicy Bypass -File .\trace-real-home.ps1 -Phase Read   -Out C:\hkn-trace
#
# -Out is a new folder, outside the repository, the temporary folder and the
# real ~/.claude: the trace holds file names from the whole host, so it is
# never committed. Read prints counts and writes summary.json to -Out\run
# (trace-read.mjs).
#
# Run elevated, Start must not be steerable into writing anywhere else, so:
#   - -Out must be an absolute path on a fixed local drive (X:\...), with no
#     `.` or `..` segment, and must not exist yet; its parent must.
#   - Every existing folder on the path is looked up by name from the drive
#     root, and a junction, symlink or other reparse point anywhere on it is
#     refused, so the location checked is the real one.
#   - No folder on the path may be one a process that is not an
#     administrator could rename or re-permission (an owner, or an allow
#     entry for Delete, DeleteSubdirectoriesAndFiles, ChangePermissions or
#     TakeOwnership, other than Administrators, SYSTEM or TrustedInstaller):
#     otherwise -Out could be swapped for a junction after the checks.
#   - It is created owned by Administrators, with inheritance off and an
#     explicit list: Administrators and SYSTEM full control, the current user
#     read and execute. Only -Out\run, created the same way, gives the current
#     user Modify, for the phases that run unelevated. So no unelevated
#     process can change -Out itself, its providers.txt, or where trace.etl
#     is written. It checks each folder it got is the one it made (owner,
#     no inherited entries, no reparse point, nothing else inside) before it
#     makes anything inside it.
#   - Start and Stop turn off PowerShell's module autoloading, which would
#     otherwise load modules from the user's own Documents folder, and use
#     only .NET and logman.exe from the system directory, started in that
#     directory. They run nothing from -Out. Start each phase with
#     -NoProfile, as above, so no profile script runs.
param(
  [Parameter(Mandatory)][ValidateSet('Start', 'Run', 'Stop', 'Export', 'Read')][string]$Phase,
  [Parameter(Mandatory)][string]$Out,
  # The Claude Code build to run: 2.1.337 by default, by absolute path.
  [string]$Claude = "$env:USERPROFILE\.local\share\claude\versions\2.1.337"
)
if ($Phase -eq 'Start' -or $Phase -eq 'Stop') { $PSModuleAutoLoadingPreference = 'None' }
$ErrorActionPreference = 'Stop'

$Session = 'hkn-real-home-trace'
$Administrators = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
$System = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
$TrustedInstaller = [Security.Principal.SecurityIdentifier]::new('S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')

function Test-Elevated {
  $principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

# Text for trace-read.mjs: UTF-8 without a byte-order mark. Windows PowerShell
# 5.1's Set-Content -Encoding utf8 writes one, and JSON.parse rejects it.
function Write-TraceText([string]$Path, [string]$Text) {
  [IO.File]::WriteAllText($Path, $Text, [Text.UTF8Encoding]::new($false))
}

# volumes.json: \Device\HarddiskVolumeN for each drive letter, for the
# analyzer to turn kernel paths into drive paths.
function Write-VolumeMap([string]$Path) {
  Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices; using System.Text;
public static class HknDosDevice {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern uint QueryDosDevice(string name, StringBuilder target, int max);
  public static string Target(string drive) { var b = new StringBuilder(1024); return QueryDosDevice(drive, b, b.Capacity) == 0 ? null : b.ToString(); }
}
'@
  $volumes = [ordered]@{}
  foreach ($drive in [IO.DriveInfo]::GetDrives()) {
    $letter = $drive.Name.Substring(0, 2)
    $target = [HknDosDevice]::Target($letter)
    if ($target) { $volumes[$target] = $letter }
  }
  Write-TraceText $Path (($volumes | ConvertTo-Json) + "`n")
}

# The real location of `$Path`'s existing part: each folder looked up by name
# in its parent from the drive root (so a short 8.3 name or a different case
# becomes the folder's own name), refusing a reparse point or a file on the
# way. Returns the real existing prefix and the segments that do not exist.
function Resolve-ExistingPrefix([string[]]$Segments, [string]$Drive, [string]$What = '-Out') {
  $real = "$($Drive.ToUpperInvariant())\"
  for ($i = 0; $i -lt $Segments.Count; $i += 1) {
    $found = @([IO.DirectoryInfo]::new($real).GetFileSystemInfos($Segments[$i]))
    if ($found.Count -eq 0) { return @{ Real = $real.TrimEnd('\'); Missing = @($Segments[$i..($Segments.Count - 1)]) } }
    $entry = $found[0]
    if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) {
      throw "$What passes through a junction, symlink or other reparse point: $($entry.FullName). Use a path with none."
    }
    if (-not ($entry -is [IO.DirectoryInfo])) { throw "$What passes through a file: $($entry.FullName)." }
    $real = [IO.Path]::Combine($real, $entry.Name)
  }
  return @{ Real = $real.TrimEnd('\'); Missing = @() }
}

function Test-Inside([string]$Path, [string]$Folder) {
  $p = $Path.TrimEnd('\').ToLowerInvariant()
  $f = $Folder.TrimEnd('\').ToLowerInvariant()
  return $p -eq $f -or $p.StartsWith("$f\")
}

# The real location of an existing or partly existing folder, by the same
# lookup, for the places -Out must stay out of.
function Get-RealLocation([string]$Path) {
  $full = [IO.Path]::GetFullPath($Path).TrimEnd('\')
  $segments = @($full.Substring(3).Split('\', [StringSplitOptions]::RemoveEmptyEntries))
  # A folder reached through a reparse point has a real location this cannot
  # read without native code, so -Out cannot be checked against it: refused.
  $resolved = Resolve-ExistingPrefix $segments $full.Substring(0, 2) "The folder -Out must stay out of ($full)"
  return (@($resolved.Real) + $resolved.Missing) -join '\'
}

# The folders -Out must not be in: the repository, the temporary folder
# (where capture runners put their scratch by default), and the real ~/.claude.
function Get-AvoidedFolders([string]$Repo) {
  return @(
    (Get-RealLocation $Repo),
    (Get-RealLocation ([IO.Path]::GetTempPath())),
    (Get-RealLocation ([IO.Path]::Combine([Environment]::GetFolderPath('UserProfile'), '.claude')))
  )
}

# Who, other than an administrator, could rename or re-permission `$Folder`:
# a non-administrator owner, or an allow entry that applies to the folder
# itself granting Delete (unless it is a drive root), DeleteSubdirectoriesAndFiles,
# ChangePermissions or TakeOwnership.
function Get-UnsafeAccess([string]$Folder, [bool]$Root) {
  $trusted = @($Administrators.Value, $System.Value, $TrustedInstaller.Value)
  $security = [IO.Directory]::GetAccessControl($Folder)
  $found = @()
  $owner = $security.GetOwner([Security.Principal.SecurityIdentifier]).Value
  if ($trusted -notcontains $owner) { $found += "owner $owner" }
  $rights = [Security.AccessControl.FileSystemRights]
  $unsafe = [int]($rights::DeleteSubdirectoriesAndFiles -bor $rights::ChangePermissions -bor $rights::TakeOwnership) -bor 0x10000000
  if (-not $Root) { $unsafe = $unsafe -bor [int]$rights::Delete }
  foreach ($rule in $security.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
    if ($rule.AccessControlType -ne 'Allow') { continue }
    if ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) { continue }
    if ($trusted -contains $rule.IdentityReference.Value) { continue }
    if ([int]$rule.FileSystemRights -band $unsafe) { $found += "$($rule.IdentityReference.Value) ($($rule.FileSystemRights))" }
  }
  return $found
}

# Refuses a -Out that Start must not write to, before anything is written;
# returns its real location. `$Avoid` holds the folders it must not be in.
function Assert-TraceFolder([string]$Path, [string[]]$Avoid) {
  if ($Path -notmatch '^[A-Za-z]:\\') { throw "-Out must be an absolute local path, like C:\hkn-trace: $Path" }
  $rest = $Path.Substring(3)
  if ($rest.EndsWith('\')) { $rest = $rest.Substring(0, $rest.Length - 1) }
  if ($rest -eq '') { throw '-Out must not be a drive root.' }
  if ([IO.DriveInfo]::new($Path.Substring(0, 1)).DriveType -ne [IO.DriveType]::Fixed) { throw "-Out must be on a fixed local drive: $($Path.Substring(0, 2)) is not one." }
  $segments = @($rest.Split('\'))
  foreach ($segment in $segments) {
    if ($segment -eq '' -or $segment -eq '.' -or $segment -eq '..') { throw "-Out must not contain an empty, . or .. segment: $Path" }
    if ($segment.IndexOfAny([char[]]'<>:"/|?*') -ge 0 -or $segment.EndsWith('.') -or $segment.EndsWith(' ')) {
      throw "-Out has a segment Windows would rewrite or treat specially: $segment"
    }
  }
  $resolved = Resolve-ExistingPrefix $segments $Path.Substring(0, 2)
  if ($resolved.Missing.Count -eq 0) { throw "-Out already exists: $($resolved.Real). A trace folder must be new." }
  if ($resolved.Missing.Count -gt 1) { throw "-Out's parent must exist: $($resolved.Real) is the nearest folder that does." }
  $real = [IO.Path]::Combine($resolved.Real + '\', $resolved.Missing[0])
  foreach ($folder in $Avoid) {
    if (Test-Inside $real $folder) { throw "-Out must not be inside $folder." }
  }
  $ancestor = $resolved.Real
  while ($true) {
    $isRoot = $ancestor.Length -le 2
    $unsafe = @(Get-UnsafeAccess ($(if ($isRoot) { "$ancestor\" } else { $ancestor })) $isRoot)
    if ($unsafe.Count -gt 0) {
      throw "-Out is under $ancestor, which a process that is not an administrator could rename or re-permission ($($unsafe -join '; ')). Use a folder under a drive root such as C:\."
    }
    if ($isRoot) { break }
    $ancestor = [IO.Path]::GetDirectoryName($ancestor).TrimEnd('\')
  }
  return $real
}

function New-FolderSecurity([Security.Principal.SecurityIdentifier]$Owner, [Security.Principal.SecurityIdentifier]$Admins, [Security.Principal.SecurityIdentifier]$User, [Security.AccessControl.FileSystemRights]$UserRights) {
  $security = [Security.AccessControl.DirectorySecurity]::new()
  $security.SetOwner($Owner)
  $security.SetAccessRuleProtection($true, $false)
  $inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
  $none = [Security.AccessControl.PropagationFlags]::None
  foreach ($grant in @(@($Admins, 'FullControl'), @($System, 'FullControl'), @($User, $UserRights))) {
    $security.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($grant[0], [Security.AccessControl.FileSystemRights]$grant[1], $inherit, $none, 'Allow'))
  }
  return $security
}

# Creates the trace folder and its `run` folder with explicit permissions
# (New-FolderSecurity), then checks the folder it got is the one it made:
# owned by `$Owner`, inheritance off, no reparse point, nothing else inside.
# A folder that appeared in between, made by anyone who cannot assign
# `$Owner`, fails that check. `$Admins` is Administrators except in a test,
# where an unelevated process stands in for them.
function New-TraceFolder([string]$Path, [Security.Principal.SecurityIdentifier]$Owner, [Security.Principal.SecurityIdentifier]$User, [Security.Principal.SecurityIdentifier]$Admins = $Administrators) {
  if ([IO.Directory]::Exists($Path) -or [IO.File]::Exists($Path)) { throw "-Out already exists: $Path. A trace folder must be new." }
  # Each folder is checked before anything is made inside it: CreateDirectory
  # returns quietly for a folder (or junction) someone else made in between.
  $made = {
    param([string]$Folder, [string]$Entries)
    if ([IO.DirectoryInfo]::new($Folder).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "$Folder is a reparse point: it is not the folder this created." }
    $security = [IO.Directory]::GetAccessControl($Folder)
    if ($security.GetOwner([Security.Principal.SecurityIdentifier]) -ne $Owner) { throw "$Folder is not the folder this created: its owner is not $Owner." }
    if (-not $security.AreAccessRulesProtected) { throw "$Folder inherits permissions: it is not the folder this created." }
    $inside = @([IO.Directory]::GetFileSystemEntries($Folder) | ForEach-Object { [IO.Path]::GetFileName($_) })
    if (($inside -join '|') -ne $Entries) { throw "$Folder holds something this did not create." }
  }
  [void][IO.Directory]::CreateDirectory($Path, (New-FolderSecurity $Owner $Admins $User 'ReadAndExecute'))
  & $made $Path ''
  $run = [IO.Path]::Combine($Path, 'run')
  [void][IO.Directory]::CreateDirectory($run, (New-FolderSecurity $Owner $Admins $User 'Modify'))
  & $made $Path 'run'
  & $made $run ''
  return $run
}

# logman.exe from the system directory, started in that directory (not the
# shell's current folder) with its arguments quoted; returns its exit code.
function Invoke-Logman([string[]]$Arguments) {
  $start = [Diagnostics.ProcessStartInfo]::new([IO.Path]::Combine([Environment]::SystemDirectory, 'logman.exe'))
  $start.Arguments = ($Arguments | ForEach-Object { '"' + $_ + '"' }) -join ' '
  $start.WorkingDirectory = [Environment]::SystemDirectory
  $start.UseShellExecute = $false
  $logman = [Diagnostics.Process]::Start($start)
  $logman.WaitForExit()
  return $logman.ExitCode
}

switch ($Phase) {
  'Start' {
    if (-not (Test-Elevated)) { throw 'Start needs an elevated shell: kernel file tracing is refused otherwise.' }
    $folder = Assert-TraceFolder $Out (Get-AvoidedFolders ([IO.Path]::Combine($PSScriptRoot, '..', '..')))
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().User
    [void](New-TraceFolder $folder $Administrators $user)
    # Kernel-File: FILENAME 0x10, FILEIO 0x20 (Close), OP_END 0x40
    # (OperationEnd), CREATE 0x80, WRITE 0x200, DELETE_PATH 0x400,
    # RENAME_SETLINK_PATH 0x800, CREATE_NEW_FILE 0x1000. FILEIO also brings
    # reads, so the trace is large. Kernel-Process: PROCESS 0x10 (start, stop).
    $providers = [IO.Path]::Combine($folder, 'providers.txt')
    [IO.File]::WriteAllLines($providers, [string[]]@(
        'Microsoft-Windows-Kernel-File 0x1EF0 0x4',
        'Microsoft-Windows-Kernel-Process 0x10 0x4'
      ), [Text.Encoding]::ASCII)
    $code = Invoke-Logman @('start', $Session, '-pf', $providers, '-o', [IO.Path]::Combine($folder, 'trace.etl'), '-bs', '1024', '-nb', '64', '512', '-ets')
    if ($code -ne 0) { throw "logman start failed ($code)" }
    "Tracing into $folder. Now run the Run phase from a normal (not elevated) shell."
  }
  'Run' {
    if (Test-Elevated) { throw 'Run from a normal shell: an elevated runner would not be the runner that was traced before.' }
    $run = Join-Path $Out 'run'
    if (-not (Test-Path (Join-Path $Out 'trace.etl'))) { throw 'Run the Start phase first.' }
    if (-not (Test-Path $Claude)) { throw "No Claude Code build at $Claude." }
    $scratch = Join-Path $run 'runs'
    New-Item -ItemType Directory -Force $scratch | Out-Null
    Write-TraceText (Join-Path $run 'scratch.txt') "$scratch`n"
    Write-TraceText (Join-Path $run 'real-home.txt') "$env:USERPROFILE`n"
    $env:HOOKNOSTIC_CLAUDE_BIN = $Claude
    $env:HKN_PROBE_OUT = Join-Path $run 'probe-out'
    $runner = Join-Path $PSScriptRoot 'session-end.mjs'
    $arguments = @('--experimental-strip-types', "`"$runner`"", '--scratch', "`"$scratch`"", 'package-exit-0')
    $process = Start-Process -FilePath (Get-Command node).Source -ArgumentList $arguments -WorkingDirectory $scratch -PassThru -NoNewWindow `
      -RedirectStandardOutput (Join-Path $run 'run.out') -RedirectStandardError (Join-Path $run 'run.err')
    Write-TraceText (Join-Path $run 'root-pid.txt') "$($process.Id)`n"
    $process.WaitForExit()
    Write-TraceText (Join-Path $run 'run-exit.txt') "$($process.ExitCode)`n"
    Remove-Item Env:HOOKNOSTIC_CLAUDE_BIN, Env:HKN_PROBE_OUT
    "Runner pid $($process.Id) exited $($process.ExitCode). Now run the Stop phase from an elevated shell."
  }
  'Stop' {
    if (-not (Test-Elevated)) { throw 'Stop needs an elevated shell.' }
    $code = Invoke-Logman @('stop', $Session, '-ets')
    if ($code -ne 0) { throw "logman stop failed ($code)" }
    'Stopped. Now run the Export phase from a normal shell.'
  }
  'Export' {
    # Not elevated: Add-Type compiles into the user's temporary folder.
    if (Test-Elevated) { throw 'Export from a normal shell.' }
    $run = Join-Path $Out 'run'
    Write-VolumeMap (Join-Path $run 'volumes.json')
    # The events the analyzer replays, oldest first: process starts and
    # stops, and the file events that open, close, name or change a file,
    # each with its provider, id, process id, time and named fields.
    $keep = @{ 'Microsoft-Windows-Kernel-Process' = @(1, 2); 'Microsoft-Windows-Kernel-File' = @(12, 14, 16, 24, 26, 27, 28, 30) }
    $writer = [IO.StreamWriter]::new((Join-Path $run 'events.jsonl'), $false, [Text.UTF8Encoding]::new($false))
    $count = 0
    try {
      Get-WinEvent -Path (Join-Path $Out 'trace.etl') -Oldest | ForEach-Object {
        if (-not $keep.ContainsKey($_.ProviderName) -or $keep[$_.ProviderName] -notcontains $_.Id) { return }
        $props = [ordered]@{}
        foreach ($data in ([xml]$_.ToXml()).Event.EventData.Data) { $props[$data.Name] = $data.'#text' }
        $writer.WriteLine((@{ provider = $_.ProviderName; id = $_.Id; pid = $_.ProcessId; time = $_.TimeCreated.ToString('o'); props = $props } | ConvertTo-Json -Compress -Depth 4))
        $count += 1
      }
    } finally {
      $writer.Dispose()
    }
    "Exported $count events. Now run the Read phase."
  }
  'Read' {
    if (Test-Elevated) { throw 'Read from a normal shell.' }
    node (Join-Path $PSScriptRoot 'trace-read.mjs') (Join-Path $Out 'run')
  }
}
