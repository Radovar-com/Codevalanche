# No installed application is started: each requested selection is invalid.
$ErrorActionPreference='Stop'
$repo=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
Import-Module (Join-Path $PSScriptRoot '../lib/Profil-Test.psm1') -Force
$root=Get-PlaylistProfileRoot
$shell=(Get-Process -Id $PID).Path
foreach($code in @('T999999999','../T001','T016')) {
    $fixture=Join-Path $root ('contracts/selection-'+[guid]::NewGuid().ToString('N'))
    $report=Join-Path $fixture 'report'
    & $shell -NoProfile -File (Join-Path $repo 'teste/run.ps1') -Set P1 -Cod $code -Raport $report -Exe (Join-Path $fixture 'never-created/Codevalanche.exe')
    if($LASTEXITCODE -ne 1){throw 'Invalid or out-of-set code did not exit1.'}
    $result=Get-Content -LiteralPath (Join-Path $report 'rezultat.json') -Raw | ConvertFrom-Json
    if($result.runnerStatus -ne 'invalid-selection' -or $result.complete -or $result.exitCode -ne 1 -or $result.total -le 1 -or $result.playwrightReportAvailable){throw 'Invalid selection was not rejected before app launch or narrowed the full report.'}
}
Write-Output 'PASS: unknown, malformed and out-of-P1 codes rejected before launch; full-set report remains incomplete.'
