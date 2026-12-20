function Get-GuestRegistrationOutcome($Folder, $VisibleNames) {
    if ($VisibleNames -match '^Codevalanche could not add this folder\.|^The folder could not be added:') {
        return 'project-registration-rejected'
    }
    if ($VisibleNames -contains "Open: $Folder") { return 'registered' }
    return ''
}

function Get-GuestRecoveryOutcome($Draft, $ProjectSelected, $ComposerValue) {
    if ($null -eq $ProjectSelected) { return 'conversation-not-observed' }
    if (!$ProjectSelected) { return 'project-selection-lost' }
    if ($null -eq $ComposerValue) { return 'composer-not-observed' }
    if ($ComposerValue -ceq $Draft) { return 'restored' }
    return 'draft-mismatch'
}

function Read-GuestF2DraftObservation($Project, $ProcessId, $Document, [scriptblock]$Find, [scriptblock]$Selected, [scriptblock]$Value) {
    $state = [pscustomobject]@{
        processId = $ProcessId; project = $Project; studioLoaded = $false; projectPresent = $null
        projectSelected = $null; conversationKey = $null; composerVisible = $false; composerValue = $null
    }
    $observation = [pscustomobject]@{ state = $state; edit = $null }
    if (!$Document) { return $observation }
    $tabs = & $Find $Document 'Open projects' 'Tab'
    $nav = & $Find $Document 'Codevalanche navigation' 'Group'
    $picker = & $Find $Document 'Where the agent works' 'Group'
    if (!$tabs -or !$nav -or !$picker) { return $observation }
    $noFolder = & $Find $picker 'No folder' 'RadioButton'
    if (!$noFolder) { return $observation }

    $state.studioLoaded = $true
    $option = & $Find $picker $Project 'RadioButton'
    $tab = & $Find $tabs $Project 'TabItem'
    $projectNav = & $Find $nav "New conversation in $Project" 'Hyperlink'
    if ($option -or $tab -or $projectNav) { $state.projectPresent = $true }
    if (!$option) {
        if ((& $Selected $noFolder) -eq $true) {
            if ($state.projectPresent -eq $true) { $state.projectSelected = $false }
            else { $state.projectPresent = $false }
        }
        return $observation
    }

    $state.projectSelected = & $Selected $option
    # With no sent conversations, the scoped editor belongs to the project's unsent draft.
    if ($state.projectSelected -eq $true -and $tab -and (& $Selected $tab) -eq $true -and $projectNav -and
        (& $Find $nav 'No conversations yet. Press + to start one.' 'Text')) {
        $state.conversationKey = "$Project/draft-new"
        $observation.edit = & $Find $Document 'Describe project changes' 'Edit' $true
        $state.composerVisible = $null -ne $observation.edit
        if ($state.composerVisible) { $state.composerValue = & $Value $observation.edit }
    }
    $observation
}

function Get-GuestF2DraftOutcome($Draft, $Project, $Observation) {
    if ($Observation.studioLoaded -ne $true -or $Observation.project -cne $Project) { return 'conversation-not-observed' }
    if ($Observation.projectPresent -eq $false) { return 'project-lost' }
    if ($Observation.projectPresent -ne $true) { return 'conversation-not-observed' }
    if ($Observation.projectSelected -eq $false) { return 'project-selection-lost' }
    if ($Observation.conversationKey -cne "$Project/draft-new") { return 'conversation-not-observed' }
    if ($Observation.composerVisible -ne $true) { return 'composer-not-observed' }
    Get-GuestRecoveryOutcome $Draft $Observation.projectSelected $Observation.composerValue
}

function ConvertTo-GuestSetupVersion([string]$Value) {
    if ($Value -notmatch '^\d+\.\d+\.\d+(?:[.+]\d+)?$') { return }
    $parts = $Value -split '[.+]'
    if ($parts.Length -eq 3) { $parts += '0' }
    try { [version]($parts -join '.') } catch { return }
}

