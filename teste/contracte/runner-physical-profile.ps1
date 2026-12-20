param([switch]$Child)
$ErrorActionPreference='Stop'
Import-Module (Join-Path $PSScriptRoot '../lib/Profil-Test.psm1') -Force
if($Child) {
    [pscustomobject]@{root=(Get-PlaylistProfileRoot);appData=$env:APPDATA} | ConvertTo-Json -Compress
    exit 0
}
$settings=Join-Path $PSScriptRoot '../local-settings.json'
$configured=if(Test-Path -LiteralPath $settings){(Get-Content -LiteralPath $settings -Raw|ConvertFrom-Json).profileRoot}else{Join-Path ([Environment]::GetFolderPath([Environment+SpecialFolder]::ApplicationData)) 'creator-desktop-test'}
$userProfile=[Environment]::GetFolderPath([Environment+SpecialFolder]::UserProfile)
$native=(& node (Join-Path $PSScriptRoot '../lib/resolve-profile-root.mjs') $configured $userProfile)|ConvertFrom-Json
if($LASTEXITCODE -ne 0){throw 'Native physical-root probe failed.'}
$physical=[string]$native.root
$actual=Get-PlaylistProfileRoot
if(-not $actual.Equals($physical,[StringComparison]::OrdinalIgnoreCase)){throw 'Profile resolver returned an alias instead of the selected physical generation.'}
$module=Get-Module Profil-Test
foreach($bad in @((Join-Path $userProfile 'Desktop/SampleApp-desktop-test'),(Join-Path $userProfile 'AppData/Roaming/creator-desktop/SampleApp-desktop-test'),(Join-Path $actual 'control'))) {
    $refused=$false
    try {& $module {param($candidate,$user) Assert-PlaylistPhysicalLocation $candidate $user} $bad $userProfile | Out-Null} catch {$refused=$true}
    if(-not $refused){throw 'A foreign, production or wrongly named profile pointer was accepted.'}
}
$null=Get-PlaylistProfileRoot -Persist
$pointer=Get-Content -LiteralPath $settings -Raw | ConvertFrom-Json
if($pointer.schema -ne 1 -or -not $pointer.profileRoot.Equals($physical,[StringComparison]::OrdinalIgnoreCase)){throw 'Persisted physical-root pointer is inconsistent.'}
$oldPath=$env:PATH
try {
    $env:PATH=''
    if((Get-PlaylistProfileRoot) -ne $actual){throw 'Module cache changed its resolved physical root.'}
} finally {$env:PATH=$oldPath}
$oldAppData=$env:APPDATA
try {
    $env:APPDATA=Split-Path -Parent $actual
    $shell=(Get-Process -Id $PID).Path
    $childResult=(& $shell -NoProfile -File $PSCommandPath -Child) | ConvertFrom-Json
    if($LASTEXITCODE -ne 0 -or $childResult.root -ne $actual -or $childResult.appData -ne (Split-Path -Parent $actual)){throw 'Child actor did not receive the same physical APPDATA/root.'}
} finally {$env:APPDATA=$oldAppData}
Write-Output 'PASS: native MSIX physical root, persisted pointer, cached resolution, and explicit physical APPDATA agree across child actors. No app launched.'
