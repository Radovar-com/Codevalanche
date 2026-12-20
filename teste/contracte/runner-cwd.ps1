param([switch]$Child)
$ErrorActionPreference='Stop'
if($Child) {
    Set-Location -LiteralPath $env:PLAYLIST_CWD_START
    $before=(Get-Location).Path
    & $env:PLAYLIST_CWD_RUNNER -Set P1 -Cod T999999999 -Raport $env:PLAYLIST_CWD_REPORT -Exe (Join-Path $env:PLAYLIST_CWD_START 'never-created.exe')
    if($LASTEXITCODE -ne 1){throw 'The synthetic node refusal did not fail closed.'}
    if((Get-Location).Path -ne $before){throw 'Runner did not restore its caller PowerShell location.'}
    exit 0
}

Import-Module (Join-Path $PSScriptRoot '../lib/Profil-Test.psm1') -Force
$root=Get-PlaylistProfileRoot
$repo=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
$fixture=Join-Path $root ('contracts/cwd-'+[guid]::NewGuid().ToString('N'))
$bin=Join-Path $fixture 'bin'
$start=Join-Path $fixture 'arbitrary-start'
New-Item -ItemType Directory -Path $bin,$start -Force | Out-Null
$record=Join-Path $fixture 'dispatched-cwd.txt'
@'
@echo off
> "%PLAYLIST_CWD_RECORD%" echo "%CD%"
exit /b 9
'@ | Set-Content -LiteralPath (Join-Path $bin 'node.cmd') -Encoding Ascii
$names=@('PATH','PLAYLIST_CWD_START','PLAYLIST_CWD_RUNNER','PLAYLIST_CWD_REPORT','PLAYLIST_CWD_RECORD')
$saved=@{}
foreach($name in $names){$saved[$name]=[Environment]::GetEnvironmentVariable($name,'Process')}
try {
    $env:PATH=$bin+';'+$env:PATH
    $env:PLAYLIST_CWD_START=$start
    $env:PLAYLIST_CWD_RUNNER=Join-Path $repo 'teste/run.ps1'
    $env:PLAYLIST_CWD_REPORT=Join-Path $fixture 'report'
    $env:PLAYLIST_CWD_RECORD=$record
    $shell=(Get-Process -Id $PID).Path
    & $shell -NoProfile -File $PSCommandPath -Child
    if($LASTEXITCODE -ne 0){throw 'Runner child did not preserve its PowerShell caller.'}
    $observed=(Get-Content -LiteralPath $record -Raw).Trim().Trim('"')
    if(-not $observed.Equals($repo,[StringComparison]::OrdinalIgnoreCase)){throw 'Runner dispatched node from the inherited arbitrary folder instead of its checkout.'}
} finally {foreach($name in $names){[Environment]::SetEnvironmentVariable($name,$saved[$name],'Process')}}
Write-Output 'PASS: entry-dispatched synthetic node sees checkout cwd; caller cwd restored; early node refusal starts no app.'
