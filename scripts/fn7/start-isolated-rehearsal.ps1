# Development-only. PrepareOnly is read-only; no installed executable is accepted.
[CmdletBinding()]
param(
    [switch]$PrepareOnly,
    [switch]$BuildOnly,
    [string]$ProfilePath,
    [string]$ExecutablePath,
    [string]$BuildReceiptPath,
    [string]$AppRoot,
    [string]$ResourcesRoot,
    [string]$RehearsalIdentifier = 'com.codevalanche.fn7.rehearsal'
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$workspace = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
$testRoot = Join-Path $workspace 'test-results/fn7'
$metadataRoot = Join-Path $testRoot 'rehearsal-target'
# The owner assigned this exact external target to FN-7. Never use the common FN target.
$targetRoot = [IO.Path]::GetFullPath((Join-Path $workspace '../../_cargo-target-fn7'))
$rehearsalName = 'Codevalanche-FN7-Rehearsal'
$overlayPath = Join-Path $metadataRoot 'tauri.fn7.debug.json'
$defaultReceipt = Join-Path $metadataRoot 'fn7-debug-build.json'
$nodePath = Join-Path $workspace '.fn7-tools/node-v24.24.0-win-x64/node.exe'
$cliPath = Join-Path $workspace 'node_modules/@tauri-apps/cli/tauri.js'
function Assert-Within([string]$Path, [string]$Base, [string]$Code) {
    $absolute = [IO.Path]::GetFullPath($Path)
    $anchor = [IO.Path]::GetFullPath($Base).TrimEnd([IO.Path]::DirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar
    if (-not $absolute.StartsWith($anchor, [StringComparison]::OrdinalIgnoreCase)) { throw $Code }
    $cursor = $absolute
    while ($cursor) {
        if (Test-Path -LiteralPath $cursor) {
            $item = Get-Item -LiteralPath $cursor -Force
            if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw $Code }
        }
        $parent = [IO.Path]::GetDirectoryName($cursor)
        if ($parent -eq $cursor) { break }
        $cursor = $parent
    }
    return $absolute
}
function Quote-Ps([string]$Text) { return "'" + $Text.Replace("'", "''") + "'" }
function Get-Sha([string]$Path) { return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant() }
function Assert-RehearsalExecutable([string]$Path) {
    $absolute = Assert-Within $Path (Join-Path $targetRoot 'debug') 'executable_outside_rehearsal_target'
    if ([IO.Path]::GetFileName($absolute) -cne ($rehearsalName + '.exe')) { throw 'rehearsal_executable_name_required' }
    return $absolute
}
function New-IsolatedEnv([string]$Profile) {
    $roaming = Join-Path $Profile 'AppData/Roaming'
    $local = Join-Path $Profile 'AppData/Local'
    $data = Join-Path $roaming 'creator-desktop'
    return [ordered]@{
        APPDATA = $roaming
        LOCALAPPDATA = $local
        USERPROFILE = $Profile
        HOME = $Profile
        TEMP = (Join-Path $Profile 'Temp')
        TMP = (Join-Path $Profile 'Temp')
        CODEVALANCHE_DESKTOP_TAURI_USER_DATA_DIR = $data
        CODEVALANCHE_DESKTOP_USER_DATA_DIR = $data
        CODEVALANCHE_WORKSPACE_ROOT = (Join-Path $Profile 'workspaces')
        AI_USAGE_LEDGER_ROOT = (Join-Path $Profile 'usage')
        CODEVALANCHE_AGENT_EVENT_LOG_ROOT = (Join-Path $Profile 'journal')
        CODEVALANCHE_DESKTOP_TAURI_AUTH_MODE = 'accounts'
    }
}
function Start-OwnedProcess([string]$File, [string[]]$Arguments, $Environment, [string]$WorkingDirectory, [switch]$Wait) {
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = $File
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.WorkingDirectory = $WorkingDirectory
    foreach ($argument in $Arguments) { $start.ArgumentList.Add($argument) }
    # Product overrides, preloads and inherited credentials cannot select a live profile or secret.
    foreach ($key in @($start.Environment.Keys)) {
        if ($key -match '^(CODEVALANCHE_|CREATOR_|NODE_OPTIONS$|ASTRA126_RECEIPTS$|AI_USAGE_LEDGER_ROOT$|GH_TOKEN$|GITHUB_TOKEN$|.*_API_KEY$)') { [void]$start.Environment.Remove($key) }
    }
    foreach ($entry in $Environment.GetEnumerator()) { $start.Environment[$entry.Key] = $entry.Value }
    $process = [Diagnostics.Process]::Start($start)
    if ($Wait) { $process.WaitForExit(); if ($process.ExitCode -ne 0) { throw 'debug_build_failed' } }
    return $process
}
try {
    if ($PrepareOnly -and $BuildOnly) { throw 'choose_prepare_or_build' }
    if ($env:CARGO_TARGET_DIR -and [IO.Path]::GetFullPath($env:CARGO_TARGET_DIR) -ine $targetRoot) { throw 'cargo_target_must_be_exact_fn7' }
    [void](Assert-Within $targetRoot ([IO.Path]::GetDirectoryName($targetRoot)) 'approved_cargo_target_reparse_refused')
    if ($RehearsalIdentifier -cne 'com.codevalanche.fn7.rehearsal') { throw 'rehearsal_identifier_refused' }
    if (-not $ProfilePath) { $ProfilePath = Join-Path $testRoot ('manual-login-' + [Guid]::NewGuid().ToString('N')) }
    $profile = Assert-Within $ProfilePath $testRoot 'profile_outside_test_root'
    if (Test-Path -LiteralPath $profile) { throw 'profile_already_exists' }
    if (-not $BuildReceiptPath) { $BuildReceiptPath = $defaultReceipt }
    $receiptPath = Assert-Within $BuildReceiptPath $metadataRoot 'build_receipt_outside_rehearsal_metadata'
    if ($ExecutablePath) { $ExecutablePath = Assert-RehearsalExecutable $ExecutablePath }
    if (-not $AppRoot) { $AppRoot = Join-Path $workspace '.next/standalone' }
    if (-not $ResourcesRoot) { $ResourcesRoot = Join-Path $testRoot 'prepared-resources' }
    $AppRoot = Assert-Within $AppRoot $workspace 'app_root_outside_worktree'
    $ResourcesRoot = Assert-Within $ResourcesRoot $testRoot 'resources_outside_test_root'
    $environment = New-IsolatedEnv $profile
    $environment.CODEVALANCHE_DESKTOP_TAURI_NODE = $nodePath
    $environment.CODEVALANCHE_DESKTOP_TAURI_APP_ROOT = $AppRoot
    $environment.CODEVALANCHE_DESKTOP_TAURI_RESOURCES = $ResourcesRoot
    $environment.CARGO_TARGET_DIR = $targetRoot
    $overlay = [ordered]@{ identifier = $RehearsalIdentifier; productName = $rehearsalName; mainBinaryName = $rehearsalName; bundle = @{ active = $false } }
    $futureCommand = '& ' + (Quote-Ps $nodePath) + ' ' + (Quote-Ps $cliPath) + ' build --debug --no-bundle --config ' + (Quote-Ps $overlayPath)
    $plan = [ordered]@{
        status = 'PREPARED_NOT_LAUNCHED'; profile = $profile; identifier = $RehearsalIdentifier
        executable = $ExecutablePath; buildReceipt = $receiptPath; environment = $environment
        futureBuild = @{
            command = $futureCommand; workingDirectory = (Join-Path $workspace 'desktop/src-tauri')
            CARGO_TARGET_DIR = $targetRoot; configPath = $overlayPath; config = $overlay
            preconditions = @('C drive >= 25 GB free', 'no other cargo/rustc/full EXE build', 'BuildOnly exclusive lock acquired', 'installed Rust 1.100.1 and Node 24.24.0', 'prepared local payload before launch')
            RUSTUP_TOOLCHAIN = '1.100.1'
        }
        manualSteps = @(
            'After 131 is complete, prepare the local debug payload and use BuildOnly. No full build is authorized under 25 GB free.'
            'Launch this owned debug rehearsal artifact with a new ProfilePath. Verify the FN7 rehearsal title/identity and empty profile; stop if an installed-app window is activated.'
            'In the rehearsal window open Account, choose Sign in, and complete your own login. The tool never receives or saves a password.'
            'Confirm account identity and the signed-in UI, then sign out in this rehearsal window. Confirm guest/signed-out UI.'
            'Close only the rehearsal window. Retain this temporary profile and record the result without tokens, passwords or session cookies.'
        )
        limitations = @('Actual login/logout NERULAT', 'No installed release override or single-instance production handoff', 'No signed-feed two-app upgrade proof', 'No build, install, launch or deletion in PrepareOnly')
    }
    if ($PrepareOnly) { $plan | ConvertTo-Json -Depth 12; exit 0 }
    if ($BuildOnly) {
        if ((Get-PSDrive -Name C).Free -lt 25000000000) { throw 'build_refused_free_space_below_25GB' }
        $busy = @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {
            $_.ProcessId -ne $PID -and (($_.Name -match '^(cargo|rustc)(\.exe)?$') -or
                ($_.Name -match '^node(\.exe)?$' -and $_.CommandLine -match '(tauri(?:\.js)?.*\bbuild\b|build-codevalanche-desktop-tauri)'))
        })
        if ($busy.Count -gt 0) { throw 'build_refused_other_build_active' }
        if ((& $nodePath --version) -cne 'v24.24.0') { throw 'node_version_mismatch' }
        if ((& rustup run 1.100.1 rustc --version) -notmatch '^rustc 1\.100\.1\b') { throw 'rust_version_mismatch' }
        [void][IO.Directory]::CreateDirectory($metadataRoot)
        $lockPath = Join-Path $metadataRoot 'fn7-full-build.lock'
        $lock = [IO.File]::Open($lockPath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
        try {
            # The lock file is retained; no automatic cleanup/deletion is attempted.
            $overlay | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $overlayPath -Encoding utf8
            $buildProfile = Join-Path $testRoot ('build-profile-' + [Guid]::NewGuid().ToString('N'))
            $buildEnv = New-IsolatedEnv $buildProfile
            foreach ($directory in @($buildEnv.APPDATA, $buildEnv.LOCALAPPDATA, $buildEnv.TEMP, $buildProfile)) { [void][IO.Directory]::CreateDirectory($directory) }
            # Rustup/Cargo tool discovery keeps the configured toolchain homes; product data stays isolated.
            $buildEnv.RUSTUP_HOME = if ($env:RUSTUP_HOME) { $env:RUSTUP_HOME } else { Join-Path $env:USERPROFILE '.rustup' }
            $buildEnv.CARGO_HOME = if ($env:CARGO_HOME) { $env:CARGO_HOME } else { Join-Path $env:USERPROFILE '.cargo' }
            $buildEnv.RUSTUP_TOOLCHAIN = '1.100.1'
            $buildEnv.CARGO_TARGET_DIR = $targetRoot
            $buildEnv.TAURI_SIGNING_PRIVATE_KEY = ''
            $buildStarted = [DateTime]::UtcNow
            [void](Start-OwnedProcess $nodePath @($cliPath, 'build', '--debug', '--no-bundle', '--config', $overlayPath) $buildEnv (Join-Path $workspace 'desktop/src-tauri') -Wait)
            # The local CLI schema documents mainBinaryName as a tauri-build rename.
            # Do not fall back to Cargo's generic shell name if the rename did not occur.
            $binary = Join-Path $targetRoot ('debug/' + $rehearsalName + '.exe')
            if (-not (Test-Path -LiteralPath $binary -PathType Leaf) -or (Get-Item -LiteralPath $binary).LastWriteTimeUtc -lt $buildStarted.AddSeconds(-2)) { throw 'debug_rehearsal_executable_missing' }
            $binary = Assert-RehearsalExecutable $binary
            $receipt = [ordered]@{ schema = 'fn7.debug-rehearsal-build@1'; debug = $true; identifier = $RehearsalIdentifier
                executable = $binary; sha256 = (Get-Sha $binary); configPath = $overlayPath; configSha256 = (Get-Sha $overlayPath)
                command = $futureCommand; cargoTargetDir = $targetRoot; builtAt = [DateTime]::UtcNow.ToString('o'); releaseBindable = $false }
            $receipt | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $receiptPath -Encoding utf8
            @{ status = 'DEBUG_REHEARSAL_BUILT_NOT_LAUNCHED'; receipt = $receiptPath; executable = $binary } | ConvertTo-Json
        } finally { $lock.Dispose() }
        exit 0
    }
    if (-not (Test-Path -LiteralPath $receiptPath -PathType Leaf)) { throw 'debug_artifact_receipt_required' }
    $receipt = Get-Content -LiteralPath $receiptPath -Raw | ConvertFrom-Json
    if ($receipt.schema -cne 'fn7.debug-rehearsal-build@1' -or $receipt.debug -ne $true -or
        $receipt.identifier -cne $RehearsalIdentifier -or $receipt.releaseBindable -ne $false -or
        $receipt.cargoTargetDir -ine $targetRoot -or $receipt.command -cne $futureCommand) { throw 'debug_rehearsal_identity_receipt_required' }
    $binary = Assert-RehearsalExecutable $receipt.executable
    if ($ExecutablePath -and $ExecutablePath -ine $binary) { throw 'executable_receipt_mismatch' }
    $configFile = Assert-Within $receipt.configPath $metadataRoot 'config_outside_rehearsal_metadata'
    if ((Get-Sha $binary) -cne $receipt.sha256 -or (Get-Sha $configFile) -cne $receipt.configSha256) { throw 'debug_artifact_hash_mismatch' }
    $config = Get-Content -LiteralPath $configFile -Raw | ConvertFrom-Json
    if ($config.identifier -cne $RehearsalIdentifier -or $config.mainBinaryName -cne $rehearsalName) { throw 'debug_rehearsal_config_mismatch' }
    # A same-identity rehearsal might already own the single-instance listener. Refuse rather than forward.
    $same = @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {
        ($_.ExecutablePath -and $_.ExecutablePath -ieq $binary) -or $_.Name -ieq ($rehearsalName + '.exe') -or $_.Name -ieq 'codevalanche-desktop-shell.exe'
    })
    if ($same.Count -gt 0) { throw 'rehearsal_instance_already_running' }
    $serverFile = Assert-Within (Join-Path $AppRoot 'server.js') $workspace 'server_file_outside_worktree'
    [void](Assert-Within $nodePath $workspace 'node_executable_outside_worktree')
    if (-not (Test-Path -LiteralPath $serverFile -PathType Leaf) -or
        -not (Test-Path -LiteralPath $ResourcesRoot -PathType Container) -or -not (Test-Path -LiteralPath $nodePath -PathType Leaf)) { throw 'prepared_owned_payload_required' }
    foreach ($directory in @($profile, $environment.APPDATA, $environment.LOCALAPPDATA, $environment.TEMP, $environment.CODEVALANCHE_DESKTOP_TAURI_USER_DATA_DIR, $environment.CODEVALANCHE_WORKSPACE_ROOT)) {
        [void][IO.Directory]::CreateDirectory($directory)
    }
    @{ schema = 'fn7.isolated-profile@1'; purpose = 'manual-login'; rehearsalIdentifier = $RehearsalIdentifier } |
        ConvertTo-Json | Set-Content -LiteralPath (Join-Path $profile '.fn7-profile.json') -Encoding utf8
    $process = Start-OwnedProcess $binary @() $environment $workspace
    $plan.status = 'REHEARSAL_LAUNCHED_MANUAL_LOGIN_NOT_RUN'
    $plan.executable = $binary
    $plan.pid = $process.Id
    $plan | ConvertTo-Json -Depth 12
} catch {
    # These codes never include profile content, credentials, server responses or exception details.
    $code = $_.Exception.Message
    if ($code -notmatch '^[a-zA-Z0-9_]+$') { $code = 'rehearsal_input_or_io_failed' }
    [Console]::Error.WriteLine($code)
    exit 1
}
