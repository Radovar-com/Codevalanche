#requires -Version 5.1
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$InstallerPath,
    [Parameter(Mandatory)][string]$OutputDirectory,
    [Parameter(Mandatory)][ValidateSet('first-local-project', 'upgrade-draft', 'rollback-draft')][string]$Scenario,
    [switch]$ControlledWebViewFailure
)

$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
if ($identity.Name -ne "$env:COMPUTERNAME\WDAGUtilityAccount") {
    $PSCmdlet.ThrowTerminatingError([Management.Automation.ErrorRecord]::new(
        [InvalidOperationException]::new('This installer bench must run inside Windows Sandbox.'),
        'sandbox-required', [Management.Automation.ErrorCategory]::PermissionDenied, $null))
}
if ($ControlledWebViewFailure -and $Scenario -cne 'rollback-draft') { throw 'controlled-webview2-rollback-only' }
if ([IO.Path]::GetFullPath($OutputDirectory).TrimEnd('\') -ne 'C:\BenchOut' -or
    !(Test-Path -LiteralPath 'C:\BenchOut' -PathType Container)) {
    throw 'Windows Sandbox must map the dedicated run output to C:\BenchOut.'
}
$OutputDirectory = 'C:\BenchOut'
$resultPath = Join-Path $OutputDirectory 'result.json'
if (Test-Path -LiteralPath $resultPath) { throw 'This output already contains a guest result. Use a new run directory.' }

$attempt = [Guid]::NewGuid().ToString('N').Substring(0, 12).ToUpperInvariant()
$project = "BENCH-PROJECT-$attempt"
$workDirectory = 'C:\BenchWork'
$folder = Join-Path $workDirectory $project
$draft = "BENCH-DRAFT-$attempt"
$isRollback = $Scenario -eq 'rollback-draft'
$isUpgrade = $Scenario -in 'upgrade-draft', 'rollback-draft'
$steps = [Collections.Generic.List[object]]::new()
$outside = [Collections.Generic.List[object]]::new()
$evidence = [Collections.Generic.List[string]]::new()
$result = [ordered]@{
    status = 'blocked'; version = $null; scenario = $Scenario; attemptId = $attempt
    projectMarker = $project; draftMarker = $draft; blocker = $null; survived = $null
}
if ($ControlledWebViewFailure) { $result.controlledWebViewFailure = $true }
$process = $null
$upgradeBoot = $null
$clock = [Diagnostics.Stopwatch]::StartNew()
$encoding = [Text.UTF8Encoding]::new($false)

function Begin-Step($Name, [switch]$OutsideApp) {
    $script:current = [ordered]@{ id = $Name; status = 'running'; startMs = $clock.ElapsedMilliseconds }
    if ($OutsideApp) { $outside.Add($current) } else { $steps.Add($current) }
}

function End-Step($Detail) {
    $current.status = 'passed'
    $current.detail = $Detail
    $current.endMs = $clock.ElapsedMilliseconds
}

function Stop-Step($Code, $Message, [switch]$AppFailure) {
    if ($AppFailure) { $result.status = 'failed' }
    $result.blocker = [ordered]@{ step = $current.id; code = $Code; message = $Message }
    throw $Message
}

function Wait-Observation($Probe, [int]$Seconds = 25) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        $found = & $Probe
        if ($found) { return $found }
        Start-Sleep -Milliseconds 250
    } while ($timer.Elapsed.TotalSeconds -lt $Seconds)
}

function Get-AppWindow {
    if ($null -eq $process) { return [IntPtr]::Zero }
    $process.Refresh()
    if ($process.HasExited) { return [IntPtr]::Zero }
    return $process.MainWindowHandle
}

function Find-Control($Name, $Kind, $Id) {
    $window = Get-AppWindow
    if ($window -ne [IntPtr]::Zero) { return [InstallerBench.GuestUi]::Find($window, $Name, $Kind, $Id) }
}

function Use-Control($Name, $Kind, $UnobservedCode) {
    $node = Wait-Observation { Find-Control $Name $Kind }
    if ($null -eq $node) { Stop-Step $UnobservedCode "Enabled $Kind '$Name' was not observed." }
    [InstallerBench.GuestUi]::Click((Get-AppWindow), $node)
}

function Save-Json($Name, $Data) {
    [IO.File]::WriteAllText((Join-Path $OutputDirectory $Name), ($Data | ConvertTo-Json -Depth 8), $encoding)
    $evidence.Add($Name)
}

