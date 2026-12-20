$ErrorActionPreference = 'Stop'
$fixture = Join-Path $env:TEMP ('cv_webview_' + [guid]::NewGuid().ToString('N').Substring(0, 8))
$root = Join-Path (Join-Path $fixture "scope _[%]'") 'creator-desktop-test'
New-Item -ItemType Directory -Path $root -Force | Out-Null
$env:TEMP = $fixture
$env:TMP = $fixture

Import-Module (Join-Path $PSScriptRoot '../lib/Owned-WebView.psm1') -Force
$webViewModule = Get-Module Owned-WebView
$executable = Join-Path $fixture 'msedgewebview2.exe'
Add-Type -TypeDefinition @'
public class WebViewFixture {
    public static void Main(string[] args) {
        foreach (string arg in args) {
            if (arg.StartsWith("--release-event=")) {
                using (var gate = System.Threading.EventWaitHandle.OpenExisting(arg.Substring(16))) {
                    gate.WaitOne();
                }
                return;
            }
        }
        foreach (string arg in args) {
            if (arg.StartsWith("--spawn-orphan-event=")) {
                System.Console.ReadLine();
                var info = new System.Diagnostics.ProcessStartInfo();
                info.FileName = System.Diagnostics.Process.GetCurrentProcess().MainModule.FileName;
                info.Arguments = "--type=gpu-process --release-event=" + arg.Substring(21);
                info.UseShellExecute = false;
                info.CreateNoWindow = true;
                var child = System.Diagnostics.Process.Start(info);
                System.Console.WriteLine(child.Id);
                System.Console.Out.Flush();
            }
        }
        System.Console.ReadLine();
    }
}
'@ -OutputAssembly $executable -OutputType ConsoleApplication

function Require($condition, [string]$message) {
    if (!$condition) { throw $message }
}

function Require-Refusal([scriptblock]$action, [string]$message) {
    $observed = $null
    try { & $action } catch { $observed = $_.Exception.Message }
    Require ($observed -ceq $message) "Expected the fixed refusal $message."
}

