#requires -Version 7
param(
  [Parameter(Mandatory)][ValidatePattern('^[a-zA-Z0-9_-]+$')][string]$Label,
  [ValidateSet('prepare','idle','history','sends','recheck')][string]$Mode='idle',
  [ValidatePattern('^claude-sonnet-[0-9]+(-[0-9]+)*$')][string]$Sonnet,
  [ValidateRange(20,8000)][int]$Seconds=420,
  [string]$Root='E:\work\fixtures\astra-resurse-15d',
  [string]$Exe,
  [ValidatePattern('^[a-zA-Z0-9_-]+$')][string]$ResumeFrom,
  [switch]$Staged,
  [switch]$Reopen,
  [switch]$RecoverArchive,
  [switch]$MissingProject
)
$ErrorActionPreference='Stop'
Set-Location (Resolve-Path "$PSScriptRoot\..\..")
$Root=(Resolve-Path -LiteralPath $Root).Path
if ($ResumeFrom) {
    if ($Root -ne 'E:\work\fixtures\astra-resurse-15d' -or $Mode -ne 'idle' -or !$Exe -or
        $Staged -or $Reopen -or $RecoverArchive -or $MissingProject -or $Label -eq $ResumeFrom) {
        throw 'A restart needs an independent label and a previous desktop measurement'
    }
    $prior="$Root\$ResumeFrom"
    $profile="$prior\roaming\creator-desktop-test\live"
    $journal="$profile\agent-events-v2"
    foreach ($path in @($Root,$prior,"$prior\local","$prior\roaming","$prior\roaming\creator-desktop-test",$profile,$journal)) {
        $item=Get-Item -LiteralPath $path
        if (!$item.PSIsContainer -or $item.FullName -ne $path -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Unexpected previous profile'
        }
    }
    $session=Get-Content -LiteralPath "$prior\run.jsonl" -First 1 | ConvertFrom-Json
    if (!$session.pid -or (Get-Process -Id $session.pid -ErrorAction SilentlyContinue)) {throw 'Previous desktop is running'}
    $report=Get-Content -LiteralPath "$prior\summary.json" -Raw | ConvertFrom-Json
    $headHash=(Get-FileHash "$journal\events.head.json").Hash
    if ($headHash -ne (Get-FileHash "$Root\backup-anchor.json").Hash -and
        $headHash -ne (Get-Content -LiteralPath "$prior\checked-head.sha256" -Raw).Trim()) {
        throw 'Compacted journal requires a successful recheck before reopening'
    }
    if ($report.elapsed -lt 419 -or $report.journal.outcome -ne 'ok' -or
        (Test-Path -LiteralPath "$journal\durable.writer.lock") -or (Test-Path -LiteralPath "$journal\compaction.lock") -or
        (Get-FileHash "$Root\jurnal-copie-15d\events.state-snapshot.json").Hash -ne
            (Get-FileHash "$journal\events.state-snapshot.before-v3.json").Hash) {
        throw 'Not an idle migrated copy of the benchmark history'
    }
}
if ($Mode -eq 'recheck') {
    if ($Root -ne 'E:\work\fixtures\astra-resurse-15d' -or
        ($Label -cnotin 'archive2h','fixedCold','calm2h' -and $Label -cnotmatch '^calmRepeat[0-9]{14}$')) {
        throw 'Expected the long benchmark'
    }
    $session=Get-Content -LiteralPath "$Root\$Label\run.jsonl" -First 1 | ConvertFrom-Json
    if (!$session.pid -or (Get-Process -Id $session.pid -ErrorAction SilentlyContinue)) { throw 'Benchmark is still running' }
    $out="$Root\$Label"
    $journal="$out\roaming\creator-desktop-test\live\agent-events-v2"
    $snapshot="$journal\events.state-snapshot.json"
    foreach ($path in @($Root,$out,"$out\roaming","$out\roaming\creator-desktop-test",(Split-Path $journal),$journal,$snapshot)) {
        $item=Get-Item -LiteralPath $path
        if ($item.FullName -ne $path -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {throw 'Unexpected test path'}
    }
    if (Test-Path "$journal\compaction.lock") {throw 'Compactor is active'}
    $writer="$journal\durable.writer.lock"
    if (Test-Path -LiteralPath $writer) {
        # A forced desktop exit may leave its own token. Leave reclamation
        # to Lock::take_with, including its exclusive claim and identity check.
        $item=Get-Item -LiteralPath $writer
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint -or $item.Length -gt 256) {throw 'Unexpected writer lock'}
        $token=[IO.File]::ReadAllText($writer).Trim()
        if ($token -cnotmatch '^(\d+):(\d{13}):[a-f0-9-]{36}:[a-f0-9]{64}$' -or
            [long]$Matches[1] -ne $session.pid -or [long]$Matches[2] -lt $session.started -or
            [long]$Matches[2] -gt ($session.started+120000) -or (Get-Process -Id $session.pid -ErrorAction SilentlyContinue)) {
            throw 'Not the exited benchmark writer'
        }
        if (!(Test-Path "$out\exited-writer.lock")) {[IO.File]::Copy($writer,"$out\exited-writer.lock",$false)}
        if ((Get-FileHash $writer).Hash -ne (Get-FileHash "$out\exited-writer.lock").Hash) {throw 'Writer changed'}
    }
    & 'E:\work\tools\node\node-v24.24.0-win-x64\node.exe' "$PSScriptRoot\long-idle.mjs" $out complete
    if ($LASTEXITCODE) {throw 'Long benchmark incomplete'}
    $env:CV_RESOURCES_HISTORY=$Label
    $env:CV_RESOURCES_READER='current'
    if ((Get-FileHash "$Root\backup-anchor.json").Hash -ne (Get-FileHash "$journal\events.head.json").Hash) {
        # Compare readers on the exact same compacted generation. A previous
        # reader may replace a v3 cache when rebuilding. Keep and restore it.
        $runtime='desktop/native/rust/codevalanche-agent-runtime/src'
        $test="$runtime/store_private_history_tests.rs"
        $base="$Root\source85"
        if (!(Test-Path "$base\$test") -or (Get-Item "$base\$test").LinkType) {throw 'Run history85 first'}
        if ((Get-FileHash $test).Hash -ne (Get-FileHash "$base\$test").Hash) {
            Copy-Item -LiteralPath $test -Destination "$base\$test"
        }
        $saved="$out\pre-recheck.json"
        if (!(Test-Path $saved)) {[IO.File]::Copy($snapshot,$saved,$false)}
        if ((Get-FileHash $saved).Hash -ne (Get-FileHash $snapshot).Hash) {throw 'Different cache before comparison'}
        $env:CV_RESOURCES_READER='85'
        try {
            & cargo test --manifest-path "$base\desktop\native\rust\Cargo.toml" --config 'profile.resources85.inherits="release"' --profile resources85 --offline --locked -p codevalanche-agent-runtime --lib compare_private_history_on_owned_copy -- --ignored --nocapture
            if ($LASTEXITCODE) {throw '1.1.85 post-archive comparison failed'}
        } finally {
            $env:CV_RESOURCES_READER='current'
            if ((Get-FileHash $saved).Hash -ne (Get-FileHash $snapshot).Hash) {
                if ((Get-Item $snapshot).LinkType -or (Test-Path "$journal\durable.writer.lock")) {throw 'Cannot restore test cache'}
                [IO.File]::Replace($saved,$snapshot,"$out\reference-cache.json")
            }
        }
    }
    & cargo test --manifest-path desktop/native/rust/Cargo.toml --release --offline --locked -p codevalanche-agent-runtime --lib compare_private_history_on_owned_copy -- --ignored --nocapture
    if ($LASTEXITCODE) {throw 'Post-recovery history check failed'}
    (Get-FileHash "$journal\events.head.json").Hash | Set-Content "$out\checked-head.sha256" -Encoding ASCII
    return
}
if ($Reopen -and ($Mode -ne 'idle' -or $MissingProject -or !$Exe -or $Root -ne 'E:\work\fixtures\astra-resurse-15d')) {
    throw 'Reopen requires the test build and a separate benchmark label'
}
if ($Mode -eq 'sends' -and (!$Sonnet -or $MissingProject -or $Root -ne 'E:\work\fixtures\astra-resurse-15d')) {
    throw 'Specify an explicit Sonnet model and the synthetic project fixture'
}
$env:BENCH_SONNET=$Sonnet
if ($Mode -eq 'history' -and (($Label -cnotin 'history85','historyAfter','saves85','savesAfter','savesFinal','savesGuard','savesBranch','archive85','archiveAfter','archivePlain','archiveMirror','archiveStage','archiveCheck' -and
    $Label -cnotmatch '^(saves|archive)Repeat[0-9]{14}$') -or
    $Root -ne 'E:\work\fixtures\astra-resurse-15d')) { throw 'Expected an owned disposable history fixture' }
