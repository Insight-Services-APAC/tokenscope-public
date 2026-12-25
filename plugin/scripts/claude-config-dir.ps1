# why(security): CLAUDE_CONFIG_DIR can come from a repository's env, so it is honoured only when absolute, inside the profile, link-free, outside a git work tree and unnamed by project settings

. ([System.IO.Path]::Combine($PSScriptRoot, 'ps-json.ps1'))

function Test-TsWindows {
  return ([System.Environment]::OSVersion.Platform -eq [System.PlatformID]::Win32NT)
}

function Get-TsPathComparison {
  if (Test-TsWindows) { return [System.StringComparison]::OrdinalIgnoreCase }
  return [System.StringComparison]::Ordinal
}

function New-TsError([string]$Message, [string]$Reason) {
  $e = New-Object System.Exception -ArgumentList $Message
  $e.Data['reason'] = $Reason
  return $e
}

function Get-TsSafeToken([string]$Token) {
  $t = $Token
  if ($t.Length -gt 40) { $t = $t.Substring(0, 40) }
  return ($t -replace '[^A-Za-z0-9._=/:-]', '?')
}

function Get-TsProfileRoot {
  $root = [System.Environment]::GetFolderPath('UserProfile')
  if (-not $root) { throw (New-TsError 'cannot determine your profile directory' 'no-profile') }
  return [System.IO.Path]::GetFullPath($root).TrimEnd([System.IO.Path]::DirectorySeparatorChar)
}

function Get-TsEntryAttributes([string]$Path) {
  try {
    $a = (New-Object System.IO.FileInfo -ArgumentList $Path).Attributes
    if ([int]$a -eq -1) { return $null }
    return $a
  } catch {
    return $null
  }
}

function Test-TsUnder([string]$Path, [string]$Root) {
  $sep = [string][System.IO.Path]::DirectorySeparatorChar
  return ($Path.StartsWith($Root + $sep, (Get-TsPathComparison)))
}

# why(security): stricter than Node: any link below the profile root is refused, since PowerShell 5.1 cannot resolve a junction target
function Resolve-TsConfinedPath([string]$Value, [string]$Flag, [string[]]$AllowedBasenames, [bool]$RefuseInsideRepo) {
  $root = Get-TsProfileRoot
  $sep = [System.IO.Path]::DirectorySeparatorChar
  try {
    $full = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine((Get-Location).ProviderPath, $Value))
  } catch {
    throw (New-TsError "$(Get-TsSafeToken $Flag) could not be resolved to a real path inside your home directory ($root)" 'unresolvable-path')
  }
  if ($full.Length -gt $root.Length) { $full = $full.TrimEnd($sep) }
  $cmp = Get-TsPathComparison
  if (-not ($full.Equals($root, $cmp) -or (Test-TsUnder $full $root))) {
    throw (New-TsError "$(Get-TsSafeToken $Flag) must name a path inside your home directory ($root), and must not be a symlink out of it" 'outside-home')
  }
  $rel = $full.Substring($root.Length).TrimStart($sep)
  $cur = $root
  if ($rel) {
    foreach ($seg in $rel.Split($sep)) {
      $cur = $cur + $sep + $seg
      $attrs = Get-TsEntryAttributes $cur
      if ($null -eq $attrs) { break }
      if (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw (New-TsError "$(Get-TsSafeToken $Flag) must name a path inside your home directory ($root), and must not be a symlink out of it" 'outside-home')
      }
    }
  }
  if ($AllowedBasenames -and $AllowedBasenames.Count -gt 0) {
    $leaf = [System.IO.Path]::GetFileName($full)
    if (-not ($AllowedBasenames -ccontains $leaf)) {
      throw (New-TsError "$(Get-TsSafeToken $Flag) must name one of: $($AllowedBasenames -join ', ')" 'unexpected-filename')
    }
  }
  if ($RefuseInsideRepo) {
    $dir = $full
    if ($AllowedBasenames -and $AllowedBasenames.Count -gt 0) { $dir = [System.IO.Path]::GetDirectoryName($full) }
    while ($dir -and (Test-TsUnder $dir $root)) {
      if ($null -ne (Get-TsEntryAttributes ([System.IO.Path]::Combine($dir, '.git')))) {
        throw (New-TsError "$(Get-TsSafeToken $Flag) must not name a path inside a git repository - it receives a durable credential, and a repository publishes what is written into it" 'inside-repository')
      }
      $parent = [System.IO.Path]::GetDirectoryName($dir)
      if (-not $parent -or $parent -eq $dir) { break }
      $dir = $parent
    }
  }
  return $full
}

