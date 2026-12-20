#requires -Version 5.1
param([Parameter(Mandatory)][string]$FixtureRoot)

$ErrorActionPreference = 'Stop'
$probe = Join-Path $PSScriptRoot '..\..\scripts\installer-bench\guest-single-instance.ps1'
if (!(Test-Path -LiteralPath $probe)) { throw 'The guest does not yet produce a second-launch process witness.' }
. $probe

$root = (New-Item -ItemType Directory -Path $FixtureRoot).FullName
$stem = "bench-fixture-$([Guid]::NewGuid().ToString('N'))"
$exe = Join-Path $root "$stem.exe"
$otherPath = Join-Path (New-Item -ItemType Directory -Path (Join-Path $root 'other')).FullName "$stem.exe"
$source = @'
using System;
using System.Threading;

public static class BenchFixture {
    public static int Main(string[] args) {
        if ((args.Length == 1 && args[0] == "hold") ||
            Environment.GetEnvironmentVariable("BENCH_FIXTURE_HANG") == "1") {
            Thread.Sleep(60000);
        }
        return Environment.GetEnvironmentVariable("BENCH_FIXTURE_FAIL") == "1" ? 7 : 0;
    }
}
'@
Add-Type -TypeDefinition $source -OutputAssembly $exe -OutputType WindowsApplication
Copy-Item -LiteralPath $exe -Destination $otherPath

function Assert-Proof($Witness, $OriginalId, $ExpectedExitCode) {
    $proof = $Witness.singleInstance
    if ($proof.beforePids -isnot [array] -or $proof.beforePids.Count -ne 1 -or $proof.beforePids[0] -ne $OriginalId -or
        $proof.secondPid -le 0 -or $proof.secondPid -eq $OriginalId -or $proof.secondExitCode -ne $ExpectedExitCode -or
        $proof.afterPids -isnot [array] -or $proof.afterPids.Count -ne 1 -or $proof.afterPids[0] -ne $OriginalId) {
        throw "Unexpected process witness: $($proof | ConvertTo-Json -Compress)"
    }
}

$original = $decoy = $duplicate = $timedOut = $null
$previousFail = $env:BENCH_FIXTURE_FAIL
$previousHang = $env:BENCH_FIXTURE_HANG
try {
    $env:BENCH_FIXTURE_FAIL = '0'
    $env:BENCH_FIXTURE_HANG = '0'
    $original = Start-Process -FilePath $exe -ArgumentList 'hold' -WindowStyle Hidden -PassThru
    $decoy = Start-Process -FilePath $otherPath -ArgumentList 'hold' -WindowStyle Hidden -PassThru
    $visibleDraft = { [pscustomobject]@{ processId = $original.Id; composerValue = 'fixture draft' } }

    $witness = Invoke-GuestSingleInstance $exe $original.Id $visibleDraft
    Assert-Proof $witness $original.Id 0
    if (!$witness.passed -or $witness.ui.composerValue -cne 'fixture draft' -or $decoy.HasExited) {
        throw 'Expected the surviving original UI and exclusion of the live, same-name executable at another path.'
    }
    "PASS: zero exit and same original PID, excluding a live same-name decoy"

    $env:BENCH_FIXTURE_FAIL = '1'
    $witness = Invoke-GuestSingleInstance $exe $original.Id { throw 'Failed launch must not reach UI observation.' }
    Assert-Proof $witness $original.Id 7
    if ($witness.passed) { throw 'A second launch with exit code 7 must not pass.' }
    "PASS: nonzero exit preserves the measurements but does not pass"

    $env:BENCH_FIXTURE_FAIL = '0'
    $witness = Invoke-GuestSingleInstance $exe $original.Id { $null }
    Assert-Proof $witness $original.Id 0
    if ($witness.passed) { throw 'Matching PIDs and exit code 0 without usable UI must not pass.' }
    "PASS: an unobserved UI blocks the proof even with matching PIDs"

    $duplicate = Start-Process -FilePath $exe -ArgumentList 'hold' -WindowStyle Hidden -PassThru
    $witness = Invoke-GuestSingleInstance $exe $original.Id { throw 'Duplicate original instances must not reach UI observation.' }
    $expectedIds = @($original.Id, $duplicate.Id | Sort-Object)
    if ($witness.passed -or $null -ne $witness.singleInstance.secondPid -or
        ($witness.singleInstance.beforePids -join ',') -cne ($expectedIds -join ',')) {
        throw "Existing duplicate should prevent another launch: $($witness.singleInstance | ConvertTo-Json -Compress)"
    }
    "PASS: existing duplicate at the same path prevents the second launch"

    $duplicate.Kill()
    $duplicate.WaitForExit()
    $env:BENCH_FIXTURE_HANG = '1'
    $witness = Invoke-GuestSingleInstance $exe $original.Id { throw 'Timed-out launch must not reach UI observation.' }
    $proof = $witness.singleInstance
    $timedOut = Get-Process -Id $proof.secondPid -ErrorAction SilentlyContinue | Where-Object Path -eq $exe
    if ($timedOut -or $witness.passed -or $proof.secondPid -le 0 -or $null -ne $proof.secondExitCode -or
        ($proof.afterPids -join ',') -ne [string]$original.Id -or $original.HasExited -or $decoy.HasExited) {
        throw "Timeout did not stop only the second process: $($proof | ConvertTo-Json -Compress)"
    }
    "PASS: timeout stops only the retained second process and remains a failed witness"
} finally {
    $env:BENCH_FIXTURE_FAIL = $previousFail
    $env:BENCH_FIXTURE_HANG = $previousHang
    foreach ($fixture in $original, $decoy, $duplicate, $timedOut) {
        if ($fixture) {
            if (!$fixture.HasExited) {
                $fixture.Kill()
                $fixture.WaitForExit()
            }
            $fixture.Dispose()
        }
    }
}
