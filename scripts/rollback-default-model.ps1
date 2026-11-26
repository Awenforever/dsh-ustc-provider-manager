# Restore an effective default model to a direct provider, undoing the pool switch.
#
# DSH composes patches last-wins: within a file the LAST matching entry applies, and the
# home layer ($DSH_HOME/cordis.patch.yml) is applied after any profile layer. This script
# edits the highest-precedence occurrence and verifies by replaying the composed result.
#
# Usage (one target must be named):
#   powershell -File rollback-default-model.ps1 -Profile desktop -Provider <direct-provider>
#   powershell -File rollback-default-model.ps1 -Profile desktop -Provider <p> -DryRun
#   powershell -File rollback-default-model.ps1 -Profile desktop -Provider <p> -Model <id>
#   powershell -File rollback-default-model.ps1 -AllProfiles -Provider <p>   # every profile
#
# The home layer is written too when it already declares the provider, because it wins
# over any profile. -AllProfiles touches every profile that declares agent-default-model.
#
# Exit codes: 0 ok, 2 no -Profile (refused), 3 missing target, 5 verification failed,
#             6 partial failure (includes "target does not declare the provider"; pass
#             -Force to write it anyway).
#
# Uninstalling the plugin requires rolling the default model back FIRST: the default model
# would otherwise still point at the pool provider, which no longer exists.
param(
  [string]$Provider = '',
  [string]$Model = '',
  [string]$Profile = '',
  [switch]$AllProfiles,
  [switch]$DryRun,
  [switch]$Force
)
# Rewriting every profile on a bare run is a footgun: on a real host it changed profiles
# that had nothing to do with this provider. One target must be named explicitly.
if ($Profile -eq '' -and -not $AllProfiles) {
  Write-Host 'refusing to run without -Profile: name the profile to roll back, or pass -AllProfiles to touch every profile that declares agent-default-model.' -ForegroundColor Red
  exit 2
}
$ErrorActionPreference = 'Continue'
$utf8 = [Text.UTF8Encoding]::new($false)
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
if ($Provider -eq "") {
  Write-Host 'refusing to run without -Provider: name the provider to make default (there is no implicit default).' -ForegroundColor Red
  exit 2
}
$setModel = $PSBoundParameters.ContainsKey('Model') -and $Model -ne ''

function Resolve-DshHome {
  if ($env:DSH_HOME -and (Test-Path -LiteralPath $env:DSH_HOME)) { return $env:DSH_HOME }
  return (Join-Path $env:USERPROFILE '.dsh')
}

$dshHome = Resolve-DshHome
$homePatch = Join-Path $dshHome 'cordis.patch.yml'
$profilesRoot = Join-Path $dshHome 'profiles'

