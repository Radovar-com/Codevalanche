[CmdletBinding()]
param(
    [ValidateSet('Rapid','P1','Tot','Misiuni','Calitate-Haos')][string]$Set='P1',
    [string]$Cod,
    [string]$Raport,
    [string]$Exe=$env:PLAYLIST_EXE,
    [ValidateSet('codex','claude-code')][string]$MisiuniRealeHarness,
    [ValidateSet('Account','ClaudeKey')][string]$PregatesteDate,
    [switch]$DupaBuild,
    [switch]$DeschideRaport
)
$ErrorActionPreference='Stop'
if($Set -eq 'Rapid'){
    if($PSBoundParameters.ContainsKey('Cod') -or $PSBoundParameters.ContainsKey('Raport') -or
       $PSBoundParameters.ContainsKey('Exe') -or $MisiuniRealeHarness -or $PregatesteDate -or $DupaBuild -or $DeschideRaport -or $env:PLAYLIST_LANE){
        throw 'Rapid rulează separat, fără executabil, profil sau opțiuni de raport Playwright.'
    }
    $node=(Get-Command node -ErrorAction Stop).Source
    & $node (Join-Path $PSScriptRoot 'run-rapid.mjs')
    exit $LASTEXITCODE
}
if($env:PLAYLIST_LANE -and ($DupaBuild -or $PregatesteDate -or -not $Exe)){
    throw 'Benzile cer un EXE instalat explicit. Așteptarea buildului și pregătirea datelor folosesc intrări separate.'
}
if($MisiuniRealeHarness -and ($Set -ne 'Misiuni' -or $Cod -cne 'T409' -or !$PSBoundParameters.ContainsKey('Exe') -or !$Exe -or $env:PLAYLIST_LANE -or $DupaBuild -or $PregatesteDate)){
    throw 'T409 cu agent real cere profilul QA serial, EXE explicit și un singur CLI oficial.'
}
if($Set -eq 'Misiuni' -and !$MisiuniRealeHarness -and $env:PLAYLIST_LANE -notin @('3','4')){
    throw 'Setul Misiuni cu CLI simulat se rulează prin run-lanes.mjs pe benzile QA 3 și 4.'
}
if($Set -eq 'Calitate-Haos' -and $env:PLAYLIST_LANE -notin @('3','4')){
    throw 'Setul Calitate-Haos se rulează prin run-lanes.mjs pe benzile QA 3 și 4.'
}
if ($PregatesteDate) {
    & (Join-Path $PSScriptRoot 'lib/prepare-credentials.ps1') -Step $PregatesteDate
    exit $LASTEXITCODE
}
Import-Module (Join-Path $PSScriptRoot 'lib/Profil-Test.psm1') -Force
Import-Module (Join-Path $PSScriptRoot 'lib/Runner-BuildGuard.psm1') -Force
$repoRoot=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$layout=$null
$executionLease=$null
$exitCode=1
$reportFile=$null
$savedEnvironment=@{}
$names=@('APPDATA','TEMP','TMP','PLAYLIST_EXE','PLAYLIST_RUN_ID','PLAYLIST_PROFILE_ROOT','PLAYLIST_STAGE_DIR','PLAYLIST_REPORT_DIR','PLAYLIST_SET','PLAYLIST_CODE','PLAYLIST_PLAYWRIGHT_EXIT','PLAYLIST_BUILD_GUARD_STATUS','PLAYLIST_SELECTION_INVALID','PLAYLIST_LANE_PARTITION','PLAYLIST_T409_REAL_READY','PLAYLIST_T409_REAL_HARNESS')
foreach($name in $names){$savedEnvironment[$name]=[Environment]::GetEnvironmentVariable($name,'Process')}
$locationPushed=$false
try {
    Push-Location -LiteralPath $repoRoot
    $locationPushed=$true
    $layout=New-PlaylistRunLayout -RepoRoot $repoRoot -ReportDirectory $Raport
    $null=Get-PlaylistProfileRoot -Persist
    $env:APPDATA=Split-Path -Parent $layout.Root
    $env:PLAYLIST_RUN_ID=$layout.RunId
    $env:PLAYLIST_PROFILE_ROOT=$layout.Root
    $env:PLAYLIST_STAGE_DIR=$layout.Stage
    $env:PLAYLIST_REPORT_DIR=$layout.ReportDirectory
    $env:PLAYLIST_SET=$Set
    $env:PLAYLIST_T409_REAL_READY=if($MisiuniRealeHarness){'1'}else{$null}
    $env:PLAYLIST_T409_REAL_HARNESS=$MisiuniRealeHarness
    $env:PLAYLIST_CODE=$null
    $env:PLAYLIST_LANE_PARTITION=if($env:PLAYLIST_LANE){'1'}else{$null}
    $temporary=Assert-PlaylistPlainPath (Join-Path $layout.Stage 'temp')
    New-Item -ItemType Directory -Path $temporary -Force|Out-Null
    $env:TEMP=$temporary
    $env:TMP=$temporary
    $env:PLAYLIST_PLAYWRIGHT_EXIT=$null
    $env:PLAYLIST_BUILD_GUARD_STATUS=$null
    $env:PLAYLIST_SELECTION_INVALID=$null
    $node=(Get-Command node -ErrorAction Stop).Source
    if($DupaBuild) {
        $queuedAt=[DateTimeOffset]::UtcNow.ToString('o')
        $ready=Wait-PlaylistOwnedCandidate -Layout $layout -RepoRoot $repoRoot
        $Exe=$ready.Exe
        $waitReport=Join-Path $layout.Stage 'report'
        New-Item -ItemType Directory -Path $waitReport -Force|Out-Null
        [IO.File]::WriteAllText((Join-Path $waitReport 'candidate-wait.json'),(@{queuedAt=$queuedAt;readyAt=[DateTimeOffset]::UtcNow.ToString('o');source=$ready.AppSource;testSource=$ready.TestSource;exeSha256=$ready.Sha256}|ConvertTo-Json),[Text.UTF8Encoding]::new($false))
    }
    if($PSBoundParameters.ContainsKey('Cod')) {
        & $node (Join-Path $PSScriptRoot 'lib/report-cli.mjs') validate-code $Cod
        if($LASTEXITCODE -ne 0){$env:PLAYLIST_SELECTION_INVALID='1';throw 'Codul cerut nu aparține playlistului și setului selectat.'}
        $env:PLAYLIST_CODE=$Cod
    }
    $executionLease=Enter-PlaylistExecutionLease -Layout $layout
    try {$externalBuilds=@(Get-PlaylistExternalBuild)}
    catch {$env:PLAYLIST_BUILD_GUARD_STATUS='unavailable';throw 'Verificarea compilărilor active nu este disponibilă.'}
    if($externalBuilds.Count -gt 0) {
        $env:PLAYLIST_BUILD_GUARD_STATUS='active'
        throw 'Calculatorul este ocupat de o compilare externă.'
    }
    if([string]::IsNullOrWhiteSpace($Exe)) {
        $receipt=Join-Path $layout.Control 'installed-exe.json'
        if(Test-Path -LiteralPath $receipt) {
            $null=Assert-PlaylistPlainPath $receipt
            $Exe=(Get-Content -LiteralPath $receipt -Raw | ConvertFrom-Json).exe
        }
    }
    if([string]::IsNullOrWhiteSpace($Exe)) {
        $candidates=@(
            (Join-Path $env:LOCALAPPDATA 'Programs/Creator Desktop/Codevalanche/Codevalanche.exe'),
            (Join-Path $env:LOCALAPPDATA 'Programs/Codevalanche/Codevalanche.exe'),
            (Join-Path $env:LOCALAPPDATA 'Programs/CodevalancheDesktop/Codevalanche.exe'),
            (Join-Path $env:LOCALAPPDATA 'Programs/Codevalanche Desktop/Codevalanche.exe')
        )
        $Exe=$candidates | Where-Object {Test-Path -LiteralPath $_ -PathType Leaf} | Select-Object -First 1
    }
    if($MisiuniRealeHarness -and !(Assert-PlaylistPlainPath $Exe).StartsWith((Join-Path $layout.Root 'installed')+'\',[StringComparison]::OrdinalIgnoreCase)){
        throw 'Proba cu agent real cere executabilul de probă din profilul QA serial.'
    }
    $env:PLAYLIST_EXE=$Exe
    $cli=Join-Path $repoRoot 'node_modules/@playwright/test/cli.js'
    if(-not(Test-Path -LiteralPath $cli)){throw 'Playwright nu este instalat. Runnerul nu instalează pachete în timpul testelor.'}
    & $node (Join-Path $PSScriptRoot 'lib/report-cli.mjs') preflight
    if($LASTEXITCODE -ne 0){throw 'Executabilul instalat nu este pregătit pentru testarea izolată. Aplicația nu a fost lansată.'}
    Reset-PlaylistTestProfile -Layout $layout -Baseline (Join-Path $PSScriptRoot 'date/baseline.json')
    Write-Output ('Rulează '+$Set+' pe aplicația instalată; profilul personal nu este folosit.')
    $config=if($MisiuniRealeHarness){'probes/mission-real/playwright.config.ts'}else{'playwright.config.ts'}
    $playwrightArguments=@('test','--config', (Join-Path $PSScriptRoot $config))
    if($PSBoundParameters.ContainsKey('Cod')) {
        # Playwright grep includes project/file suite prefixes, not just title.
        # Anchor the file as well as the code word to keep a single stable ID.
        $playwrightArguments+=@('--grep',('(^|\s)'+$Cod+'\b'),('(^|[\\/])'+$Cod+'\.spec\.ts$'))
    }
    & $node $cli @playwrightArguments
    $playwrightExit=$LASTEXITCODE
    $env:PLAYLIST_PLAYWRIGHT_EXIT=[string]$playwrightExit
    $exitCode=if($playwrightExit -eq 0){0}else{1}
} catch {
    # Only the preflight/layout module's plain human messages are surfaced here.
    # No environment dump, provider account, key or raw application log is printed.
    if($env:PLAYLIST_SELECTION_INVALID -eq '1'){Write-Warning 'Codul cerut nu există în setul ales. Testele nu au pornit.'}
    elseif($env:PLAYLIST_BUILD_GUARD_STATUS -eq 'active'){Write-Warning 'Calculatorul este ocupat de o compilare. Testele nu au pornit.'}
    elseif($env:PLAYLIST_BUILD_GUARD_STATUS -eq 'unavailable'){Write-Warning 'Nu se pot verifica compilările active. Testele nu au pornit.'}
    elseif($_.Exception.Message -like '*compilare*'){Write-Warning 'O compilare sau altă rulare este în curs. Testele nu au pornit.'}
    else {Write-Warning 'Rularea nu a putut fi completată. Aplicația instalată și condițiile de pornire trebuie verificate.'}
    $exitCode=1
} finally {
    try {
        if($layout) {
            $node=(Get-Command node -ErrorAction Stop).Source
            & $node (Join-Path $PSScriptRoot 'lib/report-cli.mjs') finalize
            if($LASTEXITCODE -ne 0){$exitCode=1}
            $reportFile=Export-PlaylistReport -Layout $layout
            Write-Output ('Raport: '+$reportFile)
        }
    } catch {Write-Warning 'Dovezile rămân în profilul de test; exportul raportului nu a reușit.';$exitCode=1}
    if($executionLease){$executionLease.Dispose()}
    foreach($name in $names){[Environment]::SetEnvironmentVariable($name,$savedEnvironment[$name],'Process')}
    if($locationPushed){Pop-Location}
}
if($DeschideRaport -and $reportFile){Start-Process -FilePath $reportFile | Out-Null}
exit $exitCode
