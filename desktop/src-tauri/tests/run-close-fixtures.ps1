param([ValidateSet('gate','shutdown','all')][string]$Fixture='all', [string]$TestFilter='')
$ErrorActionPreference='Stop'
$repoRoot=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../../..'))
$outRoot=Join-Path $repoRoot '.codex/d-close-tests'
New-Item -ItemType Directory -Path $outRoot -Force | Out-Null
if($Fixture -in @('gate','all')) {
    # Compile the actual pure-state implementation, not a reimplementation or
    # Tauri mock. Cut only at named item boundaries, failing closed if they move.
    $source=Get-Content -LiteralPath (Join-Path $repoRoot 'desktop/src-tauri/src/window/close_gate.rs') -Raw
    $begin=$source.IndexOf('/// A word the Studio page sends')
    $end=$source.IndexOf('fn close_requested_script()')
    if($begin -lt 0 -or $end -le $begin){throw 'close gate item boundaries changed'}
    # Under fixtures/: a module body (`use super::*`) that cargo must not auto-discover as a test.
    $tests=(Join-Path $PSScriptRoot 'fixtures/close_gate_state_fixture.rs').Replace('\','/')
    $harness="use std::sync::Mutex;`nuse std::time::{Duration, Instant};`n" + $source.Substring($begin,$end-$begin) + "`n#[path = `"$tests`"] mod regression;`n"
    $generated=Join-Path $outRoot 'close_gate_state.rs'
    Set-Content -LiteralPath $generated -Value $harness -Encoding utf8
    $gateExe=Join-Path $outRoot 'close_gate_state.exe'
    & rustc +1.100.1 --edition=2021 --test $generated -C codegen-units=1 -o $gateExe
    if($LASTEXITCODE -ne 0){exit $LASTEXITCODE}
    & $gateExe --test-threads=1 --nocapture
    if($LASTEXITCODE -ne 0){exit $LASTEXITCODE}
}
if($Fixture -in @('shutdown','all')) {
    $shutdownExe=Join-Path $outRoot 'close_shutdown_fixture.exe'
    & rustc +1.100.1 --edition=2021 --test (Join-Path $PSScriptRoot 'close_shutdown_fixture.rs') -C codegen-units=1 -o $shutdownExe
    if($LASTEXITCODE -ne 0){exit $LASTEXITCODE}
    & $shutdownExe $TestFilter --test-threads=1 --nocapture
    if($LASTEXITCODE -ne 0){exit $LASTEXITCODE}
}
