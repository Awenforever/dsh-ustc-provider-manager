# Remove what uninstalling the pool plugin leaves behind: the provider rows it wrote, the
# key list it persisted, and the credentials it created. Run AFTER "dsh plugin remove".
#
# Only block-style entries whose enclosing key is ustc-<id>: are removed. A comment that
# mentions a pool ref, or a flow-style mapping on one line, is reported instead of edited.
#
# The credential store is shared by every profile under this DSH_HOME: a ref another
# profile still references is KEPT, because deleting it turns that profile into
# MISSING_CREDENTIAL on every request with nothing on screen to explain why.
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

# The plugin also persisted its key list. Leaving it means a reinstall inherits ghost keys
# whose credentials are gone, and every request then fails with MISSING_CREDENTIAL.
$kept = New-Object System.Collections.Generic.List[string]
$dropItem = @{}
$inKeys = $false
$keysIndent = -1
$keysStart = -1
$keysEnd = -1
for ($i = 0; $i -lt $lines.Count; $i++) {
  if ($drop[$i]) { continue }
  if ($lines[$i] -match '^(\s*)keys:\s*$') { $keysIndent = $Matches[1].Length; $keysStart = $i; break }
}
if ($keysStart -ge 0) {
  for ($i = $keysStart + 1; $i -lt $lines.Count; $i++) {
    if ($lines[$i].Trim() -eq '') { continue }
    if ((Get-Indent $lines[$i]) -le $keysIndent) { break }
    $keysEnd = $i
  }
  $itemStart = -1
  $itemIndent = -1
  $dropItem = @{}
  $pendingStart = -1
  $pendingIndent = -1
  $pendingHasPool = $false
  for ($i = $keysStart + 1; $i -le $keysEnd; $i++) {
    $line = $lines[$i]
    $isItem = $line -match '^(\s*)-\s'
    if ($isItem) {
      if ($pendingStart -ge 0 -and $pendingHasPool) {
        for ($j = $pendingStart; $j -lt $i; $j++) { $dropItem[$j] = $true }
      }
      $pendingStart = $i
      $pendingIndent = Get-Indent $line
      $pendingHasPool = $line -match 'USTC_POOL_'
      continue
    }
    if ($pendingStart -ge 0 -and $line -match 'USTC_POOL_') { $pendingHasPool = $true }
  }
  if ($pendingStart -ge 0 -and $pendingHasPool) {
    for ($j = $pendingStart; $j -le $keysEnd; $j++) { $dropItem[$j] = $true }
  }
  if ($dropItem.Count -gt 0) { $removed += $dropItem.Count }
}
for ($i = 0; $i -lt $lines.Count; $i++) {
  if ($drop[$i] -or $dropItem[$i]) { continue }
  $kept.Add($lines[$i])
}
# An emptied list must stay a list, or the host reads null and the key list disappears.
for ($i = 0; $i -lt $kept.Count; $i++) {
  if ($kept[$i] -match '^(\s*)keys:\s*$') {
    $indent = $Matches[1].Length
    $hasChild = $false
    for ($j = $i + 1; $j -lt $kept.Count; $j++) {
      if ($kept[$j].Trim() -eq '') { continue }
      if ((Get-Indent $kept[$j]) -le $indent) { break }
      $hasChild = $true
      break
    }
    if (-not $hasChild) { $kept[$i] = $kept[$i].TrimEnd() + ' []' }
  }
  if ($kept[$i] -match '^(\s*)providers:\s*$') {
    $indent = $Matches[1].Length
    $hasChild = $false
    for ($j = $i + 1; $j -lt $kept.Count; $j++) {
      if ($kept[$j].Trim() -eq '') { continue }
      if ((Get-Indent $kept[$j]) -le $indent) { break }
      $hasChild = $true
      break
    }
    if (-not $hasChild) { $kept[$i] = $kept[$i].TrimEnd() + ' {}' }
  }
}

$credFile = Join-Path $dshHome '.credentials.yaml'
$poolRefs = @()
if (Test-Path -LiteralPath $credFile) {
  foreach ($refLine in ([IO.File]::ReadAllLines($credFile) | Where-Object { $_ -match '^\s*USTC_POOL_' })) {
    $poolRefs += (($refLine -split ':')[0]).Trim()
  }
}

$stillUsed = @{}
$profilesRoot = Join-Path $dshHome 'profiles'
if ($poolRefs.Count -gt 0 -and (Test-Path -LiteralPath $profilesRoot)) {
  foreach ($refName in $poolRefs) {
    $users = @()
    foreach ($other in (Get-ChildItem -LiteralPath $profilesRoot -Directory -ErrorAction SilentlyContinue)) {
      if ($other.Name -eq $Profile) { continue }
      $otherPatch = Join-Path $other.FullName 'cordis.patch.yml'
      if (-not (Test-Path -LiteralPath $otherPatch)) { continue }
      $pattern = 'apiKeyEnv:\s*' + [regex]::Escape($refName) + '\s*$'
      $hit = [IO.File]::ReadAllLines($otherPatch) | Where-Object { $_ -match $pattern }
      if ($hit) { $users += $other.Name }
    }
    if ($users.Count -gt 0) {
      $stillUsed[$refName] = $users
      Write-Host ('keeping ' + $refName + ': still referenced by ' + ($users -join ', '))
    }
  }
}

$dropRefs = @($poolRefs | Where-Object { -not $stillUsed.ContainsKey($_) })

Write-Host ('provider-row / key-list lines to remove: ' + $removed)
Write-Host ('credential refs to remove: ' + $dropRefs.Count)
if ($stillUsed.Count -gt 0) { Write-Host ('credential refs kept (used elsewhere): ' + $stillUsed.Count) }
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
if ($dropRefs.Count -gt 0) {
  Copy-Item -LiteralPath $credFile -Destination ($credFile + '.bak-cleanup-' + $stamp) -Force
  $rest = [IO.File]::ReadAllLines($credFile) | Where-Object {
    $name = (($_ -split ':')[0]).Trim()
    -not ($dropRefs -contains $name)
  }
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
