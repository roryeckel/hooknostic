# Reads, and with -Set first makes, the access control of a smoke home's
# private root on Windows (scripts/smoke-home.mjs, privateRoot): owned by the
# current user, inheritance from the parent cut, and one rule, full control for
# the current user, inherited by everything made inside. Prints one JSON line:
# { user, owner, protected, rules: [{ sid, type, inherited, rights,
# inheritance, propagation }] }, every account by SID and each rule's
# FileSystemRights, InheritanceFlags and PropagationFlags as numbers.
# Windows PowerShell 5.1; started from a tool folder with
# toolEnvironment(), and it starts nothing.
param([Parameter(Mandatory = $true)][string]$Path, [switch]$Set)
$ErrorActionPreference = "Stop"
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
if ($Set) {
  $acl = New-Object System.Security.AccessControl.DirectorySecurity
  $acl.SetOwner($user)
  $acl.SetAccessRuleProtection($true, $false)
  $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
    $user, "FullControl", "ContainerInherit,ObjectInherit", "None", "Allow")
  $acl.AddAccessRule($rule)
  Set-Acl -LiteralPath $Path -AclObject $acl
}
$acl = Get-Acl -LiteralPath $Path
$sid = [System.Security.Principal.SecurityIdentifier]
$rules = @($acl.GetAccessRules($true, $true, $sid) | ForEach-Object {
    [pscustomobject]@{
      sid         = $_.IdentityReference.Value
      type        = "$($_.AccessControlType)"
      inherited   = $_.IsInherited
      rights      = [int]$_.FileSystemRights
      inheritance = [int]$_.InheritanceFlags
      propagation = [int]$_.PropagationFlags
    }
  })
[pscustomobject]@{
  user      = $user.Value
  owner     = $acl.GetOwner($sid).Value
  protected = $acl.AreAccessRulesProtected
  rules     = $rules
} | ConvertTo-Json -Compress -Depth 4
