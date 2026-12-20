# Windows Sandbox rollback bench only. The temporary file replaces one owned browser directory.
function Get-BenchWebViewQaAppData {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $profile = [Environment]::GetFolderPath('UserProfile')
    $appData = [Environment]::GetFolderPath('ApplicationData')
    if ($identity.Name -ine "$([Environment]::MachineName)\WDAGUtilityAccount" -or
        $PSScriptRoot -ine 'C:\BenchIn' -or !(Test-Path -LiteralPath 'C:\BenchOut' -PathType Container) -or
        [IO.Path]::GetFileName($profile) -ine 'WDAGUtilityAccount' -or
        $appData -ine (Join-Path $profile 'AppData\Roaming') -or $appData -ine $env:APPDATA -or
        [IO.DriveInfo]::new([IO.Path]::GetPathRoot($appData)).DriveType -ne [IO.DriveType]::Fixed) {
        throw 'controlled-webview2-sandbox-required'
    }
    $appData
}

function Assert-BenchWebViewQaOwner([string]$Path) {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $owner = (Get-Acl -LiteralPath $Path -ErrorAction Stop).GetOwner([Security.Principal.SecurityIdentifier])
    if (!$owner.Equals($identity.User)) { throw 'controlled-webview2-owner-mismatch' }
}

function Assert-BenchWebViewProcessesClosed {
    $sessionId = [Diagnostics.Process]::GetCurrentProcess().SessionId
    $processes = Get-Process -ErrorAction Stop | Where-Object {
        $_.SessionId -eq $sessionId -and $_.ProcessName -in 'Codevalanche', 'msedgewebview2'
    }
    if ($processes) { throw 'controlled-webview2-process-active' }
}

function Get-BenchWebViewItem([string]$Path) {
    try { Get-Item -LiteralPath $Path -Force -ErrorAction Stop }
    catch [Management.Automation.ItemNotFoundException] { return }
}

function Assert-BenchWebViewPlainPath([string]$Path) {
    $root = [IO.Path]::GetPathRoot($Path)
    $prefix = $root
    foreach ($segment in $Path.Substring($root.Length).Split([char]92)) {
        $prefix = Join-Path $prefix $segment
        $item = Get-BenchWebViewItem $prefix
        if ($item -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'controlled-webview2-reparse-path'
        }
    }
}

function Get-BenchWebViewTreeRecords([string]$Directory, [string]$Relative = '') {
    foreach ($item in Get-ChildItem -LiteralPath $Directory -Force -ErrorAction Stop) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'controlled-webview2-reparse-path' }
        $relativeName = $Relative + $item.Name
        if ($item.PSIsContainer) {
            'dir|' + $relativeName
            Get-BenchWebViewTreeRecords $item.FullName ($relativeName + '/')
        } else {
            'file|' + $relativeName + '|' + (Get-FileHash -LiteralPath $item.FullName -Algorithm SHA256).Hash
        }
    }
}

function Get-BenchWebViewTreeHash([string]$Directory) {
    Assert-BenchWebViewPlainPath $Directory
    if ((Get-BenchWebViewItem $Directory) -isnot [IO.DirectoryInfo]) { throw 'controlled-webview2-directory-missing' }
    Assert-BenchWebViewQaOwner $Directory
    [string[]]$records = @(Get-BenchWebViewTreeRecords $Directory)
    [Array]::Sort($records, [StringComparer]::Ordinal)
    Get-BenchWebViewBytesHash ([Text.Encoding]::UTF8.GetBytes(($records -join [char]10)))
}

function Get-BenchWebViewBytesHash([byte[]]$Bytes) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { [BitConverter]::ToString($sha.ComputeHash($Bytes)).Replace('-', '') }
    finally { $sha.Dispose() }
}

function Assert-BenchWebViewFixturePaths($Fixture) {
    if ((Get-BenchWebViewQaAppData) -ine $Fixture.appData) { throw 'controlled-webview2-owner-mismatch' }
    foreach ($path in @($Fixture.target, $Fixture.backup, $Fixture.retired)) { Assert-BenchWebViewPlainPath $path }
    Assert-BenchWebViewQaOwner (Split-Path -Parent $Fixture.target)
}

function Assert-BenchWebViewMarker($Fixture) {
    if ((Get-BenchWebViewItem $Fixture.target) -isnot [IO.FileInfo] -or
        (Get-FileHash -LiteralPath $Fixture.target -Algorithm SHA256).Hash -cne $Fixture.proof.markerSha256) {
        throw 'controlled-webview2-marker-changed'
    }
    Assert-BenchWebViewQaOwner $Fixture.target
}

