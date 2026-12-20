param(
  [string]$ProductName = "Codevalanche",
  [string]$ExecutableFilename = "Codevalanche.exe",
  [string]$UninstallFilename = "uninstall.exe",
  [string]$InstallRegistryKey,
  [string]$UninstallRegistryKey,
  [string]$DefaultInstallPath,
  [string]$RequestedInstallPathFile,
  [string]$FixtureInputPath,
  [int]$TestInjectWriteFailureAfter = 0
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Normalize-CodevalanchePath {
  param([AllowNull()][string]$Value)
  if ([string]::IsNullOrWhiteSpace($Value)) { return $null }
  try {
    return [IO.Path]::GetFullPath($Value).TrimEnd(
      [IO.Path]::DirectorySeparatorChar,
      [IO.Path]::AltDirectorySeparatorChar
    )
  } catch {
    return $null
  }
}

function Resolve-CodevalancheUninstallTarget {
  param([AllowNull()][string]$Command)
  if ([string]::IsNullOrWhiteSpace($Command)) { return $null }
  if ($Command -match '^\s*"([^"]+\.exe)"') { return $Matches[1] }
  if ($Command -match '^\s*(.+?\.exe)(?:\s|$)') { return $Matches[1].Trim() }
  return $null
}

function Get-CodevalancheOptionalProperty {
  param([AllowNull()][object]$Object, [string]$Name)
  if ($null -eq $Object) { return "" }
  $property = $Object.PSObject.Properties[$Name]
  if ($null -eq $property -or $null -eq $property.Value) { return "" }
  return [string]$property.Value
}

function Test-CodevalancheTempPath {
  param([AllowNull()][string]$Value)
  $normalized = Normalize-CodevalanchePath $Value
  $temp = Normalize-CodevalanchePath ([IO.Path]::GetTempPath())
  if ($null -eq $normalized -or $null -eq $temp) { return $false }
  return $normalized.Equals($temp, [StringComparison]::OrdinalIgnoreCase) -or
    $normalized.StartsWith($temp + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)
}

$fixtureMode = -not [string]::IsNullOrWhiteSpace($FixtureInputPath)
$existingPaths = @{}
$fixtureVersionInfo = @{}

function Test-CodevalanchePathEvidence {
  param([AllowNull()][string]$Value)
  $normalized = Normalize-CodevalanchePath $Value
  if ($null -eq $normalized) { return $false }
  if ($fixtureMode) { return $existingPaths.ContainsKey($normalized.ToLowerInvariant()) }
  return Test-Path -LiteralPath $normalized -PathType Leaf
}

function Get-CodevalanchePayloadPairs {
  param([AllowNull()][string]$InstallDirectory)
  $normalized = Normalize-CodevalanchePath $InstallDirectory
  if ($null -eq $normalized -or (Test-CodevalancheTempPath $normalized)) { return }
  $found = @{}
  foreach ($names in @(
    @{ Executable = $ExecutableFilename; Uninstaller = $UninstallFilename }
    @{ Executable = "Codevalanche Desktop.exe"; Uninstaller = "Uninstall Codevalanche Desktop.exe" }
    @{ Executable = "Creator Desktop.exe"; Uninstaller = "Uninstall Creator Desktop.exe" }
  )) {
    $exe = Join-Path $normalized $names.Executable
    $uninstaller = Join-Path $normalized $names.Uninstaller
    if ((Test-CodevalanchePathEvidence $exe) -and (Test-CodevalanchePathEvidence $uninstaller)) {
      $found[(@($exe, $uninstaller) -join "|")] = [pscustomobject]@{ Executable = $exe; Uninstaller = $uninstaller }
    }
  }
  return $found.Values
}

function Test-CodevalanchePayloadEvidence {
  param([AllowNull()][string]$InstallDirectory)
  return @(Get-CodevalanchePayloadPairs $InstallDirectory).Count -gt 0
}

function Get-CodevalancheInstalledDisplayVersion {
  param([AllowNull()][pscustomobject]$Pair)
  if ($null -eq $Pair) { return $null }
  try {
    if ($fixtureMode) {
      $info = $fixtureVersionInfo[$pair.Executable]
    } else {
      $attributes = [IO.File]::GetAttributes($pair.Executable) -bor [IO.File]::GetAttributes($pair.Uninstaller)
      if ($attributes -band [IO.FileAttributes]::ReparsePoint) { return $null }
      $info = [Diagnostics.FileVersionInfo]::GetVersionInfo($pair.Executable)
    }
  } catch {
    return $null
  }
  $recognizedProductNames = @($ProductName, "Codevalanche", "Codevalanche Desktop", "Creator Desktop")
  if ($recognizedProductNames -notcontains (Get-CodevalancheOptionalProperty $info "ProductName")) { return $null }
  $suffixes = @("MajorPart", "MinorPart", "BuildPart", "PrivatePart")
  $fileParts = @($suffixes | ForEach-Object { Get-CodevalancheOptionalProperty $info "File$_" })
  $productParts = @($suffixes | ForEach-Object { Get-CodevalancheOptionalProperty $info "Product$_" })
  foreach ($part in $fileParts) {
    if ($part -cnotmatch '^(0|[1-9][0-9]{0,4})$' -or [int]$part -gt 65535) { return $null }
  }
  $fixedVersion = $fileParts -join "."
  if ($fixedVersion -cne ($productParts -join ".")) { return $null }

  # Tauri writes three components for releases and +N in DisplayVersion for
  # numbered builds. Both version resource strings must agree with the fixed
  # four-part fields, so a truncated numbered build cannot become a release.
  $displayVersion = $fileParts[0..2] -join "."
  if ($fileParts[3] -ne "0") { $displayVersion += "+$($fileParts[3])" }
  $validStrings = @($displayVersion, $fixedVersion)
  if ($validStrings -cnotcontains (Get-CodevalancheOptionalProperty $info "FileVersion") -or
      $validStrings -cnotcontains (Get-CodevalancheOptionalProperty $info "ProductVersion")) { return $null }
  return $displayVersion
}

function Test-CodevalancheRecognizedUninstallerFilename {
  param([AllowNull()][string]$Value)
  # The Tauri installer writes `uninstall.exe` (installer-template.nsi WriteUninstaller). Until
  # 28 Nov 2026 this list did not know that name, so every update deleted its own uninstall entry
  # (and the DisplayVersion the rollback journal reads) here, before arming.
  return [string]::Equals($Value, $UninstallFilename, [StringComparison]::OrdinalIgnoreCase) -or
    [string]::Equals($Value, "uninstall.exe", [StringComparison]::OrdinalIgnoreCase) -or
    [string]::Equals($Value, "Uninstall Codevalanche.exe", [StringComparison]::OrdinalIgnoreCase) -or
    [string]::Equals($Value, "Uninstall Codevalanche Desktop.exe", [StringComparison]::OrdinalIgnoreCase) -or
    [string]::Equals($Value, "Uninstall Creator Desktop.exe", [StringComparison]::OrdinalIgnoreCase)
}

function New-CodevalancheRegistryRepairPlan {
  param([pscustomobject]$State)

  $canonicalLocation = Normalize-CodevalanchePath ([string]$State.CanonicalInstallLocation)
  $canonicalLive = Test-CodevalanchePayloadEvidence $canonicalLocation
  $entry = $State.UninstallEntry
  $entryExists = $null -ne $entry
  $resolvedUninstallCandidates = @()
  foreach ($candidate in @(
    [pscustomobject]@{ Source = "UninstallString"; Command = Get-CodevalancheOptionalProperty $entry "UninstallString" }
    [pscustomobject]@{ Source = "QuietUninstallString"; Command = Get-CodevalancheOptionalProperty $entry "QuietUninstallString" }
  )) {
    if ([string]::IsNullOrWhiteSpace([string]$candidate.Command)) { continue }
    $target = Normalize-CodevalanchePath (Resolve-CodevalancheUninstallTarget ([string]$candidate.Command))
    $directory = if ($null -ne $target) {
      Normalize-CodevalanchePath ([IO.Path]::GetDirectoryName($target))
    } else {
      $null
    }
    $filenameMatches = $null -ne $target -and
      (Test-CodevalancheRecognizedUninstallerFilename ([IO.Path]::GetFileName($target)))
    $live = $filenameMatches -and
      (Test-CodevalanchePathEvidence $target) -and
      (Test-CodevalanchePayloadEvidence $directory)
    $resolvedUninstallCandidates += [pscustomobject]@{
      Source = [string]$candidate.Source
      Target = $target
      Directory = $directory
      Live = $live
    }
  }
  $liveUninstallCandidates = @($resolvedUninstallCandidates | Where-Object { $_.Live })
  $liveUninstallDirectories = @{}
  foreach ($candidate in $liveUninstallCandidates) {
    $identity = ([string]$candidate.Directory).ToLowerInvariant()
    if (-not $liveUninstallDirectories.ContainsKey($identity)) {
      $liveUninstallDirectories[$identity] = [string]$candidate.Directory
    }
  }
  $uninstallAuthorityConflict = $liveUninstallDirectories.Count -gt 1
  $liveUninstallCandidate = $liveUninstallCandidates | Select-Object -First 1
  $uninstallTarget = if ($null -ne $liveUninstallCandidate) { $liveUninstallCandidate.Target } else { $null }
  $uninstallDirectory = if ($null -ne $liveUninstallCandidate) { $liveUninstallCandidate.Directory } else { $null }
  $uninstallLive = $null -ne $liveUninstallCandidate
  $canonicalUninstallConflict = $canonicalLive -and $uninstallLive -and
    -not [string]::Equals([string]$canonicalLocation, [string]$uninstallDirectory, [StringComparison]::OrdinalIgnoreCase)
  $metadataConflict = $uninstallAuthorityConflict -or $canonicalUninstallConflict
  $entryBlob = @(
    Get-CodevalancheOptionalProperty $entry "InstallLocation"
    Get-CodevalancheOptionalProperty $entry "UninstallString"
    Get-CodevalancheOptionalProperty $entry "QuietUninstallString"
  ) -join " "
  $entryContainsSmokeMarker = $entryBlob.IndexOf("codevalanche-electron-installed-smoke-", [StringComparison]::OrdinalIgnoreCase) -ge 0
  $entryTargetsTemp = -not $uninstallLive -and
    @($resolvedUninstallCandidates | Where-Object { Test-CodevalancheTempPath $_.Target }).Count -gt 0
  $entryIsSmoke = -not $uninstallLive -and $entryContainsSmokeMarker
  $repairUninstallFromLiveCandidate = -not $metadataConflict -and $uninstallLive -and (
    -not [string]::Equals([string]$liveUninstallCandidate.Source, "UninstallString", [StringComparison]::Ordinal) -or
    @(
      $resolvedUninstallCandidates | Where-Object {
        -not $_.Live -or
        -not [string]::Equals([string]$_.Directory, [string]$uninstallDirectory, [StringComparison]::OrdinalIgnoreCase)
      }
    ).Count -gt 0
  )

  $requested = Normalize-CodevalanchePath ([string]$State.RequestedInstallPath)
  $default = Normalize-CodevalanchePath ([string]$State.DefaultInstallPath)
  $targetsUninstall = $uninstallLive -and ($null -eq $requested -or
    $requested.Equals($uninstallDirectory, [StringComparison]::OrdinalIgnoreCase))
  $recoverCanonicalFromUninstall = -not $metadataConflict -and -not $canonicalLive -and $targetsUninstall
  $targetsDefault = $null -eq $requested -or (
    $null -ne $default -and $requested.Equals($default, [StringComparison]::OrdinalIgnoreCase)
  )
  $defaultLive = Test-CodevalanchePayloadEvidence $default
  $recoverDefault = -not $uninstallLive -and $targetsDefault -and $defaultLive -and -not $canonicalLive
  $repairUninstallFromCanonical = -not $metadataConflict -and $canonicalLive -and -not $uninstallLive
  $uninstallRepairPath = if ($recoverDefault) {
    $default
  } elseif ($repairUninstallFromCanonical) {
    $canonicalLocation
  } elseif ($repairUninstallFromLiveCandidate) {
    $uninstallDirectory
  } else {
    $null
  }
  $repairPairs = @(Get-CodevalanchePayloadPairs $uninstallRepairPath)
  $repairPair = if ($repairPairs.Count -eq 1) { $repairPairs[0] } else { $null }
  $repairUninstaller = if ($null -ne $repairPair) {
    $repairPair.Uninstaller
  } elseif ($null -ne $uninstallRepairPath) {
    Join-Path $uninstallRepairPath $UninstallFilename
  } else {
    $null
  }

  return [pscustomobject]@{
    RemoveUninstallKey = $entryExists -and ($entryIsSmoke -or $entryTargetsTemp -or -not $uninstallLive)
    RemoveCanonicalInstallKey = -not [string]::IsNullOrWhiteSpace([string]$State.CanonicalRegistryPath) -and -not $canonicalLive
    RecoverCanonicalFromUninstall = $recoverCanonicalFromUninstall
    RecoverDefaultInstall = $recoverDefault
    RepairUninstallFromLiveCandidate = $repairUninstallFromLiveCandidate
    RepairUninstallFromCanonical = $repairUninstallFromCanonical
    UninstallRepairPath = $uninstallRepairPath
    UninstallRepairUninstaller = $repairUninstaller
    UninstallRepairDisplayVersion = Get-CodevalancheInstalledDisplayVersion $repairPair
    MetadataConflict = $metadataConflict
    PreserveValidUninstall = $entryExists -and $uninstallLive -and -not $entryIsSmoke -and -not $entryTargetsTemp
    RequestedInstallPath = $requested
    DefaultInstallPath = $default
    DefaultExecutable = if ($null -ne $default) { Join-Path $default $ExecutableFilename } else { $null }
    DefaultUninstaller = if ($null -ne $default) { Join-Path $default $UninstallFilename } else { $null }
    CanonicalInstallPath = $canonicalLocation
    UninstallInstallPath = $uninstallDirectory
    UninstallCandidateSource = if ($null -ne $liveUninstallCandidate) { $liveUninstallCandidate.Source } else { $null }
  }
}

if ($fixtureMode) {
  $fixture = Get-Content -LiteralPath $FixtureInputPath -Raw | ConvertFrom-Json
  foreach ($candidate in @($fixture.ExistingPaths)) {
    $normalized = Normalize-CodevalanchePath ([string]$candidate)
    if ($null -ne $normalized) { $existingPaths[$normalized.ToLowerInvariant()] = $true }
  }
  $versionInfo = $fixture.PSObject.Properties["VersionInfoByPath"]
  if ($null -ne $versionInfo -and $null -ne $versionInfo.Value) {
    foreach ($candidate in $versionInfo.Value.PSObject.Properties) {
      $normalized = Normalize-CodevalanchePath $candidate.Name
      if ($null -ne $normalized) { $fixtureVersionInfo[$normalized] = $candidate.Value }
    }
  }
  $fixtureState = [pscustomobject]@{
    CanonicalRegistryPath = Get-CodevalancheOptionalProperty $fixture "CanonicalRegistryPath"
    CanonicalInstallLocation = Get-CodevalancheOptionalProperty $fixture "CanonicalInstallLocation"
    UninstallEntry = if ($null -ne $fixture.PSObject.Properties["UninstallEntry"]) {
      $fixture.PSObject.Properties["UninstallEntry"].Value
    } else {
      $null
    }
    RequestedInstallPath = Get-CodevalancheOptionalProperty $fixture "RequestedInstallPath"
    DefaultInstallPath = Get-CodevalancheOptionalProperty $fixture "DefaultInstallPath"
  }
  New-CodevalancheRegistryRepairPlan $fixtureState | ConvertTo-Json -Depth 6 -Compress
  exit 0
}

if ([string]::IsNullOrWhiteSpace($InstallRegistryKey) -or
    [string]::IsNullOrWhiteSpace($UninstallRegistryKey) -or
    [string]::IsNullOrWhiteSpace($DefaultInstallPath) -or
    [string]::IsNullOrWhiteSpace($RequestedInstallPathFile)) {
  throw "Codevalanche installer registry repair requires the exact registry keys and install paths."
}

$requestedInstallPath = if (Test-Path -LiteralPath $RequestedInstallPathFile -PathType Leaf) {
  Get-Content -LiteralPath $RequestedInstallPathFile -Raw
} else {
  ""
}
$installRegistryPath = Join-Path "HKCU:\" $InstallRegistryKey
$uninstallRegistryPath = Join-Path "HKCU:\" $UninstallRegistryKey
$canonical = Get-ItemProperty -LiteralPath $installRegistryPath -ErrorAction SilentlyContinue
$uninstall = Get-ItemProperty -LiteralPath $uninstallRegistryPath -ErrorAction SilentlyContinue
$state = [pscustomobject]@{
  CanonicalRegistryPath = if ($null -ne $canonical) { $installRegistryPath } else { "" }
  CanonicalInstallLocation = Get-CodevalancheOptionalProperty $canonical "InstallLocation"
  UninstallEntry = $uninstall
  RequestedInstallPath = $requestedInstallPath
  DefaultInstallPath = $DefaultInstallPath
}
$plan = New-CodevalancheRegistryRepairPlan $state

if ($plan.MetadataConflict) {
  throw "Codevalanche found conflicting live installation metadata and refused to choose an upgrade authority."
}

function Get-CodevalancheRegistrySnapshot {
  param([string]$RegistryPath)
  if (-not (Test-Path -LiteralPath $RegistryPath)) {
    return [pscustomobject]@{ Exists = $false; Values = @() }
  }
  $key = Get-Item -LiteralPath $RegistryPath -ErrorAction Stop
  $values = @()
  foreach ($name in @($key.GetValueNames())) {
    $values += [pscustomobject]@{
      Name = $name
      Value = $key.GetValue($name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
      Kind = [string]$key.GetValueKind($name)
    }
  }
  return [pscustomobject]@{ Exists = $true; Values = $values }
}

function Restore-CodevalancheRegistrySnapshot {
  param([string]$RegistryPath, [pscustomobject]$Snapshot)
  if (-not $Snapshot.Exists) {
    if (Test-Path -LiteralPath $RegistryPath) {
      Remove-Item -LiteralPath $RegistryPath -Recurse -Force -ErrorAction Stop
    }
    return
  }
  New-Item -Path $RegistryPath -Force -ErrorAction Stop | Out-Null
  $expectedNames = @{}
  foreach ($value in @($Snapshot.Values)) {
    New-ItemProperty -Path $RegistryPath -Name $value.Name -Value $value.Value -PropertyType $value.Kind -Force -ErrorAction Stop | Out-Null
    $expectedNames[[string]$value.Name] = $true
  }
  $current = Get-Item -LiteralPath $RegistryPath -ErrorAction Stop
  foreach ($name in @($current.GetValueNames())) {
    if (-not $expectedNames.ContainsKey([string]$name)) {
      Remove-ItemProperty -LiteralPath $RegistryPath -Name $name -Force -ErrorAction Stop
    }
  }
}

$script:codevalancheRegistryWriteCount = 0
function Complete-CodevalancheRegistryWrite {
  $script:codevalancheRegistryWriteCount += 1
  if ($TestInjectWriteFailureAfter -gt 0 -and $script:codevalancheRegistryWriteCount -eq $TestInjectWriteFailureAfter) {
    throw "Injected Codevalanche registry write failure after write $TestInjectWriteFailureAfter."
  }
}

function Write-CodevalancheInstallRegistry {
  param([string]$InstallPath)
  New-Item -Path $installRegistryPath -Force -ErrorAction Stop | Out-Null
  New-ItemProperty -Path $installRegistryPath -Name InstallLocation -Value $InstallPath -PropertyType String -Force -ErrorAction Stop | Out-Null
  Complete-CodevalancheRegistryWrite
  New-ItemProperty -Path $installRegistryPath -Name KeepShortcuts -Value "true" -PropertyType String -Force -ErrorAction Stop | Out-Null
  Complete-CodevalancheRegistryWrite
}

function Write-CodevalancheUninstallRegistry {
  param([string]$UninstallerPath, [AllowNull()][string]$DisplayVersion)
  $uninstallCommand = '"' + $UninstallerPath + '" /currentuser'
  New-Item -Path $uninstallRegistryPath -Force -ErrorAction Stop | Out-Null
  New-ItemProperty -Path $uninstallRegistryPath -Name DisplayName -Value $ProductName -PropertyType String -Force -ErrorAction Stop | Out-Null
  Complete-CodevalancheRegistryWrite
  New-ItemProperty -Path $uninstallRegistryPath -Name UninstallString -Value $uninstallCommand -PropertyType String -Force -ErrorAction Stop | Out-Null
  Complete-CodevalancheRegistryWrite
  New-ItemProperty -Path $uninstallRegistryPath -Name QuietUninstallString -Value ($uninstallCommand + " /S") -PropertyType String -Force -ErrorAction Stop | Out-Null
  Complete-CodevalancheRegistryWrite
  if (-not [string]::IsNullOrEmpty($DisplayVersion)) {
    New-ItemProperty -Path $uninstallRegistryPath -Name DisplayVersion -Value $DisplayVersion -PropertyType String -Force -ErrorAction Stop | Out-Null
    Complete-CodevalancheRegistryWrite
  }
}

$mutationPlanned = $plan.RecoverCanonicalFromUninstall -or
  $plan.RecoverDefaultInstall -or
  $plan.RepairUninstallFromLiveCandidate -or
  $plan.RepairUninstallFromCanonical -or
  $plan.RemoveUninstallKey -or
  $plan.RemoveCanonicalInstallKey

if ($mutationPlanned) {
  $installSnapshot = Get-CodevalancheRegistrySnapshot $installRegistryPath
  $uninstallSnapshot = Get-CodevalancheRegistrySnapshot $uninstallRegistryPath
  $rewroteCanonical = $false
  $rewroteUninstall = $false
  try {
    if ($plan.RecoverDefaultInstall) {
      Write-CodevalancheInstallRegistry $plan.DefaultInstallPath
      $rewroteCanonical = $true
    } elseif ($plan.RecoverCanonicalFromUninstall) {
      Write-CodevalancheInstallRegistry $plan.UninstallInstallPath
      $rewroteCanonical = $true
    }
    if ($null -ne $plan.UninstallRepairPath) {
      Write-CodevalancheUninstallRegistry $plan.UninstallRepairUninstaller $plan.UninstallRepairDisplayVersion
      $rewroteUninstall = $true
    }

    if ($plan.RemoveUninstallKey -and -not $rewroteUninstall) {
      Remove-Item -LiteralPath $uninstallRegistryPath -Recurse -Force -ErrorAction Stop
    }
    if ($plan.RemoveCanonicalInstallKey -and -not $rewroteCanonical) {
      Remove-Item -LiteralPath $installRegistryPath -Recurse -Force -ErrorAction Stop
    }
  } catch {
    $repairFailure = $_
    try {
      Restore-CodevalancheRegistrySnapshot $installRegistryPath $installSnapshot
      Restore-CodevalancheRegistrySnapshot $uninstallRegistryPath $uninstallSnapshot
    } catch {
      throw "Codevalanche registry repair failed and its metadata rollback also failed: $($repairFailure.Exception.Message); rollback: $($_.Exception.Message)"
    }
    throw $repairFailure
  }
}

$plan | ConvertTo-Json -Depth 6 -Compress
