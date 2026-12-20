# CONTRACT (n10-NATIV, Maintainer, 15 Nov 2026): runs every test named after one
# of Maintainer's rules, Rust and UI, and says which rule broke.
# Uses the shared build folder (CARGO_TARGET_DIR, the owner's build rule).
# Run from the repository root:  powershell -File scripts\maintainer-rules-check.ps1
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (-not $env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR = Join-Path $root 'target' }
$failed = @()

function Run-Step([string]$name, [string]$dir, [string[]]$command) {
    Write-Host "== $name"
    Push-Location $dir
    try {
        & $command[0] $command[1..($command.Length - 1)]
        if ($LASTEXITCODE -ne 0) { $script:failed += $name }
    } finally { Pop-Location }
}

# n10 Z9-p10: one test by its full name (`--exact`). Red when it fails and
# also when it ran no test at all (a renamed or moved test, or a platform
# where it is not built), so a rule is never "green" by being skipped.
# Only stdout (the test lines) is read; cargo's build lines stay on screen.
function Run-Exact([string]$name, [string]$dir, [string]$crate, [string]$test) {
    Write-Host "== $name"
    Push-Location $dir
    try {
        $lines = & cargo test -p $crate --lib -- $test --exact
        $code = $LASTEXITCODE
        $lines | ForEach-Object { Write-Host $_ }
        $ran = 0
        foreach ($line in $lines) {
            if ($line -match '^test result: \w+\. (\d+) passed; (\d+) failed') { $ran += [int]$Matches[1] + [int]$Matches[2] }
        }
        if ($code -ne 0) { $script:failed += $name }
        elseif ($ran -eq 0) {
            Write-Host "$name ran 0 tests: $test is missing (renamed, moved, or not built here)" -ForegroundColor Red
            $script:failed += $name
        }
    } finally { Pop-Location }
}

# n10 Z9-p11: node tests by their full names (each an exact, anchored
# pattern). Red when one fails and when fewer than all of them ran (a
# renamed test, or a file that is gone).
function Run-NodeExact([string]$name, [string]$file, [string[]]$tests) {
    Write-Host "== $name"
    Push-Location $root
    try {
        $pattern = '^(' + (($tests | ForEach-Object { [regex]::Escape($_) }) -join '|') + ')$'
        $lines = & node --experimental-strip-types --test --test-concurrency=1 --test-reporter=tap "--test-name-pattern=$pattern" $file
        $code = $LASTEXITCODE
        $lines | ForEach-Object { Write-Host $_ }
        # Counted by name: when no name matches, node reports the file itself
        # as one passing test, so `# pass` alone would say green.
        $passed = @($tests | Where-Object { $t = $_; $lines | Where-Object { $_ -match ('^ok \d+ - ' + [regex]::Escape($t) + '$') } }).Count
        if ($code -ne 0) { $script:failed += $name }
        elseif ($passed -ne $tests.Count) {
            Write-Host "$name ran $passed of $($tests.Count) tests: a name is missing in $file" -ForegroundColor Red
            $script:failed += $name
        }
    } finally { Pop-Location }
}

$rust = Join-Path $root 'desktop\native\rust'
foreach ($crate in 'codevalanche-agent-runtime', 'codevalanche-missions') {
    Run-Step "Rust $crate" $rust @('cargo', 'test', '-p', $crate, '--lib', 'n10_maintainer_rules')
}
Run-Step 'Rust codevalanche-agent-process (Stop)' $rust @('cargo', 'test', '-p', 'codevalanche-agent-process', '--test', 'n10_maintainer_rules')
Run-Step 'Rust src-tauri' (Join-Path $root 'desktop\src-tauri') @('cargo', 'test', '--lib', 'n10_maintainer_rules')

