# Whether this process is in the named Job Object job-launch.ps1 made, and the
# job is kill-on-close and allows no breakaway. The inner run starts this, so it
# is in that job, through any job nested inside it, exactly when the run is.
# Prints one JSON line; exits 0 only when all three hold. Windows PowerShell
# 5.1 and the Win32 API through Add-Type.
param([Parameter(Mandatory)][string]$Name)
$ErrorActionPreference = "Stop"
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class HknJobCheck {
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr OpenJobObject(uint access, bool inherit, string name);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool QueryInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint length, IntPtr returned);
  [DllImport("kernel32.dll")]
  static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll")]
  static extern bool CloseHandle(IntPtr handle);

  public static string Check(string name) {
    // JOB_OBJECT_QUERY
    IntPtr job = OpenJobObject(0x4, false, name);
    if (job == IntPtr.Zero) return "{\"ok\":false,\"reason\":\"no job named " + name + " (" + Marshal.GetLastWin32Error() + ")\"}";
    try {
      bool inJob;
      if (!IsProcessInJob(GetCurrentProcess(), job, out inJob)) return "{\"ok\":false,\"reason\":\"IsProcessInJob failed\"}";
      IntPtr info = Marshal.AllocHGlobal(144); // JOBOBJECT_EXTENDED_LIMIT_INFORMATION, x64
      int flags;
      try {
        if (!QueryInformationJobObject(job, 9, info, 144, IntPtr.Zero)) return "{\"ok\":false,\"reason\":\"cannot read the job's limits\"}";
        flags = Marshal.ReadInt32(info, 16);
      } finally { Marshal.FreeHGlobal(info); }
      bool killOnClose = (flags & 0x2000) != 0;             // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
      bool breakaway = (flags & (0x800 | 0x1000)) != 0;    // BREAKAWAY_OK | SILENT_BREAKAWAY_OK
      bool ok = inJob && killOnClose && !breakaway;
      return "{\"ok\":" + (ok ? "true" : "false") + ",\"inJob\":" + (inJob ? "true" : "false") + ",\"killOnClose\":" +
        (killOnClose ? "true" : "false") + ",\"breakaway\":" + (breakaway ? "true" : "false") + "}";
    } finally { CloseHandle(job); }
  }
}
'@
$result = [HknJobCheck]::Check($Name)
[Console]::Out.WriteLine($result)
[Environment]::Exit($(if ($result.StartsWith('{"ok":true')) { 0 } else { 1 }))
