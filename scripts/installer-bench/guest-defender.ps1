# Windows Defender scan of the installed app, inside the bench guest.
# The release scan (scripts/release/defender-installer-scan.mjs) covers the
# setup.exe bytes; this one covers what the installer actually unpacked, the
# files a person runs. Same verdict rules: a threat needs Defender's own
# threat report, clean needs exit 0 plus "found no threats", anything else is
# an error with a reason. Nothing is assumed clean.

function Find-GuestMpCmdRun {
    $platform = Join-Path $env:ProgramData 'Microsoft\Windows Defender\Platform'
    $candidates = @()
    if (Test-Path -LiteralPath $platform -PathType Container) {
        $candidates += Get-ChildItem -LiteralPath $platform -Directory |
            Where-Object { $_.Name -match '^\d' } |
            Sort-Object { [version]($_.Name -replace '-.*$', '') } -Descending |
            ForEach-Object { Join-Path $_.FullName 'MpCmdRun.exe' }
    }
    $candidates += Join-Path $env:ProgramFiles 'Windows Defender\MpCmdRun.exe'
    $candidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
}

function Get-GuestDefenderVerdict([Nullable[int]]$ExitCode, [string]$Output) {
    if ($Output -match '(?i)found\s+[1-9]\d*\s+threats?' -or $Output -match '(?i)LIST OF DETECTED THREATS' -or
        $Output -match '(?im)^\s*Threat\s*:') { return @{ result = 'threat' } }
    if ($Output -match '(?i)Failed with hr\s*=?\s*(0x[0-9a-f]{1,8})') {
        return @{ result = 'error'; reason = "mpcmdrun_failed_hr_$($Matches[1].ToLowerInvariant())" }
    }
    if ($ExitCode -eq 0 -and $Output -match '(?i)found\s+no\s+threats') { return @{ result = 'clean' } }
    if ($ExitCode -eq 0) { return @{ result = 'error'; reason = 'no_clean_confirmation' } }
    if ($ExitCode -eq 2) { return @{ result = 'error'; reason = 'exit_2_without_threat_report' } }
    @{ result = 'error'; reason = 'unknown_exit_code' }
}

function Invoke-GuestMpCmdRun($File, [string[]]$Arguments) {
    $info = [Diagnostics.ProcessStartInfo]::new($File, (($Arguments | ForEach-Object { '"' + $_ + '"' }) -join ' '))
    $info.UseShellExecute = $false
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.CreateNoWindow = $true
    $scan = [Diagnostics.Process]::Start($info)
    try {
        $stdout = $scan.StandardOutput.ReadToEndAsync()
        $stderr = $scan.StandardError.ReadToEndAsync()
        if (!$scan.WaitForExit(20 * 60 * 1000)) {
            $scan.Kill()
            return @{ exitCode = $null; output = 'timeout' }
        }
        @{ exitCode = $scan.ExitCode; output = $stdout.Result + $stderr.Result }
    } finally {
        $scan.Dispose()
    }
}

function Invoke-GuestDefenderScan($Directory, $MpCmdRun = (Find-GuestMpCmdRun), [scriptblock]$Run = ${function:Invoke-GuestMpCmdRun}) {
    $files = @(Get-ChildItem -LiteralPath $Directory -Recurse -File -Force)
    $receipt = [ordered]@{
        scannedPath = $Directory; fileCount = $files.Count
        sizeBytes = [long]($files | Measure-Object -Property Length -Sum).Sum
        result = 'unavailable'; reason = $null; tool = $MpCmdRun; exitCode = $null; outputTail = @()
    }
    if (!$MpCmdRun) {
        $receipt.reason = 'mpcmdrun_missing'
        return $receipt
    }
    # Report only: the files stay in place so a false positive can be shown as is.
    $scan = & $Run $MpCmdRun @('-Scan', '-ScanType', '3', '-File', $Directory, '-DisableRemediation')
    $verdict = Get-GuestDefenderVerdict $scan.exitCode $scan.output
    $receipt.result = $verdict.result
    $receipt.reason = $verdict.reason
    $receipt.exitCode = $scan.exitCode
    $receipt.outputTail = @("$($scan.output)" -split '\r?\n' | Where-Object { $_.Trim() } | Select-Object -Last 8)
    $receipt
}
