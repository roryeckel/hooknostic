# Trace one session-end package-exit-0 run with the kernel's file and process
# providers, so every write, rename, delete and link is attributed to the
# process that made it: the runner's own tree, or anything else on the host.
# For the owner: the Start and Stop phases need an elevated shell (kernel file
# tracing is refused otherwise, even to Performance Log Users); the Run phase
# refuses one, so the traced runner runs exactly as it normally does. See
# README.md, "Who can write the real home".
#
#   elevated:   .\trace-real-home.ps1 -Phase Start  -Out C:\hkn-trace
#   normal:     .\trace-real-home.ps1 -Phase Run    -Out C:\hkn-trace
#   elevated:   .\trace-real-home.ps1 -Phase Stop   -Out C:\hkn-trace
#   any:        .\trace-real-home.ps1 -Phase Export -Out C:\hkn-trace
#   any:        .\trace-real-home.ps1 -Phase Read   -Out C:\hkn-trace
#
# -Out is a folder outside the repository: the trace holds file names from the
# whole host, so it is never committed. Read prints counts and writes
# summary.json there (trace-read.mjs).
param(
  [Parameter(Mandatory)][ValidateSet('Start', 'Run', 'Stop', 'Export', 'Read')][string]$Phase,
  [Parameter(Mandatory)][string]$Out,
  # The Claude Code build to run: 2.1.337 by default, by absolute path.
  [string]$Claude = "$env:USERPROFILE\.local\share\claude\versions\2.1.337"
)
$ErrorActionPreference = 'Stop'
$Session = 'hkn-real-home-trace'
$Repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$Out = [System.IO.Path]::GetFullPath($Out)

function Test-Elevated {
  $principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

switch ($Phase) {
  'Start' {
    if (-not (Test-Elevated)) { throw 'Start needs an elevated shell: kernel file tracing is refused otherwise.' }
    if ($Out.StartsWith($Repo, [StringComparison]::OrdinalIgnoreCase)) { throw "-Out must be outside the repository ($Repo)." }
    New-Item -ItemType Directory -Force $Out | Out-Null
    # Kernel-File: FILENAME 0x10, CREATE 0x80, WRITE 0x200, DELETE_PATH 0x400,
    # RENAME_SETLINK_PATH 0x800, CREATE_NEW_FILE 0x1000. Kernel-Process: PROCESS 0x10.
    $providers = Join-Path $Out 'providers.txt'
    Set-Content -Encoding ascii $providers @(
      'Microsoft-Windows-Kernel-File 0x1E90 0x4',
      'Microsoft-Windows-Kernel-Process 0x10 0x4'
    )
    logman start $Session -pf $providers -o (Join-Path $Out 'trace.etl') -bs 1024 -nb 64 512 -ets
    if ($LASTEXITCODE -ne 0) { throw "logman start failed ($LASTEXITCODE)" }
    "Tracing. Now run the Run phase from a normal (not elevated) shell."
  }
  'Run' {
    if (Test-Elevated) { throw 'Run from a normal shell: an elevated runner would not be the runner that was traced before.' }
    if (-not (Test-Path (Join-Path $Out 'trace.etl'))) { throw 'Run the Start phase first.' }
    if (-not (Test-Path $Claude)) { throw "No Claude Code build at $Claude." }
    $scratch = Join-Path $Out 'runs'
    New-Item -ItemType Directory -Force $scratch | Out-Null
    Set-Content -Encoding utf8 (Join-Path $Out 'scratch.txt') $scratch
    Set-Content -Encoding utf8 (Join-Path $Out 'real-home.txt') $env:USERPROFILE
    $env:HOOKNOSTIC_CLAUDE_BIN = $Claude
    $env:HKN_PROBE_OUT = Join-Path $Out 'probe-out'
    $runner = Join-Path $Repo '.capture\claude-hook-outputs\session-end.mjs'
    $arguments = @('--experimental-strip-types', "`"$runner`"", '--scratch', "`"$scratch`"", 'package-exit-0')
    $process = Start-Process -FilePath (Get-Command node).Source -ArgumentList $arguments -WorkingDirectory $scratch -PassThru -NoNewWindow `
      -RedirectStandardOutput (Join-Path $Out 'run.out') -RedirectStandardError (Join-Path $Out 'run.err')
    Set-Content -Encoding ascii (Join-Path $Out 'root-pid.txt') $process.Id
    $process.WaitForExit()
    Set-Content -Encoding ascii (Join-Path $Out 'run-exit.txt') $process.ExitCode
    Remove-Item Env:HOOKNOSTIC_CLAUDE_BIN, Env:HKN_PROBE_OUT
    "Runner pid $($process.Id) exited $($process.ExitCode). Now run the Stop phase from an elevated shell."
  }
  'Stop' {
    if (-not (Test-Elevated)) { throw 'Stop needs an elevated shell.' }
    logman stop $Session -ets
    if ($LASTEXITCODE -ne 0) { throw "logman stop failed ($LASTEXITCODE)" }
    "Stopped. Now run the Export phase."
  }
  'Export' {
    # The volume map: \Device\HarddiskVolumeN for each drive letter.
    Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices; using System.Text;
public static class HknDosDevice {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern uint QueryDosDevice(string name, StringBuilder target, int max);
  public static string Target(string drive) { var b = new StringBuilder(1024); return QueryDosDevice(drive, b, b.Capacity) == 0 ? null : b.ToString(); }
}
'@
    $volumes = [ordered]@{}
    foreach ($drive in [System.IO.DriveInfo]::GetDrives()) {
      $letter = $drive.Name.Substring(0, 2)
      $target = [HknDosDevice]::Target($letter)
      if ($target) { $volumes[$target] = $letter }
    }
    $volumes | ConvertTo-Json | Set-Content -Encoding utf8 (Join-Path $Out 'volumes.json')
    # The events the analyzer reads: process starts, and the file operations
    # that name or change a file. Each with its provider, id, process id,
    # time and named fields.
    $keep = @{ 'Microsoft-Windows-Kernel-Process' = @(1); 'Microsoft-Windows-Kernel-File' = @(10, 12, 16, 26, 27, 28, 30) }
    $writer = [System.IO.StreamWriter]::new((Join-Path $Out 'events.jsonl'), $false, [System.Text.UTF8Encoding]::new($false))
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
    node (Join-Path $Repo '.capture\claude-hook-outputs\trace-read.mjs') $Out
  }
}