if (!$Exe) { $Exe=Join-Path $Root 'base\$R8\Codevalanche.exe' }
$env:STACHETA_EXE=(Resolve-Path -LiteralPath $Exe).Path
if (!$env:STACHETA_EXE.StartsWith("$Root\",[StringComparison]::OrdinalIgnoreCase)) {throw 'Expected unpacked benchmark build'}
$env:STACHETA_REZULTATE="$Root\$Label"
if ($Staged) {
    if ($Mode -eq 'prepare' -or !(Test-Path -LiteralPath "$Root\$Label\roaming\creator-desktop-test\live\agent-events-v2") -or
        (Get-ChildItem -LiteralPath "$Root\$Label" -Force | Where-Object Name -ne 'roaming')) {throw 'Expected only a staged copy'}
} else {
    New-Item -ItemType Directory -Path $env:STACHETA_REZULTATE | Out-Null
}
$env:STACHETA_APPDATA=if ($Mode -eq 'prepare') {"$Root\template\roaming"} elseif ($ResumeFrom) {"$prior\roaming"} else {"$Root\$Label\roaming"}
$env:TEMP=$env:TMP=$Root
$env:BENCH_PWSH=(Get-Process -Id $PID).Path
$env:BENCH_MODE=$Mode
$env:BENCH_SECONDS=$Seconds
$env:STACHETA_FEREASTRA='desktop'
$local=if ($ResumeFrom) {"$prior\local"} else {"$env:STACHETA_REZULTATE\local"}
$env:STACHETA_APP_ENV=(@{ LOCALAPPDATA=$local }|ConvertTo-Json -Compress)
if (!$ResumeFrom) {New-Item -ItemType Directory $local | Out-Null}
if ($Mode -ne 'prepare' -and !$ResumeFrom) {
    $journal="$env:STACHETA_APPDATA\creator-desktop-test\live\agent-events-v2"
    if (!$Staged) {
        robocopy "$Root\jurnal-copie-15d" $journal /E /COPY:DAT /DCOPY:DAT /R:1 /W:1 /XJ /NP /NFL /NDL /NJH /NJS
        if ($LASTEXITCODE -ge 8) {throw 'Journal copy failed'}
    }
    $expected=Get-Content "$Root\copie-verificata.json" -Raw | ConvertFrom-Json
    $actual=Get-ChildItem -LiteralPath $journal -Recurse -File -Force | Measure-Object Length -Sum
    if ($expected.Count -ne $actual.Count -or $expected.Sum -ne $actual.Sum) {throw 'Journal mismatch'}
    if ($Reopen) {
        # A previous savesAfter run must have reached its comparison, on the same head.
        $previous="$Root\savesAfter\roaming\creator-desktop-test\live\agent-events-v2"
        $snapshot='events.state-snapshot.json'
        $backup='events.state-snapshot.before-v3.json'
        if ((Get-FileHash "$Root\savesAfter\history.json").Hash -ne (Get-FileHash "$Root\history85\history.json").Hash -or
            (Get-FileHash "$previous\events.head.json").Hash -ne (Get-FileHash "$journal\events.head.json").Hash -or
            (Get-FileHash "$previous\$backup").Hash -ne (Get-FileHash "$journal\$snapshot").Hash) {
            throw 'Not the validated snapshot from this history'
        }
        [IO.File]::Copy("$journal\$snapshot","$journal\$backup",$false)
        [IO.File]::Copy("$previous\$snapshot","$journal\$snapshot",$true)
        if ((Get-FileHash "$previous\$snapshot").Hash -ne (Get-FileHash "$journal\$snapshot").Hash) {
            throw 'Incomplete migrated snapshot'
        }
    }
    robocopy "$Root\template\roaming" $env:STACHETA_APPDATA /E /XD agent-events-v2 /COPY:DAT /DCOPY:DAT /R:1 /W:1 /XJ /NP /NFL /NDL /NJH /NJS
    if ($LASTEXITCODE -ge 8) {throw 'Profile copy failed'}
    # Keep both the independent signed anchor and the original lock files. A live
    # writer owns the source profile only. Never transfer its locks to the run.
    $anchor="$Root\backup-anchor.json"
    if ((Get-FileHash $anchor).Hash -ne (Get-FileHash "$journal\events.head.json").Hash) {throw 'Anchor mismatch'}
    $identity=[Text.Encoding]::UTF8.GetBytes($journal.ToLowerInvariant())
    $key=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($identity)).ToLowerInvariant()
    $anchors=Join-Path (Split-Path $journal) '.creator-agent-log-anchors'
    New-Item -ItemType Directory -Force $anchors | Out-Null
    [IO.File]::Copy($anchor,"$anchors\$key.head.json",$false)
    foreach ($name in 'durable.writer.lock','compaction.lock') {
        # Preserve the stranded compactor token for this one reproduction.
        if ($name -eq 'compaction.lock' -and (($Mode -eq 'history' -and $Label.StartsWith('archive')) -or
            ($Mode -eq 'idle' -and $RecoverArchive))) {continue}
        if (Test-Path -LiteralPath "$journal\$name") {
            Move-Item -LiteralPath "$journal\$name" -Destination "$env:STACHETA_REZULTATE\$name.original"
        }
    }
    if ($MissingProject) {
        & 'E:\work\tools\node\node-v24.24.0-win-x64\node.exe' "$PSScriptRoot\missing-project.mjs"
        if ($LASTEXITCODE) {throw 'Cannot stage missing project'}
    }
}
if ($Mode -eq 'history') {
    $env:CV_RESOURCES_HISTORY=$Label
    if ($Label -cin 'archivePlain','archiveMirror','archiveStage','archiveCheck' -or $Label -cmatch '^archiveRepeat[0-9]{14}$') {
        & cargo test --manifest-path desktop/native/rust/Cargo.toml --release --offline --locked -p codevalanche-agent-runtime --test owned_archive_replay -- --ignored --nocapture
        if ($LASTEXITCODE) {throw 'Physical archive replay failed'}
        return
    }
    $original=$Label -cin 'history85','saves85','archive85'
    if ($original -and !(Test-Path -LiteralPath "$Root\source85")) {
        # The original Rust sources, build inputs, and the same opt-in observer.
        $source=New-Item -ItemType Directory -Path "$Root\source85"
        $base='d3e7a844b61f444efa35d2281616e8f02bb472ef'
        $inputs=@('desktop/native/rust','desktop/domains','package.json','desktop/bridge/companionProtocol.contract.json',
          'tests/fixtures/p23-robocopy-mirror.json','tests/fixtures/fn3-agent-runtime','tests/fixtures/antigravity',
          'tests/fixtures/contracts','tests/fixtures/fn1','lib/desktop/codexCliLocalEngineFallbackMetadata.generated.json',
          'lib/desktop/codevalancheFeatureFlagDefaults.json','lib/codevalanche/studio/studioUiStateDocument.ts',
          'desktop/chat-templates','desktop/harnesses','desktop/model-index','desktop/runtime-packs',
          'desktop/src-tauri/src/proxy/studio_static_policy.txt','desktop/src-tauri/src/native_composition/missions_ports.rs')
        git archive -o "$Root\resources-base.tar" $base -- @inputs
        if ($LASTEXITCODE) {throw 'Cannot export 1.1.85'}
        tar -xf "$Root\resources-base.tar" -C $source.FullName
        if ($LASTEXITCODE) {throw 'Cannot prepare 1.1.85'}
        $runtime='desktop/native/rust/codevalanche-agent-runtime/src'
        Copy-Item -LiteralPath "$runtime/store_private_history_tests.rs" -Destination "$Root\source85\$runtime"
        Add-Content -LiteralPath "$Root\source85\$runtime\store.rs" -Value @(
          '', '#[cfg(test)]', '#[path = "store_private_history_tests.rs"] mod private_history_tests;'
        )
    }
    $manifest=if ($original) {"$Root\source85\desktop\native\rust\Cargo.toml"} else {"desktop\native\rust\Cargo.toml"}
    # Cargo can reuse a path dependency built from a different tree if both
    # manifests share a target directory. Keep the two sets of objects apart.
    [string[]]$build=if ($original) {@('--config','profile.resources85.inherits="release"','--profile','resources85')} else {@('--release')}
    & cargo test --manifest-path $manifest @build --offline --locked -p codevalanche-agent-runtime --lib compare_private_history_on_owned_copy -- --ignored --nocapture
    if ($LASTEXITCODE) {throw 'Private history check failed'}
    return
}
$lock='E:\work\fixtures\astra-12d-lacat.lock'
while ($true) {
    try { $file=[IO.File]::Open($lock,'CreateNew','Write','Read'); break }
    catch [IO.IOException] {if (!(Test-Path -LiteralPath $lock)) {throw}; Start-Sleep 5}
}
try {
    $file.Write([Text.Encoding]::UTF8.GetBytes("astra-resurse-15d $Label $([DateTime]::UtcNow.ToString('o'))"))
    $file.Flush()
    & 'E:\work\tools\node\node-v24.24.0-win-x64\node.exe' node_modules/playwright/cli.js test --config=scripts/resurse/playwright.config.ts
    if ($LASTEXITCODE) {throw "Benchmark failed $LASTEXITCODE"}
    if ($Mode -eq 'idle' -and $Seconds -ge 420) {
        $runLog="$env:STACHETA_REZULTATE\run-main.log"
        [IO.File]::Copy("$env:STACHETA_APPDATA\creator-desktop-test\live\logs\main.log",$runLog,$false)
        & 'E:\work\tools\node\node-v24.24.0-win-x64\node.exe' "$PSScriptRoot\summary.mjs" $env:STACHETA_REZULTATE $runLog
        if ($LASTEXITCODE) {throw 'No valid five-minute window'}
    }
} finally {
    $file.Dispose()
    Remove-Item -LiteralPath $lock
}