function Save-Screen($Name) {
    $window = Get-AppWindow
    if ($window -eq [IntPtr]::Zero) { return }
    $errors = @()
    try {
        [IO.File]::WriteAllLines((Join-Path $OutputDirectory "$Name.tsv"), [InstallerBench.GuestUi]::Rows($window), $encoding)
        $evidence.Add("$Name.tsv")
    } catch { $errors += "UI Automation: $($_.Exception.Message)" }
    try {
        [InstallerBench.GuestUi]::Screenshot($window, (Join-Path $OutputDirectory "$Name.png"))
        $evidence.Add("$Name.png")
    } catch { $errors += "Screenshot: $($_.Exception.Message)" }
    if ($errors.Count) { Save-Json "$Name-capture-errors.json" $errors }
}

function Read-Draft {
    $radio = Find-Control $project 'RadioButton'
    $edit = Find-Control 'Describe project changes' 'Edit'
    $selected = [InstallerBench.GuestUi]::Selected($radio)
    # A newly selected radio can repaint before navigation opens its project tab.
    if ($selected -and !(Find-Control $project 'TabItem')) { $selected = $null }
    [pscustomobject]@{
        processId = $process.Id; projectSelected = $selected
        composerVisible = ($null -ne $edit); composerValue = [InstallerBench.GuestUi]::Value($edit)
    }
}

function Read-F2Draft {
    $document = Find-Control $null 'Document' 'RootWebArea'
    Read-GuestF2DraftObservation $project $process.Id $document {
        param($root, $name, $kind, [bool]$unique)
        [InstallerBench.GuestUi]::FindWithin($root, $name, $kind, $unique, $null)
    } { param($node) [InstallerBench.GuestUi]::Selected($node) } { param($node) [InstallerBench.GuestUi]::Value($node) }
}

function Invoke-GuestInstallForAttempt($Setup, [switch]$Previous) {
    $step = if ($Previous) { 'install-previous' } else { 'install' }
    Begin-Step $step -OutsideApp
    $installed = Install-BenchGuest $Setup $workDirectory $installDir
    $installed.execution.attemptId = $attempt
    if ($Previous) { $result.previousInstallerExecution = $installed.execution }
    else { $result.installerExecution = $installed.execution }
    if ($installed.blocker) { Stop-Step $installed.blocker.code $installed.blocker.message }
    if ($Previous) { $result.previousVersion = $installed.productVersion }
    else {
        $result.version = $installed.productVersion
        $result.installerProductVersion = $installed.installerProductVersion
        $result.installerSha256 = $installed.installerSha256
    }
    End-Step @{ exitCode = $installed.exitCode; executable = $installed.executable; productVersion = $installed.productVersion }
    $installed
}

function Read-GuestUpgradeLaunchHash($Installed) {
    if ($process.HasExited -or $process.Path -ine $Installed.executable) {
        Stop-Step 'upgrade-executable-not-observed' 'The process does not own the exact installed executable path.'
    }
    $hash = (Get-FileHash -LiteralPath $process.Path -Algorithm SHA256).Hash
    if ($hash -notmatch '^[a-f0-9]{64}$' -or $hash -ine $Installed.execution.installedExecutableSha256) {
        Stop-Step 'upgrade-executable-mismatch' 'The launch executable differs from the one observed after setup.'
    }
    $hash
}

function Read-GuestUpgradeBootBaseline($Installed) {
    $buildFile = Join-Path $installDir 'resources\build-info\creator-desktop-build-info.json'
    $artifactVersion = (Get-Content -LiteralPath $buildFile -Raw -Encoding UTF8 | ConvertFrom-Json).artifactVersion
    $hash = (Get-FileHash -LiteralPath $Installed.executable -Algorithm SHA256).Hash
    if ($artifactVersion -isnot [string] -or !$artifactVersion -or !$hash -or $hash -ine $Installed.execution.installedExecutableSha256) { return }
    $markerPath = Join-Path $env:APPDATA 'creator-desktop\update-boot-health.json'
    @{
        markerPath = $markerPath; before = Read-BenchInstallerJournal $markerPath
        launch = @{ artifactVersion = $artifactVersion; executableSha256 = $hash }
    }
}