function Start-FixtureWebView([string]$directory, [switch]$Utility, [string]$OrphanEvent) {
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = $executable
    $info.Arguments = "--user-data-dir=`"$directory`""
    if ($Utility) { $info.Arguments += ' --type=utility' }
    if ($OrphanEvent) { $info.Arguments += ' --spawn-orphan-event=' + $OrphanEvent }
    $info.UseShellExecute = $false
    $info.RedirectStandardInput = $true
    $info.RedirectStandardOutput = $true
    $info.CreateNoWindow = $true
    [Diagnostics.Process]::Start($info)
}

function Stop-FixtureWebView($process) {
    if ($null -eq $process) { return }
    if (!$process.HasExited) {
        $process.StandardInput.WriteLine('exit')
        $process.StandardInput.Close()
        Require $process.WaitForExit(5000) 'Synthetic process did not finish after its input closed.'
    }
    $process.Dispose()
}

$scope = Join-Path $root 'live\webview2'
$owned = $null
$utility = $null
$foreign = $null
$orphan = $null
$orphanGate = $null
$capture = $null
$orphanCapture = $null
$startedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
try {
    $owned = Start-FixtureWebView (Join-Path $scope 'main-studio\EBWebView')
    $utility = Start-FixtureWebView (Join-Path $scope 'user-browser-0123456789abcdef/EBWebView') -Utility
    $snapshot = @(& $webViewModule { param($scope) Find-PlaylistWebViews $scope 0 } $scope)
    Require ($snapshot.Count -eq 2 -and $owned.Id -in $snapshot.ProcessId -and $utility.Id -in $snapshot.ProcessId) 'The actual Windows query did not isolate the exact test profile.'
    $candidate = $snapshot | Where-Object ProcessId -eq $owned.Id
    $handle = & $webViewModule { param($row,$scope,$started) Get-PlaylistWebViewHandle $row $scope $started } $candidate $scope $startedAt
    Require ($null -ne $handle -and $handle.Id -eq $owned.Id) 'The held process did not match the attested birth.'
    $handle.Dispose()
    $capture = New-PlaylistWebViewCapture -ProfileRoot $root -PriorPid $PID -StartedAtEpochMs $startedAt -DeadlineEpochMs ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + 5000)

    $deadline = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + 1500
    Require-Refusal { Wait-PlaylistOwnedWebViewExit -ProfileRoot $root -PriorPid $PID -StartedAtEpochMs $startedAt -DeadlineEpochMs $deadline -Capture $capture } 'playlist_webview_exit_timeout'
    Require (!$owned.HasExited) 'The wait terminated a process.'
    $foreign = Start-FixtureWebView (Join-Path $fixture 'foreign\webview2\main-studio')

    $badBirth = [pscustomobject]@{
        Name = $candidate.Name
        ProcessId = $candidate.ProcessId
        CreationDate = $candidate.CreationDate.AddSeconds(1)
        CommandLine = $candidate.CommandLine
    }
    Require-Refusal { & $webViewModule { param($row,$scope,$started) Get-PlaylistWebViewHandle $row $scope $started } $badBirth $scope $startedAt } 'playlist_webview_owner_unproved'
    $deadline = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + 1500
    Require-Refusal { New-PlaylistWebViewCapture -ProfileRoot $root -PriorPid $PID -StartedAtEpochMs $startedAt -DeadlineEpochMs $deadline } 'playlist_webview_owner_unproved'
    Require (!$foreign.HasExited) 'The exact profile fence touched a foreign synthetic process.'
    Stop-FixtureWebView $foreign
    $foreign = $null

    Require-Refusal { Assert-PlaylistWebViewAbsent -ProfileRoot $root } 'playlist_webview_reset_refused'
    Import-Module (Join-Path $PSScriptRoot '../lib/Profil-Test.psm1') -Force
    $profileModule = Get-Module Profil-Test
    $fixtureSettings = Join-Path $fixture 'profile-settings.json'
    [IO.File]::WriteAllText($fixtureSettings, (@{schema=1;profileRoot=$root}|ConvertTo-Json -Compress))
    & $profileModule {
        param($fixtureRoot,$fixtureSettings)
        $script:FixtureProfileRoot = $fixtureRoot
        $script:PlaylistProfileSettingsPath = $fixtureSettings
        function script:Get-PlaylistProfileRoot { $script:FixtureProfileRoot }
    } $root $fixtureSettings
    $repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
    $layout = New-PlaylistRunLayout -RepoRoot $repo -ProfileRoot $root -RunId 'webview-contract' -ReportDirectory (Join-Path $fixture 'report')
    New-Item -ItemType Directory -Path $layout.Live -Force | Out-Null
    $sentinel = Join-Path $layout.Live 'preserve.txt'
    Set-Content -LiteralPath $sentinel -Value 'reset must refuse while the browser is alive'
    Require-Refusal { Reset-PlaylistTestProfile -Layout $layout -Baseline (Join-Path $PSScriptRoot '../date/baseline.json') } 'playlist_webview_reset_refused'
    Require (Test-Path -LiteralPath $sentinel) 'Reset touched the live fixture before its OS fence.'

    Stop-FixtureWebView $owned
    $owned = $null
    Require-Refusal { Assert-PlaylistWebViewAbsent -ProfileRoot $root } 'playlist_webview_reset_refused'
    Stop-FixtureWebView $utility
    $utility = $null
    $gone = & $webViewModule { param($row,$scope,$started) Get-PlaylistWebViewHandle $row $scope $started } $candidate $scope $startedAt
    Require ($null -eq $gone) 'A genuinely exited process was treated as an unproved live handle.'
    $deadline = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + 1500
    Wait-PlaylistOwnedWebViewExit -ProfileRoot $root -PriorPid $PID -StartedAtEpochMs $startedAt -DeadlineEpochMs $deadline -Capture $capture
    Assert-PlaylistWebViewAbsent -ProfileRoot $root

    $eventName = 'Local\cv-webview-orphan-' + [guid]::NewGuid().ToString('N')
    $orphanGate = [Threading.EventWaitHandle]::new($false, [Threading.EventResetMode]::ManualReset, $eventName)
    $owned = Start-FixtureWebView (Join-Path $scope 'main-studio/EBWebView') -OrphanEvent $eventName
    $orphanCapture = New-PlaylistWebViewCapture -ProfileRoot $root -PriorPid $PID -StartedAtEpochMs $startedAt -DeadlineEpochMs ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + 5000)
    $owned.StandardInput.WriteLine('spawn')
    $orphanId = [int]$owned.StandardOutput.ReadLine()
    $orphan = [Diagnostics.Process]::GetProcessById($orphanId)
    [void]$orphan.Handle
    $session = Join-Path $layout.Control 'session.json'
    @{schema='CODEVALANCHE_PLAYLIST_TEST_MODE_V1';profile='creator-desktop-test';runId='webview-contract';pid=$PID} | ConvertTo-Json | Set-Content -LiteralPath $session
    Require-Refusal { Assert-PlaylistWebViewAbsent $root } 'playlist_webview_reset_unproved'
    Write-PlaylistWebViewProof $root 'webview-contract' $PID $startedAt 'captured'
    Stop-FixtureWebView $owned
    $owned = $null
    Require (!$orphan.HasExited) 'The synthetic orphan exited before the fence assertion.'
    $deadline = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + 1000
    Require-Refusal { Wait-PlaylistOwnedWebViewExit -ProfileRoot $root -PriorPid $PID -StartedAtEpochMs $startedAt -DeadlineEpochMs $deadline -Capture $orphanCapture } 'playlist_webview_exit_timeout'
    Require-Refusal { Reset-PlaylistTestProfile -Layout $layout -Baseline (Join-Path $PSScriptRoot '../date/baseline.json') } 'playlist_webview_reset_unproved'
    Require (Test-Path -LiteralPath $sentinel) 'Failed ancestry drain allowed reset to touch its sentinel.'
    $null = $orphanGate.Set()
    Require $orphan.WaitForExit(5000) 'The synthetic orphan did not finish after release.'
    Wait-PlaylistOwnedWebViewExit -ProfileRoot $root -PriorPid $PID -StartedAtEpochMs $startedAt -DeadlineEpochMs ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + 3000) -Capture $orphanCapture
    Write-PlaylistWebViewProof $root 'webview-contract' $PID $startedAt 'drained'
    $drainProof = Get-Content -LiteralPath (Join-Path $layout.Control 'webview-drain.json') -Raw | ConvertFrom-Json
    Require ($drainProof.scope -ceq 'captured-browser-ancestry' -and $drainProof.limitation -ceq 'intermediates-unobserved-between-snapshots-not-covered') 'The proof overstated its ancestry coverage.'
    Assert-PlaylistWebViewAbsent $root
    Write-PlaylistWebViewProof $root 'webview-contract' $PID $startedAt 'captured'
    Require-Refusal { Assert-PlaylistWebViewAbsent $root } 'playlist_webview_reset_unproved'
    Write-PlaylistWebViewProof $root 'webview-contract' $PID $startedAt 'drained'

    # Win32_Process can retain a record after Windows can no longer open its PID.
    & $webViewModule {
        param($exitedCandidate)
        $script:ExitedFixtureCandidate = $exitedCandidate
        function script:Find-PlaylistWebViews { $script:ExitedFixtureCandidate }
    } $candidate
    Assert-PlaylistWebViewAbsent -ProfileRoot $root

    $owned = Start-FixtureWebView (Join-Path $scope 'main-studio/EBWebView')
    $current = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $($owned.Id)" -Property Name,ProcessId,ParentProcessId,CreationDate,CommandLine
    $stale = [pscustomobject]@{
        Name = $candidate.Name; ProcessId = $candidate.ProcessId; ParentProcessId = 1
        CreationDate = $candidate.CreationDate; CommandLine = $candidate.CommandLine
    }
    & $webViewModule {
        param($current,$stale)
        $script:FixtureSnapshot = @($current,$stale)
        function script:Find-PlaylistWebViews { $script:FixtureSnapshot }
    } $current $stale
    $newCapture = New-PlaylistWebViewCapture -ProfileRoot $root -PriorPid $PID -StartedAtEpochMs $startedAt -DeadlineEpochMs ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + 5000)
    try {
        Require ($newCapture.Handles.Count -eq 1 -and $newCapture.Handles.ContainsKey($owned.Id)) 'Only the live current owner belongs in the capture.'
    } finally { Close-PlaylistWebViewCapture $newCapture }

    # WMI can retain a dead child with a numeric parent ID that Windows reused.
    $reusedParent = [pscustomobject]@{
        Name = $candidate.Name; ProcessId = $candidate.ProcessId; ParentProcessId = $PID
        CreationDate = (Get-Process -Id $PID).StartTime.AddSeconds(-1)
        CommandLine = $candidate.CommandLine.Replace($scope, (Join-Path $fixture 'foreign\webview2'))
    }
    & $webViewModule {
        param($current,$stale)
        $script:FixtureSnapshot = @($current,$stale)
    } $current $reusedParent
    $newCapture = New-PlaylistWebViewCapture -ProfileRoot $root -PriorPid $PID -StartedAtEpochMs $startedAt -DeadlineEpochMs ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + 5000)
    try {
        Require ($newCapture.Handles.Count -eq 1 -and $newCapture.Handles.ContainsKey($owned.Id)) 'A previous owner must not be attached to the new PID.'
    } finally { Close-PlaylistWebViewCapture $newCapture }

    Stop-FixtureWebView $owned
    $owned = $null

    & $webViewModule { function script:Find-PlaylistWebViews { throw 'PRIVATE_CIM_MESSAGE' } }
    Require-Refusal { Assert-PlaylistWebViewAbsent -ProfileRoot $root } 'playlist_webview_reset_unproved'

    Write-Output 'PASS: exact WQL scope, held birth identity, deadline, foreign refusal, reset gate and already-gone handling.'
} finally {
    if ($null -ne $capture) { Close-PlaylistWebViewCapture $capture }
    if ($null -ne $orphanCapture) { Close-PlaylistWebViewCapture $orphanCapture }
    if ($null -ne $orphanGate) {
        $null = $orphanGate.Set()
        if ($null -ne $orphan) {
            Require $orphan.WaitForExit(5000) 'Synthetic orphan did not exit after its gate opened.'
            $orphan.Dispose()
        }
        $orphanGate.Dispose()
    }
    Stop-FixtureWebView $owned
    Stop-FixtureWebView $utility
    Stop-FixtureWebView $foreign
}
