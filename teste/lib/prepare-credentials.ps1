param([ValidateSet('Account','ClaudeKey')][string]$Step)
$ErrorActionPreference='Stop'
Import-Module (Join-Path $PSScriptRoot 'Profil-Test.psm1') -Force
Import-Module (Join-Path $PSScriptRoot 'Runner-BuildGuard.psm1') -Force
$root=Get-PlaylistProfileRoot -Persist
$control=Join-Path $root 'control'
$lease=Enter-PlaylistExecutionLease -ProfileRoot $root
$names=@('APPDATA','TEMP','TMP','PLAYLIST_PROFILE_ROOT','PLAYLIST_RUN_ID','PLAYLIST_EXE','PLAYLIST_AUTH_INTERACTIVE','PLAYLIST_AUTH_CAPTURE_ACCOUNT')
$saved=@{}
foreach($name in $names){$saved[$name]=[Environment]::GetEnvironmentVariable($name,'Process')}
try {
    if(@(Get-PlaylistExternalBuild).Count){throw 'A build is active.'}
    $receipt=Join-Path $control 'installed-exe.json'
    $null=Assert-PlaylistPlainPath $receipt
    $env:APPDATA=Split-Path -Parent $root
    $env:PLAYLIST_PROFILE_ROOT=$root
    $env:PLAYLIST_RUN_ID='credentials-'+[DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss')+'-'+[guid]::NewGuid().ToString('N')
    $temporary=Assert-PlaylistPlainPath (Join-Path $root ('control/credential-temp/'+$env:PLAYLIST_RUN_ID))
    New-Item -ItemType Directory -Path $temporary -Force|Out-Null
    $env:TEMP=$temporary
    $env:TMP=$temporary
    $env:PLAYLIST_EXE=(Get-Content -LiteralPath $receipt -Raw|ConvertFrom-Json).exe
    $env:PLAYLIST_AUTH_INTERACTIVE='1'
    $env:PLAYLIST_AUTH_CAPTURE_ACCOUNT=$null
    & node (Join-Path $PSScriptRoot 'prepare-credentials.mjs') $Step
    exit $LASTEXITCODE
} finally {
    foreach($name in $names){[Environment]::SetEnvironmentVariable($name,$saved[$name],'Process')}
    $lease.Dispose()
}
