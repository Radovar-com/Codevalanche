function Read-GuestReopenBoot([string[]]$Lines, [long]$StartedEpochMs, [string]$ArtifactVersion) {
    $start = $null
    $ready = $null
    foreach ($line in $Lines) {
        if ($line -cnotmatch '^(?<utc>\S+) \+(?<ms>[0-9]+(?:\.[0-9]+)?)ms \[info\] \[codevalanche-desktop\] boot\.(?<event>main\.start|studio\.interactive) (?<details>\{.*\})\s*$') { continue }
        $entry = $Matches
        try {
            $utc = [DateTimeOffset]::ParseExact($entry.utc, "yyyy-MM-ddTHH:mm:ss.fff'Z'",
                [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AssumeUniversal)
            $details = $entry.details | ConvertFrom-Json -ErrorAction Stop
        } catch { continue }
        $epochMs = $utc.ToUnixTimeMilliseconds()
        if ($epochMs -lt $StartedEpochMs -or $details.schema -cne 'codevalanche.desktop.boot-timeline@1' -or
            $details.event -cne $entry.event -or $details.utc -cne $entry.utc -or $details.outcome -cne 'ok') { continue }

        # Like the P19 budget, take the shell clock from the log prefix. Event details may override elapsedMs.
        $clockMs = [double]::Parse($entry.ms, [Globalization.CultureInfo]::InvariantCulture)
        if ($entry.event -ceq 'main.start') {
            if ($start -or $details.appVersion -cne $ArtifactVersion -or $details.packaged -isnot [bool] -or
                !$details.packaged -or $details.platform -cne 'win32') { return }
            $start = @{ epochMs = $epochMs; clockMs = $clockMs }
        } elseif ($start -and !$ready -and $epochMs -ge $start.epochMs -and
            $clockMs -ge $start.clockMs -and $clockMs -gt 0) {
            $ready = @{ epochMs = $epochMs; clockMs = $clockMs }
        }
    }
    $ready
}

function Get-GuestReopenPerformance([string]$AttemptId, $Launch, [string[]]$Lines, [scriptblock]$SampleIdle) {
    $evidence = [ordered]@{
        schema = 'codevalanche.windows-sandbox.reopen-performance@1'
        status = 'pending'
        reason = 'studio-interactive-not-observed'
        launchKind = 'process-cold-restored-project'
        attemptId = $AttemptId
        installerSha256 = $Launch.installerSha256
        executableSha256 = $Launch.executableSha256
        artifactVersion = $Launch.artifactVersion
        processId = $Launch.processId
        startedEpochMs = $Launch.startedEpochMs
        interactiveEpochMs = $null
        studioInteractiveMs = $null
        idleSampledAtEpochMs = $null
        idleShellPrivateBytes = $null
    }
    $ready = Read-GuestReopenBoot $Lines $Launch.startedEpochMs $Launch.artifactVersion
    if (!$ready) { return $evidence }
    $evidence.interactiveEpochMs = $ready.epochMs
    $evidence.studioInteractiveMs = $ready.clockMs
    $evidence.reason = 'idle-shell-sample-not-observed'
    $sample = & $SampleIdle $ready.epochMs
    if (!$sample -or $sample.processId -ne $Launch.processId -or $sample.startedEpochMs -ne $Launch.startedEpochMs -or
        $sample.sampledAtEpochMs -lt ($ready.epochMs + 30000) -or $sample.privateBytes -le 0) { return $evidence }
    $evidence.idleSampledAtEpochMs = $sample.sampledAtEpochMs
    $evidence.idleShellPrivateBytes = $sample.privateBytes
    $evidence.status = 'measured'
    $evidence.reason = $null
    $evidence
}

function Invoke-GuestReopenPerformance([string]$AttemptId, $Install, [Diagnostics.Process]$Process) {
    $Process.Refresh()
    if ($Process.HasExited -or $Process.Path -ine $Install.executable) { return }
    $buildPath = Join-Path (Split-Path -Parent $Install.executable) 'resources\build-info\creator-desktop-build-info.json'
    $build = Get-Content -LiteralPath $buildPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $launch = @{
        processId = $Process.Id
        startedEpochMs = ([DateTimeOffset]$Process.StartTime).ToUnixTimeMilliseconds()
        installerSha256 = $Install.installerSha256
        executableSha256 = (Get-FileHash -LiteralPath $Install.executable -Algorithm SHA256).Hash
        artifactVersion = $build.artifactVersion
    }
    $log = Join-Path $env:APPDATA 'creator-desktop\logs\main.log'
    $lines = @(if (Test-Path -LiteralPath $log -PathType Leaf) { Get-Content -LiteralPath $log -Tail 1024 -Encoding UTF8 })
    Get-GuestReopenPerformance $AttemptId $launch $lines {
        # This starts after the scenario's final UI observation and before the second-instance check.
        Start-Sleep -Seconds 30
        $Process.Refresh()
        if ($Process.HasExited -or $Process.Path -ine $Install.executable) { return }
        @{
            processId = $Process.Id
            startedEpochMs = ([DateTimeOffset]$Process.StartTime).ToUnixTimeMilliseconds()
            sampledAtEpochMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
            privateBytes = $Process.PrivateMemorySize64
        }
    }
}
