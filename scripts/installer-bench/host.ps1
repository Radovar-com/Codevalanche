function New-BenchBlocked([string] $Scenario, [string] $Code, [string] $Message) {
    [pscustomobject] @{
        status = 'blocked'
        version = $null
        scenario = $Scenario
        steps = @()
        outsideAppSteps = @()
        blocker = @{ step = 'host'; code = $Code; message = $Message }
        survived = $null
        evidence = @()
    }
}

function Get-BenchGuestFile([string] $OutputDirectory, [string] $RelativePath) {
    $path = $OutputDirectory
    foreach ($part in $RelativePath -split '[\\/]') {
        if ($part -in '', '.', '..' -or $part -match '[:*?]') {
            throw "Invalid guest evidence path: $RelativePath"
        }
        $path = Join-Path $path $part
        $item = Get-Item -LiteralPath $path -Force
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw "Guest evidence path uses a reparse point: $RelativePath"
        }
    }
    if ($item -isnot [IO.FileInfo] -or $item.Length -eq 0) {
        throw "Guest evidence is not a nonempty file: $RelativePath"
    }
    $item
}

function Read-BenchGuestResult([string] $OutputDirectory, [string] $Scenario, [string] $InstallerVersion,
    [string] $InstallerPath, [string] $PreviousInstallerPath, [switch] $ControlledWebViewFailure) {
    if (!(Test-Path -LiteralPath (Join-Path $OutputDirectory 'result.json') -PathType Leaf)) {
        return New-BenchBlocked $Scenario 'missing-result' 'The guest did not publish result.json.'
    }
    try {
        $file = Get-BenchGuestFile $OutputDirectory 'result.json'
        # Keep the original UTC text for the exact ordering check on PowerShell 7.5 and newer.
        $dateHandling = @{}
        if ((Get-Command ConvertFrom-Json).Parameters.ContainsKey("DateKind")) { $dateHandling.DateKind = "String" }
        $result = Get-Content -LiteralPath $file.FullName -Raw | ConvertFrom-Json @dateHandling
        foreach ($property in 'status', 'version', 'scenario', 'steps', 'outsideAppSteps', 'blocker', 'survived', 'evidence') {
            if ($null -eq $result.PSObject.Properties[$property]) {
                throw "Guest result is missing $property."
            }
        }
        if ($result.scenario -cne $Scenario -or $result.status -cnotin 'passed', 'failed', 'blocked') {
            throw 'Guest result has an unexpected scenario or status.'
        }
        $controlMode = $result.PSObject.Properties['controlledWebViewFailure']
        if (($ControlledWebViewFailure -and (!$controlMode -or $controlMode.Value -isnot [bool] -or !$controlMode.Value)) -or
            (!$ControlledWebViewFailure -and $controlMode)) { throw 'Guest controlled WebView2 mode mismatch.' }
        if ($result.steps -isnot [array] -or $result.outsideAppSteps -isnot [array] -or $result.evidence -isnot [array]) {
            throw 'Guest steps, outsideAppSteps and evidence must be arrays.'
        }
        if ($result.status -ne 'passed' -and [string]::IsNullOrWhiteSpace($result.blocker.code)) {
            throw 'Guest result did not give a blocker code.'
        }
        if ($result.status -ne 'blocked') {
            if ($result.version -isnot [string] -or [string]::IsNullOrWhiteSpace($result.version) -or !$result.evidence.Count) {
                throw 'A behavioral result needs an application version and evidence.'
            }
            if ($result.version -cne $InstallerVersion) {
                return New-BenchBlocked $Scenario 'installer-version-mismatch' "Guest version '$($result.version)' does not match staged installer PE file version '$InstallerVersion'."
            }
            if ($result.status -eq 'passed' -and ($result.survived -isnot [bool] -or !$result.survived -or !$result.steps.Count)) {
                throw 'A pass needs recorded steps and confirmed draft survival.'
            }
            foreach ($path in $result.evidence) {
                if ($path -isnot [string] -or [string]::IsNullOrWhiteSpace($path)) {
                    throw 'The guest evidence list must contain relative file paths.'
                }
                $null = Get-BenchGuestFile $OutputDirectory $path
            }
            if ($Scenario -in 'first-local-project', 'upgrade-draft', 'rollback-draft') {
                $expectedHash = (Get-FileHash -LiteralPath $InstallerPath -Algorithm SHA256).Hash
                if ($result.installerSha256 -ine $expectedHash) {
                    return New-BenchBlocked $Scenario 'installer-hash-mismatch' 'The guest did not report the SHA-256 of this staged installer.'
                }
                Assert-BenchF2Evidence $OutputDirectory $result
                if ($Scenario -in 'upgrade-draft', 'rollback-draft') {
                    $previousHash = (Get-FileHash -LiteralPath $PreviousInstallerPath -Algorithm SHA256).Hash
                    $previousVersion = [Diagnostics.FileVersionInfo]::GetVersionInfo($PreviousInstallerPath).FileVersion
                    Assert-BenchUpgradeEvidence $result $previousHash $previousVersion $expectedHash $InstallerVersion
                }
                if ($Scenario -eq 'rollback-draft') { Assert-BenchNaturalRollbackEvidence $OutputDirectory $result -ControlledWebViewFailure:$ControlledWebViewFailure }
            }
        }
        $result
    }
    catch {
        New-BenchBlocked $Scenario 'invalid-result' $_.Exception.Message
    }
}

