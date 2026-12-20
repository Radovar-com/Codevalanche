#requires -Version 5.1
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '../../scripts/installer-bench/guest-defender.ps1')

function Assert-Verdict($Expected, $Reason, $ExitCode, $Output) {
    $verdict = Get-GuestDefenderVerdict $ExitCode $Output
    if ($verdict.result -cne $Expected -or $verdict.reason -cne $Reason) {
        throw "Expected $Expected/$Reason for exit $ExitCode, got $($verdict.result)/$($verdict.reason)."
    }
}

Assert-Verdict 'clean' $null 0 "Scan starting...`r`nScan finished.`r`nScanning C:\BenchApps\Codevalanche found no threats."
Assert-Verdict 'threat' $null 2 "Scan finished.`r`nScanning C:\BenchApps\Codevalanche found 1 threats.`r`nThreat : Trojan:Win32/Fixture"
Assert-Verdict 'error' 'mpcmdrun_failed_hr_0x80508023' 2 'CmdTool: Failed with hr = 0x80508023'
Assert-Verdict 'error' 'exit_2_without_threat_report' 2 ''
Assert-Verdict 'error' 'no_clean_confirmation' 0 'Scan finished.'
Assert-Verdict 'error' 'unknown_exit_code' $null 'timeout'

$root = (New-Item -ItemType Directory -Path (Join-Path $PSScriptRoot ('guest-defender-' + [guid]::NewGuid().ToString('N')))).FullName
try {
    $app = (New-Item -ItemType Directory -Path (Join-Path $root 'app')).FullName
    [IO.File]::WriteAllText((Join-Path $app 'Codevalanche.exe'), 'synthetic installed output')
    $calls = [Collections.Generic.List[object]]::new()
    $receipt = Invoke-GuestDefenderScan $app 'C:\Fixture\MpCmdRun.exe' {
        param($File, $Arguments)
        $calls.Add(@($File) + $Arguments)
        @{ exitCode = 0; output = "Scanning $app found no threats." }
    }
    $expected = 'C:\Fixture\MpCmdRun.exe|-Scan|-ScanType|3|-File|' + $app + '|-DisableRemediation'
    if ($calls.Count -ne 1 -or ($calls[0] -join '|') -cne $expected) { throw "Unexpected MpCmdRun call: $($calls | ConvertTo-Json -Compress)" }
    if ($receipt.result -cne 'clean' -or $receipt.fileCount -ne 1 -or $receipt.scannedPath -cne $app) {
        throw "Unexpected clean receipt: $($receipt | ConvertTo-Json -Compress)"
    }

    $missing = Invoke-GuestDefenderScan $app $null { throw 'A missing MpCmdRun must not be called.' }
    if ($missing.result -cne 'unavailable' -or $missing.reason -cne 'mpcmdrun_missing') {
        throw "A missing Defender must be reported, never clean: $($missing | ConvertTo-Json -Compress)"
    }
    'PASS: the guest Defender scan reports clean, threat, error and missing Defender with the release scan rules.'
} finally {
    $resolved = (Resolve-Path -LiteralPath $root).Path
    if ($resolved.StartsWith($PSScriptRoot + '\guest-defender-', [StringComparison]::OrdinalIgnoreCase)) {
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