function Test-GuestCommittedUpgrade($Result, [string]$PreviousSetupSha256, [string]$TargetSetupSha256,
    [string]$PreviousVersion, [string]$TargetVersion) {
    $before = $Result.previousInstallerExecution
    $after = $Result.installerExecution
    $old = ConvertTo-GuestSetupVersion $PreviousVersion
    $new = ConvertTo-GuestSetupVersion $TargetVersion
    if (!$old -or !$new -or $old -ge $new -or $old -ne (ConvertTo-GuestSetupVersion $Result.previousVersion) -or
        $new -ne (ConvertTo-GuestSetupVersion $Result.version) -or $Result.attemptId -cnotmatch '^[A-F0-9]{12}$' -or
        $PreviousSetupSha256 -notmatch '^[a-f0-9]{64}$' -or $TargetSetupSha256 -notmatch '^[a-f0-9]{64}$' -or
        $PreviousSetupSha256 -ieq $TargetSetupSha256) { return $false }

    foreach ($execution in $before, $after) {
        if ($execution.schema -cne 'codevalanche.installer-guest-execution@1' -or $execution.attemptId -cne $Result.attemptId -or
            $null -eq $execution.exitCode -or $execution.exitCode -ne 0 -or $execution.process.id -notmatch '^[1-9]\d*$' -or
            $execution.installedExecutableSha256 -notmatch '^[a-f0-9]{64}$') { return $false }
    }
    if ($before.setupSha256 -ine $PreviousSetupSha256 -or $after.setupSha256 -ine $TargetSetupSha256 -or
        $before.installedExecutableSha256 -ieq $after.installedExecutableSha256 -or $before.process.id -eq $after.process.id) { return $false }

    $records = @($after.journal.newRecords)
    if ($after.journal.matchesLaunchedInstaller -isnot [bool] -or !$after.journal.matchesLaunchedInstaller -or
        $after.journal.change -cnotin 'created', 'replaced', 'appended' -or $after.journal.afterSha256 -notmatch '^[a-f0-9]{64}$' -or
        $records.Count -ne 6 -or $records[0] -cnotmatch '^from=' -or $records[1] -cnotmatch '^to=' -or
        (ConvertTo-GuestSetupVersion $records[0].Substring(5)) -ne $old -or
        (ConvertTo-GuestSetupVersion $records[1].Substring(3)) -ne $new -or
        $records[2] -cnotmatch "^mutex=Local\\Codevalanche\.Installer\.$($after.process.id)\.-?\d+$" -or
        $records[3] -cne 'armed' -or $records[4] -cne 'writing' -or $records[5] -cne 'committed') { return $false }

    $utc = "yyyy-MM-ddTHH:mm:ss.fffffff'Z'"
    $culture = [Globalization.CultureInfo]::InvariantCulture
    $style = [Globalization.DateTimeStyles]::AssumeUniversal
    try {
        $beforeExit = [DateTimeOffset]::ParseExact($before.exitObservedAtUtc, $utc, $culture, $style)
        $afterRequest = [DateTimeOffset]::ParseExact($after.requestedAtUtc, $utc, $culture, $style)
        return $beforeExit -le $afterRequest
    } catch { return $false }
}

function Get-GuestMatchingUpgradeBootMarker($Result, [string]$ArtifactVersion, $Snapshot) {
    $records = @($Result.installerExecution.journal.newRecords)
    if ($Snapshot.status -ne 'present' -or !$ArtifactVersion -or $records.Count -ne 6 -or
        $records[0] -cnotmatch '^from=(.+)$' -or $records[2] -cnotmatch '^mutex=Local\\Codevalanche\.Installer\.[1-9]\d*\.-?\d+$') { return }
    try { $marker = $Snapshot.text | ConvertFrom-Json -ErrorAction Stop } catch { return }
    if ($marker.schema -ceq 'codevalanche.update-boot-health@1' -and $marker.version -ceq $ArtifactVersion -and
        $marker.attempt -ceq $records[2].Substring(6) -and $marker.restoredVersion -ceq $records[0].Substring(5) -and
        $marker.healthy -is [bool]) { $marker }
}