function Assert-BenchUpgradeEvidence($Result, $PreviousSha256, $PreviousVersion, $TargetSha256, $TargetVersion) {
    . (Join-Path $PSScriptRoot 'guest-contract.ps1')
    if (!(Test-GuestCommittedUpgrade $Result $PreviousSha256 $TargetSha256 $PreviousVersion $TargetVersion)) {
        throw 'The guest did not verify a committed transition for the two staged installers in its own attempt.'
    }
    $lastEnd = 0
    $ordered = foreach ($stepId in 'install-previous', 'launch', 'close-before-upgrade', 'install', 'restart') {
        $step = @($Result.outsideAppSteps | Where-Object id -CEQ $stepId)
        if ($step.Count -ne 1 -or $step[0].status -cne 'passed' -or $step[0].startMs -notmatch '^\d+$' -or
            $step[0].endMs -notmatch '^\d+$' -or $step[0].startMs -lt $lastEnd -or $step[0].endMs -lt $step[0].startMs) {
            throw "The guest lacks the ordered upgrade step $stepId."
        }
        $lastEnd = $step[0].endMs
        $step[0]
    }
    $launch = $ordered[1].detail
    $closed = $ordered[2].detail
    $restart = $ordered[4].detail
    $expectedReopen = if ($Result.scenario -eq 'rollback-draft') { $Result.previousInstallerExecution.installedExecutableSha256 }
        else { $Result.installerExecution.installedExecutableSha256 }
    if ($launch.processId -ne $closed.processId -or $closed.processId -ne $restart.previousProcessId -or
        $launch.executableSha256 -ine $Result.previousInstallerExecution.installedExecutableSha256 -or
        $restart.executableSha256 -ine $expectedReopen) {
        throw 'The observed application processes do not match the two installations and the ordered restart.'
    }
}

function Assert-BenchNaturalRollbackEvidence($OutputDirectory, $Result, [switch] $ControlledWebViewFailure) {
    $name = 'automatic-rollback.json'
    if ($name -cnotin $Result.evidence) { throw 'The native rollback witness is missing.' }
    $witness = Get-Content -LiteralPath (Get-BenchGuestFile $OutputDirectory $name).FullName -Raw -Encoding UTF8 | ConvertFrom-Json
    Assert-BenchNaturalRollbackWitness $Result $witness
    if ($ControlledWebViewFailure) {
        $name = 'controlled-webview2-failure.json'
        if ($name -cnotin $Result.evidence) { throw 'The controlled WebView2 proof is missing.' }
        $proof = Get-Content -LiteralPath (Get-BenchGuestFile $OutputDirectory $name).FullName -Raw -Encoding UTF8 | ConvertFrom-Json
        Assert-BenchWebViewFaultProof $Result $witness $proof
    }
}

function Assert-BenchWebViewFaultProof($Result, $Witness, $Proof) {
    if ($Proof.schema -cne 'codevalanche.windows-sandbox.controlled-webview2-failure@1' -or
        $Proof.attemptId -cne $Result.attemptId -or $Proof.restoredBeforeTrigger -isnot [bool] -or !$Proof.restoredBeforeTrigger -or
        $Proof.originalSha256 -notmatch '^[a-f0-9]{64}$' -or $Proof.markerSha256 -notmatch '^[a-f0-9]{64}$' -or
        $Proof.restoredSha256 -cne $Proof.originalSha256 -or @($Witness.failedBoots).Count -ne 2 -or
        @($Witness.failedBoots | Where-Object { $_.boot.error -ceq 'studio_window_failed' }).Count -ne 2) {
        throw 'Controlled WebView2 proof does not bind restoration to the rollback trigger.'
    }
}

