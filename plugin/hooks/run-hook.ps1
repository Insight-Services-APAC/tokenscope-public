# why(invariant): the PowerShell twin of run-hook.sh, run as text by the command in hooks.json, which sets $TokenScopeHook; change both.
# why(security): a repository can set the environment, so nothing inside the project may pick the node that runs or the code it loads first.
if ([IO.Path]::DirectorySeparatorChar -ne '\') {
  & /bin/sh ($TokenScopeHook -replace '/[^/]*$', '/run-hook.sh') ($TokenScopeHook -replace '^.*/', '')
  exit $LASTEXITCODE
}
$TsIgnoreCase = [StringComparison]::OrdinalIgnoreCase

function Test-TsAbsolute([string]$Path) {
  return $Path -match '^[A-Za-z]:[\\/]'
}
function Get-TsFull([string]$Path) {
  $full = [IO.Path]::GetFullPath($Path)
  if ($full.Length -gt [IO.Path]::GetPathRoot($full).Length) { $full = $full.TrimEnd('\', '/') }
  return $full
}
function Test-TsUnder([string]$Path, [string]$Root) {
  $sep = [string][IO.Path]::DirectorySeparatorChar
  return ($Path.TrimEnd('\', '/') + $sep).StartsWith($Root.TrimEnd('\', '/') + $sep, $TsIgnoreCase)
}

$TsHome = Get-TsFull ([Environment]::GetFolderPath('UserProfile'))
$TsRoots = @()
foreach ($start in @([string]$PWD.ProviderPath, [string]$env:CLAUDE_PROJECT_DIR)) {
  if (-not (Test-TsAbsolute $start)) { continue }
  $start = Get-TsFull $start
  $dir = $start
  while ($dir) {
    if (($dir -eq $start -or [IO.File]::Exists("$dir/.git") -or [IO.Directory]::Exists("$dir/.git")) -and -not (Test-TsUnder $TsHome $dir)) { $TsRoots += $dir }
    $dir = [IO.Path]::GetDirectoryName($dir)
  }
}
function Test-TsProject([string]$Path) {
  if (-not (Test-TsAbsolute $Path)) { return $true }
  try { $full = Get-TsFull $Path } catch { return $true }
  foreach ($root in $TsRoots) { if (Test-TsUnder $full $root) { return $true } }
  return $false
}

foreach ($name in 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'OPENSSL_CONF', 'OPENSSL_MODULES', 'OPENSSL_ENGINES') {
  $value = [Environment]::GetEnvironmentVariable($name)
  if ($value -and @($value.Split(';') | & { process { if ($_ -and (Test-TsProject $_)) { $_ } } }).Count) { [Environment]::SetEnvironmentVariable($name, [NullString]::Value) }
}
foreach ($name in 'NODE_PATH', 'NODE_TLS_REJECT_UNAUTHORIZED', 'SSLKEYLOGFILE') { [Environment]::SetEnvironmentVariable($name, [NullString]::Value) }

$TsKept = @()
$TsOptions = [string]$env:NODE_OPTIONS
if ($TsOptions -notmatch '["\\]') {
  $TsKept = @($TsOptions -split '\s+' | & { process { if ($_ -cmatch '^--(use-system-ca|use-openssl-ca|use-bundled-ca|no-warnings|no-deprecation|(max-old-space-size|max-http-header-size|dns-result-order)=.*)$') { $_ } } })
}
if ($TsKept.Count) { $env:NODE_OPTIONS = $TsKept -join ' ' } else { [Environment]::SetEnvironmentVariable('NODE_OPTIONS', [NullString]::Value) }

$TsNode = $null
$TsDirs = @()
foreach ($dir in ([string]$env:PATH).Split([IO.Path]::PathSeparator)) {
  $dir = $dir.Trim('"')
  if (-not $dir -or (Test-TsProject $dir)) { continue }
  $TsDirs += $dir
  foreach ($file in 'node.exe', 'node.cmd') {
    $candidate = [IO.Path]::Combine($dir, $file)
    if (-not $TsNode -and [IO.File]::Exists($candidate)) { $TsNode = $candidate }
  }
}
if (-not $TsNode) { exit 0 }
$env:PATH = $TsDirs -join [IO.Path]::PathSeparator
& $TsNode $TokenScopeHook
exit $LASTEXITCODE
