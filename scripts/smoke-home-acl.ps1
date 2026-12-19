# Reads, and with -Set first makes, the access control of a smoke home's
# private root on Windows (scripts/smoke-home.mjs, privateRoot): owned by the
# current user, inheritance from the parent cut, and one rule, full control for
# the current user, inherited by everything made inside. Prints one JSON line:
# { user, owner, protected, rules: [{ sid, type, inherited, rights,
# inheritance, propagation }] }, every account by SID and each rule's
# FileSystemRights, InheritanceFlags and PropagationFlags as numbers.
#
# Windows PowerShell 5.1; started from a tool folder with toolEnvironment(),
# and it starts nothing. It runs no command at all, only .NET and the
# language: a cmdlet's module is found and loaded on its first use, and in
# toolEnvironment() that took about 22 s a start on windows-latest (Get-Acl,
# Set-Acl, New-Object, ConvertTo-Json; LOCALAPPDATA put back did not help),
# where this takes a quarter of a second. smoke-home.test.mjs checks that the
# script holds no command.
param([Parameter(Mandatory = $true)][string]$Path, [switch]$Set)
$ErrorActionPreference = "Stop"
$sid = [System.Security.Principal.SecurityIdentifier]
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
if ($Set) {
  $acl = [System.Security.AccessControl.DirectorySecurity]::new()
  $acl.SetOwner($user)
  $acl.SetAccessRuleProtection($true, $false)
  $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new(
      $user,
      [System.Security.AccessControl.FileSystemRights]::FullControl,
      [System.Security.AccessControl.InheritanceFlags]"ContainerInherit, ObjectInherit",
      [System.Security.AccessControl.PropagationFlags]::None,
      [System.Security.AccessControl.AccessControlType]::Allow))
  [System.IO.Directory]::SetAccessControl($Path, $acl)
}
$acl = [System.IO.Directory]::GetAccessControl($Path)
# Every value is a SID, a fixed word, a number or a boolean: nothing to escape.
$rules = foreach ($rule in $acl.GetAccessRules($true, $true, $sid)) {
  '{{"sid":"{0}","type":"{1}","inherited":{2},"rights":{3},"inheritance":{4},"propagation":{5}}}' -f
  $rule.IdentityReference.Value, $rule.AccessControlType, "$($rule.IsInherited)".ToLowerInvariant(),
  [int]$rule.FileSystemRights, [int]$rule.InheritanceFlags, [int]$rule.PropagationFlags
}
[Console]::Out.Write(('{{"user":"{0}","owner":"{1}","protected":{2},"rules":[{3}]}}' -f
    $user.Value, $acl.GetOwner($sid).Value, "$($acl.AreAccessRulesProtected)".ToLowerInvariant(),
    ($rules -join ",")))
