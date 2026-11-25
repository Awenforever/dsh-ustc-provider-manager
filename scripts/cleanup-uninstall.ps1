# Remove what uninstalling the pool plugin leaves behind: pool-owned provider rows and
# the credentials it created. Run AFTER `dsh plugin remove` and AFTER rolling the default
# model back, because a profile that still points at the pool cannot start.
#
# Usage:  powershell -File cleanup-uninstall.ps1 [-Profile desktop] [-DryRun]
param(
  [string]$Profile = "",
  [switch]$DryRun
)
$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false)
function Resolve-DshHome {
  if ($env:DSH_HOME -and (Test-Path -LiteralPath $env:DSH_HOME)) { return $env:DSH_HOME }
  return (Join-Path $env:USERPROFILE '.dsh')
}
$dshHome = Resolve-DshHome
if ($Profile -eq "") {
  Write-Host 'refusing to run without -Profile: name the profile whose patch to clean.' -ForegroundColor Red
  exit 2
}
$patch = Join-Path $dshHome ('profiles/' + $Profile + '/cordis.patch.yml')
if (-not (Test-Path -LiteralPath $patch)) { Write-Host ('not found: ' + $patch) -ForegroundColor Red; exit 3 }
$lines = [IO.File]::ReadAllLines($patch)
$kept = New-Object System.Collections.Generic.List[string]
$removed = 0
foreach ($line in $lines) {
  if ($line -match 'apiKeyEnv:\s*USTC_POOL_') { $removed += 1; continue }
  $kept.Add($line)
}
Write-Host ('provider-row lines to remove: ' + $removed)
$credFile = Join-Path $dshHome '.credentials.yaml'
$credLines = @()
if (Test-Path -LiteralPath $credFile) {
  $credLines = @([IO.File]::ReadAllLines($credFile) | Where-Object { $_ -match 'USTC_POOL_' })
  Write-Host ('credential refs to remove: ' + $credLines.Count)
}
if ($DryRun) {
  Write-Host 'dry run: nothing written'
  exit 0
}
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
if ($removed -gt 0) {
  Copy-Item -LiteralPath $patch -Destination ($patch + '.bak-cleanup-' + $stamp) -Force
  [IO.File]::WriteAllLines($patch, $kept, $utf8)
  Write-Host ('rewrote ' + $patch)
}
if ($credLines.Count -gt 0) {
  Copy-Item -LiteralPath $credFile -Destination ($credFile + '.bak-cleanup-' + $stamp) -Force
  $rest = @([IO.File]::ReadAllLines($credFile) | Where-Object { $_ -notmatch 'USTC_POOL_' })
  [IO.File]::WriteAllLines($credFile, $rest, $utf8)
  Write-Host ('rewrote ' + $credFile)
}
Write-Host 'done'
exit 0