function Enable-BenchWebViewFault($Fixture, [byte[]]$Marker) {
    Assert-BenchWebViewFixturePaths $Fixture
    Assert-BenchWebViewProcessesClosed
    if ((Get-BenchWebViewItem $Fixture.backup) -or (Get-BenchWebViewItem $Fixture.retired)) {
        throw 'controlled-webview2-stash-already-exists'
    }
    $Fixture.proof.originalSha256 = Get-BenchWebViewTreeHash $Fixture.target
    Assert-BenchWebViewProcessesClosed
    Assert-BenchWebViewFixturePaths $Fixture
    [IO.Directory]::Move($Fixture.target, $Fixture.backup)
    $Fixture.phase = 'moved'
    # Exclusive creation also guards a directory reappearing after the move.
    $stream = [IO.File]::Open($Fixture.target, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try {
        $Fixture.phase = 'active'
        $stream.Write($Marker, 0, $Marker.Length)
    } finally { $stream.Dispose() }
    Assert-BenchWebViewFixturePaths $Fixture
    Assert-BenchWebViewMarker $Fixture
}

function Restore-BenchWebViewFault($Fixture) {
    if ($Fixture.phase -in 'untouched', 'restored') { return }
    Assert-BenchWebViewProcessesClosed
    Assert-BenchWebViewFixturePaths $Fixture
    if ((Get-BenchWebViewTreeHash $Fixture.backup) -cne $Fixture.proof.originalSha256) {
        throw 'controlled-webview2-backup-changed'
    }
    Assert-BenchWebViewProcessesClosed
    Assert-BenchWebViewFixturePaths $Fixture
    if ($Fixture.phase -eq 'active') {
        Assert-BenchWebViewMarker $Fixture
        # Preserve the marker as a separate file rather than deleting anything.
        [IO.File]::Move($Fixture.target, $Fixture.retired)
        $Fixture.phase = 'moved'
    }
    if (Get-BenchWebViewItem $Fixture.target) { throw 'controlled-webview2-target-occupied' }
    Assert-BenchWebViewFixturePaths $Fixture
    [IO.Directory]::Move($Fixture.backup, $Fixture.target)
    $Fixture.phase = 'restored'
    $restored = Get-BenchWebViewTreeHash $Fixture.target
    if ($restored -cne $Fixture.proof.originalSha256) { throw 'controlled-webview2-restore-unverified' }
    $Fixture.proof.restoredSha256 = $restored
}

function Invoke-BenchControlledWebViewBoots([string]$Scenario, [string]$Attempt, [scriptblock]$ObserveCandidateBoot, [scriptblock]$RecordEvidence) {
    if ($Scenario -cne 'rollback-draft') { throw 'controlled-webview2-rollback-only' }
    if ($Attempt -cnotmatch '^[A-F0-9]{12}$') { throw 'controlled-webview2-attempt-invalid' }
    $appData = Get-BenchWebViewQaAppData
    $parent = Join-Path $appData 'creator-desktop\webview2'
    $marker = [Text.Encoding]::ASCII.GetBytes('Codevalanche QA WebView2 failure ' + $Attempt)
    $fixture = @{
        appData = $appData; target = (Join-Path $parent 'main-studio'); phase = 'untouched'
        backup = (Join-Path $parent ".main-studio.qa-$Attempt")
        retired = (Join-Path $parent ".main-studio.qa-$Attempt.marker")
        proof = [ordered]@{
            schema = 'codevalanche.windows-sandbox.controlled-webview2-failure@1'; attemptId = $Attempt
            originalSha256 = $null; markerSha256 = (Get-BenchWebViewBytesHash $marker)
            restoredSha256 = $null; restoredBeforeTrigger = $false
        }
    }
    try {
        Enable-BenchWebViewFault $fixture $marker
        Invoke-GuestNaturalRollbackBoots {
            param($number)
            if ($number -eq 3) {
                Restore-BenchWebViewFault $fixture
                $fixture.proof.restoredBeforeTrigger = $true
            } else {
                Assert-BenchWebViewProcessesClosed
                Assert-BenchWebViewFixturePaths $fixture
                Assert-BenchWebViewMarker $fixture
            }
            $observed = & $ObserveCandidateBoot $number
            if ($number -lt 3 -and $observed.boot -and $observed.boot.error -cne 'studio_window_failed') { return }
            $observed
        }
    } finally {
        try { Restore-BenchWebViewFault $fixture }
        finally { $null = & $RecordEvidence $fixture.proof }
    }
}
