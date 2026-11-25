# Remove what uninstalling the pool plugin leaves behind: the provider rows it wrote and
# the credentials it created. Run AFTER "dsh plugin remove" and after rolling the default
# model back, because a profile that still points at the pool cannot start.
#
# Only block-style entries whose enclosing key is ustc-<id>: are removed. A comment that
# mentions a pool ref, or a flow-style mapping on one line, is reported instead of edited:
# indentation cannot delimit those, and a wrong guess deletes the user providers.
#
# Usage:  powershell -File cleanup-uninstall.ps1 -Profile desktop [-DryRun]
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

function Get-Indent([string]$text) {
  if ($text -match '^(\s*)') { return $Matches[1].Length }
  return 0
}

if ($Profile -eq "") {
  Write-Host 'refusing to run without -Profile: name the profile whose patch to clean.' -ForegroundColor Red
  exit 2
}

$dshHome = Resolve-DshHome
$patch = Join-Path $dshHome ('profiles/' + $Profile + '/cordis.patch.yml')
if (-not (Test-Path -LiteralPath $patch)) { Write-Host ('not found: ' + $patch) -ForegroundColor Red; exit 3 }

$lines = [IO.File]::ReadAllLines($patch)
$drop = New-Object 'bool[]' $lines.Count
$removed = 0
$manual = 0

for ($i = 0; $i -lt $lines.Count; $i++) {
  $line = $lines[$i]
  if (-not ($line -match 'apiKeyEnv:\s*USTC_POOL_')) { continue }
  if ($line.TrimStart().StartsWith('#')) { continue }
  if ($line -match '\{') {
    Write-Host ('manual cleanup needed (flow style): ' + $line.Trim())
    $manual += 1
    continue
  }
  $credIndent = Get-Indent $line
  $target = -1
  for ($j = $i - 1; $j -ge 0; $j--) {
    if ($lines[$j].Trim() -eq '') { continue }
    if ($lines[$j].TrimStart().StartsWith('#')) { continue }
    if ((Get-Indent $lines[$j]) -lt $credIndent) { $target = $j; break }
  }
  if ($target -lt 0 -or $lines[$target] -notmatch '^\s*ustc-[A-Za-z0-9_-]+:\s*$') {
    Write-Host ('manual cleanup needed (cannot delimit the entry): ' + $line.Trim())
    $manual += 1
    continue
  }
  $openIndent = Get-Indent $lines[$target]
  $end = $i
  for ($j = $i + 1; $j -lt $lines.Count; $j++) {
    if ($lines[$j].Trim() -eq '') { continue }
    if ((Get-Indent $lines[$j]) -le $openIndent) { break }
    $end = $j
  }
  for ($j = $target; $j -le $end; $j++) { if (-not $drop[$j]) { $drop[$j] = $true; $removed += 1 } }
}

$kept = New-Object System.Collections.Generic.List[string]
for ($i = 0; $i -lt $lines.Count; $i++) { if (-not $drop[$i]) { $kept.Add($lines[$i]) } }

$credFile = Join-Path $dshHome '.credentials.yaml'
$credLines = @()
if (Test-Path -LiteralPath $credFile) {
  $credLines = @([IO.File]::ReadAllLines($credFile) | Where-Object { $_ -match '^\s*USTC_POOL_' })
}

Write-Host ('provider-row lines to remove: ' + $removed)
Write-Host ('credential refs to remove: ' + $credLines.Count)
if ($manual -gt 0) { Write-Host ($manual.ToString() + ' entries need manual cleanup, see above') }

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
  $rest = [IO.File]::ReadAllLines($credFile) | Where-Object { $_ -notmatch '^\s*USTC_POOL_' }
  # An empty mapping must stay a mapping: a bare "refs:" parses as null and every later
  # credential write fails with "Expected YAML collection at refs".
  $fixed = New-Object System.Collections.Generic.List[string]
  $restArr = @($rest)
  for ($i = 0; $i -lt $restArr.Count; $i++) {
    $line = $restArr[$i]
    if ($line -match '^(\s*)refs:\s*$') {
      $indent = Get-Indent $line
      $hasChild = $false
      for ($j = $i + 1; $j -lt $restArr.Count; $j++) {
        if ($restArr[$j].Trim() -eq '') { continue }
        if ((Get-Indent $restArr[$j]) -le $indent) { break }
        $hasChild = $true
        break
      }
      if (-not $hasChild) {
        $fixed.Add($line.TrimEnd() + ' {}')
        continue
      }
    }
    $fixed.Add($line)
  }
  [IO.File]::WriteAllLines($credFile, $fixed, $utf8)
  Write-Host ('rewrote ' + $credFile)
}
Write-Host 'done'
if ($manual -gt 0) { exit 4 }
exit 0
