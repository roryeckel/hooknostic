# Runs one process inside a Windows Job Object from its creation, and ends
# everything in the job when it exits. Windows PowerShell 5.1 and the Win32 API
# through Add-Type: no extra dependency. Started by job-launch.mjs.
#
# stdin, UTF-8 JSON, read to its end: { "file", "args": [..], "cwd", "env": {..},
#   "teardownMs" }
# The process is created with CREATE_SUSPENDED, assigned to a kill-on-close
# job whose only handle this process holds, and only then resumed, so it and
# every descendant it ever starts are in the job from birth (no assignment by
# PID). Its environment is exactly `env`, nothing of this PowerShell's own;
# its stdin, stdout and stderr are this process's.
#
# When it exits: the job is terminated, and must report no active process
# within teardownMs. Exits with the process's exit code, or 3 with
# "TEARDOWN TIMED OUT" on stderr. If this process dies first, closing the job
# handle ends the whole tree.
#
# -NoTerminateForTest skips the termination, so a test can see the bounded
# emptiness check fail on a tree that is still running.
param([switch]$NoTerminateForTest)
$ErrorActionPreference = "Stop"
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class HknJobLaunch {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct STARTUPINFO {
    public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
    public int dwX; public int dwY; public int dwXSize; public int dwYSize; public int dwXCountChars;
    public int dwYCountChars; public int dwFillAttribute; public int dwFlags; public short wShowWindow;
    public short cbReserved2; public IntPtr lpReserved2; public IntPtr hStdInput; public IntPtr hStdOutput;
    public IntPtr hStdError;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct PROCESS_INFORMATION { public IntPtr hProcess; public IntPtr hThread; public int dwProcessId; public int dwThreadId; }

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags,
    IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint length);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool QueryInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint length, IntPtr returned);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateJobObject(IntPtr job, uint exitCode);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateProcess(IntPtr process, uint exitCode);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint WaitForSingleObject(IntPtr handle, uint ms);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetExitCodeProcess(IntPtr process, out uint code);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr GetStdHandle(int which);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
  [DllImport("kernel32.dll")]
  static extern bool CloseHandle(IntPtr handle);

  /** One argument quoted for CommandLineToArgvW and the C runtime. */
  public static string Quote(string arg) {
    if (arg.Length > 0 && arg.IndexOfAny(new[] { ' ', '\t', '\n', '\v', '"' }) < 0) return arg;
    var b = new StringBuilder("\"");
    for (int i = 0; ; i++) {
      int slashes = 0;
      while (i < arg.Length && arg[i] == '\\') { slashes++; i++; }
      if (i == arg.Length) { b.Append('\\', slashes * 2); break; }
      if (arg[i] == '"') { b.Append('\\', slashes * 2 + 1); b.Append('"'); }
      else { b.Append('\\', slashes); b.Append(arg[i]); }
    }
    return b.Append('"').ToString();
  }

  static int Active(IntPtr job) {
    IntPtr info = Marshal.AllocHGlobal(48); // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION
    try {
      if (!QueryInformationJobObject(job, 1, info, 48, IntPtr.Zero)) throw new System.ComponentModel.Win32Exception();
      return Marshal.ReadInt32(info, 40); // ActiveProcesses
    } finally { Marshal.FreeHGlobal(info); }
  }

  public static int Run(string file, string[] args, string cwd, IDictionary<string, string> env, int teardownMs, bool terminate) {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) throw new System.ComponentModel.Win32Exception();
    IntPtr limits = Marshal.AllocHGlobal(144); // JOBOBJECT_EXTENDED_LIMIT_INFORMATION, x64
    try {
      for (int i = 0; i < 144; i++) Marshal.WriteByte(limits, i, 0);
      Marshal.WriteInt32(limits, 16, 0x2000); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, no breakaway allowed
      if (!SetInformationJobObject(job, 9, limits, 144)) throw new System.ComponentModel.Win32Exception();
    } finally { Marshal.FreeHGlobal(limits); }

    var cmd = new StringBuilder(Quote(file));
    foreach (var a in args) cmd.Append(' ').Append(Quote(a));
    var keys = new List<string>(env.Keys);
    keys.Sort(StringComparer.OrdinalIgnoreCase);
    var block = new StringBuilder();
    foreach (var k in keys) block.Append(k).Append('=').Append(env[k]).Append('\0');
    block.Append('\0');
    IntPtr envPtr = Marshal.StringToHGlobalUni(block.ToString());

    var si = new STARTUPINFO();
    si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
    si.dwFlags = 0x100; // STARTF_USESTDHANDLES
    si.hStdInput = GetStdHandle(-10); si.hStdOutput = GetStdHandle(-11); si.hStdError = GetStdHandle(-12);
    foreach (var h in new[] { si.hStdInput, si.hStdOutput, si.hStdError })
      if (h != IntPtr.Zero && h != new IntPtr(-1)) SetHandleInformation(h, 1, 1); // HANDLE_FLAG_INHERIT
    PROCESS_INFORMATION pi;
    // CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT
    bool created = CreateProcessW(file, cmd, IntPtr.Zero, IntPtr.Zero, true, 0x4 | 0x400, envPtr, cwd, ref si, out pi);
    Marshal.FreeHGlobal(envPtr);
    if (!created) throw new System.ComponentModel.Win32Exception();
    if (!AssignProcessToJobObject(job, pi.hProcess)) {
      int error = Marshal.GetLastWin32Error();
      TerminateProcess(pi.hProcess, 1);
      throw new Exception("AssignProcessToJobObject failed (" + error + "): the process was not started");
    }
    ResumeThread(pi.hThread);
    CloseHandle(pi.hThread);
    WaitForSingleObject(pi.hProcess, 0xFFFFFFFF);
    uint code;
    GetExitCodeProcess(pi.hProcess, out code);
    CloseHandle(pi.hProcess);

    if (terminate) TerminateJobObject(job, 1);
    DateTime deadline = DateTime.UtcNow.AddMilliseconds(teardownMs);
    int active = Active(job);
    while (active > 0 && DateTime.UtcNow < deadline) { System.Threading.Thread.Sleep(50); active = Active(job); }
    CloseHandle(job); // kill-on-close: whatever is still in it ends here
    if (active > 0) {
      Console.Error.WriteLine("TEARDOWN TIMED OUT: the job still held " + active + " process(es) " + teardownMs + " ms after the probe exited");
      return 3;
    }
    return (int)code;
  }
}
'@

$stdin = [Console]::OpenStandardInput()
$reader = New-Object System.IO.StreamReader($stdin, (New-Object System.Text.UTF8Encoding($false)))
$spec = $reader.ReadToEnd() | ConvertFrom-Json
$vars = New-Object 'System.Collections.Generic.Dictionary[string,string]'
foreach ($p in $spec.env.PSObject.Properties) { $vars[$p.Name] = [string]$p.Value }
try {
  $code = [HknJobLaunch]::Run([string]$spec.file, [string[]]@($spec.args), [string]$spec.cwd, $vars, [int]$spec.teardownMs, -not $NoTerminateForTest)
} catch {
  [Console]::Error.WriteLine("job launch failed: $($_.Exception.Message)")
  $code = 1
}
[Environment]::Exit($code)
