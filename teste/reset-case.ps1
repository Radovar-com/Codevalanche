# Reuse the existing batch layout/reset owner. Never create another report,
# acquire the parent's execution lease or reset during an internal restart.
$ErrorActionPreference='Stop'
Import-Module (Join-Path $PSScriptRoot 'lib/Profil-Test.psm1') -Force
$root=Get-PlaylistProfileRoot
if([string]::IsNullOrWhiteSpace($env:PLAYLIST_PROFILE_ROOT) -or -not ([IO.Path]::GetFullPath($env:PLAYLIST_PROFILE_ROOT)).Equals($root,[StringComparison]::OrdinalIgnoreCase)){throw 'Profilul batch-ului nu este profilul fizic de test.'}
$runId=$env:PLAYLIST_RUN_ID
if($runId -notmatch '^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$'){throw 'Resetarea cere identificarea batch-ului existent.'}
$stage=Join-Path $root ('artifacts/'+$runId)
if([string]::IsNullOrWhiteSpace($env:PLAYLIST_STAGE_DIR) -or -not ([IO.Path]::GetFullPath($env:PLAYLIST_STAGE_DIR)).Equals($stage,[StringComparison]::OrdinalIgnoreCase)){throw 'Stagingul batch-ului nu corespunde identificarii.'}
if(-not(Test-Path -LiteralPath $stage -PathType Container)){throw 'Stagingul batch-ului existent lipseste.'}
if([string]::IsNullOrWhiteSpace($env:PLAYLIST_REPORT_DIR)){throw 'Lipseste raportul batch-ului existent.'}
$report=Assert-PlaylistPlainPath $env:PLAYLIST_REPORT_DIR
$marker=Assert-PlaylistPlainPath (Join-Path $report '.playlist-run.json')
$owner=Get-Content -LiteralPath $marker -Raw | ConvertFrom-Json
if($owner.schema -ne 'CODEVALANCHE_PLAYLIST_REPORT_OWNER_V1' -or $owner.runId -cne $runId){throw 'Raportul apartine altei rulari.'}
$layout=[pscustomobject]@{
    RepoRoot=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'));RunId=$runId;Root=$root
    Live=(Join-Path $root 'live');Control=(Join-Path $root 'control');Stage=$stage
    ReportStage=(Join-Path $stage 'report');ReportDirectory=$report
    AppLock=(Join-Path $root 'control/app.lock');ExecutionLock=(Join-Path $root 'control/execution.lock')
}
if(-not(Test-Path -LiteralPath $layout.ExecutionLock -PathType Leaf)){throw 'Resetarea cere lease-ul batch-ului pregatit de runner.'}
# A read-only sharing probe is denied by the parent's FileShare.None lease.
# It never acquires another exclusive lease or permits an unleased CLI reset.
$parentLeaseHeld=$false
try {$probe=[IO.File]::Open($layout.ExecutionLock,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::ReadWrite);$probe.Dispose()}
catch [IO.IOException] {if(($_.Exception.GetBaseException().HResult -band 0xffff) -notin @(32,33)){throw};$parentLeaseHeld=$true}
if(-not $parentLeaseHeld){throw 'Resetarea per caz trebuie pornita din runnerul care tine lease-ul batch-ului.'}
Reset-PlaylistTestProfile -Layout $layout -Baseline (Join-Path $PSScriptRoot 'date/baseline.json')
