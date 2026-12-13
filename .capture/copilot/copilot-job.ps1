# A Windows Job Object that contains one process tree, for a capture runner
# that starts a harness through a terminal it does not create itself
# (node-pty). Windows PowerShell 5.1 and the Win32 job API through Add-Type:
# no extra dependency. Started by copilot-job.mjs; one JSON request per stdin
# line, one JSON answer per stdout line.
#
#   {"op":"assign","pid":N,"sinceMs":T,"image":"C:\\...\\copilot.exe"}
#     Opens the process, and refuses it unless it was created at or after
#     sinceMs and its image is `image`: a reused PID fails one or the other.
#     Through that handle (which keeps the PID from being reused), assigns it to
#     the job, then refuses if any descendant it already had is outside the job.
#   {"op":"terminate","timeoutMs":N}
#     Ends every process in the job, and waits, bounded, until the job reports
#     none active: {"ok":true,"active":0} or {"ok":false,"active":N}.
#
# The job is kill-on-close and this process holds its only handle: when stdin
# closes, or this process dies, Windows ends whatever is still in it.
$ErrorActionPreference = "Stop"
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class HknJob {
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint length);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool QueryInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint length, IntPtr returned);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool TerminateJobObject(IntPtr job, uint exitCode);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit, out long kernel, out long user);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder name, ref uint size);
  [DllImport("kernel32.dll")]
  public static extern bool CloseHandle(IntPtr handle);

  public static IntPtr Create() {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) throw new System.ComponentModel.Win32Exception();
    // JOBOBJECT_EXTENDED_LIMIT_INFORMATION (144 bytes on x64); LimitFlags at 16.
    IntPtr info = Marshal.AllocHGlobal(144);
    try {
      for (int i = 0; i < 144; i++) Marshal.WriteByte(info, i, 0);
      Marshal.WriteInt32(info, 16, 0x2000); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
      if (!SetInformationJobObject(job, 9, info, 144)) throw new System.ComponentModel.Win32Exception();
    } finally { Marshal.FreeHGlobal(info); }
    return job;
  }

  public static int Active(IntPtr job) {
    // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION (48 bytes); ActiveProcesses at 40.
    IntPtr info = Marshal.AllocHGlobal(48);
    try {
      if (!QueryInformationJobObject(job, 1, info, 48, IntPtr.Zero)) throw new System.ComponentModel.Win32Exception();
      return Marshal.ReadInt32(info, 40);
    } finally { Marshal.FreeHGlobal(info); }
  }

  public static string Image(IntPtr process) {
    StringBuilder name = new StringBuilder(32768);
    uint size = (uint)name.Capacity;
    if (!QueryFullProcessImageName(process, 0, name, ref size)) throw new System.ComponentModel.Win32Exception();
    return name.ToString();
  }

  public static long CreatedMs(IntPtr process) {
    long creation, exit, kernel, user;
    if (!GetProcessTimes(process, out creation, out exit, out kernel, out user)) throw new System.ComponentModel.Win32Exception();
    return (creation - 116444736000000000L) / 10000L; // FILETIME -> Unix ms
  }
}
'@

function Answer($value) {
  [Console]::Out.WriteLine(($value | ConvertTo-Json -Compress -Depth 4))
  [Console]::Out.Flush()
}

# Every live descendant of `parent`, by parent PID, created no earlier than
# `sinceMs` (a PID reused by an unrelated process is older than its "parent").
function Descendants([uint32]$parent, [long]$sinceMs) {
  $all = @(Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, CreationDate)
  $found = @()
  $queue = [System.Collections.Generic.Queue[uint32]]::new()
  $queue.Enqueue($parent)
  while ($queue.Count -gt 0) {
    $p = $queue.Dequeue()
    foreach ($c in $all | Where-Object { $_.ParentProcessId -eq $p -and $_.ProcessId -ne $p }) {
      $born = ([DateTimeOffset]$c.CreationDate).ToUnixTimeMilliseconds()
      if ($born -ge $sinceMs) { $found += [uint32]$c.ProcessId; $queue.Enqueue([uint32]$c.ProcessId) }
    }
  }
  $found
}

$job = [HknJob]::Create()
$held = @()
Answer @{ ok = $true; op = "ready" }
while ($null -ne ($line = [Console]::In.ReadLine())) {
  try {
    $request = $line | ConvertFrom-Json
    if ($request.op -eq "assign") {
      # PROCESS_TERMINATE | PROCESS_SET_QUOTA | PROCESS_QUERY_LIMITED_INFORMATION
      $handle = [HknJob]::OpenProcess(0x1101, $false, [uint32]$request.pid)
      if ($handle -eq [IntPtr]::Zero) { Answer @{ ok = $false; reason = "cannot open process $($request.pid)" }; continue }
      $created = [HknJob]::CreatedMs($handle)
      $image = [HknJob]::Image($handle)
      if ($created -lt [long]$request.sinceMs) {
        [void][HknJob]::CloseHandle($handle)
        Answer @{ ok = $false; reason = "process $($request.pid) was created at $created, before the spawn at $($request.sinceMs): not the one started" }
        continue
      }
      if ([string]::Compare($image, [string]$request.image, $true) -ne 0) {
        [void][HknJob]::CloseHandle($handle)
        Answer @{ ok = $false; reason = "process $($request.pid) runs $image, not $($request.image)" }
        continue
      }
      if (-not [HknJob]::AssignProcessToJobObject($job, $handle)) {
        $code = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
        [void][HknJob]::CloseHandle($handle)
        Answer @{ ok = $false; reason = "AssignProcessToJobObject failed ($code)" }
        continue
      }
      $held += $handle
      # A descendant started before the assignment is not in the job.
      $escaped = @()
      foreach ($d in Descendants ([uint32]$request.pid) $created) {
        $h = [HknJob]::OpenProcess(0x1000, $false, $d)
        if ($h -eq [IntPtr]::Zero) { continue } # already gone
        $in = $false
        [void][HknJob]::IsProcessInJob($h, $job, [ref]$in)
        [void][HknJob]::CloseHandle($h)
        if (-not $in) { $escaped += $d }
      }
      if ($escaped.Count -gt 0) { Answer @{ ok = $false; reason = "descendants started before the assignment are outside the job: $($escaped -join ', ')"; escaped = $escaped; created = $created }; continue }
      Answer @{ ok = $true; op = "assigned"; created = $created; active = [HknJob]::Active($job) }
    } elseif ($request.op -eq "terminate") {
      [void][HknJob]::TerminateJobObject($job, 1)
      $deadline = [DateTime]::UtcNow.AddMilliseconds([double]$request.timeoutMs)
      while (([HknJob]::Active($job) -gt 0) -and ([DateTime]::UtcNow -lt $deadline)) { Start-Sleep -Milliseconds 50 }
      $active = [HknJob]::Active($job)
      Answer @{ ok = ($active -eq 0); op = "terminated"; active = $active }
    } elseif ($request.op -eq "active") {
      Answer @{ ok = $true; op = "active"; active = [HknJob]::Active($job) }
    } else {
      Answer @{ ok = $false; reason = "unknown op $($request.op)" }
    }
  } catch {
    Answer @{ ok = $false; reason = $_.Exception.Message }
  }
}
foreach ($h in $held) { [void][HknJob]::CloseHandle($h) }
[void][HknJob]::CloseHandle($job)