function Invoke-GuestObserveRollbackBoot([int]$Number, $Installed) {
    $watch = Read-GuestUpgradeBootBaseline $Installed
    if (!$watch) { return }
    $before = Get-GuestMatchingUpgradeBootMarker $result $watch.launch.artifactVersion $watch.before
    if ($before.healthy) { return @{ status = 'healthy' } }
    if ($Number -gt 1 -and (!$before -or $before.unhealthyStarts -ne ($Number - 1))) { return }

    $startedAt = [DateTime]::UtcNow
    $candidate = Start-Process -FilePath $Installed.executable -PassThru
    try {
        $boot = Wait-Observation {
            $candidate.Refresh()
            $exited = $candidate.HasExited
            $snapshot = Read-BenchInstallerJournal $watch.markerPath
            $health = Get-GuestMatchingUpgradeBootMarker $result $watch.launch.artifactVersion $snapshot
            if ($health.healthy -and $snapshot.sha256 -ine $watch.before.sha256) { return @{ healthy = $true } }
            if ($exited) { @{ exited = $true; snapshot = $snapshot } }
        } 55
        if ($boot.healthy) { return @{ status = 'healthy' } }
        if (!$boot.exited) { return }
        if ($Number -eq 3) {
            return @{ status = 'trigger-exited'; processId = $candidate.Id; exitCode = $candidate.ExitCode
                startedAtUtc = $startedAt.ToString('o') }
        }
        $watch.launch.processId = $candidate.Id
        $watch.launch.exited = $true
        $watch.launch.exitCode = $candidate.ExitCode
        Get-GuestUpgradeBootFailure $result $watch.launch $watch.before $boot.snapshot $Number
    } finally { $candidate.Dispose() }
}

function Read-GuestNativeRollback($Boots, $Committed, $JournalPath, $Executable) {
    $triggerTime = [DateTime]::Parse($Boots.trigger.startedAtUtc).ToUniversalTime()
    Wait-Observation {
        $terminal = Read-BenchInstallerJournal $JournalPath
        $journal = Get-GuestNativeRollbackJournal $Committed $terminal $Boots.failedBoots[-1]
        if (!$journal) { return }
        $restored = @(Get-Process -Name Codevalanche -ErrorAction SilentlyContinue | Where-Object {
            !$_.HasExited -and $_.Path -ieq $Executable -and $_.StartTime.ToUniversalTime() -ge $triggerTime -and
                $_.Id -ne $Boots.trigger.processId -and $_.Id -notin $Boots.failedBoots.boot.processId
        })
        if ($restored.Count -ne 1 -or $restored[0].MainWindowHandle -eq [IntPtr]::Zero) { return }
        $hash = (Get-FileHash -LiteralPath $Executable -Algorithm SHA256).Hash
        if ($hash -ieq $result.previousInstallerExecution.installedExecutableSha256) {
            @{ process = $restored[0]; journal = $journal; executable = @{
                processId = $restored[0].Id; sha256 = $hash; startedAtUtc = $restored[0].StartTime.ToUniversalTime().ToString('o')
            } }
        }
    } 55
}

