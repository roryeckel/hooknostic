# Runs one process inside a Windows Job Object from its creation, and ends
# everything in the job when it exits. Windows PowerShell 5.1 and the Win32 API
# through Add-Type: no extra dependency. Started by job-launch.mjs.
#
# stdin, UTF-8 JSON, read to its end: { "file", "args": [..], "cwd", "env": {..},
#   "teardownMs" }
# -JobName names the job (on the command line, so a test can find this
# process by it); a job that already exists under that name is refused with
# exit 1 before anything is changed or started.
# The process is created already in a kill-on-close job, named `jobName`, whose
# only handle this process holds: PROC_THREAD_ATTRIBUTE_JOB_LIST through
# STARTUPINFOEX (Windows 10 or later), so there is no moment at which it, or
# any descendant it starts, is outside the job, and nothing is assigned by PID
# or left suspended. Its environment is exactly `env`, nothing of this
# PowerShell's own; its stdin, stdout and stderr are this process's.
#
# When it exits: the job is terminated, and must report no active process
# within teardownMs. Exits with the process's exit code, or 3 with
# "TEARDOWN TIMED OUT" on stderr. If this process dies first, closing the job
# handle ends the whole tree.
#
# -ExitFile, when given, names a file the process's exit code is written to as
# soon as the process exits, before the job's teardown: a caller can tell the
# process has ended while the launcher is still emptying the job.
#
# -NoTerminateForTest skips the termination, so a test can see the bounded
# emptiness check fail on a tree that is still running. -NoKillOnCloseForTest
# makes a job that is not kill-on-close, so a test can see the inner run's
# check refuse it.
param([string]$JobName, [switch]$NoTerminateForTest, [switch]$NoKillOnCloseForTest, [string]$ExitFile)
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
  struct STARTUPINFOEX { public STARTUPINFO StartupInfo; public IntPtr lpAttributeList; }
  [StructLayout(LayoutKind.Sequential)]
  struct PROCESS_INFORMATION { public IntPtr hProcess; public IntPtr hThread; public int dwProcessId; public int dwThreadId; }

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags,
    IntPtr env, string cwd, ref STARTUPINFOEX si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size,
    IntPtr previous, IntPtr returned);
  [DllImport("kernel32.dll")]
  static extern void DeleteProcThreadAttributeList(IntPtr list);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint length);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool QueryInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint length, IntPtr returned);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateJobObject(IntPtr job, uint exitCode);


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

  public static int Run(string file, string[] args, string cwd, IDictionary<string, string> env, int teardownMs, bool terminate, string jobName, bool killOnClose, string exitFile) {
    IntPtr job = CreateJobObject(IntPtr.Zero, string.IsNullOrEmpty(jobName) ? null : jobName);
    // Read at once: CreateJobObject returns an existing job of the same name
    // with ERROR_ALREADY_EXISTS, and its members are not this run's.
    int jobError = Marshal.GetLastWin32Error();
    if (job == IntPtr.Zero) throw new System.ComponentModel.Win32Exception(jobError);
    if (!string.IsNullOrEmpty(jobName) && jobError == 183) {
      CloseHandle(job);
      throw new Exception("a job named " + jobName + " already exists: refusing to use it; nothing was started");
    }
    IntPtr limits = Marshal.AllocHGlobal(144); // JOBOBJECT_EXTENDED_LIMIT_INFORMATION, x64
    try {
      for (int i = 0; i < 144; i++) Marshal.WriteByte(limits, i, 0);
      Marshal.WriteInt32(limits, 16, killOnClose ? 0x2000 : 0); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, no breakaway allowed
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

    var si = new STARTUPINFOEX();
    si.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
    si.StartupInfo.dwFlags = 0x100; // STARTF_USESTDHANDLES
    si.StartupInfo.hStdInput = GetStdHandle(-10); si.StartupInfo.hStdOutput = GetStdHandle(-11); si.StartupInfo.hStdError = GetStdHandle(-12);
    foreach (var h in new[] { si.StartupInfo.hStdInput, si.StartupInfo.hStdOutput, si.StartupInfo.hStdError })
      if (h != IntPtr.Zero && h != new IntPtr(-1)) SetHandleInformation(h, 1, 1); // HANDLE_FLAG_INHERIT

    // The job, as a process attribute: the process is created in it.
    IntPtr size = IntPtr.Zero;
    InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
    IntPtr list = Marshal.AllocHGlobal(size);
    IntPtr jobs = Marshal.AllocHGlobal(IntPtr.Size);
    PROCESS_INFORMATION pi;
    bool created;
    try {
      if (!InitializeProcThreadAttributeList(list, 1, 0, ref size)) throw new System.ComponentModel.Win32Exception();
      Marshal.WriteIntPtr(jobs, job);
      // PROC_THREAD_ATTRIBUTE_JOB_LIST
      if (!UpdateProcThreadAttribute(list, 0, new IntPtr(0x2000D), jobs, new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero))
        throw new Exception("UpdateProcThreadAttribute(PROC_THREAD_ATTRIBUTE_JOB_LIST) failed (" + Marshal.GetLastWin32Error() + "): Windows 10 or later is required; nothing was started");
      si.lpAttributeList = list;
      // EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT
      created = CreateProcessW(file, cmd, IntPtr.Zero, IntPtr.Zero, true, 0x80000 | 0x400, envPtr, cwd, ref si, out pi);
      if (!created) throw new System.ComponentModel.Win32Exception();
    } finally {
      DeleteProcThreadAttributeList(list);
      Marshal.FreeHGlobal(list);
      Marshal.FreeHGlobal(jobs);
      Marshal.FreeHGlobal(envPtr);
    }
    CloseHandle(pi.hThread);
    WaitForSingleObject(pi.hProcess, 0xFFFFFFFF);
    uint code;
    GetExitCodeProcess(pi.hProcess, out code);
    CloseHandle(pi.hProcess);
    // The process itself has exited: said at once, before the job's teardown,
    // which can take up to teardownMs.
    if (!string.IsNullOrEmpty(exitFile)) System.IO.File.WriteAllText(exitFile, code.ToString());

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
  $code = [HknJobLaunch]::Run([string]$spec.file, [string[]]@($spec.args), [string]$spec.cwd, $vars, [int]$spec.teardownMs, -not $NoTerminateForTest, $JobName, -not $NoKillOnCloseForTest, $ExitFile)
} catch {
  [Console]::Error.WriteLine("job launch failed: $($_.Exception.Message)")
  $code = 1
}
[Environment]::Exit($code)