$targets = @()
if (Test-Path -LiteralPath $homePatch) { $targets += $homePatch }
if ($Profile -ne '') {
  # An explicit path (absolute, or containing a separator) is taken as given; a bare name
  # is looked up under $DSH_HOME/profiles only. Resolving against the current directory
  # first meant a folder named "desktop" in the cwd was edited instead of the real profile.
  $isExplicitPath = [IO.Path]::IsPathRooted($Profile) -or $Profile.Contains('\') -or $Profile.Contains('/')
  $asPath = $Profile
  if (-not $isExplicitPath) {
    $asPath = Join-Path $profilesRoot $Profile
  }
  if (-not (Test-Path -LiteralPath $asPath)) {
    Write-Error ('profile not found (a bare name is looked up under ' + $profilesRoot + '): ' + $Profile)
    exit 3
  }
  $candidate = if ((Get-Item -LiteralPath $asPath -Force).PSIsContainer) { Join-Path $asPath 'cordis.patch.yml' } else { $asPath }
  if (-not (Test-Path -LiteralPath $candidate)) { Write-Error ('no cordis.patch.yml at ' + $asPath); exit 3 }
  $targets += $candidate
} elseif (Test-Path -LiteralPath $profilesRoot) {
  $targets += @(Get-ChildItem -LiteralPath $profilesRoot -Directory | ForEach-Object {
    $patch = Join-Path $_.FullName 'cordis.patch.yml'
    if (Test-Path -LiteralPath $patch) { $patch }
  })
}

if ($targets.Count -eq 0) { Write-Error ('nothing to roll back: no patch files under ' + $dshHome); exit 2 }

# Only a key directly under llm-*'s providers map proves the route exists. A bare
# "ustc-flh:" elsewhere (the quota card's fallback block, or the model line itself) does not.
function Get-DeclaredProviders {
  param([string]$Path)
  $found = @()
  try { $fileLines = [IO.File]::ReadAllLines($Path) } catch { return $found }
  $inPi = $false
  $providersIndent = -1
  $piIndent = -1
  foreach ($line in $fileLines) {
    $itemIndent = 0
    while ($itemIndent -lt $line.Length -and $line[$itemIndent] -eq ' ') { $itemIndent++ }
    if ($line -match '^\s*-\s*id:\s*llm-') { $inPi = $true; $providersIndent = -1; $piIndent = $itemIndent; continue }
    # A sibling list item ends the block; a models: entry is nested and must not.
    if ($inPi -and $line -match '^\s*-\s*id:' -and $itemIndent -le $piIndent) { $inPi = $false; $providersIndent = -1; continue }
    if (-not $inPi) { continue }
    if ($line -match '^(\s*)providers:\s*(#.*)?$') { $providersIndent = $Matches[1].Length; continue }
    if ($providersIndent -ge 0) {
      if ($line.Trim() -eq '') { continue }
      $indent = 0
      while ($indent -lt $line.Length -and $line[$indent] -eq ' ') { $indent++ }
      if ($indent -le $providersIndent) { $providersIndent = -1; continue }
      $childPattern = '^\s{' + ($providersIndent + 1) + ',' + ($providersIndent + 4) + '}([A-Za-z0-9_.-]+):\s*(#.*)?$'
      if ($line -match $childPattern) { $found += $Matches[1] }
    }
  }
  return $found
}

function Get-DeclaredModels {
  param([string]$Path, [string]$ProviderName)
  $found = @()
  try { $fileLines = [IO.File]::ReadAllLines($Path) } catch { return $found }
  $inPi = $false
  $inProvider = $false
  $providerIndent = -1
  $inModels = $false
  foreach ($line in $fileLines) {
    $indent = 0
    while ($indent -lt $line.Length -and $line[$indent] -eq ' ') { $indent++ }
    if ($line -match '^\s*-\s*id:\s*llm-') { $inPi = $true; $inProvider = $false; continue }
    if ($inPi -and $line -match '^\s*-\s*id:' -and $indent -eq 0) { $inPi = $false; continue }
    if (-not $inPi) { continue }
    $providerPattern = '^\s*' + [regex]::Escape($ProviderName) + ':\s*$'
    if ($line -match $providerPattern) { $inProvider = $true; $providerIndent = $indent; $inModels = $false; continue }
    if ($inProvider -and $line.Trim() -ne '' -and $indent -le $providerIndent) { $inProvider = $false; $inModels = $false; continue }
    if (-not $inProvider) { continue }
    if ($line -match '^(\s*)models:\s*$') { $inModels = $true; continue }
    if ($inModels -and $line -match '^\s*-\s*id:\s*([A-Za-z0-9_.-]+)\s*$') { $found += $Matches[1] }
  }
  return $found
}

function Test-DeclaresProvider {
  param([string]$Path)
  foreach ($name in (Get-DeclaredProviders $Path)) { if ($name -eq $Provider) { return $true } }
  return $false
}

$homeDeclared = $false
if (Test-Path -LiteralPath $homePatch) { $homeDeclared = Test-DeclaresProvider $homePatch }

# With an explicit -Profile, the home layer legitimately declares nothing: the route can
# live in that profile. Accept either source for the home target.
$profileDeclared = $false
if ($Profile -ne '') {
  foreach ($candidate in $targets) { if ($candidate -ne $homePatch -and (Test-DeclaresProvider $candidate)) { $profileDeclared = $true } }
}

# Index range of the LAST block that starts with the given id: last one wins in DSH.
# A trailing comment after the id is tolerated; an unparsable block is reported.
function Find-LastBlock {
  param([string[]]$Lines, [string]$Id)
  $pattern = '^\s*-\s*id:\s*' + [regex]::Escape($Id) + '\s*(#.*)?$'
  $start = -1
  for ($i = 0; $i -lt $Lines.Count; $i++) {
    if ($Lines[$i] -match $pattern) { $start = $i }
  }
  if ($start -lt 0) { return $null }
  $end = $Lines.Count
  for ($j = $start + 1; $j -lt $Lines.Count; $j++) {
    if ($Lines[$j] -match '^\s*-\s') { $end = $j; break }
  }
  return @{ Start = $start; End = $end }
}

$providerPattern = '^(\s*provider:\s*)\S+'
$modelPattern = '^(\s*model:\s*)\S+'
$changed = 0
$failed = 0
$skipped = 0
$summary = @()

foreach ($cfg in $targets) {
  # Reset per target: a failure before this file has a backup must never restore the
  # PREVIOUS target into this one.
  $backup = $null
  try {
    $lines = [IO.File]::ReadAllLines($cfg)
    $block = Find-LastBlock -Lines $lines -Id 'agent-default-model'
    if ($null -eq $block) {
      $text = [IO.File]::ReadAllText($cfg)
      if ($text -match 'agent-default-model') {
        # The id is there but in a shape this script cannot edit; silently reporting
        # success would leave the pool active.
        $failed += 1
        $summary += ('fail  ' + $cfg + ' (agent-default-model present but not in a block this script can edit)')
      } else {
        $skipped += 1
        $summary += ('skip  ' + $cfg + ' (no agent-default-model)')
      }
      continue
    }

    $providerIndex = -1
    $modelIndex = -1
    for ($k = $block.Start; $k -lt $block.End; $k++) {
      if ($lines[$k] -match $providerPattern) { $providerIndex = $k }
      if ($lines[$k] -match $modelPattern) { $modelIndex = $k }
    }
    if ($providerIndex -lt 0) { $failed += 1; $summary += ('fail  ' + $cfg + ' (block has no provider line)'); continue }

    if ($cfg -eq $homePatch) {
      # The home layer applies to EVERY profile: it may only be repointed at a provider
      # that every profile declares, or profiles would be sent to a route they do not have.
      $declaredForThisTarget = $true
      if (-not $Force) {
        $undeclared = @()
        if (Test-Path -LiteralPath $profilesRoot) {
          foreach ($dir in @(Get-ChildItem -LiteralPath $profilesRoot -Directory)) {
            $patch = Join-Path $dir.FullName 'cordis.patch.yml'
            if (-not (Test-Path -LiteralPath $patch)) { continue }
            if (-not (Test-DeclaresProvider $patch)) { $undeclared += $dir.Name }
          }
        }
        $homeDeclaresTarget = (Test-Path -LiteralPath $homePatch) -and (Test-DeclaresProvider $homePatch)
        $examined = 0
        if (Test-Path -LiteralPath $profilesRoot) {
          foreach ($dir in @(Get-ChildItem -LiteralPath $profilesRoot -Directory)) {
            if (Test-Path -LiteralPath (Join-Path $dir.FullName 'cordis.patch.yml')) { $examined += 1 }
          }
        }
        if (-not $homeDeclaresTarget -and $examined -eq 0) {
          $failed += 1
          $summary += ('fail  ' + $cfg + ' (nothing declares ' + $Provider + ': the home patch and every profile are silent; pass -Force to write it anyway)')
          continue
        }
        if ($undeclared.Count -gt 0 -and -not $homeDeclaresTarget) {
          $failed += 1
          $summary += ('fail  ' + $cfg + ' (home layer is not declared by: ' + ($undeclared -join ', ') + '; the home layer applies to every profile)')
          continue
        }
        if ($homeDeclaresTarget -and $undeclared.Count -gt 0) {
          Write-Host ('note: the home layer declares ' + $Provider + ', so ' + ($undeclared -join ', ') + ' inherit it')
        }
      }
    } else {
      $declaredForThisTarget = (Test-DeclaresProvider $cfg) -or $homeDeclared
    }
    if (-not $declaredForThisTarget -and -not $Force) {
      $failed += 1
      $summary += ('fail  ' + $cfg + ' (does not declare the llm-pi-ai provider ' + $Provider + '; pass -Force to write it anyway)')
      continue
    }
    $lines[$providerIndex] = ($lines[$providerIndex] -replace $providerPattern, ('$1' + $Provider))
    if ($setModel -and $modelIndex -ge 0) {
      $lines[$modelIndex] = ($lines[$modelIndex] -replace $modelPattern, ('$1' + $Model))
    }
    elseif (-not $setModel -and $modelIndex -ge 0) {
      # Keeping a model the target does not declare leaves the app failing with UNKNOWN_MODEL
      # and making no upstream call — and by then the plugin and this script are gone.
      $modelToKeep = ($lines[$modelIndex] -replace '^\s*model:\s*', '').Trim()
      $declaredModels = Get-DeclaredModels -Path $cfg -ProviderName $Provider
      if ($declaredModels.Count -gt 0 -and -not ($declaredModels -contains $modelToKeep)) {
        $failed += 1
        $summary += ('fail  ' + $cfg + ' (keeps model "' + $modelToKeep + '", which ' + $Provider + ' does not declare; pass -Model <id>; it declares: ' + ($declaredModels -join ', ') + ')')
        continue
      }
    }

    if ($DryRun) {
      $changed += 1
      $summary += ('would ' + $cfg + ' -> ' + $Provider)
      continue
    }

    $backup = $cfg + '.bak-rollback-' + $stamp
    Copy-Item -LiteralPath $cfg -Destination $backup -Force
    try {
      [IO.File]::WriteAllLines($cfg, $lines, $utf8)
    } catch {
      Copy-Item -LiteralPath $backup -Destination $cfg -Force
      $failed += 1
      $summary += ('fail  ' + $cfg + ' (write failed; backup restored)')
      continue
    }

    # Verify the block itself, then verify the composed winner across all layers.
    $after = [IO.File]::ReadAllLines($cfg)
    $afterBlock = Find-LastBlock -Lines $after -Id 'agent-default-model'
    $ok = $false
    if ($null -ne $afterBlock) {
      $verifyPattern = '^\s*provider:\s*' + [regex]::Escape($Provider) + '\s*$'
      for ($k = $afterBlock.Start; $k -lt $afterBlock.End; $k++) {
        if ($after[$k] -match $verifyPattern) { $ok = $true }
      }
    }
    if (-not $ok) {
      Copy-Item -LiteralPath $backup -Destination $cfg -Force
      $failed += 1
      $summary += ('fail  ' + $cfg + ' (verification failed; backup restored)')
      continue
    }

    # Home is applied last, so it wins over any profile. Report the value that will
    # actually take effect instead of claiming success for a shadowed edit.
    if ($cfg -ne $homePatch -and (Test-Path -LiteralPath $homePatch)) {
      $homeLines = [IO.File]::ReadAllLines($homePatch)
      $homeBlock = Find-LastBlock -Lines $homeLines -Id 'agent-default-model'
      if ($null -ne $homeBlock) {
        $homeProvider = $null
        for ($k = $homeBlock.Start; $k -lt $homeBlock.End; $k++) {
          if ($homeLines[$k] -match '^(\s*provider:\s*)(\S+)') { $homeProvider = $Matches[2] }
        }
        if ($homeProvider -ne $null -and $homeProvider -ne $Provider) {
          # This edit cannot take effect, so undo it rather than leaving a half-applied
          # change that the README says was rolled back.
          if ($DryRun -eq $false) {
            $expectedHome = $cfg + '.bak-rollback-' + $stamp
            if ($null -ne $backup -and $backup -eq $expectedHome -and (Test-Path -LiteralPath $backup)) {
              try { Copy-Item -LiteralPath $backup -Destination $cfg -Force } catch { }
            }
          }
          $failed += 1
          $summary += ('fail  ' + $cfg + ' (home layer still sets provider: ' + $homeProvider + ' and wins; profile edit reverted)')
          continue
        }
      }
    }

    $changed += 1
    $summary += ('done  ' + $cfg + ' -> ' + $Provider)
  } catch {
    $expected = $cfg + '.bak-rollback-' + $stamp
    if ($null -ne $backup -and $backup -eq $expected -and (Test-Path -LiteralPath $backup)) {
      try { Copy-Item -LiteralPath $backup -Destination $cfg -Force } catch { }
    }
    $failed += 1
    $summary += ('fail  ' + $cfg + ' (' + $_.Exception.Message + ')')
  }
}

$summary | ForEach-Object { $_ }
if ($DryRun) { "dry run: $changed would change, $skipped skipped, $failed failed" }
else { "done: $changed changed, $skipped skipped, $failed failed. Profile patches apply on the next reconcile; restart only if the host asks." }
if ($failed -gt 0) { exit 6 }
exit 0