function Assert-BenchNaturalRollbackWitness($Result, $Witness) {
    . (Join-Path $PSScriptRoot 'guest-contract.ps1')
    $previous = $Result.previousInstallerExecution
    $installed = $Result.installerExecution
    $installerAttempt = $installed.journal.newRecords[2].Substring(6)
    $failures = @($Witness.failedBoots)
    $restart = @($Result.outsideAppSteps | Where-Object id -CEQ 'restart')[0].detail
    $executorTrigger = $Witness.trigger
    $restored = $Witness.restoredExecutable
    if ($Witness.schema -cne 'codevalanche.windows-sandbox.automatic-rollback@1' -or $Witness.attemptId -cne $Result.attemptId -or
        $Witness.committedJournalSha256 -ine $installed.journal.afterSha256 -or $failures.Count -ne 2 -or
        $executorTrigger.status -cne 'trigger-exited' -or $null -eq $executorTrigger.exitCode -or $executorTrigger.exitCode -ne 0 -or
        $executorTrigger.processId -le 0 -or $executorTrigger.processId -in $restart.previousProcessId, $restart.restartedProcessId -or
        $restored.processId -le 0 -or $restored.processId -ne $restart.restartedProcessId -or $restored.sha256 -ine $previous.installedExecutableSha256 -or
        !$executorTrigger.startedAtUtc -or !$restored.startedAtUtc -or
        [DateTimeOffset]::Parse($restored.startedAtUtc) -lt [DateTimeOffset]::Parse($executorTrigger.startedAtUtc) -or
        $Witness.journal.restoredJournalSha256 -notmatch '^[a-f0-9]{64}$' -or
        $Witness.journal.restoredJournalSha256 -ieq $Witness.committedJournalSha256 -or
        !(Test-GuestNativeRollbackRecords $Witness.journal.records $failures[1])) {
        throw 'The guest did not verify a native terminal rollback and the relaunched previous executable.'
    }
    $ids = @($executorTrigger.processId, $restored.processId, $restart.previousProcessId)
    for ($index = 0; $index -lt $failures.Count; $index++) {
        $failure = $failures[$index]
        if ($failure.schema -cne 'codevalanche.windows-sandbox.upgrade-boot-failure@1' -or
            $failure.attemptId -cne $Result.attemptId -or $failure.installerAttempt -cne $installerAttempt -or
            $failure.committedJournalSha256 -ine $installed.journal.afterSha256 -or
            $failure.previousInstallerSha256 -ine $previous.setupSha256 -or $failure.targetInstallerSha256 -ine $installed.setupSha256 -or
            $failure.previousExecutableSha256 -ine $previous.installedExecutableSha256 -or
            $failure.targetExecutableSha256 -ine $installed.installedExecutableSha256 -or $null -eq $failure.boot.exitCode -or
            !$failure.boot.artifactVersion -or $failure.boot.artifactVersion -cne $failures[0].boot.artifactVersion -or
            $failure.boot.healthMarkerSha256 -notmatch '^[a-f0-9]{64}$' -or
            $failure.boot.status -cne 'exited-before-healthy' -or $failure.boot.unhealthyStarts -ne ($index + 1) -or
            $failure.boot.processId -le 0 -or $failure.boot.processId -in $ids) {
            throw 'The two failed startups do not match the observed installer attempt.'
        }
        $ids += $failure.boot.processId
    }
    if ($failures[0].boot.healthMarkerSha256 -ieq $failures[1].boot.healthMarkerSha256) {
        throw 'Two failed starts require two distinct native health markers.'
    }
}

