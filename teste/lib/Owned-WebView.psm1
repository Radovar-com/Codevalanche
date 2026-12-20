Set-StrictMode -Version Latest

function Get-PlaylistWebViewScope([string]$ProfileRoot) {
    [IO.Path]::GetFullPath((Join-Path $ProfileRoot 'live/webview2'))
}

function Find-PlaylistWebViews([string]$Scope, [int]$PriorPid) {
    # WQL treats backslash as a string escape and LIKE treats _, %, [ as patterns.
    $literal = $Scope.Replace('\','\\').Replace("'","\'").Replace('[','[[]').Replace('_','[_]').Replace('%','[%]')
    $scopeFilter = "CommandLine LIKE '%${literal}\\%'"
    if ($PriorPid -gt 0) { $scopeFilter = "($scopeFilter OR ParentProcessId = $PriorPid)" }
    Get-CimInstance -ClassName Win32_Process -Filter "Name = 'msedgewebview2.exe' AND $scopeFilter" `
        -Property Name,ProcessId,ParentProcessId,CreationDate,CommandLine -OperationTimeoutSec 2 -ErrorAction Stop
}

function Test-PlaylistWebViewDirectory([string]$Scope, [string]$CommandLine) {
    $arguments = [regex]::Matches($CommandLine, '(?:^|\s)(?:"--user-data-dir=([^"]+)"|--user-data-dir=(?:"([^"]+)"|([^"\s]+)))(?=\s|$)', 'IgnoreCase')
    if ($arguments.Count -ne 1) { return $false }
    $directory = ($arguments[0].Groups[1..3] | Where-Object Success | Select-Object -First 1).Value
    if ($directory -notmatch '^[A-Za-z]:[\\/]') { return $false }
    try { $directory = [IO.Path]::GetFullPath($directory).TrimEnd('\','/') } catch { return $false }
    $prefix = $Scope + '\'
    if (!$directory.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { return $false }
    # Native Studio and Quick Ask share main-studio. Native user-browser
    # partitions use the first 16 hex digits of the workspace digest.
    $directory.Substring($prefix.Length) -match '^(main-studio|user-browser-[a-f0-9]{16})(\\EBWebView)?$'
}

function Get-PlaylistWebViewHandle($Candidate, [string]$Scope, [long]$StartedAtEpochMs, $Parent) {
    if ($Candidate.Name -ine 'msedgewebview2.exe' -or [int]$Candidate.ProcessId -le 0 -or
        $Candidate.CreationDate -isnot [datetime] -or [string]::IsNullOrEmpty($Candidate.CommandLine)) {
        throw 'playlist_webview_owner_unproved'
    }
    $birth = [DateTimeOffset]$Candidate.CreationDate
    if ($birth.ToUnixTimeMilliseconds() -lt $StartedAtEpochMs) { throw 'playlist_webview_owner_unproved' }
    if ($null -eq $Parent) {
        if (!(Test-PlaylistWebViewDirectory $Scope $Candidate.CommandLine)) { throw 'playlist_webview_owner_unproved' }
    } else {
        if ([int]$Candidate.ParentProcessId -ne $Parent.Id -or $birth.UtcDateTime -lt $Parent.StartTime.ToUniversalTime() -or
            ($Parent.HasExited -and $birth.UtcDateTime -gt $Parent.ExitTime.ToUniversalTime())) { throw 'playlist_webview_owner_unproved' }
        # Missing directory arguments inherit only a retained, birth-checked
        # parent edge. A conflicting or ambiguous directory still refuses.
        if ($Candidate.CommandLine -match '--user-data-dir' -and !(Test-PlaylistWebViewDirectory $Scope $Candidate.CommandLine)) {
            throw 'playlist_webview_owner_unproved'
        }
    }

    try { $process = [Diagnostics.Process]::GetProcessById([int]$Candidate.ProcessId) }
    catch [ArgumentException] { return } # The process disappeared after enumeration.
    try {
        if ($process.HasExited) { $process.Dispose(); return }
        # Retain the same OS handle for the identity check and the eventual wait.
        [void]$process.Handle
        if ($process.ProcessName -ine 'msedgewebview2' -or
            [math]::Abs(($process.StartTime.ToUniversalTime() - $birth.UtcDateTime).Ticks) -gt 10) {
            throw 'playlist_webview_owner_unproved'
        }
        return $process
    } catch {
        $exited = $false
        try { $exited = $process.HasExited } catch {}
        $process.Dispose()
        if (!$exited) { throw 'playlist_webview_owner_unproved' }
    }
}

function Get-PlaylistWebViewCaptureCandidates($Capture) {
    $mainBirth = $Capture.Main.StartTime.ToUniversalTime()
    foreach ($candidate in @(Find-PlaylistWebViews $Capture.Scope $Capture.PriorPid)) {
        if ([int]$candidate.ParentProcessId -eq $Capture.PriorPid -and $candidate.CreationDate -is [datetime] -and
            $candidate.CreationDate.ToUniversalTime() -lt $mainBirth) {
            # An exited record older than this owner cannot be its child, even
            # if the numeric parent PID happens to match after Windows reused it.
            try { $historical = [Diagnostics.Process]::GetProcessById([int]$candidate.ProcessId) }
            catch [ArgumentException] { continue }
            try { if ($historical.HasExited) { continue } }
            finally { $historical.Dispose() }
        }
        $candidate
    }
}

function New-PlaylistWebViewCapture {
    param([string]$ProfileRoot, [int]$PriorPid, [long]$StartedAtEpochMs, [long]$DeadlineEpochMs, [Diagnostics.Process]$VerifiedMain)
    if ($PriorPid -le 0) { throw 'playlist_webview_owner_unproved' }
    $main = if ($null -ne $VerifiedMain) { $VerifiedMain } else { [Diagnostics.Process]::GetProcessById($PriorPid) }
    $capture = [pscustomobject]@{
        Scope = Get-PlaylistWebViewScope $ProfileRoot
        PriorPid = $PriorPid
        StartedAtEpochMs = $StartedAtEpochMs
        Handles = [Collections.Generic.Dictionary[int,Diagnostics.Process]]::new()
        Main = $main
    }
    try {
        [void]$capture.Main.Handle
        if ($capture.Main.Id -ne $PriorPid -or $capture.Main.HasExited) { throw 'playlist_webview_owner_unproved' }
        $candidates = @(Get-PlaylistWebViewCaptureCandidates $capture)
        foreach ($candidate in $candidates) {
            if ([int]$candidate.ParentProcessId -ne $PriorPid) { continue }
            if (!(Test-PlaylistWebViewDirectory $capture.Scope $candidate.CommandLine)) { throw 'playlist_webview_owner_unproved' }
            $handle = Get-PlaylistWebViewHandle $candidate $capture.Scope $StartedAtEpochMs $capture.Main
            if ($null -eq $handle) { throw 'playlist_webview_ancestry_unproved' }
            $capture.Handles.Add($handle.Id, $handle)
        }
        if ($capture.Handles.Count -eq 0) { throw 'playlist_webview_ancestry_unproved' }
        Update-PlaylistWebViewCapture $capture $DeadlineEpochMs
        Assert-PlaylistWebViewCandidatesCaptured $capture $candidates
        return $capture
    } catch {
        Close-PlaylistWebViewCapture $capture
        throw
    }
}

function Assert-PlaylistWebViewCandidatesCaptured($Capture, $Candidates) {
    foreach ($candidate in $Candidates) {
        if ($Capture.Handles.ContainsKey([int]$candidate.ProcessId)) { continue }
        # A stale WMI record can survive a previous run. A live process with
        # no captured ancestry still blocks this run.
        $handle = Get-PlaylistWebViewHandle $candidate $Capture.Scope 0 $null
        if ($null -eq $handle) { continue }
        $handle.Dispose()
        throw 'playlist_webview_ancestry_unproved'
    }
}

function Update-PlaylistWebViewCapture($Capture, [long]$DeadlineEpochMs) {
    # This proves only enumerated ancestry. A process that disappears before
    # its handle is captured refuses the drain. Snapshots cannot reconstruct an
    # unknown intermediate born and exited entirely between snapshots.
    # New explicit user-browser roots may have appeared during the test. The
    # retained main handle proves their parent birth even after main exit.
    $rootCandidates = @(Get-PlaylistWebViewCaptureCandidates $Capture)
    foreach ($candidate in $rootCandidates) {
        if ($Capture.Handles.ContainsKey([int]$candidate.ProcessId) -or [int]$candidate.ParentProcessId -ne $Capture.PriorPid) { continue }
        if (!(Test-PlaylistWebViewDirectory $Capture.Scope $candidate.CommandLine)) { throw 'playlist_webview_owner_unproved' }
        $handle = Get-PlaylistWebViewHandle $candidate $Capture.Scope $Capture.StartedAtEpochMs $Capture.Main
        if ($null -eq $handle) { throw 'playlist_webview_ancestry_unproved' }
        $Capture.Handles.Add($handle.Id, $handle)
    }
    $queried = [Collections.Generic.HashSet[int]]::new()
    while ($true) {
        $parents = @($Capture.Handles.Values | Where-Object { !$queried.Contains($_.Id) })
        if ($parents.Count -eq 0) {
            Assert-PlaylistWebViewCandidatesCaptured $Capture $rootCandidates
            return
        }
        foreach ($parent in $parents) {
            if ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -ge $DeadlineEpochMs) { throw 'playlist_webview_exit_timeout' }
            $parentId = $parent.Id
            $null = $queried.Add($parentId)
            # Retained parent handles keep the birth identity available after
            # exit. Their argument-less children remain discoverable by edge.
            $children = @(Get-CimInstance -ClassName Win32_Process -Filter "Name = 'msedgewebview2.exe' AND ParentProcessId = $parentId" `
                -Property Name,ProcessId,ParentProcessId,CreationDate,CommandLine -OperationTimeoutSec 2 -ErrorAction Stop)
            foreach ($child in $children) {
                if ($Capture.Handles.ContainsKey([int]$child.ProcessId)) { continue }
                $handle = Get-PlaylistWebViewHandle $child $Capture.Scope $Capture.StartedAtEpochMs $parent
                if ($null -eq $handle) { throw 'playlist_webview_ancestry_unproved' }
                $Capture.Handles.Add($handle.Id, $handle)
            }
        }
    }
}