function Get-GuestUpgradeBootFailure($Result, $Launch, $Before, $After, [int]$ExpectedStarts = 1) {
    $installed = $Result.installerExecution
    $previous = $Result.previousInstallerExecution
    $records = @($installed.journal.newRecords)
    if ($Launch.exited -ne $true -or $Launch.processId -le 0 -or $null -eq $Launch.exitCode -or
        $installed.attemptId -cne $Result.attemptId -or $previous.attemptId -cne $Result.attemptId -or
        $Launch.executableSha256 -notmatch '^[a-f0-9]{64}$' -or $Launch.executableSha256 -ine $installed.installedExecutableSha256 -or
        !$installed.journal.matchesLaunchedInstaller -or $records.Count -ne 6 -or $records[5] -cne 'committed' -or
        $Before.status -notin 'absent', 'present' -or $After.status -ne 'present' -or
        $After.sha256 -notmatch '^[a-f0-9]{64}$' -or $Before.sha256 -ieq $After.sha256) { return }

    $marker = Get-GuestMatchingUpgradeBootMarker $Result $Launch.artifactVersion $After
    if (!$marker -or $marker.healthy -or $marker.unhealthyStarts -ne $ExpectedStarts -or
        $marker.stage -cnotmatch '^[A-Za-z0-9._-]{1,80}$' -or
        $marker.error -isnot [string] -or $marker.error -cnotmatch '^[A-Za-z0-9._-]{0,80}$') { return }

    [ordered]@{
        schema = 'codevalanche.windows-sandbox.upgrade-boot-failure@1'; attemptId = $Result.attemptId
        installerAttempt = $marker.attempt
        committedJournalSha256 = $installed.journal.afterSha256
        previousInstallerSha256 = $previous.setupSha256; targetInstallerSha256 = $installed.setupSha256
        previousExecutableSha256 = $previous.installedExecutableSha256; targetExecutableSha256 = $installed.installedExecutableSha256
        boot = @{
            status = 'exited-before-healthy'; artifactVersion = $Launch.artifactVersion; processId = $Launch.processId
            exitCode = $Launch.exitCode; unhealthyStarts = $marker.unhealthyStarts
            stage = $marker.stage; error = $marker.error; healthMarkerSha256 = $After.sha256
        }
        restoredExecutable = @{ status = 'pending' }
        restoredDraft = @{ status = 'pending' }
    }
}

function Invoke-GuestNaturalRollbackBoots([scriptblock]$ObserveBoot) {
    $failures = [Collections.Generic.List[object]]::new()
    foreach ($number in 1, 2, 3) {
        $observed = & $ObserveBoot $number
        if ($observed.status -ceq 'healthy') {
            return @{ status = 'pending'; reason = 'target-boot-healthy'; failedBoots = $failures.ToArray() }
        }
        if ($number -eq 3 -and $observed.status -ceq 'trigger-exited' -and $observed.exitCode -eq 0 -and
            $observed.processId -gt 0 -and $observed.processId -notin $failures.boot.processId) {
            return @{ status = 'awaiting-native-rollback'; failedBoots = $failures.ToArray(); trigger = $observed }
        }
        if ($number -lt 3 -and $observed.boot.status -ceq 'exited-before-healthy' -and
            $observed.boot.unhealthyStarts -eq $number -and $observed.boot.processId -gt 0 -and
            $observed.boot.processId -notin $failures.boot.processId) {
            $failures.Add($observed)
            continue
        }
        return @{ status = 'pending'; reason = 'target-boot-failure-unconfirmed'; failedBoots = $failures.ToArray() }
    }
}

function Test-GuestNativeRollbackRecords([string[]]$Records, $Failure) {
    $errorCode = if ($Failure.boot.error) { $Failure.boot.error } else { 'no_healthy_start' }
    $detail = 'boot-failure=' + $Failure.boot.stage + ':' + $errorCode
    return ($Records -join "`n") -ceq (@($detail, 'boot-failed', 'armed', 'rb=exe', 'residue=', 'rolled-back') -join "`n")
}

function Get-GuestNativeRollbackJournal($Committed, $After, $Failure) {
    if ($Committed.status -ne 'present' -or $After.status -ne 'present' -or !$Committed.text -or
        $Committed.sha256 -ine $Failure.committedJournalSha256 -or $After.sha256 -notmatch '^[a-f0-9]{64}$' -or
        !$After.text.StartsWith($Committed.text, [StringComparison]::Ordinal)) { return }
    $tail = $After.text.Substring($Committed.text.Length)
    if (!$tail.EndsWith("`n", [StringComparison]::Ordinal)) { return }
    $records = @(($tail -split '\r?\n') -cmatch '^(?:boot-failure=.*|boot-failed|armed|writing|committed|revoked|failed|rb=exe|residue=.*|rolled-back|rb-incomplete|from=.*|to=.*|mutex=.*)$')
    if (Test-GuestNativeRollbackRecords $records $Failure) {
        @{ records = $records; restoredJournalSha256 = $After.sha256 }
    }
}