function Assert-BenchF2Evidence($OutputDirectory, $Result) {
    . (Join-Path $PSScriptRoot 'guest-contract.ps1')
    $passed = @($Result.steps | Where-Object status -CEQ 'passed' | ForEach-Object id)
    if ($Result.status -ceq 'failed') {
        $step = $Result.blocker.step
        if ($step -cnotin @($Result.steps | Where-Object status -CEQ 'failed' | ForEach-Object id)) {
            throw "Missing failed app step: $step."
        }
        if ($step -cin 'register-project', 'select-project-conversation') {
            $requiredStep = if ($step -eq 'register-project') { 'select-folder' } else { 'register-project' }
            $file = if ($step -eq 'register-project') { 'project-registration.tsv' } else { 'blocked-step.tsv' }
            if ($requiredStep -cnotin $passed -or $file -cnotin $Result.evidence -or $null -ne $Result.survived) {
                throw "The project failure lacks its preceding step or UI evidence: $step."
            }
            $path = (Get-BenchGuestFile $OutputDirectory $file).FullName
            $names = @(Get-Content -LiteralPath $path -Encoding UTF8 | ForEach-Object { ($_ -split "`t", 5)[2] })
            if ($step -eq 'register-project' -and $Result.blocker.code -ceq 'project-registration-rejected' -and
                (Get-GuestRegistrationOutcome $null $names) -eq 'project-registration-rejected' -and $Result.blocker.message -cin $names) { return }
            if ($step -eq 'select-project-conversation' -and $Result.blocker.code -ceq 'project-load-failed' -and
                'The project could not be loaded. Try again.' -cin $names) { return }
            throw "The recorded UI does not confirm the project failure: $step."
        }
        if ($step -cne 'verify-restored-draft') { throw "Unexpected first-project failure step: $step." }
    } elseif ('verify-restored-draft' -cnotin $passed) {
        throw 'Missing successful draft verification step.'
    }

    foreach ($step in 'select-project-conversation', 'type-unsent-draft', 'wait-for-draft-save') {
        if ($step -cnotin $passed) { throw "Missing successful draft preparation step: $step." }
    }
    foreach ($file in 'draft-before.json', 'draft-after.json') {
        if ($file -cnotin $Result.evidence) { throw "Missing draft evidence: $file." }
    }
    $before = Get-Content -LiteralPath (Get-BenchGuestFile $OutputDirectory 'draft-before.json').FullName -Raw -Encoding UTF8 | ConvertFrom-Json
    $after = Get-Content -LiteralPath (Get-BenchGuestFile $OutputDirectory 'draft-after.json').FullName -Raw -Encoding UTF8 | ConvertFrom-Json
    $restart = @($Result.outsideAppSteps | Where-Object { $_.id -ceq 'restart' -and $_.status -ceq 'passed' })
    if ($restart.Count -ne 1 -or $before.processId -le 0 -or $after.processId -le 0 -or $before.processId -eq $after.processId -or
        $restart[0].detail.previousProcessId -ne $before.processId -or $restart[0].detail.restartedProcessId -ne $after.processId) {
        throw 'Draft evidence does not match the recorded cold restart.'
    }
    if ($Result.projectMarker -cnotmatch '^BENCH-PROJECT-([0-9A-F]+)$' -or $Result.draftMarker -cne "BENCH-DRAFT-$($Matches[1])" -or
        (Get-GuestF2DraftOutcome $Result.draftMarker $Result.projectMarker $before) -cne 'restored') {
        throw 'The exact fixture draft was not observed before the restart.'
    }
    $outcome = Get-GuestF2DraftOutcome $Result.draftMarker $Result.projectMarker $after
    if ($Result.status -ceq 'passed' -and $outcome -ceq 'restored') { return }
    if ($Result.status -ceq 'failed' -and $outcome -ceq $Result.blocker.code) {
        if ($outcome -eq 'draft-mismatch' -and $Result.survived -is [bool] -and !$Result.survived) { return }
        if ($outcome -in 'project-lost', 'project-selection-lost' -and $null -eq $Result.survived) { return }
    }
    throw "The post-restart observation does not support this result: $outcome."
}

