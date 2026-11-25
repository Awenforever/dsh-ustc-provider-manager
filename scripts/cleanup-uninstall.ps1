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
function Get-Indent([string]$text) {
  if ($text -match '^(\s*)') { return $Matches[1].Length }
  return 0
}
$drop = New-Object 'bool[]' $lines.Count
$removed = 0
for ($i = 0; $i -lt $lines.Count; $i++) {
  if ($lines[$i] -notmatch 'apiKeyEnv:\s*USTC_POOL_') { continue }
  # Walk up to the line that opens this provider entry: the first ancestor with a smaller
  # indent (a key) or a "- " item at the same indent.
  $target = $i
  $credIndent = Get-Indent $lines[$i]
  for ($j = $i - 1; $j -ge 0; $j--) {
    if ($lines[$j].Trim() -eq '') { $target = $j; continue }
    $indent = Get-Indent $lines[$j]
    if ($indent -lt $credIndent) { $target = $j; $credIndent = $indent; break }
  }
  # Walk down until the block ends (a non-blank line at or below the opening indent).
  $end = $i
  $openIndent = $credIndent
  for ($j = $i + 1; $j -lt $lines.Count; $j++) {
    if ($lines[$j].Trim() -eq '') { continue }
    if ((Get-Indent $lines[$j]) -le $openIndent) { break }
    $end = $j
  }
  for ($j = $target; $j -le $end; $j++) { if (-not $drop[$j]) { $drop[$j] = $true; $removed += 1 } }
}
$kept = New-Object System.Collections.Generic.List[string]
for ($i = 0; $i -lt $lines.Count; $i++) { if (-not $drop[$i]) { $kept.Add($lines[$i]) } }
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