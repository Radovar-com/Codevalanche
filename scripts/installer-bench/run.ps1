[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string] $Installer,
    [Parameter(Mandatory)] [ValidateSet('first-local-project', 'upgrade-draft', 'rollback-draft', 'send', 'stop', 'commit')] [string[]] $Scenarios,
    [Parameter(Mandatory)] [string] $OutputDirectory,
    [ValidateRange(1, 2147483647)] [int] $Attempts = 5,
    [string] $PreviousInstaller,
    [switch] $ControlledWebViewFailure
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'host.ps1')
function Get-LocalBenchInstaller([string]$InstallerPath) {
    $file = Get-Item -LiteralPath $InstallerPath
    if ($file -isnot [IO.FileInfo] -or $file.Extension -ne '.exe' -or
        $file.FullName -notmatch '^[A-Za-z]:\\' -or [IO.DriveInfo]::new($file.FullName).DriveType -eq 'Network') {
        throw 'Installer must be a local EXE file.'
    }
    $file
}
$selected = @($Scenarios | ForEach-Object { $_.ToLowerInvariant() } | Select-Object -Unique)
if ($ControlledWebViewFailure -and ($selected.Count -ne 1 -or $selected[0] -cne 'rollback-draft')) {
    throw 'controlled-webview2-rollback-only'
}
$source = Get-LocalBenchInstaller $Installer
$requestsUpgrade = ('upgrade-draft' -in $selected) -or ('rollback-draft' -in $selected)
if ($requestsUpgrade -ne (![string]::IsNullOrWhiteSpace($PreviousInstaller))) {
    throw 'Supply PreviousInstaller with an upgrade-draft or rollback-draft scenario.'
}
$previousSource = if ($requestsUpgrade) { Get-LocalBenchInstaller $PreviousInstaller }
$outputPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDirectory)
if ($outputPath -notmatch '^[A-Za-z]:\\' -or [IO.DriveInfo]::new($outputPath).DriveType -eq 'Network') {
    throw 'OutputDirectory must be a new local directory.'
}
$output = (New-Item -ItemType Directory -Path $outputPath).FullName