function Get-BenchScenarioSummary([string] $Scenario, [string] $Contract, [object[]] $Results) {
    $passed = @($Results | Where-Object status -eq 'passed').Count
    $failed = @($Results | Where-Object status -eq 'failed').Count
    $blocked = @($Results | Where-Object status -eq 'blocked').Count
    $notRun = @($Results | Where-Object status -eq 'not-run').Count
    $behavioral = $passed + $failed
    $attempted = $Results.Count - $notRun
    $complete = $Results.Count -gt 0 -and $behavioral -eq $Results.Count
    $requiresGuest = $Scenario -in 'first-local-project', 'upgrade-draft', 'rollback-draft'
    if ($requiresGuest) {
        $attempted = @($Results | Where-Object sandboxStarted -EQ $true).Count
        $complete = $complete -and $attempted -eq $Results.Count
    }
    $status = if (!$Results.Count) { 'not-run' } elseif ($failed) { 'failed' }
        elseif ($blocked -or $notRun -or ($requiresGuest -and !$complete)) { 'blocked' } else { 'passed' }
    [pscustomobject] @{
        scenario = $Scenario
        contract = $Contract
        status = $status
        score = if ($behavioral -and (!$requiresGuest -or $complete)) { "$passed/$behavioral" } else { $null }
        complete = $complete
        planned = $Results.Count
        attempted = $attempted
        notRun = $notRun
        passed = $passed
        failed = $failed
        blocked = $blocked
        attempts = @($Results)
    }
}

function Get-BenchWsbExecutable {
    if (![Environment]::UserInteractive -or (Get-Process -Id $PID).SessionId -eq 0) {
        throw 'Run this benchmark from an interactive Windows desktop session.'
    }
    $family = 'MicrosoftWindows.WindowsSandbox_cw5n1h2txyewy'
    $package = Get-AppxPackage -Name 'MicrosoftWindows.WindowsSandbox' |
        Where-Object { $_.PackageFamilyName -eq $family -and $_.SignatureKind -in 'Store', 'System' -and $_.Status -eq 'Ok' }
    $alias = Join-Path $env:LOCALAPPDATA "Microsoft/WindowsApps/$family/wsb.exe"
    if (!$package -or !(Test-Path -LiteralPath $alias -PathType Leaf)) {
        throw 'The Microsoft Windows Sandbox package and its wsb.exe alias must be available for this user.'
    }
    $alias
}

function Invoke-BenchWsb([string] $Executable, [string] $Arguments, [string] $LogPath, [switch] $NoCapture) {
    Add-Content -LiteralPath $LogPath -Value "> wsb $Arguments"
    $process = New-Object Diagnostics.Process
    $process.StartInfo.FileName = $Executable
    $process.StartInfo.Arguments = $Arguments
    $process.StartInfo.UseShellExecute = $false
    $process.StartInfo.CreateNoWindow = $true
    $process.StartInfo.RedirectStandardOutput = !$NoCapture
    $process.StartInfo.RedirectStandardError = !$NoCapture
    try {
        $null = $process.Start()
        if (!$NoCapture) {
            $stdout = $process.StandardOutput.ReadToEndAsync()
            $stderr = $process.StandardError.ReadToEndAsync()
        }
        if (!$process.WaitForExit(120000)) {
            if (!$process.HasExited) { $process.Kill() }
            throw 'Windows Sandbox CLI did not exit within 120 seconds.'
        }
        Add-Content -LiteralPath $LogPath -Value "exit=$($process.ExitCode)"
        if (!$NoCapture) {
            if (![Threading.Tasks.Task]::WaitAll(@($stdout, $stderr), 5000)) {
                throw 'Windows Sandbox CLI did not close its output streams.'
            }
            Add-Content -LiteralPath $LogPath -Value @($stdout.Result, $stderr.Result)
        }
        if ($process.ExitCode -ne 0) { throw "Windows Sandbox CLI exited with code $($process.ExitCode)." }
        if (!$NoCapture) { $stdout.Result }
    }
    finally {
        $process.Dispose()
    }
}

