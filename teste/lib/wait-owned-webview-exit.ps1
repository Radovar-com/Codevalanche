param(
    [Parameter(Mandatory)][string]$ProfileRoot,
    [Parameter(Mandatory)][string]$RunId,
    [Parameter(Mandatory)][int]$PriorPid,
    [Parameter(Mandatory)][long]$StartedAtEpochMs,
    [Parameter(Mandatory)][long]$DeadlineEpochMs
)
$ErrorActionPreference = 'Stop'
try {
    Import-Module (Join-Path $PSScriptRoot 'Profil-Test.psm1') -Force
    Import-Module (Join-Path $PSScriptRoot 'Owned-WebView.psm1') -Force
    $left = $DeadlineEpochMs - [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    if ($left -le 0) { exit 3 }
    if ($left -gt 30000 -or $PriorPid -le 0 -or $StartedAtEpochMs -le 0 -or $RunId -notmatch '^[A-Za-z0-9_-]{1,80}$') { exit 2 }
    $root = Get-PlaylistProfileRoot
    if (![IO.Path]::GetFullPath($ProfileRoot).Equals($root, [StringComparison]::OrdinalIgnoreCase)) { exit 2 }
    $session = Assert-PlaylistPlainPath (Join-Path $root 'control/session.json')
    if ((Get-Item -LiteralPath $session).Length -gt 4096) { exit 2 }
    $receipt = Get-Content -LiteralPath $session -Raw | ConvertFrom-Json
    $written = [DateTimeOffset][IO.File]::GetLastWriteTimeUtc($session)
    $writtenAt = $written.ToUnixTimeMilliseconds()
    if ($receipt.schema -cne 'CODEVALANCHE_PLAYLIST_TEST_MODE_V1' -or $receipt.profile -cne [IO.Path]::GetFileName($root) -or
        $receipt.runId -cne $RunId -or [int]$receipt.pid -ne $PriorPid -or
        $writtenAt -lt $StartedAtEpochMs -or $writtenAt -gt ($StartedAtEpochMs + 25000)) { exit 2 }
    $priorMain = [Diagnostics.Process]::GetProcessById($PriorPid)
    $captureOwnsMain = $false
    try {
        [void]$priorMain.Handle
        $mainBirth = ([DateTimeOffset]$priorMain.StartTime).ToUnixTimeMilliseconds()
        if ($priorMain.HasExited -or $priorMain.ProcessName -ine 'Codevalanche' -or $mainBirth -lt $StartedAtEpochMs -or $mainBirth -gt $writtenAt) { exit 2 }
        Write-PlaylistWebViewProof $root $RunId $PriorPid $StartedAtEpochMs 'pending'
        $capture = New-PlaylistWebViewCapture -ProfileRoot $root -PriorPid $PriorPid -StartedAtEpochMs $StartedAtEpochMs -DeadlineEpochMs $DeadlineEpochMs -VerifiedMain $priorMain
        $captureOwnsMain = $true
    } finally { if (!$captureOwnsMain) { $priorMain.Dispose() } }
    try {
        Write-PlaylistWebViewProof $root $RunId $PriorPid $StartedAtEpochMs 'captured'
        [Console]::Out.WriteLine('ready')
        [Console]::Out.Flush()
        $request = [Console]::In.ReadLine()
        if ($null -eq $request -or $request.Length -gt 100) { exit 2 }
        $drain = $request | ConvertFrom-Json
        if (@($drain.PSObject.Properties).Count -ne 1 -or $drain.deadlineEpochMs -isnot [long] -and $drain.deadlineEpochMs -isnot [int]) { exit 2 }
        $DeadlineEpochMs = [long]$drain.deadlineEpochMs
        $left = $DeadlineEpochMs - [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        if ($left -le 0) { exit 3 }
        if ($left -gt 30000) { exit 2 }
        Write-PlaylistWebViewProof $root $RunId $PriorPid $StartedAtEpochMs 'pending'
        Wait-PlaylistOwnedWebViewExit -ProfileRoot $root -PriorPid $PriorPid -StartedAtEpochMs $StartedAtEpochMs -DeadlineEpochMs $DeadlineEpochMs -Capture $capture
        Write-PlaylistWebViewProof $root $RunId $PriorPid $StartedAtEpochMs 'drained'
        [Console]::Out.WriteLine('drained')
        [Console]::Out.Flush()
        exit 0
    } finally { Close-PlaylistWebViewCapture $capture }
} catch {
    # Only fixed exit codes cross the helper boundary.
    if ($_.Exception.Message -ceq 'playlist_webview_exit_timeout') { exit 3 }
    exit 2
}