$contracts = @{
    'first-local-project' = 'Install offline, create the first local project, write a draft, and verify the same draft after a cold reopen.'
    'upgrade-draft' = 'Install the previous version offline, save a draft, update in place with the target installer, and verify the same draft.'
    'rollback-draft' = 'Observe automatic rollback only after two natural failed starts, then verify the previous executable and same draft.'
    send = 'F6: Send from the first local project and verify the turn and its recorded result.'
    stop = 'F6: Stop an active turn and verify that the requested turn reaches its stopped state.'
    commit = 'F6: Commit a change in the local project and verify the resulting commit in its repository.'
}
$installerIdentity = [ordered] @{ name = $source.Name; sha256 = $null; fileVersion = $null }
$previousInstallerIdentity = if ($previousSource) { [ordered] @{ name = $previousSource.Name; sha256 = $null; fileVersion = $null } }
$scenariosSummary = foreach ($scenario in $selected) {
    if ($scenario -notin 'first-local-project', 'upgrade-draft', 'rollback-draft') {
        Get-BenchScenarioSummary $scenario $contracts[$scenario] @()
        continue
    }

    $scenarioOutput = (New-Item -ItemType Directory -Path (Join-Path $output $scenario)).FullName
    $staging = $null
    $keepStaging = $false
    $launchBlocker = $null
    $previousBlocker = $null
    $files = @()
    try {
        try {
            $wsb = Get-BenchWsbExecutable
            $guestFiles = @(Get-ChildItem -LiteralPath $PSScriptRoot -File |
                Where-Object { $_.Name -like 'guest*.ps1' -or $_.Name -like 'guest-*.cs' })
            if ('guest.ps1' -notin $guestFiles.Name) { throw 'Guest entry point guest.ps1 is missing.' }
            $staging = (New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) "installer-bench-$([guid]::NewGuid().ToString('N'))")).FullName
            $setup = Join-Path $staging 'setup.exe'
            $files += $setup
            Copy-Item -LiteralPath $source.FullName -Destination $setup
            $stagedHash = (Get-FileHash -LiteralPath $setup -Algorithm SHA256).Hash
            if ($installerIdentity.sha256 -and $installerIdentity.sha256 -ine $stagedHash) {
                throw 'The target installer changed between scenarios.'
            }
            $installerIdentity.sha256 = $stagedHash
            $installerIdentity.fileVersion = [Diagnostics.FileVersionInfo]::GetVersionInfo($setup).FileVersion
            if ($scenario -in 'upgrade-draft', 'rollback-draft') {
                $previousSetup = Join-Path $staging 'previous-setup.exe'
                $files += $previousSetup
                Copy-Item -LiteralPath $previousSource.FullName -Destination $previousSetup
                $stagedPreviousHash = (Get-FileHash -LiteralPath $previousSetup -Algorithm SHA256).Hash
                if ($previousInstallerIdentity.sha256 -and $previousInstallerIdentity.sha256 -ine $stagedPreviousHash) {
                    throw 'The previous installer changed between scenarios.'
                }
                $previousInstallerIdentity.sha256 = $stagedPreviousHash
                $previousInstallerIdentity.fileVersion = [Diagnostics.FileVersionInfo]::GetVersionInfo($previousSetup).FileVersion
                . (Join-Path $PSScriptRoot 'guest-contract.ps1')
                $old = ConvertTo-GuestSetupVersion $previousInstallerIdentity.fileVersion
                $new = ConvertTo-GuestSetupVersion $installerIdentity.fileVersion
                if (!$old -or !$new -or $old -ge $new -or $previousInstallerIdentity.sha256 -ieq $installerIdentity.sha256) {
                    throw 'The staged upgrade pair must contain distinct bytes with the previous version strictly older.'
                }
            }
            foreach ($file in $guestFiles) {
                $destination = Join-Path $staging $file.Name
                $files += $destination
                Copy-Item -LiteralPath $file.FullName -Destination $destination
            }
        }
        catch {
            $launchBlocker = @{ step = 'host'; code = 'sandbox-preflight'; message = $_.Exception.Message }
        }

        $attemptResults = for ($number = 1; $number -le $Attempts; $number++) {
            $attemptName = 'attempt-{0:d2}' -f $number
            $attemptDir = (New-Item -ItemType Directory -Path (Join-Path $scenarioOutput $attemptName)).FullName
            $guestPath = $null
            if ($launchBlocker) {
                $result = [pscustomobject] @{ status = 'not-run'; scenario = $scenario; blocker = $launchBlocker }
            }
            else {
                $guestDir = (New-Item -ItemType Directory -Path (Join-Path $attemptDir 'guest')).FullName
                $guestPath = "$scenario/$attemptName/guest"
                $result = Invoke-BenchSandbox -Executable $wsb -Scenario $scenario -InputDirectory $staging -OutputDirectory $guestDir -ConfigPath (Join-Path $attemptDir 'sandbox.wsb') -LogPath (Join-Path $attemptDir 'wsb.log') -InstallerVersion $installerIdentity.fileVersion -ControlledWebViewFailure:$ControlledWebViewFailure
                if ($result.cleanupFailed) {
                    $launchBlocker = $result.blocker
                    $keepStaging = $true
                }
                elseif ($result.status -eq 'blocked') {
                    $blocker = $result.blocker
                    if (($scenario -eq 'rollback-draft' -and $blocker.code -ceq 'target-boot-healthy') -or
                        ($previousBlocker -and $blocker.step -ceq $previousBlocker.step -and
                            $blocker.code -ceq $previousBlocker.code -and $blocker.message -ceq $previousBlocker.message)) {
                        $launchBlocker = $blocker
                    }
                    $previousBlocker = $blocker
                }
                else {
                    $previousBlocker = $null
                }
            }
            $result | Add-Member -NotePropertyMembers @{
                attempt = $number
                output = $guestPath
            } -Force
            $result | ConvertTo-Json -Depth 16 | Set-Content -LiteralPath (Join-Path $attemptDir 'host.json') -Encoding UTF8
            $result
        }
        Get-BenchScenarioSummary $scenario $contracts[$scenario] @($attemptResults)
    }
    finally {
        if ($staging -and !$keepStaging) {
            foreach ($file in $files) {
                if (Test-Path -LiteralPath $file -PathType Leaf) { Remove-Item -LiteralPath $file -Force }
            }
            Remove-Item -LiteralPath $staging
        }
    }
}

$summaryPath = Join-Path $output 'summary.json'
$summary = [ordered] @{
    installer = $installerIdentity
    scenarios = @($scenariosSummary)
}
if ($previousInstallerIdentity) { $summary.previousInstaller = $previousInstallerIdentity }
if ($ControlledWebViewFailure) { $summary.controlledWebViewFailure = $true }
[pscustomobject] $summary | ConvertTo-Json -Depth 20 | Set-Content -LiteralPath $summaryPath -Encoding UTF8
foreach ($scenario in $scenariosSummary) {
    Write-Output "$($scenario.scenario): $($scenario.status) $($scenario.score)"
}
Write-Output $summaryPath
if ($scenariosSummary.status -contains 'failed' -or $scenariosSummary.status -contains 'blocked') { exit 1 }
exit 0
