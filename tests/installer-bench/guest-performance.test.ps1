#requires -Version 5.1
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '../../scripts/installer-bench/guest-performance.ps1')

$version = '1.1.77-stable-abcdef+12'
$origin = [DateTimeOffset]::Parse('2026-11-30T07:00:00Z')
$launch = @{
    processId = 111
    startedEpochMs = $origin.ToUnixTimeMilliseconds()
    installerSha256 = 'a' * 64
    executableSha256 = 'b' * 64
    artifactVersion = $version
}

function New-BootLine($Offset, $Clock, $Event, $Details) {
    $utc = $origin.AddMilliseconds($Offset).ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
    $data = @{ schema = 'codevalanche.desktop.boot-timeline@1'; event = $Event; outcome = 'ok'; utc = $utc } + $Details
    "$utc +${Clock}ms [info] [codevalanche-desktop] boot.$Event $($data | ConvertTo-Json -Compress)"
}

$previous = New-BootLine -1000 '650.000' 'studio.interactive' @{ elapsedMs = 600 }
$main = New-BootLine 30 '23.022' 'main.start' @{ appVersion = $version; packaged = $true; platform = 'win32' }
$screen = New-BootLine 980 '972.000' 'studio.did-finish-load' @{}
$interactive = New-BootLine 1330 '1322.000' 'studio.interactive' @{ elapsedMs = 4 }
$calls = [Collections.Generic.List[object]]::new()
$sampleIdle = {
    param($readyEpochMs)
    $calls.Add($readyEpochMs)
    @{
        sampledAtEpochMs = $readyEpochMs + 30000
        processId = 111
        startedEpochMs = $origin.ToUnixTimeMilliseconds()
        privateBytes = 12345678
    }
}

$evidence = Get-GuestReopenPerformance '6F39E0907060' $launch @($previous, $main, $screen, $interactive) $sampleIdle
if ($evidence.attemptId -cne '6F39E0907060' -or $evidence.installerSha256 -cne $launch.installerSha256 -or
    $evidence.executableSha256 -cne $launch.executableSha256 -or $evidence.processId -ne 111 -or
    $evidence.status -cne 'measured' -or $evidence.studioInteractiveMs -ne 1322 -or $evidence.idleShellPrivateBytes -ne 12345678 -or
    $calls.Count -ne 1 -or $calls[0] -ne $origin.AddMilliseconds(1330).ToUnixTimeMilliseconds()) {
    throw "The exact reopen and interactive clock did not bind both measurements: $($evidence | ConvertTo-Json -Compress)."
}
'PASS: exact guest reopen binds the shell interactive clock and subsequent idle sample'

$wrongVersion = New-BootLine 30 '23.022' 'main.start' @{ appVersion = '1.1.76'; packaged = $true; platform = 'win32' }
foreach ($lines in @(@($previous, $main, $screen), @($wrongVersion, $interactive))) {
    $evidence = Get-GuestReopenPerformance '6F39E0907060' $launch $lines { throw 'Do not sample before the exact boot reports readiness.' }
    if ($evidence.status -cne 'pending' -or $null -ne $evidence.studioInteractiveMs -or $null -ne $evidence.idleShellPrivateBytes) {
        throw 'A previous boot, first screen, or different artifact must not supply performance numbers.'
    }
}
'PASS: missing interactivity and another artifact leave both values pending'

foreach ($invalidSample in @(
    @{ processId = 222; startedEpochMs = $launch.startedEpochMs; delay = 30000 },
    @{ processId = 111; startedEpochMs = $launch.startedEpochMs + 500; delay = 30000 },
    @{ processId = 111; startedEpochMs = $launch.startedEpochMs; delay = 29999 }
)) {
    $evidence = Get-GuestReopenPerformance '6F39E0907060' $launch @($main, $interactive) {
        param($readyEpochMs)
        @{
            sampledAtEpochMs = $readyEpochMs + $invalidSample.delay
            processId = $invalidSample.processId
            startedEpochMs = $invalidSample.startedEpochMs
            privateBytes = 999
        }
    }
    if ($evidence.status -cne 'pending' -or $evidence.studioInteractiveMs -ne 1322 -or $null -ne $evidence.idleShellPrivateBytes) {
        throw 'Memory from a different process or before the quiet interval cannot bind to the boot.'
    }
}
'PASS: another PID, reused PID, or early memory sample is rejected'
