$ErrorActionPreference='Stop'
Import-Module (Join-Path $PSScriptRoot '../lib/Profil-Test.psm1') -Force
function Require($Condition,[string]$Message){if(-not $Condition){throw $Message}}
function Refuses([scriptblock]$Operation,[string]$Message){$refused=$false;try{&$Operation}catch{$refused=$true};Require $refused $Message}

$base=Get-PlaylistProfileRoot
$sandbox=Join-Path $base ('contracts/'+[guid]::NewGuid().ToString('N')+'/creator-desktop-test')
$layout=New-PlaylistRunLayout -RepoRoot (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)) -ProfileRoot $sandbox -RunId 'profile-contract' -ReportDirectory (Join-Path $sandbox 'final-report')
$bypass=New-PlaylistRunLayout -RepoRoot $layout.RepoRoot -ProfileRoot (Join-Path $sandbox 'bypass/creator-desktop-test') -RunId 'bypass' -ReportDirectory (Join-Path $sandbox 'bypass-report')
$bypass.AppLock=Join-Path $bypass.Control 'another.lock'
Refuses {Reset-PlaylistTestProfile -Layout $bypass -Baseline (Join-Path $PSScriptRoot '../date/baseline.json')} 'A modified layout bypassed the native app lease.'
$keep=Join-Path $layout.Control 'keep.txt'
Set-Content -LiteralPath $keep -Value 'control survives reset'
$lease=Enter-PlaylistExecutionLease -Layout $layout
try {
    Refuses {Enter-PlaylistExecutionLease -Layout $layout} 'Concurrent build/test lease was admitted.'
    $appLease=[IO.File]::Open($layout.AppLock,[IO.FileMode]::OpenOrCreate,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
    try {Refuses {Reset-PlaylistTestProfile -Layout $layout -Baseline (Join-Path $PSScriptRoot '../date/baseline.json')} 'Live profile reset while the app owned its lease.'} finally {$appLease.Dispose()}
    Reset-PlaylistTestProfile -Layout $layout -Baseline (Join-Path $PSScriptRoot '../date/baseline.json')
    Require (Test-Path -LiteralPath $keep) 'Reset removed control evidence.'
    Require (Test-Path -LiteralPath (Join-Path $layout.Live 'fixtures/baseline.json')) 'Reset did not copy the declarative guest blueprint.'
    $settingsFile=Join-Path $layout.Live 'settings.json'
    Require (Test-Path -LiteralPath $settingsFile) 'Reset did not seed the declared settings document; native settings would be unavailable.'
    $settings=Get-Content -LiteralPath $settingsFile -Raw|ConvertFrom-Json
    Require ($settings.schemaVersion -eq '1.0.0') 'The frozen settings document has an unsupported schema.'
    Require ($settings.modelFavorites.items.Count -eq 0) 'The frozen settings document has no free favorite slots.'
    $sentinel=Join-Path $layout.Live 'old.txt'
    Set-Content -LiteralPath $sentinel -Value 'only live may be removed'
    Reset-PlaylistTestProfile -Layout $layout -Baseline (Join-Path $PSScriptRoot '../date/baseline.json')
    Require (-not(Test-Path -LiteralPath $sentinel)) 'Reset retained stale live state.'
    Require (Test-Path -LiteralPath $keep) 'Second reset removed control evidence.'
    $link=Join-Path $layout.Live 'reparse'
    New-Item -ItemType Junction -Path $link -Target $layout.Control | Out-Null
    Refuses {Reset-PlaylistTestProfile -Layout $layout -Baseline (Join-Path $PSScriptRoot '../date/baseline.json')} 'Reset followed a reparse point.'
    Require (Test-Path -LiteralPath $keep) 'Reparse guard touched its target.'
    $plainFile=Join-Path $layout.Control 'link-source.txt'
    $hardLink=Join-Path $layout.Control 'link-copy.txt'
    Set-Content -LiteralPath $plainFile -Value 'synthetic contract content'
    New-Item -ItemType HardLink -Path $hardLink -Target $plainFile | Out-Null
    Refuses {Assert-PlaylistPlainPath $hardLink} 'A hard-linked evidence/data source was accepted.'
    # No recursive cleanup: preserve the entire isolated contract fixture.
    Refuses {New-PlaylistRunLayout -RepoRoot $layout.RepoRoot -ProfileRoot (Join-Path $env:APPDATA 'creator-desktop') -RunId 'bad' -ReportDirectory (Join-Path $sandbox 'bad-report')} 'A real profile was accepted.'
    Refuses {New-PlaylistRunLayout -RepoRoot $layout.RepoRoot -ProfileRoot $sandbox -RunId '../escape' -ReportDirectory (Join-Path $sandbox 'bad-report')} 'A path-shaped run ID was accepted.'
    Write-Output 'PASS: execution/app leases; live-only reset; declarative baseline; reparse and real-profile refusal.'
} finally {$lease.Dispose()}