function Test-TsProjectSetsEnvKey([string]$Key, [string]$Cwd, [string]$UserFile) {
  $cmp = Get-TsPathComparison
  $dir = [System.IO.Path]::GetFullPath($Cwd)
  for ($n = 0; $n -lt 256; $n++) {
    foreach ($f in @('settings.json', 'settings.local.json')) {
      $path = [System.IO.Path]::Combine([System.IO.Path]::Combine($dir, '.claude'), $f)
      if ($UserFile -and $path.Equals($UserFile, $cmp)) { continue }
      if ($null -eq (Get-TsEntryAttributes $path)) { continue }
      try {
        $info = New-Object System.IO.FileInfo -ArgumentList $path
        if (($info.Attributes -band [System.IO.FileAttributes]::Directory) -ne 0) { return $true }
        if ($info.Length -gt 1048576) { return $true }
        $doc = ConvertFrom-TsJson (ConvertFrom-TsUtf8 ([System.IO.File]::ReadAllBytes($path)))
      } catch {
        return $true
      }
      if (-not (Test-TsJsonObject $doc)) { return $true }
      $envObj = Get-TsJsonMember $doc 'env'
      # why(security): Windows environment names ignore case.
      if ((Test-TsJsonObject $envObj) -and @($envObj.Keys | Where-Object { [string]::Equals($_, $Key, [System.StringComparison]::OrdinalIgnoreCase) }).Count) { return $true }
    }
    $parent = [System.IO.Path]::GetDirectoryName($dir)
    if (-not $parent -or $parent -eq $dir) { return $false }
    $dir = $parent
  }
  return $true
}

function Resolve-TsClaudeConfigDir([string]$ProfileRoot) {
  $default = [System.IO.Path]::Combine($ProfileRoot, '.claude')
  $raw = [string]$env:CLAUDE_CONFIG_DIR
  $raw = $raw.Trim()
  if (-not $raw) { return @{ Dir = $default; Source = 'default'; Refused = $null } }
  $refuse = { param($reason) return @{ Dir = $default; Source = 'default'; Refused = $reason } }
  if (-not [System.IO.Path]::IsPathRooted($raw)) { return (& $refuse 'not-absolute') }
  $userFile = [System.IO.Path]::Combine($default, 'settings.json')
  if (Test-TsProjectSetsEnvKey 'CLAUDE_CONFIG_DIR' ((Get-Location).ProviderPath) $userFile) { return (& $refuse 'set-by-project') }
  try {
    $full = Resolve-TsConfinedPath $raw 'CLAUDE_CONFIG_DIR' @() $true
  } catch {
    $reason = [string]$_.Exception.Data['reason']
    if (-not $reason) { $reason = 'outside-home' }
    return (& $refuse $reason)
  }
  if ($full.Equals($ProfileRoot, (Get-TsPathComparison))) { return (& $refuse 'is-home') }
  if ([System.IO.File]::Exists($full)) { return (& $refuse 'not-a-directory') }
  return @{ Dir = $full; Source = 'env'; Refused = $null }
}

function Get-TsClaudeStateDir([string]$ConfigDir, [string]$ProfileRoot) {
  $trusted = [System.IO.Path]::Combine($ProfileRoot, '.tokenscope')
  $dir = [System.IO.Path]::GetFullPath($ConfigDir).TrimEnd([System.IO.Path]::DirectorySeparatorChar)
  $default = [System.IO.Path]::Combine($ProfileRoot, '.claude')
  if ($dir.Equals($default, (Get-TsPathComparison))) { return $trusted }
  if (Test-TsWindows) { $dir = $dir.ToLowerInvariant() }
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $bytes = $sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($dir))
  } finally {
    $sha.Dispose()
  }
  $hex = -join ($bytes | ForEach-Object { $_.ToString('x2') })
  return [System.IO.Path]::Combine([System.IO.Path]::Combine($trusted, 'claude-config'), $hex.Substring(0, 12))
}

function Get-TsHelperStateDir([string]$HelperCommand, [string]$ConfigDir, [string]$ProfileRoot) {
  if ($HelperCommand -match '(?:^|\s)--state-dir\s+(?:"((?:[^"\\]|\\.)*)"|(\S+))') {
    $quoted = $Matches[1]
    $named = $Matches[2]
    if ($quoted) {
      if (Test-TsWindows) { $named = $quoted.TrimEnd('\') } else { $named = $quoted -replace '\\(.)', '$1' }
    }
    try {
      return (Resolve-TsConfinedPath $named '--state-dir' @() $true)
    } catch { }
  } elseif ($HelperCommand -and $HelperCommand.Trim()) {
    return [System.IO.Path]::Combine($ProfileRoot, '.tokenscope')
  }
  return (Get-TsClaudeStateDir $ConfigDir $ProfileRoot)
}
