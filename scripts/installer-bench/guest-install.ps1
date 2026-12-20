function Read-BenchInstallerJournal($JournalPath) {
    try {
        $item = Get-Item -LiteralPath $JournalPath -Force -ErrorAction Stop
        if ($item -isnot [IO.FileInfo] -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $item.Length -gt 128KB) {
            return @{ status = 'unavailable' }
        }
        $bytes = [IO.File]::ReadAllBytes($item.FullName)
        if ($bytes.Length -ne $item.Length) { return @{ status = 'unavailable' } }
        $hash = [Security.Cryptography.SHA256]::Create()
        try {
            return @{
                status = 'present'
                sha256 = [BitConverter]::ToString($hash.ComputeHash($bytes)).Replace('-', '')
                text = [Text.Encoding]::GetEncoding(28591).GetString($bytes)
            }
        } finally { $hash.Dispose() }
    } catch [Management.Automation.ItemNotFoundException] {
        return @{ status = 'absent' }
    } catch {
        return @{ status = 'unavailable' }
    }
}

function Get-BenchInstallerJournalChange($Before, $After, $ProcessId) {
    $result = @{
        beforeSha256 = $Before.sha256; afterSha256 = $After.sha256
        newRecords = @(); matchesLaunchedInstaller = $false
    }
    if ($Before.status -eq 'unavailable' -or $After.status -eq 'unavailable') {
        $result.change = 'unavailable'
    } elseif ($After.status -eq 'absent') {
        $result.change = if ($Before.status -eq 'absent') { 'absent' } else { 'removed' }
    } elseif ($Before.sha256 -ceq $After.sha256) {
        $result.change = 'unchanged'
    } else {
        $text = $After.text
        $result.change = if ($Before.status -eq 'absent') { 'created' } else { 'replaced' }
        $lineEnd = [string][char]10
        if ($Before.status -eq 'present' -and $text.StartsWith($Before.text, [StringComparison]::Ordinal)) {
            if ($Before.text.Length -gt 0 -and !$Before.text.EndsWith($lineEnd, [StringComparison]::Ordinal)) {
                $result.change = 'incomplete'
                return $result
            }
            $result.change = 'appended'
            $text = $text.Substring($Before.text.Length)
        }
        if (!$text.EndsWith($lineEnd, [StringComparison]::Ordinal)) {
            $result.change = 'incomplete'
            return $result
        }
        # Export only attempt identity and transition records, without registry, paths or diagnostics.
        $version = '\d+\.\d+\.\d+(?:[.+]\d+)?'
        $mutex = 'mutex=Local\\Codevalanche\.Installer\.[1-9]\d*\.-?\d+'
        $allowed = "^(?:from=(?:$version)?|to=$version|$mutex|armed|writing|committed|revoked|failed|boot-failed|rolled-back|rb-incomplete)$"
        $result.newRecords = @(($text -split '\r?\n') -cmatch $allowed)
        $attempt = @($result.newRecords -cmatch "^$mutex$")
        # NSIS writes its own process ID into the mutex before the armed record.
        $result.matchesLaunchedInstaller = $null -ne $ProcessId -and $attempt.Count -eq 1 -and
            $attempt[0] -cmatch "^mutex=Local\\Codevalanche\.Installer\.$ProcessId\." -and
            $attempt[0] -cnotin ($Before.text -split '\r?\n') -and
            $result.newRecords.Count -ge 4 -and $result.newRecords[0] -cmatch "^from=$version$" -and
            $result.newRecords[1] -cmatch "^to=$version$" -and $result.newRecords[2] -ceq $attempt[0] -and
            $result.newRecords[3] -ceq 'armed'
        # Full NSIS installs can also record the revoke phase. Keep all seven
        # observed records for the audit and feed the established upgrade contract.
        if ($result.matchesLaunchedInstaller -and $result.afterSha256 -match '^[a-f0-9]{64}$' -and
            $result.newRecords.Count -eq 7 -and
            ($result.newRecords[3..6] -join '|') -ceq 'armed|revoked|writing|committed') {
            $result.observedRecords = $result.newRecords
            $result.newRecords = @($result.observedRecords[0..3] + $result.observedRecords[5..6])
        }
    }
    $result
}

function Install-BenchGuest($InstallerPath, $WorkDirectory, $InstallDirectory) {
    $exe = Join-Path $InstallDirectory 'Codevalanche.exe'
    # Use the guest-local copy for the installer and any process it elevates.
    $null = [IO.Directory]::CreateDirectory($WorkDirectory)
    $localInstaller = Join-Path $WorkDirectory 'setup.exe'
    Copy-Item -LiteralPath $InstallerPath -Destination $localInstaller
    $receipt = @{
        installerProductVersion = [Diagnostics.FileVersionInfo]::GetVersionInfo($localInstaller).ProductVersion
        installerSha256 = (Get-FileHash -LiteralPath $localInstaller -Algorithm SHA256).Hash
    }
    $journalPath = Join-Path $InstallDirectory '.codevalanche-update.journal'
    $before = Read-BenchInstallerJournal $journalPath
    $requestedAt = [DateTime]::UtcNow
    $execution = @{
        schema = 'codevalanche.installer-guest-execution@1'
        setupSha256 = $receipt.installerSha256; requestedAtUtc = $requestedAt.ToString('o')
        process = $null; exitCode = $null; installedExecutableSha256 = $null; journal = $null
    }
    $receipt.execution = $execution
    $setup = Start-Process -FilePath $localInstaller -ArgumentList @('/S', "/D=$InstallDirectory") -WindowStyle Hidden -PassThru
    try {
        try {
            $installerProcessId = $setup.Id
            $startedAt = $setup.StartTime.ToUniversalTime()
            $observedAt = [DateTime]::UtcNow
            if ($installerProcessId -gt 0 -and $startedAt -ge $requestedAt -and $startedAt -le $observedAt) {
                $execution.process = @{ id = $installerProcessId; startedAtUtc = $startedAt.ToString('o'); observedAtUtc = $observedAt.ToString('o') }
            }
        } catch { $execution.process = $null }
        if (!$setup.WaitForExit(120000)) {
            $receipt.blocker = @{ code = 'installer-timeout'; message = 'The installer process did not exit within 120 seconds.' }
            return $receipt
        }
        $execution.exitCode = $setup.ExitCode
        $execution.exitObservedAtUtc = [DateTime]::UtcNow.ToString('o')
        $after = Read-BenchInstallerJournal $journalPath
        $execution.journal = Get-BenchInstallerJournalChange $before $after $execution.process.id
        if ($setup.ExitCode -ne 0 -or !(Test-Path -LiteralPath $exe -PathType Leaf)) {
            $receipt.blocker = @{ code = 'installer-failed'; message = "Installer exited $($setup.ExitCode). Expected executable: $exe." }
            return $receipt
        }
        $receipt.exitCode = $setup.ExitCode
        $receipt.executable = $exe
        $receipt.productVersion = [Diagnostics.FileVersionInfo]::GetVersionInfo($exe).ProductVersion
        try {
            $execution.installedExecutableSha256 = (Get-FileHash -LiteralPath $exe -Algorithm SHA256 -ErrorAction Stop).Hash
        } catch { $execution.installedExecutableSha256 = $null }
        $receipt
    } finally {
        $setup.Dispose()
    }
}
