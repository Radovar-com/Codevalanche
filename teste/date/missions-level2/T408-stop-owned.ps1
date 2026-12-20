param(
    [Parameter(Mandatory)][string]$ProfileRoot,
    [Parameter(Mandatory)][string]$RunId,
    [Parameter(Mandatory)][string]$AppExe,
    [Parameter(Mandatory)][int]$DesktopPid,
    [Parameter(Mandatory)][long]$DesktopStartedAt,
    [Parameter(Mandatory)][int]$WorkerPid,
    [Parameter(Mandatory)][string]$TurnId,
    [Parameter(Mandatory)][long]$TurnAt
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# Capture each Windows process object once. The mutation and wait below use
# the original worker handle, even if its numeric PID later gets reused.
function Get-VerifiedProcess([int]$ProcessId, [string]$Image) {
    $process = [Diagnostics.Process]::GetProcessById($ProcessId)
    try {
        $handle = $process.Handle
        $row = @(Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $ProcessId" -Property ProcessId,ParentProcessId,CreationDate,CommandLine -OperationTimeoutSec 2)
        if ($row.Count -ne 1 -or $row[0].ProcessId -ne $ProcessId -or $row[0].CreationDate -isnot [datetime] -or $process.HasExited) {
            throw 'T408 process identity unavailable'
        }
        $birth = $process.StartTime.ToUniversalTime()
        if ([math]::Abs(($birth - $row[0].CreationDate.ToUniversalTime()).Ticks) -gt 10 -or
            ![IO.Path]::GetFullPath($process.MainModule.FileName).Equals($Image, [StringComparison]::OrdinalIgnoreCase)) {
            throw 'T408 process birth or image mismatch'
        }
        [pscustomobject]@{
            Process = $process; Handle = $handle; Birth = $birth
            ParentId = [int]$row[0].ParentProcessId; CommandLine = [string]$row[0].CommandLine
        }
    } catch {
        $process.Dispose()
        throw
    }
}

Import-Module (Join-Path $PSScriptRoot '../../lib/Profil-Test.psm1') -Force
$root = Assert-PlaylistPlainPath $ProfileRoot
$profile = [IO.Path]::GetFileName($root)
$user = [Environment]::GetFolderPath([Environment+SpecialFolder]::UserProfile)
$appData = [IO.Path]::GetFullPath((Join-Path $user 'AppData')) + '\'
if ($profile -cnotmatch '^creator-desktop-test-[34]$' -or
    !$root.StartsWith($appData, [StringComparison]::OrdinalIgnoreCase) -or
    $RunId -cnotmatch '^[A-Za-z0-9_-]{1,80}$' -or $RunId -cne $env:PLAYLIST_RUN_ID -or
    $DesktopPid -le 0 -or $WorkerPid -le 0 -or $DesktopPid -eq $WorkerPid -or
    $DesktopStartedAt -le 0 -or $TurnAt -lt $DesktopStartedAt -or
    $TurnId -cne "mission-fixture-turn-$WorkerPid-1") { throw 'T408 QA scope refused' }

$sessionPath = Assert-PlaylistPlainPath (Join-Path $root 'control/session.json')
if ((Get-Item -LiteralPath $sessionPath).Length -gt 4096) { throw 'T408 invalid session receipt' }
$session = Get-Content -LiteralPath $sessionPath -Raw | ConvertFrom-Json
$receiptAt = [IO.File]::GetLastWriteTimeUtc($sessionPath)
if ($session.schema -cne 'CODEVALANCHE_PLAYLIST_TEST_MODE_V1' -or $session.profile -cne $profile -or
    $session.runId -cne $RunId -or $session.pid -ne $DesktopPid) { throw 'T408 session receipt mismatch' }

$journalPath = Assert-PlaylistPlainPath (Join-Path $root "control/missions-cli/$RunId/T408/mission-cli-$WorkerPid.jsonl")
if ((Get-Item -LiteralPath $journalPath).Length -gt 4096) { throw 'T408 invalid worker journal' }
$lines = @(Get-Content -LiteralPath $journalPath)
if ($lines.Count -ne 1) { throw 'T408 worker no longer has just the pending turn' }
$row = $lines[0] | ConvertFrom-Json
if ($row.schema -cne 'CODEVALANCHE_PLAYLIST_MISSION_CLI_JOURNAL_V1' -or $row.runId -cne $RunId -or
    $row.scenarioId -cne 'T408' -or $row.pid -ne $WorkerPid -or $row.seq -ne 1 -or
    $row.type -cne 'turn' -or $row.mode -cne 'silent' -or $row.turnId -cne $TurnId -or $row.atMs -ne $TurnAt) {
    throw 'T408 worker journal identity mismatch'
}

$desktopImage = Assert-PlaylistPlainPath $AppExe
$install = [IO.Path]::GetDirectoryName($desktopImage)
$relayImage = Assert-PlaylistPlainPath (Join-Path $install 'codevalanche-agent-process-host.exe')
$workerImage = Assert-PlaylistPlainPath (Join-Path $install 'resources/codevalanche-playlist-mission-cli.exe')
if ([IO.Path]::GetFileName($desktopImage) -ine 'Codevalanche.exe') { throw 'T408 invalid desktop image' }

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class T408Process {
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool TerminateProcess(IntPtr process, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint WaitForSingleObject(IntPtr process, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);
}
"@

$desktop = $null; $relay = $null; $worker = $null
try {
    $desktop = Get-VerifiedProcess $DesktopPid $desktopImage
    $desktopBirthAt = ([DateTimeOffset]$desktop.Birth).ToUnixTimeMilliseconds()
    if ($desktopBirthAt -lt $DesktopStartedAt -or $desktop.Birth -gt $receiptAt -or
        $desktop.CommandLine -cnotmatch '(?:^|\s)--test-mode(?:\s|$)' -or
        $desktop.CommandLine -cnotmatch "(?:^|\s)--test-run-id=$RunId(?:\s|$)" -or
        $desktop.CommandLine -cnotmatch '(?:^|\s)--test-missions=T408(?:\s|$)') { throw 'T408 desktop owner unproved' }

    $worker = Get-VerifiedProcess $WorkerPid $workerImage
    if ($worker.ParentId -le 0 -or $worker.ParentId -eq $WorkerPid -or $worker.ParentId -eq $DesktopPid -or
        $worker.CommandLine -cnotmatch '^\s*(?:"[^"]+"|\S+)\s+"?app-server"?\s+"?--stdio"?\s*$') {
        throw 'T408 worker command or parent unproved'
    }
    $relay = Get-VerifiedProcess $worker.ParentId $relayImage
    $workerBirthAt = ([DateTimeOffset]$worker.Birth).ToUnixTimeMilliseconds()
    if ($relay.ParentId -ne $DesktopPid -or $relay.Birth -lt $desktop.Birth -or
        $worker.Birth -lt $relay.Birth -or $workerBirthAt -gt $TurnAt) { throw 'T408 worker ancestry unproved' }
    foreach ($owned in @($desktop, $relay, $worker)) {
        if ([T408Process]::WaitForSingleObject($owned.Handle, 0) -ne 258) { throw 'T408 owned process is no longer live' }
    }
    if (![T408Process]::TerminateProcess($worker.Handle, 408)) { throw 'T408 termination refused' }
    if ([T408Process]::WaitForSingleObject($worker.Handle, 5000) -ne 0) { throw 'T408 exit unconfirmed' }
    [uint32]$exitCode = 0
    if (![T408Process]::GetExitCodeProcess($worker.Handle, [ref]$exitCode) -or $exitCode -ne 408) { throw 'T408 forced exit code unconfirmed' }

    [pscustomobject]@{
        runId = $RunId; scenarioId = 'T408'; pid = $WorkerPid; relayPid = $relay.Process.Id
        desktopPid = $DesktopPid; turnId = $TurnId; journalAtMs = $TurnAt
        workerBirthAtMs = $workerBirthAt; exitCode = $exitCode
    } | ConvertTo-Json -Compress
} finally {
    foreach ($owned in @($worker, $relay, $desktop)) {
        if ($null -ne $owned) { $owned.Process.Dispose() }
    }
}
