#requires -Version 5.1
param([Parameter(Mandatory)][string]$Scratch)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '../../scripts/installer-bench/guest-contract.ps1')
. (Join-Path $PSScriptRoot '../../scripts/installer-bench/guest-webview2-rollback.ps1')

function Assert-Equal($Name, $Expected, $Actual) {
    if ($Expected -cne $Actual) { throw "$Name expected '$Expected', got '$Actual'." }
    "PASS: $Name"
}
function Get-Refusal([scriptblock]$Action) {
    try { $null = & $Action; return 'accepted' } catch { return $_.Exception.Message }
}

$attempt = 'ABCDEF012345'
$noop = {}
Assert-Equal 'ordinary host cannot engage the fault' 'controlled-webview2-sandbox-required' (
    Get-Refusal { Invoke-BenchControlledWebViewBoots 'rollback-draft' $attempt $noop $noop })
Assert-Equal 'other scenarios cannot engage the fault' 'controlled-webview2-rollback-only' (
    Get-Refusal { Invoke-BenchControlledWebViewBoots 'upgrade-draft' $attempt $noop $noop })

# Substitute only OS observations in this synthetic, caller-owned directory.
$base = (Get-Item -LiteralPath $Scratch).FullName
$suite = (New-Item -ItemType Directory -Path (Join-Path $base ('webview2-' + [guid]::NewGuid().ToString('N')))).FullName
function Get-BenchWebViewQaAppData { $script:fixtureRoot }
function Assert-BenchWebViewQaOwner($Path) {
    if ($script:wrongOwner) { throw 'controlled-webview2-owner-mismatch' }
}
function Assert-BenchWebViewProcessesClosed {
    if ($script:processBusy) { throw 'controlled-webview2-process-active' }
}
function New-TestFixture($Name) {
    $script:fixtureRoot = (New-Item -ItemType Directory -Path (Join-Path $suite $Name)).FullName
    $script:target = Join-Path $script:fixtureRoot 'creator-desktop/webview2/main-studio'
    New-Item -ItemType Directory -Path (Join-Path $script:target 'Default') -Force | Out-Null
    [IO.File]::WriteAllText((Join-Path $script:target 'Default/draft.fixture'), 'synthetic browser data')
    $script:journal = Join-Path $script:fixtureRoot 'creator-desktop/update-boot-health.json'
    [IO.File]::WriteAllText($script:journal, 'synthetic untouched boot marker')
    $script:processBusy = $false
    $script:wrongOwner = $false
    $script:proof = $null
}
$record = { param($value) $script:proof = $value }

New-TestFixture 'rollback'
$bootResult = Invoke-BenchControlledWebViewBoots 'rollback-draft' $attempt {
    param($number)
    if ($number -eq 3) {
        if (!(Test-Path -LiteralPath (Join-Path $target 'Default/draft.fixture') -PathType Leaf)) { throw 'WebView directory not restored before third launch.' }
        return @{ status = 'trigger-exited'; processId = 303; exitCode = 0 }
    }
    if (!(Test-Path -LiteralPath $target -PathType Leaf)) { throw 'Fault file must occupy the normal WebView path.' }
    @{ boot = @{ status = 'exited-before-healthy'; processId = (300 + $number); unhealthyStarts = $number; error = 'studio_window_failed' } }
} $record
Assert-Equal 'ordinary boot contract still confirms two failures and the third trigger' 'awaiting-native-rollback' $bootResult.status
Assert-Equal 'proof explicitly identifies restored controlled fault' $true $proof.restoredBeforeTrigger
Assert-Equal 'proof binds the original and restored directory digest' $proof.originalSha256 $proof.restoredSha256
Assert-Equal 'native boot marker was never changed by the fixture' 'synthetic untouched boot marker' ([IO.File]::ReadAllText($journal))
Assert-Equal 'original synthetic browser content survived' 'synthetic browser data' ([IO.File]::ReadAllText((Join-Path $target 'Default/draft.fixture')))

New-TestFixture 'finally'
Assert-Equal 'observation exception propagates after restoration' 'fixture-aborted' (
    Get-Refusal { Invoke-BenchControlledWebViewBoots 'rollback-draft' $attempt { throw 'fixture-aborted' } $record })
Assert-Equal 'finally restores the directory after observation abort' $proof.originalSha256 $proof.restoredSha256
Assert-Equal 'finally-only restoration cannot be called a third trigger' $false $proof.restoredBeforeTrigger
Assert-Equal 'finally restored original data' 'synthetic browser data' ([IO.File]::ReadAllText((Join-Path $target 'Default/draft.fixture')))

New-TestFixture 'unexpected-failure'
Assert-Equal 'a different native error does not reach the trigger' 'target-boot-failure-unconfirmed' (
    (Invoke-BenchControlledWebViewBoots 'rollback-draft' $attempt {
        param($number)
        @{ boot = @{ status = 'exited-before-healthy'; processId = (300 + $number); unhealthyStarts = $number; error = 'startup_failed' } }
    } $record).reason)
Assert-Equal 'unrelated error still restores directory' $proof.originalSha256 $proof.restoredSha256

New-TestFixture 'ambiguous'
Assert-Equal 'unexpected collision bytes refuse restoration' 'controlled-webview2-marker-changed' (
    Get-Refusal { Invoke-BenchControlledWebViewBoots 'rollback-draft' $attempt {
        [IO.File]::WriteAllText($target, 'not the owned fault file')
        throw 'fixture-aborted'
    } $record })