function Invoke-BenchSandbox {
    param(
        [string] $Executable, [string] $Scenario, [string] $InputDirectory,
        [string] $OutputDirectory, [string] $ConfigPath, [string] $LogPath,
        [string] $InstallerVersion, [switch] $ControlledWebViewFailure
    )

    if ($ControlledWebViewFailure -and $Scenario -cne 'rollback-draft') { throw 'controlled-webview2-rollback-only' }
    $controlArgument = if ($ControlledWebViewFailure) { ' -ControlledWebViewFailure' } else { '' }
    [xml] $config = @"
<Configuration>
  <VGpu>Disable</VGpu>
  <Networking>Disable</Networking>
  <AudioInput>Disable</AudioInput>
  <VideoInput>Disable</VideoInput>
  <PrinterRedirection>Disable</PrinterRedirection>
  <ClipboardRedirection>Disable</ClipboardRedirection>
  <MemoryInMB>8192</MemoryInMB>
  <MappedFolders>
    <MappedFolder><HostFolder/><SandboxFolder>C:\BenchIn</SandboxFolder><ReadOnly>true</ReadOnly></MappedFolder>
    <MappedFolder><HostFolder/><SandboxFolder>C:\BenchOut</SandboxFolder><ReadOnly>false</ReadOnly></MappedFolder>
  </MappedFolders>
  <LogonCommand>
    <Command>C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File C:\BenchIn\guest.ps1 -InstallerPath C:\BenchIn\setup.exe -OutputDirectory C:\BenchOut -Scenario $Scenario$controlArgument</Command>
  </LogonCommand>
</Configuration>
"@
    $maps = $config.Configuration.MappedFolders.MappedFolder
    $maps[0].SelectSingleNode('HostFolder').InnerText = $InputDirectory
    $maps[1].SelectSingleNode('HostFolder').InnerText = $OutputDirectory
    $config.Save($ConfigPath)

    $sandboxId = $null
    $unconfirmedStart = $false
    $cleanupFailed = $false
    $result = $null
    try {
        $before = Invoke-BenchWsb $Executable 'list --raw' $LogPath | ConvertFrom-Json
        if ($before.WindowsSandboxEnvironments -isnot [array]) { throw 'Invalid Sandbox inventory.' }
        if ($before.WindowsSandboxEnvironments.Count) {
            $result = New-BenchBlocked $Scenario 'sandbox-busy' 'Windows Sandbox already has an instance. The benchmark requires an empty inventory.'
        }
        else {
            # One argument to wsb. The XML uses elements only and Windows paths cannot contain quotes.
            $unconfirmedStart = $true
            $started = Invoke-BenchWsb $Executable ('start --raw --config "' + $config.OuterXml + '"') $LogPath | ConvertFrom-Json
            $id = [guid]::Empty
            if (![guid]::TryParseExact($started.Id, 'D', [ref] $id) -or $id -eq [guid]::Empty) {
                throw 'Sandbox start did not return a valid instance ID. No instance was adopted.'
            }
            $sandboxId = $id.ToString()
            $unconfirmedStart = $false
            # The RDP process can keep the CLI's redirected handles open after the CLI exits.
            $null = Invoke-BenchWsb $Executable "connect --id $sandboxId --raw" $LogPath -NoCapture
            $elapsed = [Diagnostics.Stopwatch]::StartNew()
            $resultPath = Join-Path $OutputDirectory 'result.json'
            while (!(Test-Path -LiteralPath $resultPath -PathType Leaf) -and $elapsed.Elapsed.TotalMinutes -lt 10) {
                Start-Sleep -Seconds 1
            }
            if (!(Test-Path -LiteralPath $resultPath -PathType Leaf)) {
                $result = New-BenchBlocked $Scenario 'missing-result' 'The guest did not publish result.json within 10 minutes.'
            }
        }
    }
    catch {
        if ($unconfirmedStart) {
            # Another owner could have started a guest after the inventory check.
            $cleanupFailed = $true
            $result = New-BenchBlocked $Scenario 'sandbox-start-uncertain' "Could not confirm ownership after start. Staging retained: $InputDirectory. $($_.Exception.Message)"
        } else {
            $result = New-BenchBlocked $Scenario 'sandbox-control' $_.Exception.Message
        }
    }
    finally {
        if ($sandboxId) {
            try { $null = Invoke-BenchWsb $Executable "stop --id $sandboxId --raw" $LogPath }
            catch {
                $cleanupFailed = $true
                $result = New-BenchBlocked $Scenario 'sandbox-stop' "Could not stop owned Sandbox ${sandboxId}: $($_.Exception.Message)"
            }
        }
    }
    if (!$result) {
        $result = Read-BenchGuestResult $OutputDirectory $Scenario $InstallerVersion -InstallerPath (Join-Path $InputDirectory 'setup.exe') `
            -PreviousInstallerPath (Join-Path $InputDirectory 'previous-setup.exe') -ControlledWebViewFailure:$ControlledWebViewFailure
    }
    $result | Add-Member -NotePropertyMembers @{ sandboxId = $sandboxId; sandboxStarted = [bool]$sandboxId; cleanupFailed = $cleanupFailed } -Force -PassThru
}
