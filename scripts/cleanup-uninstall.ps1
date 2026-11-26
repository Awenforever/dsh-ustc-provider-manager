# Remove what uninstalling the pool plugin leaves behind: the provider rows it wrote, the
# key list it persisted, and the credentials it created. Run AFTER "dsh plugin remove".
#
# Only block-style provider entries whose enclosing key is ustc-<id>: are removed. A comment
# that mentions a pool ref, or a flow-style provider mapping, is reported instead of edited.
#
# The credential store is shared by every profile under this DSH_HOME and by the home layer.
# A ref still referenced anywhere else is KEPT: deleting it turns that profile into
# MISSING_CREDENTIAL with nothing on screen to explain why. Both the block form
#
#     refs:
#       USTC_POOL_K1_API_KEY: sk-...
#
# and the single-line flow form the host sometimes writes
#
#     refs: { USTC_POOL_K1_API_KEY: sk-... }
#
# are understood; a flow map is rebuilt without the removed keys.
#
# Usage:  powershell -File cleanup-uninstall.ps1 -Profile desktop [-DryRun]
param(
  [string]$Profile = "",
  [switch]$DryRun,
  [switch]$DeleteUnusedCredentials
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

function Get-CredentialRefs([string]$path) {
  $names = @()
  if (-not (Test-Path -LiteralPath $path)) { return $names }
  foreach ($line in [IO.File]::ReadAllLines($path)) {
    if ($line.TrimStart().StartsWith('#')) { continue }
    if ($line -match '^\s*refs:\s*\{(.*)\}\s*$') {
      foreach ($pair in ($Matches[1] -split ',')) {
        if ($pair -match '^\s*([A-Za-z0-9_.-]+)\s*:') { $names += $Matches[1] }
      }
      continue
    }
    if ($line -match '^\s*([A-Za-z0-9_.-]+)\s*:') { $names += $Matches[1] }
  }
  return $names
}

if ($Profile -eq "") {
  Write-Host 'refusing to run without -Profile: name the profile whose patch to clean.' -ForegroundColor Red
  exit 2
}
# A bare profile name only. "..\..\evil" used to clean a patch outside profiles/.
if ($Profile -match '[\\/]' -or $Profile -match '^\.\.?$') {
  Write-Host ('refusing a profile that is a path: ' + $Profile) -ForegroundColor Red
  exit 3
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

$dropItem = @{}
$keysStart = -1
$keysIndent = -1
$keysEnd = -1
$pluginStart = -1
$pluginIndent = -1
for ($i = 0; $i -lt $lines.Count; $i++) {
  if ($lines[$i] -match '^(\s*)-\s*id:\s*(?:dsh-)?ustc-provider-manager\s*$') { $pluginStart = $i; $pluginIndent = $Matches[1].Length; break }
}
if ($pluginStart -ge 0) {
  for ($i = $pluginStart + 1; $i -lt $lines.Count; $i++) {
    if ($drop[$i]) { continue }
    if ($lines[$i].Trim() -eq '') { continue }
    if ($lines[$i] -match '^(\s*)-\s*id:' -and (Get-Indent $lines[$i]) -le $pluginIndent) { break }
    if ($lines[$i] -match '^(\s*)keys:\s*$') { $keysIndent = $Matches[1].Length; $keysStart = $i; break }
  }
}
if ($keysStart -ge 0) {
  for ($i = $keysStart + 1; $i -lt $lines.Count; $i++) {
    if ($lines[$i].Trim() -eq '') { continue }
    if ((Get-Indent $lines[$i]) -le $keysIndent) { break }
    $keysEnd = $i
  }
  $pendingStart = -1
  $pendingHasPool = $false
  for ($i = $keysStart + 1; $i -le $keysEnd; $i++) {
    $line = $lines[$i]
    if ($line -match '^(\s*)-\s') {
      if ($pendingStart -ge 0 -and $pendingHasPool) {
        for ($j = $pendingStart; $j -lt $i; $j++) { $dropItem[$j] = $true }
      }
      $pendingStart = $i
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

$kept = New-Object System.Collections.Generic.List[string]
for ($i = 0; $i -lt $lines.Count; $i++) {
  if ($drop[$i] -or $dropItem[$i]) { continue }
  $kept.Add($lines[$i])
}
for ($i = 0; $i -lt $kept.Count; $i++) {
  foreach ($key in @('keys', 'providers')) {
    if ($kept[$i] -match ('^(\s*)' + $key + ':\s*$')) {
      $indent = $Matches[1].Length
      $hasChild = $false
      for ($j = $i + 1; $j -lt $kept.Count; $j++) {
        if ($kept[$j].Trim() -eq '') { continue }
        if ((Get-Indent $kept[$j]) -le $indent) { break }
        $hasChild = $true
        break
      }
      if (-not $hasChild) {
        if ($key -eq 'keys') { $kept[$i] = $kept[$i].TrimEnd() + ' []' } else { $kept[$i] = $kept[$i].TrimEnd() + ' {}' }
      }
    }
  }
}

$credFile = Join-Path $dshHome '.credentials.yaml'
$poolRefs = @(Get-CredentialRefs $credFile | Where-Object { $_ -like 'USTC_POOL_*' })

$stillUsed = @{}
if ($poolRefs.Count -gt 0) {
  $candidates = @()
  $profilesRoot = Join-Path $dshHome 'profiles'
  if (Test-Path -LiteralPath $profilesRoot) {
    foreach ($other in (Get-ChildItem -LiteralPath $profilesRoot -Directory -ErrorAction SilentlyContinue)) {
      if ($other.Name -eq $Profile) { continue }
      $candidates += (Join-Path $other.FullName 'cordis.patch.yml')
    }
  }
  $homePatch = Join-Path $dshHome 'cordis.patch.yml'
  if (Test-Path -LiteralPath $homePatch) { $candidates += $homePatch }
  foreach ($refName in $poolRefs) {
    # Substring, not a line pattern: the name may be quoted, inside a flow map, or part of a
    # keys: entry. Keeping a secret that is no longer used is harmless; deleting one that is
    # still used breaks a whole profile with MISSING_CREDENTIAL.
    foreach ($candidate in $candidates) {
      if (-not (Test-Path -LiteralPath $candidate)) { continue }
      if (([IO.File]::ReadAllText($candidate)).Contains($refName)) {
        if (-not $stillUsed.ContainsKey($refName)) { $stillUsed[$refName] = @() }
        $stillUsed[$refName] += (Split-Path (Split-Path $candidate -Parent) -Leaf)
      }
    }
    if ($stillUsed.ContainsKey($refName)) { Write-Host ('keeping ' + $refName + ': still referenced by ' + (($stillUsed[$refName] | Select-Object -Unique) -join ', ')) }
  }
}

$unusedRefs = @($poolRefs | Where-Object { -not $stillUsed.ContainsKey($_) })
# Never delete a credential unless asked: this store is shared by every profile and by the
# home layer, and a wrong guess breaks a profile with MISSING_CREDENTIAL.
$dropRefs = @()
if ($DeleteUnusedCredentials) { $dropRefs = $unusedRefs }

Write-Host ('provider-row / key-list lines to remove: ' + $removed)
Write-Host ('credential refs with no remaining reference: ' + $unusedRefs.Count)
if (-not $DeleteUnusedCredentials) {
  Write-Host 'credentials are NOT touched by default; rerun with -DeleteUnusedCredentials to remove the refs listed above'
}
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
  $out = New-Object System.Collections.Generic.List[string]
  foreach ($line in [IO.File]::ReadAllLines($credFile)) {
    if ($line -match '^(\s*)refs:\s*\{(.*)\}\s*$') {
      $indent = $Matches[1]
      $body = $Matches[2]
      $keptPairs = @()
      foreach ($pair in ($body -split ',')) {
        if ($pair.Trim() -eq '') { continue }
        if ($pair -match '^\s*([A-Za-z0-9_.-]+)\s*:') {
          if ($dropRefs -contains $Matches[1]) { continue }
        }
        $keptPairs += $pair.Trim()
      }
      if ($keptPairs.Count -eq 0) { $out.Add($indent + 'refs: {}') }
      else { $out.Add($indent + 'refs: { ' + ($keptPairs -join ', ') + ' }') }
      continue
    }
    if ($line -match '^\s*([A-Za-z0-9_.-]+)\s*:' -and ($dropRefs -contains $Matches[1])) { continue }
    $out.Add($line)
  }
  for ($i = 0; $i -lt $out.Count; $i++) {
    if ($out[$i] -match '^(\s*)refs:\s*$') {
      $indent = $Matches[1].Length
      $hasChild = $false
      for ($j = $i + 1; $j -lt $out.Count; $j++) {
        if ($out[$j].Trim() -eq '') { continue }
        if ((Get-Indent $out[$j]) -le $indent) { break }
        $hasChild = $true
        break
      }
      if (-not $hasChild) { $out[$i] = $out[$i].TrimEnd() + ' {}' }
    }
  }
  [IO.File]::WriteAllLines($credFile, $out, $utf8)
  Write-Host ('rewrote ' + $credFile)
}
Write-Host 'done'
if ($manual -gt 0) { exit 4 }
exit 0