Assert-Equal 'foreign file is preserved' 'not the owned fault file' ([IO.File]::ReadAllText($target))
Assert-Equal 'ambiguous state is never claimed restored' $null $proof.restoredSha256
Assert-Equal 'the original directory remains preserved' 'synthetic browser data' (
    [IO.File]::ReadAllText((Join-Path (Split-Path -Parent $target) ".main-studio.qa-$attempt/Default/draft.fixture")))

New-TestFixture 'active-process'
$processBusy = $true
Assert-Equal 'active processes refuse before moving the directory' 'controlled-webview2-process-active' (
    Get-Refusal { Invoke-BenchControlledWebViewBoots 'rollback-draft' $attempt $noop $record })
Assert-Equal 'process refusal leaves browser content in place' 'synthetic browser data' ([IO.File]::ReadAllText((Join-Path $target 'Default/draft.fixture')))

New-TestFixture 'different-owner'
$wrongOwner = $true
Assert-Equal 'different physical owner prevents any move' 'controlled-webview2-owner-mismatch' (
    Get-Refusal { Invoke-BenchControlledWebViewBoots 'rollback-draft' $attempt $noop $record })
Assert-Equal 'owner refusal leaves the WebView directory alone' $true (Test-Path -LiteralPath $target -PathType Container)

New-TestFixture 'reparse'
$outside = (New-Item -ItemType Directory -Path (Join-Path $suite 'outside')).FullName
New-Item -ItemType Junction -Path (Join-Path $target 'outside') -Target $outside | Out-Null
Assert-Equal 'reparse child refuses the directory snapshot and move' 'controlled-webview2-reparse-path' (
    Get-Refusal { Invoke-BenchControlledWebViewBoots 'rollback-draft' $attempt $noop $record })
Assert-Equal 'reparse refusal leaves the original leaf a directory' $true (Test-Path -LiteralPath $target -PathType Container)

. (Join-Path $PSScriptRoot '../../scripts/installer-bench/host.ps1')
$run = Join-Path $PSScriptRoot '../../scripts/installer-bench/run.ps1'
Assert-Equal 'host rejects mixed scenarios before installer staging' 'controlled-webview2-rollback-only' (
    Get-Refusal { & $run -Installer (Join-Path $suite 'absent.exe') -OutputDirectory (Join-Path $suite 'never-staged') -Scenarios @('rollback-draft', 'upgrade-draft') -ControlledWebViewFailure })
Assert-Equal 'rejected host entry made no output directory' $false (Test-Path -LiteralPath (Join-Path $suite 'never-staged'))

$script:fixtureRoot = (New-Item -ItemType Directory -Path (Join-Path $suite 'reparse-ancestor')).FullName
New-Item -ItemType Junction -Path (Join-Path $fixtureRoot 'creator-desktop') -Target $outside | Out-Null
Assert-Equal 'reparse ancestor refuses before accessing the browser leaf' 'controlled-webview2-reparse-path' (
    Get-Refusal { Invoke-BenchControlledWebViewBoots 'rollback-draft' $attempt $noop $record })

$modeResult = @{ attemptId = $attempt }
$modeWitness = @{ failedBoots = @(
    @{ boot = @{ error = 'studio_window_failed' } }, @{ boot = @{ error = 'studio_window_failed' } }
) }
$modeProof = @{
    schema = 'codevalanche.windows-sandbox.controlled-webview2-failure@1'; attemptId = $attempt
    originalSha256 = 'A' * 64; restoredSha256 = 'A' * 64; markerSha256 = 'B' * 64; restoredBeforeTrigger = $true
}
Assert-Equal 'host recognizes an exact restoration proof' 'accepted' (
    Get-Refusal { Assert-BenchWebViewFaultProof $modeResult $modeWitness $modeProof })
$modeProof.restoredSha256 = 'C' * 64
Assert-Equal 'host refuses a mismatched directory digest' 'Controlled WebView2 proof does not bind restoration to the rollback trigger.' (
    Get-Refusal { Assert-BenchWebViewFaultProof $modeResult $modeWitness $modeProof })
$modeProof.restoredSha256 = $modeProof.originalSha256
$modeWitness.failedBoots[1].boot.error = 'startup_failed'
Assert-Equal 'host refuses an unrelated failure as evidence of the controlled fault' 'Controlled WebView2 proof does not bind restoration to the rollback trigger.' (
    Get-Refusal { Assert-BenchWebViewFaultProof $modeResult $modeWitness $modeProof })

$outbox = (New-Item -ItemType Directory -Path (Join-Path $suite 'host-output')).FullName
$resultPath = Join-Path $outbox 'result.json'
$blocked = @{
    status = 'blocked'; version = $null; scenario = 'rollback-draft'; steps = @(); outsideAppSteps = @()
    blocker = @{ code = 'synthetic-stop' }; survived = $null; evidence = @()
}
$blocked | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $resultPath
Assert-Equal 'ordinary host accepts an ordinary blocked result' 'synthetic-stop' (
    Read-BenchGuestResult $outbox 'rollback-draft' '1.1.77+13').blocker.code
Assert-Equal 'opt-in host rejects a missing controlled-mode label' 'invalid-result' (
    Read-BenchGuestResult $outbox 'rollback-draft' '1.1.77+13' -ControlledWebViewFailure).blocker.code
$blocked.controlledWebViewFailure = $true
$blocked | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $resultPath
Assert-Equal 'ordinary host rejects an unrequested controlled result' 'invalid-result' (
    Read-BenchGuestResult $outbox 'rollback-draft' '1.1.77+13').blocker.code
Assert-Equal 'opt-in host retains the explicit label on a blocked result' 'synthetic-stop' (
    Read-BenchGuestResult $outbox 'rollback-draft' '1.1.77+13' -ControlledWebViewFailure).blocker.code