try {
    Begin-Step 'preflight' -OutsideApp
    . (Join-Path $PSScriptRoot 'guest-contract.ps1')
    . (Join-Path $PSScriptRoot 'guest-folder-picker.ps1')
    . (Join-Path $PSScriptRoot 'guest-install.ps1')
    . (Join-Path $PSScriptRoot 'guest-defender.ps1')
    if ($PSVersionTable.PSEdition -ne 'Desktop' -or $PSVersionTable.PSVersion.Major -ne 5 -or
        ![Environment]::UserInteractive -or [Diagnostics.Process]::GetCurrentProcess().SessionId -eq 0 -or
        [Threading.Thread]::CurrentThread.GetApartmentState() -ne 'STA') {
        Stop-Step 'interactive-powershell-required' 'Run in the interactive Windows PowerShell 5.1 guest session (STA).'
    }
    if ([IO.Path]::GetFullPath($InstallerPath) -ne 'C:\BenchIn\setup.exe' -or
        !(Test-Path -LiteralPath 'C:\BenchIn\setup.exe' -PathType Leaf)) {
        Stop-Step 'installer-input-missing' 'Expected the input installer at C:\BenchIn\setup.exe.'
    }
    $InstallerPath = 'C:\BenchIn\setup.exe'
    $result.version = [Diagnostics.FileVersionInfo]::GetVersionInfo($InstallerPath).ProductVersion
    if ($isUpgrade) {
        $previousSetup = 'C:\BenchIn\previous-setup.exe'
        if (!(Test-Path -LiteralPath $previousSetup -PathType Leaf)) {
            Stop-Step 'upgrade-baseline-missing' 'Expected the previous installer at C:\BenchIn\previous-setup.exe.'
        }
        $previousVersion = [Diagnostics.FileVersionInfo]::GetVersionInfo($previousSetup).FileVersion
        $targetVersion = [Diagnostics.FileVersionInfo]::GetVersionInfo($InstallerPath).FileVersion
        $oldVersion = ConvertTo-GuestSetupVersion $previousVersion
        $newVersion = ConvertTo-GuestSetupVersion $targetVersion
        $previousSetupSha256 = (Get-FileHash -LiteralPath $previousSetup -Algorithm SHA256).Hash
        $targetSetupSha256 = (Get-FileHash -LiteralPath $InstallerPath -Algorithm SHA256).Hash
        if (!$oldVersion -or !$newVersion -or $oldVersion -ge $newVersion -or $previousSetupSha256 -ieq $targetSetupSha256) {
            Stop-Step 'upgrade-artifact-pair-invalid' 'The setup pair must contain distinct bytes with the previous version strictly older.'
        }
    }
    $installDir = 'C:\BenchApps\Codevalanche'
    $exe = Join-Path $installDir 'Codevalanche.exe'
    if ((Test-Path -LiteralPath $installDir) -or (Get-Process -Name Codevalanche -ErrorAction SilentlyContinue)) {
        Stop-Step 'guest-not-clean' 'Codevalanche is already present in this guest run.'
    }
    $assemblies = @('UIAutomationClient', 'UIAutomationTypes', 'WindowsBase', 'System.Drawing', 'System.Windows.Forms')
    Add-Type -AssemblyName $assemblies
    $references = @([AppDomain]::CurrentDomain.GetAssemblies() |
        Where-Object { $_.GetName().Name -in $assemblies } | Select-Object -ExpandProperty Location)
    Add-Type -LiteralPath (Join-Path $PSScriptRoot 'guest-uia.cs') -ReferencedAssemblies $references
    End-Step 'Interactive Windows Sandbox account, dedicated mounts, clean process state, and UI Automation available.'

    $install = if ($isUpgrade) { Invoke-GuestInstallForAttempt $previousSetup -Previous }
        else { Invoke-GuestInstallForAttempt $InstallerPath }

    Begin-Step 'defender-installed' -OutsideApp
    $defender = Invoke-GuestDefenderScan $installDir
    Save-Json 'defender-installed.json' $defender
    $result.defenderInstalled = $defender.result
    if ($defender.result -eq 'threat') {
        Stop-Step 'defender-threat-installed' 'Microsoft Defender reported a threat in the installed app.' -AppFailure
    }
    End-Step @{ result = $defender.result; reason = $defender.reason; fileCount = $defender.fileCount }

    Begin-Step 'create-fixture-folder' -OutsideApp
    [IO.Directory]::CreateDirectory($folder) | Out-Null
    [IO.File]::WriteAllText((Join-Path $folder 'fixture.txt'), $project, $encoding)
    End-Step $folder

    Begin-Step 'launch' -OutsideApp
    $process = Start-Process -FilePath $exe -PassThru
    if (!(Wait-Observation { (Get-AppWindow) -ne [IntPtr]::Zero } 55)) {
        Stop-Step 'initial-window-not-observed' 'The installed app did not present a main window.'
    }
    $launch = @{ processId = $process.Id }
    if ($isUpgrade) { $launch.executableSha256 = Read-GuestUpgradeLaunchHash $install }
    End-Step $launch

    Begin-Step 'continue-as-guest'
    Use-Control 'Continue as guest' 'Button' 'guest-login-control-not-observed'
    $projectStep = Wait-Observation { Find-Control 'Step 3 of 5: Project' 'Button' }
    if (!$projectStep) { Stop-Step 'setup-not-observed' 'Guest login did not reveal the Project step in setup.' }
    Save-Screen 'guest-login'
    End-Step 'Guest login revealed the setup walk.'

    Begin-Step 'open-project-screen'
    [InstallerBench.GuestUi]::Click((Get-AppWindow), $projectStep)
    $choose = Wait-Observation { Find-Control 'Choose a folder' 'Button' }
    if (!$choose) { Stop-Step 'project-screen-not-observed' 'The setup Project step did not reveal Choose a folder.' }
    Save-Screen 'project-screen'
    End-Step 'Project setup screen showed Choose a folder.'

    Begin-Step 'select-folder'
    [InstallerBench.GuestUi]::Click((Get-AppWindow), $choose)
    $dialog = Wait-Observation { Find-Control 'Open Local Workspace' 'Window' }
    if (!$dialog) { Stop-Step 'folder-dialog-not-observed' 'The Open Local Workspace dialog did not appear.' }
    $picker = Wait-Observation {
        $dialog = Find-Control 'Open Local Workspace' 'Window'
        Resolve-GuestFolderPicker $dialog {
            param($parent, $name, $kind, $id)
            $node = [InstallerBench.GuestUi]::FindWithin($parent, $name, $kind, $true, $id)
            if ($node -and ($null -eq $name -or $node.Current.Name -ceq $name)) { $node }
        }
    }
    if (!$picker) { Stop-Step 'folder-picker-controls-not-observed' 'The native dialog did not expose a unique folder field and Select Folder action.' }
    $window = Get-AppWindow
    $selectedPath = if ($picker.fieldIsNative) {
        [InstallerBench.GuestUi]::SetNativeFolder($window, $picker.dialog, $picker.field, $folder)
    } else {
        [InstallerBench.GuestUi]::SetFolder($window, $picker.field, $folder)
        [InstallerBench.GuestUi]::Value($picker.field)
    }
    if ($selectedPath -cne $folder) {
        Stop-Step 'folder-field-value-not-observed' 'The native dialog did not show the exact synthetic folder.'
    }
    Save-Json 'folder-picker-controls.json' @{
        path = $selectedPath; fieldType = $picker.field.Current.ControlType.ProgrammaticName
        actionType = $picker.accept.Current.ControlType.ProgrammaticName
    }
    Save-Screen 'folder-picker'
    if ($picker.acceptIsNative) {
        [InstallerBench.GuestUi]::AcceptNativeFolder($window, $picker.dialog, $picker.accept)
    } else {
        [InstallerBench.GuestUi]::Click($window, $picker.accept)
    }
    End-Step $folder

    Begin-Step 'register-project'
    $observation = Wait-Observation {
        $window = Get-AppWindow
        if ($window -eq [IntPtr]::Zero -or (Find-Control 'Open Local Workspace' 'Window')) { return }
        $names = @([InstallerBench.GuestUi]::Rows($window) | ForEach-Object { ($_ -split "\t", 5)[2] })
        $outcome = Get-GuestRegistrationOutcome $folder $names
        if ($outcome) { [pscustomobject]@{ outcome = $outcome; names = $names } }
    }
    Save-Screen 'project-registration'
    if ($observation.outcome -eq 'project-registration-rejected') {
        $message = $observation.names -match '^Codevalanche could not add this folder\.|^The folder could not be added:' | Select-Object -First 1
        Stop-Step $observation.outcome $message -AppFailure
    }
    if (!$observation) { Stop-Step 'registration-outcome-not-observed' "The app showed neither the opened folder nor the folder registration error for $folder." }
    End-Step "Open: $folder"

    Begin-Step 'select-project-conversation'
    Use-Control 'Set up later' 'Button' 'set-up-later-control-not-observed'
    $projectOrError = Wait-Observation {
        $node = Find-Control $project 'RadioButton'
        if ($node) { return $node }
        if (Find-Control 'The project could not be loaded. Try again.' 'Text') { return 'project-load-failed' }
    }
    if ($projectOrError -is [string]) {
        Stop-Step 'project-load-failed' 'The project could not be loaded. Try again.' -AppFailure
    }
    if (!$projectOrError) { Stop-Step 'project-choice-not-observed' "Studio did not list the project $project in the fresh conversation." }
    [InstallerBench.GuestUi]::Click((Get-AppWindow), $projectOrError)
    $opening = Wait-Observation {
        $state = Read-Draft
        if ($state.projectSelected -eq $true -and $null -ne $state.composerValue) { $state }
    }
    if (!$opening) { Stop-Step 'project-conversation-not-observed' 'The project did not become selected in the fresh conversation with a readable composer.' }
    if ($opening.composerValue -cne '') { Stop-Step 'composer-not-empty' 'The fresh project conversation had text before typing.' }
    Save-Json 'conversation.json' $opening
    End-Step 'Selected the fixture in the fresh conversation and observed its blank composer.'

    Begin-Step 'type-unsent-draft'
    $draftContext = Wait-Observation {
        $observed = Read-F2Draft
        if ($observed.edit) { $observed }
    }
    if (!$draftContext) { Stop-Step 'draft-context-not-observed' 'The editor for the selected first project draft was not observed.' }
    $edit = $draftContext.edit
    [InstallerBench.GuestUi]::PasteDraft((Get-AppWindow), $edit, $draft)
    if (!(Wait-Observation { (Get-GuestF2DraftOutcome $draft $project (Read-F2Draft).state) -eq 'restored' })) {
        Stop-Step 'typed-draft-not-observed' 'The composer did not expose the exact typed text.'
    }
    End-Step 'Typed synthetic text via the focused UI. Send was not invoked.'

    Begin-Step 'wait-for-draft-save'
    # The composer debounces durable writes by 1.2 seconds and exposes no save receipt.
    Start-Sleep -Seconds 4
    $before = (Read-F2Draft).state
    Save-Json 'draft-before.json' $before
    Save-Screen 'draft-before'
    if ((Get-GuestF2DraftOutcome $draft $project $before) -ne 'restored') {
        Stop-Step 'draft-not-observed-before-close' 'The project and exact draft were not both observable after the save interval.'
    }
    End-Step 'The selected project and exact draft remained visible after a four-second save interval.'

    $closeStep = if ($isUpgrade) { 'close-before-upgrade' } else { 'restart' }
    Begin-Step $closeStep -OutsideApp
    $previousId = $process.Id
    if (!$process.CloseMainWindow() -or !$process.WaitForExit(25000)) {
        Stop-Step 'app-did-not-close' 'A normal window close did not end the original process.'
    }
    if ($isUpgrade) {
        End-Step @{ processId = $previousId }
        $install = Invoke-GuestInstallForAttempt $InstallerPath
        Begin-Step 'verify-installer-transition' -OutsideApp
        if (!(Test-GuestCommittedUpgrade $result $previousSetupSha256 $targetSetupSha256 $previousVersion $targetVersion)) {
            Stop-Step 'upgrade-transition-not-observed' 'The target setup did not produce a committed update from the observed previous install.'
        }
        End-Step 'NSIS committed the observed previous version to the target version.'
        if (!$isRollback) {
            try { $upgradeBoot = Read-GuestUpgradeBootBaseline $install }
            catch { $result.upgradeBootObservationError = 'upgrade-boot-baseline-unavailable' }
        }
        Begin-Step 'restart' -OutsideApp
    }
    if ($isRollback) {
        $journalPath = Join-Path $installDir '.codevalanche-update.journal'
        $committed = Read-BenchInstallerJournal $journalPath
        if ($committed.status -ne 'present' -or $committed.sha256 -ine $install.execution.journal.afterSha256) {
            Stop-Step 'rollback-install-journal-unverified' 'The exact committed installer journal was unavailable before the target boots.'
        }
        $observeBoot = { param($number) Invoke-GuestObserveRollbackBoot $number $install }
        if ($ControlledWebViewFailure) {
            . (Join-Path $PSScriptRoot 'guest-webview2-rollback.ps1')
            $boots = Invoke-BenchControlledWebViewBoots $Scenario $attempt $observeBoot {
                param($proof) Save-Json 'controlled-webview2-failure.json' $proof
            }
        } else {
            $boots = Invoke-GuestNaturalRollbackBoots $observeBoot
        }
        Save-Json 'rollback-boot-observations.json' $boots
        if ($boots.reason -eq 'target-boot-healthy') {
            Stop-Step $boots.reason 'The target reached a healthy Studio. The rollback observation remains pending.'
        }
        if ($boots.status -ne 'awaiting-native-rollback') {
            Stop-Step $boots.reason 'The target did not establish the two failed starts and third exit needed for automatic rollback.'
        }
        $restored = Read-GuestNativeRollback $boots $committed $journalPath $exe
        if (!$restored) {
            Stop-Step 'native-rollback-unconfirmed' 'The native rollback and automatically relaunched previous executable were not both observed.'
        }
        $process = $restored.process
        Save-Json 'automatic-rollback.json' @{
            schema = 'codevalanche.windows-sandbox.automatic-rollback@1'; attemptId = $attempt
            committedJournalSha256 = $committed.sha256; journal = $restored.journal
            failedBoots = $boots.failedBoots; trigger = $boots.trigger; restoredExecutable = $restored.executable
        }
    } else {
        $process = Start-Process -FilePath $exe -PassThru
    }
    if ($upgradeBoot) { $upgradeBoot.launch.processId = $process.Id }
    if (!(Wait-Observation { (Get-AppWindow) -ne [IntPtr]::Zero } 55)) {
        Stop-Step 'restart-window-not-observed' 'The new process did not present a main window.'
    }
    $restart = @{ previousProcessId = $previousId; restartedProcessId = $process.Id }
    if ($isRollback) { $restart.executableSha256 = $restored.executable.sha256 }
    elseif ($isUpgrade) { $restart.executableSha256 = Read-GuestUpgradeLaunchHash $install }
    End-Step $restart

    Begin-Step 'verify-restored-draft'
    $after = (Read-F2Draft).state
    $deadline = [Diagnostics.Stopwatch]::StartNew()
    while ((Get-GuestF2DraftOutcome $draft $project $after) -ne 'restored' -and
        $deadline.Elapsed.TotalSeconds -lt 30) {
        Start-Sleep -Milliseconds 250
        $after = (Read-F2Draft).state
    }
    Save-Json 'draft-after.json' $after
    Save-Screen 'draft-after'
    $outcome = Get-GuestF2DraftOutcome $draft $project $after
    switch ($outcome) {
        'project-lost' { Stop-Step $outcome 'Studio opened the new task view without the fixture project.' -AppFailure }
        'project-selection-lost' { Stop-Step $outcome 'The fixture project is visible but no longer selected after restart.' -AppFailure }
        'draft-mismatch' {
            $result.survived = $false
            Stop-Step $outcome 'The original project conversation reopened with a different composer value.' -AppFailure
        }
        'restored' {}
        default { Stop-Step $outcome 'Could not observe the original project conversation and its readable composer after restart.' }
    }
    $result.survived = $true
    $result.status = 'passed'
    End-Step 'Observed the same selected project and exact unsent draft in the restarted process.'
    if ($isUpgrade) { return }

    try {
        . (Join-Path $PSScriptRoot 'guest-performance.ps1')
        $performance = Invoke-GuestReopenPerformance $attempt $install $process
        if ($performance) { Save-Json 'reopen-performance.json' $performance }
    } catch {
        $result.reopenPerformanceError = $_.Exception.Message
    }

    # The candidate needs this observation independently of the draft verdict.
    try {
        . (Join-Path $PSScriptRoot 'guest-single-instance.ps1')
        $witness = Invoke-GuestSingleInstance $exe $process.Id {
            Wait-Observation {
                $state = Read-Draft
                if ((Get-GuestRecoveryOutcome $draft $state.projectSelected $state.composerValue) -eq 'restored') { $state }
            } 10
        }
        Save-Json 'single-instance.json' $witness
        if ($witness.passed) { $result.singleInstance = $witness.singleInstance }
    } catch {
        $result.singleInstanceError = $_.Exception.Message
    }
} catch {
    if (!$result.blocker) {
        $result.blocker = [ordered]@{ step = $current.id; code = "$($current.id)-automation-error"; message = $_.Exception.Message }
    }
    $current.status = $result.status
    $current.endMs = $clock.ElapsedMilliseconds
    $current.detail = $result.blocker.message
    Save-Screen 'blocked-step'
} finally {
    if ($upgradeBoot -and $upgradeBoot.launch.processId -and $result.status -ne 'passed') {
        try {
            $process.Refresh()
            if ($process.HasExited) {
                $upgradeBoot.launch.exited = $true
                $upgradeBoot.launch.exitCode = $process.ExitCode
                $marker = Read-BenchInstallerJournal $upgradeBoot.markerPath
                $failure = Get-GuestUpgradeBootFailure $result $upgradeBoot.launch $upgradeBoot.before $marker
                if ($failure) { Save-Json 'upgrade-boot-failure.json' $failure }
            }
        } catch { $result.upgradeBootObservationError = 'upgrade-boot-observation-unavailable' }
    }
    $result.steps = $steps.ToArray()
    $result.outsideAppSteps = $outside.ToArray()
    $result.evidence = $evidence.ToArray()
    $temporary = Join-Path $OutputDirectory "result-$attempt.tmp"
    [IO.File]::WriteAllText($temporary, ($result | ConvertTo-Json -Depth 8), $encoding)
    [IO.File]::Move($temporary, $resultPath)
}
