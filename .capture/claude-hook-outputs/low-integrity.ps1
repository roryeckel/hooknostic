# Run one command line at Low integrity, as the current user, without elevation,
# and return its exit code. Everything the command starts inherits the Low
# token, so Windows' mandatory integrity control refuses it any write to an
# object labelled Medium or higher: the user's profile, ~/.claude and
# ~/.claude.json among them (no explicit label means Medium). The folders the
# command must write to are labelled Low first, by the caller (`icacls <folder>
# /setintegritylevel (OI)(CI)low`, allowed on folders the user owns).
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File low-integrity.ps1 -CommandLine '<command line>' -WorkingDirectory <folder>
#
# How: duplicate this process's primary token, set its integrity level to Low
# (S-1-16-4096), and CreateProcessAsUser with it. The environment is this
# process's. Nothing is elevated and nothing is installed. See README.md,
# "Who can write the real home".
param(
  [Parameter(Mandatory)][string]$CommandLine,
  [Parameter(Mandatory)][string]$WorkingDirectory
)
$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class HknLowIntegrity {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct STARTUPINFO {
    public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
    public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
  [StructLayout(LayoutKind.Sequential)]
  struct SID_AND_ATTRIBUTES { public IntPtr Sid; public uint Attributes; }
  [StructLayout(LayoutKind.Sequential)]
  struct TOKEN_MANDATORY_LABEL { public SID_AND_ATTRIBUTES Label; }

  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool DuplicateTokenEx(IntPtr token, uint access, IntPtr attributes, int impersonation, int type, out IntPtr duplicate);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool ConvertStringSidToSid(string sid, out IntPtr psid);
  [DllImport("advapi32.dll")] static extern int GetLengthSid(IntPtr sid);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool SetTokenInformation(IntPtr token, int infoClass, IntPtr info, int length);
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CreateProcessAsUser(IntPtr token, string application, string commandLine, IntPtr processAttributes, IntPtr threadAttributes,
    bool inheritHandles, uint flags, IntPtr environment, string currentDirectory, ref STARTUPINFO startup, out PROCESS_INFORMATION info);
  [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

  const uint TOKEN_DUPLICATE = 0x0002, TOKEN_QUERY = 0x0008, TOKEN_ASSIGN_PRIMARY = 0x0001, TOKEN_ADJUST_DEFAULT = 0x0080;
  const uint MAXIMUM_ALLOWED = 0x02000000, SE_GROUP_INTEGRITY = 0x20, CREATE_NO_WINDOW = 0x08000000, INFINITE = 0xFFFFFFFF;
  const int SecurityImpersonation = 2, TokenPrimary = 1, TokenIntegrityLevel = 25;

  static Exception Failed(string what) { return new Exception(what + " failed: Win32 error " + Marshal.GetLastWin32Error()); }

  public static int Run(string commandLine, string currentDirectory) {
    IntPtr token, low, sid;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ASSIGN_PRIMARY | TOKEN_ADJUST_DEFAULT, out token)) throw Failed("OpenProcessToken");
    if (!DuplicateTokenEx(token, MAXIMUM_ALLOWED, IntPtr.Zero, SecurityImpersonation, TokenPrimary, out low)) throw Failed("DuplicateTokenEx");
    if (!ConvertStringSidToSid("S-1-16-4096", out sid)) throw Failed("ConvertStringSidToSid");
    var label = new TOKEN_MANDATORY_LABEL();
    label.Label.Sid = sid;
    label.Label.Attributes = SE_GROUP_INTEGRITY;
    int size = Marshal.SizeOf(label) + GetLengthSid(sid);
    IntPtr buffer = Marshal.AllocHGlobal(size);
    Marshal.StructureToPtr(label, buffer, false);
    if (!SetTokenInformation(low, TokenIntegrityLevel, buffer, size)) throw Failed("SetTokenInformation");
    var startup = new STARTUPINFO();
    startup.cb = Marshal.SizeOf(startup);
    PROCESS_INFORMATION info;
    if (!CreateProcessAsUser(low, null, commandLine, IntPtr.Zero, IntPtr.Zero, false, CREATE_NO_WINDOW, IntPtr.Zero, currentDirectory, ref startup, out info)) throw Failed("CreateProcessAsUser");
    WaitForSingleObject(info.hProcess, INFINITE);
    uint code;
    GetExitCodeProcess(info.hProcess, out code);
    CloseHandle(info.hThread); CloseHandle(info.hProcess); CloseHandle(low); CloseHandle(token);
    Marshal.FreeHGlobal(buffer);
    return (int)code;
  }
}
'@

exit [HknLowIntegrity]::Run($CommandLine, $WorkingDirectory)
