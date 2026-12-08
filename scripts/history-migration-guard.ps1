param()
$ErrorActionPreference = 'Stop'
$handles = [Collections.Generic.List[IO.FileStream]]::new()
$lockedPaths = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
try {
  while ($null -ne ($line = [Console]::In.ReadLine())) {
    try {
      $request = $line | ConvertFrom-Json
      switch ($request.op) {
        'lock' {
          if ($handles.Count -ne 0 -or @($request.paths).Count -lt 2) { throw 'invalid' }
          foreach ($file in $request.paths) {
            if (![IO.Path]::IsPathFullyQualified($file)) { throw 'invalid' }
            $full = [IO.Path]::GetFullPath($file)
            if (!$lockedPaths.Add($full)) { throw 'duplicate' }
            $attrs = [IO.File]::GetAttributes($full)
            if ($attrs -band [IO.FileAttributes]::ReparsePoint) { throw 'link' }
            $share = [IO.FileShare]::Read -bor [IO.FileShare]::Delete
            $handles.Add([IO.File]::Open($full, [IO.FileMode]::Open, [IO.FileAccess]::Read, $share))
          }
        }
        'secure' {
          $dir = [IO.Path]::GetFullPath($request.directory)
          $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
          $acl = [Security.AccessControl.DirectorySecurity]::new()
          $acl.SetAccessRuleProtection($true, $false)
          $acl.SetOwner($sid)
          $inheritance = [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit
          $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, [Security.AccessControl.FileSystemRights]::FullControl, $inheritance, [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow))
          Set-Acl -LiteralPath $dir -AclObject $acl
          $actual = Get-Acl -LiteralPath $dir
          $rules = @($actual.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
          if (!$actual.AreAccessRulesProtected -or $actual.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value -or $rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $sid.Value -or $rules[0].AccessControlType -ne 'Allow' -or $rules[0].FileSystemRights -ne 'FullControl') { throw 'acl' }
        }
        'secure-file' {
          $file = [IO.Path]::GetFullPath($request.file)
          $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
          $acl = [Security.AccessControl.FileSecurity]::new()
          $acl.SetAccessRuleProtection($true, $false)
          $acl.SetOwner($sid)
          $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, [Security.AccessControl.FileSystemRights]::FullControl, [Security.AccessControl.AccessControlType]::Allow))
          Set-Acl -LiteralPath $file -AclObject $acl
          $actual = Get-Acl -LiteralPath $file
          $rules = @($actual.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
          if (!$actual.AreAccessRulesProtected -or $actual.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value -or $rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $sid.Value -or $rules[0].AccessControlType -ne 'Allow' -or $rules[0].FileSystemRights -ne 'FullControl') { throw 'acl' }
        }
        'replace' {
          $target = [IO.Path]::GetFullPath($request.target)
          $candidate = [IO.Path]::GetFullPath($request.candidate)
          $backup = [IO.Path]::GetFullPath($request.backup)
          if (!$lockedPaths.Contains($target) -or [IO.File]::Exists($backup) -or [IO.Path]::GetDirectoryName($candidate) -ne [IO.Path]::GetDirectoryName($target) -or [IO.Path]::GetDirectoryName($backup) -ne [IO.Path]::GetDirectoryName($target)) { throw 'invalid' }
          [IO.File]::Replace($candidate, $target, $backup)
        }
        'quit' { [Console]::Out.WriteLine('{"ok":true}'); break }
        default { throw 'invalid' }
      }
      if ($request.op -eq 'quit') { break }
      [Console]::Out.WriteLine('{"ok":true}')
    } catch { [Console]::Out.WriteLine('{"ok":false}'); break }
  }
} finally { foreach ($handle in $handles) { $handle.Dispose() } }