function Close-PlaylistWebViewCapture($Capture) {
    foreach ($handle in $Capture.Handles.Values) { $handle.Dispose() }
    $Capture.Main.Dispose()
}

function Wait-PlaylistOwnedWebViewExit {
    param([Parameter(Mandatory)][string]$ProfileRoot, [Parameter(Mandatory)][int]$PriorPid,
        [Parameter(Mandatory)][long]$StartedAtEpochMs, [Parameter(Mandatory)][long]$DeadlineEpochMs, $Capture)
    if ($null -ne $Capture) {
        if ($Capture.Scope -ine (Get-PlaylistWebViewScope $ProfileRoot) -or $Capture.PriorPid -ne $PriorPid -or
            $Capture.StartedAtEpochMs -ne $StartedAtEpochMs) { throw 'playlist_webview_owner_unproved' }
        do {
            Update-PlaylistWebViewCapture $Capture $DeadlineEpochMs
            foreach ($handle in @($Capture.Handles.Values)) {
                $left = $DeadlineEpochMs - [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
                if ($left -le 0 -or !$handle.WaitForExit([int]$left)) { throw 'playlist_webview_exit_timeout' }
            }
            $count = $Capture.Handles.Count
            Update-PlaylistWebViewCapture $Capture $DeadlineEpochMs
        } while ($Capture.Handles.Count -ne $count)
        return
    }
    throw 'playlist_webview_ancestry_unproved'
}

function Write-PlaylistWebViewProof([string]$ProfileRoot, [string]$RunId, [int]$PriorPid, [long]$StartedAtEpochMs, [string]$State) {
    if ($State -notin @('captured','pending','drained')) { throw 'playlist_webview_owner_unproved' }
    $proof = Assert-PlaylistPlainPath (Join-Path $ProfileRoot 'control/webview-drain.json')
    # Drained describes the observed retained tree, not a complete process census.
    $receipt = @{schema='CODEVALANCHE_PLAYLIST_WEBVIEW_DRAIN_V1';runId=$RunId;pid=$PriorPid;startedAtEpochMs=$StartedAtEpochMs;state=$State;
        scope='captured-browser-ancestry';limitation='intermediates-unobserved-between-snapshots-not-covered'}
    [IO.File]::WriteAllText($proof, ($receipt | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false))
}

function Assert-PlaylistWebViewDrainProof([string]$ProfileRoot) {
    $sessionPath = Join-Path $ProfileRoot 'control/session.json'
    $proofPath = Join-Path $ProfileRoot 'control/webview-drain.json'
    if (!(Test-Path -LiteralPath $sessionPath)) {
        if (Test-Path -LiteralPath $proofPath) { throw 'playlist_webview_reset_unproved' }
        return
    }
    try {
        $sessionPath = Assert-PlaylistPlainPath $sessionPath
        $proofPath = Assert-PlaylistPlainPath $proofPath
        if ((Get-Item -LiteralPath $sessionPath).Length -gt 4096 -or (Get-Item -LiteralPath $proofPath).Length -gt 4096) { throw 'invalid' }
        $session = Get-Content -LiteralPath $sessionPath -Raw | ConvertFrom-Json
        $proof = Get-Content -LiteralPath $proofPath -Raw | ConvertFrom-Json
        $writtenAt = ([DateTimeOffset][IO.File]::GetLastWriteTimeUtc($sessionPath)).ToUnixTimeMilliseconds()
        if ($session.schema -cne 'CODEVALANCHE_PLAYLIST_TEST_MODE_V1' -or $session.profile -cne [IO.Path]::GetFileName($ProfileRoot) -or
            $proof.schema -cne 'CODEVALANCHE_PLAYLIST_WEBVIEW_DRAIN_V1' -or $proof.state -cne 'drained' -or
            (@($proof.PSObject.Properties.Name | Sort-Object) -join '|') -cne 'limitation|pid|runId|schema|scope|startedAtEpochMs|state' -or
            $proof.scope -cne 'captured-browser-ancestry' -or $proof.limitation -cne 'intermediates-unobserved-between-snapshots-not-covered' -or
            $proof.runId -cne $session.runId -or [int]$proof.pid -le 0 -or [int]$proof.pid -ne [int]$session.pid -or
            [long]$proof.startedAtEpochMs -le 0 -or $writtenAt -lt [long]$proof.startedAtEpochMs -or
            $writtenAt -gt ([long]$proof.startedAtEpochMs + 25000)) { throw 'invalid' }
    } catch { throw 'playlist_webview_reset_unproved' }
}

function Assert-PlaylistWebViewAbsent([Parameter(Mandatory)][string]$ProfileRoot) {
    Assert-PlaylistWebViewDrainProof $ProfileRoot
    $scope = Get-PlaylistWebViewScope $ProfileRoot
    $occupied = $false
    try {
        foreach ($candidate in @(Find-PlaylistWebViews $scope 0)) {
            $handle = Get-PlaylistWebViewHandle $candidate $scope 0 $null
            if ($null -eq $handle) { continue }
            $handle.Dispose()
            $occupied = $true
            break
        }
    } catch { throw 'playlist_webview_reset_unproved' }
    if ($occupied) { throw 'playlist_webview_reset_refused' }
}

Export-ModuleMember -Function New-PlaylistWebViewCapture,Close-PlaylistWebViewCapture,Wait-PlaylistOwnedWebViewExit,Write-PlaylistWebViewProof,Assert-PlaylistWebViewAbsent
