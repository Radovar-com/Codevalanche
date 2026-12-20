param([string]$HostExe=(Join-Path $env:SystemRoot 'System32/WindowsPowerShell/v1.0/powershell.exe'),[int]$ExpectedMajor=5,[switch]$Child)
$ErrorActionPreference='Stop'
Import-Module (Join-Path $PSScriptRoot '../lib/Profil-Test.psm1') -Force
if($Child) {
    if($PSVersionTable.PSVersion.Major -ne $ExpectedMajor){throw 'Wrong PowerShell host for the smoke contract.'}
    $root=Get-PlaylistProfileRoot
    & (Join-Path $PSScriptRoot '../run.ps1') -Set P1 -Cod T999999999 -Raport $env:PLAYLIST_HOST_REPORT -Exe (Join-Path $env:PLAYLIST_HOST_FIXTURE 'never-created.exe')
    if($LASTEXITCODE -ne 1){throw 'Invalid code did not fail closed.'}
    $result=Get-Content -LiteralPath (Join-Path $env:PLAYLIST_HOST_REPORT 'rezultat.json') -Raw | ConvertFrom-Json
    if($result.runnerStatus -ne 'invalid-selection' -or $result.complete -or $result.exitCode -ne 1 -or $result.playwrightReportAvailable){throw 'The host did not export an honest incomplete report before app launch.'}
    [IO.File]::WriteAllText((Join-Path $env:PLAYLIST_HOST_FIXTURE 'host-proof.json'),(@{major=$PSVersionTable.PSVersion.Major;profileRoot=$root;status=$result.runnerStatus}|ConvertTo-Json -Compress),[Text.UTF8Encoding]::new($false))
    exit 0
}
$root=Get-PlaylistProfileRoot
$fixture=Join-Path $root ('contracts/windows-host-'+[guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $fixture -Force | Out-Null
$oldFixture=$env:PLAYLIST_HOST_FIXTURE;$oldReport=$env:PLAYLIST_HOST_REPORT
try {
    $env:PLAYLIST_HOST_FIXTURE=$fixture
    $env:PLAYLIST_HOST_REPORT=Join-Path $fixture 'report'
    & $HostExe -NoProfile -ExecutionPolicy Bypass -File $PSCommandPath -Child -ExpectedMajor $ExpectedMajor
    if($LASTEXITCODE -ne 0){throw 'Actual Windows host profile resolution/runner smoke failed.'}
    $proof=Get-Content -LiteralPath (Join-Path $fixture 'host-proof.json') -Raw|ConvertFrom-Json
    if($proof.major -ne $ExpectedMajor -or $proof.profileRoot -ne $root){throw 'Host used another profile or host version.'}
} finally {$env:PLAYLIST_HOST_FIXTURE=$oldFixture;$env:PLAYLIST_HOST_REPORT=$oldReport}
Write-Output ('PASS: actual PowerShell '+$ExpectedMajor+' resolved the physical profile and exported an invalid-code incomplete report; no app launched.')