# n10 Z9 (REGULI-MAINTAINER-ACOPERIRE.md, rows 11-13, 15): some rules are guarded
# only by n10_nativ_* tests, in the libraries and in the crates' own test
# files (`--lib --tests`, so `tests\*.rs` count too). Their process tests
# need the FN3 fixtures, built here as scripts\fn3\actors-verify.mjs builds
# them; values already set are kept. `--no-fail-fast`: one red test file
# does not hide the others.
if (-not $env:FN3_TEST_ROOT) {
    $env:FN3_TEST_ROOT = Join-Path $env:TEMP ("codevalanche-maintainer-rules-" + (Get-Date -Format 'yyyyMMdd-HHmmss'))
    New-Item -ItemType Directory -Force -Path $env:FN3_TEST_ROOT | Out-Null
}
if (-not $env:FN3_SYSTEM_ROOT) { $env:FN3_SYSTEM_ROOT = $env:SystemRoot }
Run-Step 'FN3 fixtures' $rust @('cargo', 'build', '-p', 'codevalanche-agent-process', '--bin', 'codevalanche-agent-process-host')
Run-Step 'FN3 fixtures (actor, Gemini)' $rust @('cargo', 'build', '-p', 'codevalanche-agent-runtime', '--example', 'fn3_actor_probe', '--example', 'fn3_gemini_probe')
$debug = Join-Path $env:CARGO_TARGET_DIR 'debug'
if (-not $env:FN3_AGENT_HELPER) { $env:FN3_AGENT_HELPER = Join-Path $debug 'codevalanche-agent-process-host.exe' }
if (-not $env:FN3_ACTOR_FIXTURE) { $env:FN3_ACTOR_FIXTURE = Join-Path $debug 'examples\fn3_actor_probe.exe' }
if (-not $env:FN3_GEMINI_FIXTURE) { $env:FN3_GEMINI_FIXTURE = Join-Path $debug 'examples\fn3_gemini_probe.exe' }
foreach ($crate in 'codevalanche-agent-process', 'codevalanche-agent-runtime', 'codevalanche-claude-adapter', 'codevalanche-deepseek-launcher', 'codevalanche-missions') {
    Run-Step "Rust $crate (n10_nativ)" $rust @('cargo', 'test', '-p', $crate, '--lib', '--tests', '--no-fail-fast', 'n10_nativ')
}
Run-Step 'Rust src-tauri (n10_nativ)' (Join-Path $root 'desktop\src-tauri') @('cargo', 'test', '--lib', 'n10_nativ')
# The rules' own modules (n10_reguli_*) and the push as in the CLI (p02).
foreach ($crate in 'codevalanche-account-credential-authority', 'codevalanche-agent-runtime', 'codevalanche-store') {
    Run-Step "Rust $crate (n10_reguli)" $rust @('cargo', 'test', '-p', $crate, '--lib', 'n10_reguli')
}
# Migrations never log the owner out (REGULI-MAINTAINER-ACOPERIRE): the store's
# database and the account vault, each test by its exact name.
Run-Exact 'Migrations: the owner stays signed in' $rust 'codevalanche-store' 'n10_reguli_tests::n10_maintainer_rules_migrations_never_log_the_owner_out'
Run-Exact 'Migrations: the session documents stay as they are' $rust 'codevalanche-store' 'n10_reguli_tests::n10_maintainer_rules_no_migration_touches_the_session_documents'
Run-Exact 'Migrations: the vault keeps the sign-in' $rust 'codevalanche-account-credential-authority' 'tests::n10_reguli_n10_maintainer_rules_vault_migration_keeps_the_sign_in'
Run-Step 'Rust codevalanche-agent-runtime (push as in the CLI)' $rust @('cargo', 'test', '-p', 'codevalanche-agent-runtime', '--test', 'n10_p02_push_as_in_the_cli')

# The window's rules, one test per rule (tests\contract\maintainer-rules.test.mts):
# Steer, no money on screen, the frozen model selector, no app approvals, the
# browser, the budget only announces, dictation stays Automatic, local servers.
# Run by node directly: the `test:maintainer-rules` npm script went on 29 Nov.
Run-Step 'UI' $root @('node', '--experimental-strip-types', '--experimental-specifier-resolution=node', '--experimental-test-module-mocks', '--test', '--test-concurrency=1', 'tests/contract/maintainer-rules.test.mts')
# New UI uses components/ui (MANDAT-FINAL T0.8, owner rule): no new raw HTML
# controls outside it, as tests\missions\n10-ui-raw-controls-allow.json allows.
Run-NodeExact 'UI: only components/ui (n10_guard_ui_imports)' 'tests/missions/n10-guard-ui-imports.test.mts' @(
    'n10_guard_ui_imports: no new raw HTML controls outside components/ui',
    'n10_guard_ui_imports: the counter sees raw controls and nothing else'
)
# Never show money (MANDAT-FINAL T0.8, K15.1, owner rule): no money amount in
# any of the 17 locales' texts, no cost/usd/price key in what the Coordinator
# and the usage view answer, no internal money field leaking into prompts,
# tool answers or memory. Each test by its exact name, red on 0 tests.
Run-Exact 'No money in JSON keys (n10_guard_no_money_json)' $rust 'codevalanche-missions' 'n10_guard_tests::n10_guard_no_money_json'
Run-Exact 'No internal money fields (n10_guard_no_money_internal_fields)' $rust 'codevalanche-missions' 'n10_guard_tests::n10_guard_no_money_internal_fields'
Run-Exact 'Money guard sees money keys' $rust 'codevalanche-missions' 'n10_guard_tests::n10_guard_money_keys_catches_what_it_must'
Run-NodeExact 'No money in any text (n10_guard_no_money_texts)' 'tests/localization/n10-guard-no-money.test.mts' @(
    'n10_guard_no_money_texts: no money amounts in any locale bundle',
    'n10_guard_no_money_texts: the matcher sees money and nothing else'
)

if ($failed.Count -gt 0) {
    Write-Host "Maintainer's rules broken in: $($failed -join ', ')" -ForegroundColor Red
    exit 1
}
Write-Host "All of Maintainer's rules hold." -ForegroundColor Green
