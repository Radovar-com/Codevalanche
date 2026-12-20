$ErrorActionPreference='Stop'
$repo=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
Import-Module (Join-Path $PSScriptRoot '../lib/Profil-Test.psm1') -Force
$root=Get-PlaylistProfileRoot
$fixture=Join-Path $root ('contracts/runner-'+[guid]::NewGuid().ToString('N'))
$report=Join-Path $fixture 'report'
$missing=Join-Path $fixture 'never-created/Codevalanche.exe'
$shell=(Get-Process -Id $PID).Path
& $shell -NoProfile -File (Join-Path $repo 'teste/run.ps1') -Set P1 -Raport $report -Exe $missing
if($LASTEXITCODE -ne 1){throw 'An unavailable installed executable did not exit1.'}
$result=Get-Content -LiteralPath (Join-Path $report 'rezultat.json') -Raw | ConvertFrom-Json
if($result.failed -ne 0 -or $result.awaitingData -ne 2 -or $result.exitCode -ne 1 -or $result.complete){throw 'Preflight failure was reported as success or credential failure.'}
if($result.playwrightReportAvailable){throw 'A nonexistent app run claimed a Playwright report.'}
if(-not(Test-Path -LiteralPath (Join-Path $report 'raport.html'))){throw 'The incomplete run did not export its human report.'}
Write-Output 'PASS: missing EXE was not launched; exit1;0failed,2awaiting-data; incomplete report exported under test profile.'
