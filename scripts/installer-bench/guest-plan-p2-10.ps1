function Invoke-PlanP210Git($Git, $Folder, [string[]]$Arguments) {
    $result = & $Git --no-optional-locks -c core.autocrlf=false -c core.hooksPath=NUL -c commit.gpgSign=false -C $Folder @Arguments
    if ($LASTEXITCODE -ne 0) { throw "Git $($Arguments[0]) exited $LASTEXITCODE in the p2-10 fixture." }
    $result
}

function Get-PlanP210Hash($Path) {
    $file = [IO.File]::OpenRead($Path)
    $sha = [Security.Cryptography.SHA256]::Create()
    try { [BitConverter]::ToString($sha.ComputeHash($file)).Replace('-', '') }
    finally {
        $sha.Dispose()
        $file.Dispose()
    }
}

function Get-PlanP210Snapshot($Git, $Folder, [string[]]$Paths) {
    $files = [ordered]@{}
    foreach ($name in $Paths) {
        $path = Join-Path $Folder $name
        $files[$name] = if (Test-Path -LiteralPath $path -PathType Leaf) {
            Get-PlanP210Hash $path
        } else { $null }
    }
    $index = Invoke-PlanP210Git $Git $Folder @('rev-parse', '--path-format=absolute', '--git-path', 'index')
    [ordered]@{
        cwd = (Get-Item -LiteralPath $Folder).FullName
        repo = Invoke-PlanP210Git $Git $Folder @('rev-parse', '--show-toplevel')
        commonDir = Invoke-PlanP210Git $Git $Folder @('rev-parse', '--path-format=absolute', '--git-common-dir')
        branch = Invoke-PlanP210Git $Git $Folder @('rev-parse', '--abbrev-ref', 'HEAD')
        head = Invoke-PlanP210Git $Git $Folder @('rev-parse', 'HEAD')
        tree = Invoke-PlanP210Git $Git $Folder @('rev-parse', 'HEAD^{tree}')
        status = @(Invoke-PlanP210Git $Git $Folder @('status', '--porcelain=v1', '--untracked-files=all'))
        index = @(Invoke-PlanP210Git $Git $Folder @('ls-files', '--stage'))
        indexHash = Get-PlanP210Hash $index
        files = $files
    }
}

function New-PlanP210Fixture($Git, $Folder, $Marker) {
    $base = @('both.txt', 'staged.txt', 'unstaged.txt', 'delete-staged.txt', 'delete-unstaged.txt')
    $excluded = @('ignored.txt', '.env.local', '.env.staged')
    $extra = @('new.txt') + $excluded
    foreach ($path in @('.git', '.gitignore') + $base + $extra) {
        if (Test-Path -LiteralPath (Join-Path $Folder $path)) { throw "Synthetic fixture path is already occupied: $path" }
    }
    $null = Invoke-PlanP210Git $Git $Folder @('init', '--template=', '--initial-branch=bench-p2-10', '--quiet')
    $null = Invoke-PlanP210Git $Git $Folder @('config', '--local', 'core.autocrlf', 'false')
    $null = Invoke-PlanP210Git $Git $Folder @('config', '--local', 'user.name', 'Installer Bench')
    $null = Invoke-PlanP210Git $Git $Folder @('config', '--local', 'user.email', 'installer-bench@example.invalid')
    $info = [IO.Directory]::CreateDirectory((Join-Path $Folder '.git/info'))
    [IO.File]::WriteAllLines((Join-Path $info.FullName 'exclude'), [string[]]@('/fixture.txt', '/.creator/', '/.creator-worktrees/'))
    [IO.File]::WriteAllLines((Join-Path $Folder '.gitignore'), [string[]]@('/ignored.txt'))
    foreach ($path in $base) {
        [IO.File]::WriteAllText((Join-Path $Folder $path), "$Marker committed $path")
    }
    $null = Invoke-PlanP210Git $Git $Folder (@('add', '--', '.gitignore') + $base)
    $null = Invoke-PlanP210Git $Git $Folder @('commit', '--quiet', '-m', 'Synthetic p2-10 baseline')
    $commit = Get-PlanP210Snapshot $Git $Folder ($base + $extra)
    @{ commit = $commit; before = $commit; excluded = $excluded }
}

function Add-PlanP210LocalChanges($Git, $Folder, $Marker, $Fixture) {
    foreach ($path in 'both.txt', 'staged.txt', '.env.staged') {
        [IO.File]::WriteAllText((Join-Path $Folder $path), "$Marker index $path")
    }
    [IO.File]::Delete((Join-Path $Folder 'delete-staged.txt'))
    $null = Invoke-PlanP210Git $Git $Folder @('add', '--', 'both.txt', 'staged.txt', 'delete-staged.txt', '.env.staged')
    foreach ($path in @('both.txt', 'unstaged.txt', 'new.txt', 'ignored.txt', '.env.local')) {
        [IO.File]::WriteAllText((Join-Path $Folder $path), "$Marker local $path")
    }
    [IO.File]::Delete((Join-Path $Folder 'delete-unstaged.txt'))
    $Fixture.before = Get-PlanP210Snapshot $Git $Folder $Fixture.commit.files.Keys
}

function Compare-PlanP210Source($Before, $After, [switch]$IgnoreIndexHash) {
    if ((!$IgnoreIndexHash -and $Before.indexHash -cne $After.indexHash) -or $Before.head -cne $After.head -or $Before.tree -cne $After.tree -or $Before.branch -cne $After.branch -or
        ($Before.index -join "|") -cne ($After.index -join "|") -or
        ($Before.status -join "|") -cne ($After.status -join "|")) { return $false }
    foreach ($path in $Before.files.Keys) {
        if ($Before.files[$path] -cne $After.files[$path]) { return $false }
    }
    $true
}

function Find-PlanP210CopyMismatch($Source, $Fixture, $Copy, $Mode) {
    if (!$Copy.cwd -or !$Copy.repo -or $Copy.cwd -ieq $Source -or
        ($Copy.cwd -replace '\\', '/') -ine ($Copy.repo -replace '\\', '/')) { 'cwd' }
    if (!$Copy.commonDir -or $Copy.commonDir -ine $Fixture.before.commonDir) { 'git-common-dir' }
    if (!$Copy.branch -or $Copy.branch -ieq $Fixture.before.branch) { 'branch' }
    if ($Copy.head -cne $Fixture.commit.head -or $Copy.tree -cne $Fixture.commit.tree) { 'base' }
    if (($Copy.index -join "|") -cne ($Fixture.commit.index -join "|")) { 'copy-index' }
    if ($Mode -eq 'commit' -and @($Copy.status).Count) { 'commit-status' }
    foreach ($path in $Fixture.before.files.Keys) {
        $expected = if ($Mode -eq 'commit' -or $path -in $Fixture.excluded) {
            $Fixture.commit.files[$path]
        } else { $Fixture.before.files[$path] }
        if ($Copy.files.$path -cne $expected) { $path }
    }
}

function Get-PlanP210FullPath([string]$Path) {
    if ($Path.StartsWith('\\?\', [StringComparison]::Ordinal)) { $Path = $Path.Substring(4) }
    if ($Path -notmatch '^[A-Z]:[\\/]') { return }
    [IO.Path]::GetFullPath($Path).TrimEnd('\')
}

# Read the companion receipt written by Missions, using the conversation from the tool response.
function Get-PlanP210Assignment($Context, $Result, $Source) {
    if (!$Result.conversationId) { return }
    $root = Join-Path $Context.ProfileDirectory 'worktrees'
    $directory = Get-Item -LiteralPath $root -ErrorAction SilentlyContinue
    if (!$directory -or !$directory.PSIsContainer -or ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return }
    $expectedRepo = Get-PlanP210FullPath $Source
    if (!$expectedRepo) { return }
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $leaf = [BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($Result.conversationId))).Replace('-', '').Substring(0, 12).ToLowerInvariant() }
    finally { $sha.Dispose() }
    foreach ($project in Get-ChildItem -LiteralPath $root -Directory) {
        if ($project.Name -cnotmatch '^[0-9a-f]{12}$' -or ($project.Attributes -band [IO.FileAttributes]::ReparsePoint)) { continue }
        $file = Get-Item -LiteralPath (Join-Path $project.FullName ".$leaf.json") -Force -ErrorAction SilentlyContinue
        if (!$file -or $file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) { continue }
        try {
            $receipt = Get-Content -LiteralPath $file.FullName -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
            $path = Get-PlanP210FullPath $receipt.path
            $repo = Get-PlanP210FullPath $receipt.repository
        } catch { continue }
        if ($receipt.version -eq 1 -and $receipt.phase -cin @('new', 'started', 'awaiting_setup', 'ready', 'failed') -and
            $receipt.conversation -ceq $Result.conversationId -and $repo -ieq $expectedRepo -and
            $path -ieq (Join-Path $project.FullName $leaf)) {
            @{ path = $path; receipt = $file.FullName; repository = $repo; conversationId = $receipt.conversation }
        }
    }
}

function Find-PlanP210WorkerMismatch($Context, $Mode, $Result, $Copy, $AssignedPath) {
    $title = "P2-10-$Mode-$($Context.AttemptId)"
    if (!$Result.agentId -or !$Result.conversationId -or $Result.title -cne $title -or
        $Copy.attempt -cne $Context.AttemptId -or $Copy.mode -cne $Mode -or !$AssignedPath) { return 'identity' }
    if ((Get-PlanP210FullPath $Copy.cwd) -ine $AssignedPath) { 'cwd' }
}

function Test-PlanP210SourceRow($Text, $Label, $Source) {
    if (!$Text) { return $false }
    $fields = $Text.Trim() -split ('\s*' + [char]0x00b7 + '\s*')
    $detail = if ($Source.hasLocalChanges) { 'Local changes' } else { 'No local changes.' }
    $fields.Count -eq 5 -and $fields[0] -ceq $Label -and
        ($fields[1] -replace '\\', '/') -ieq ($Source.repository -replace '\\', '/') -and
        $fields[2] -ceq $Source.branch -and $fields[3] -ceq $Source.commit.Substring(0, 12) -and $fields[4] -ceq $detail
}

function New-PlanP210Command($Context, $Git, $Paths, $Mode) {
    $scriptPath = Join-Path $Context.WorkDirectory "p2-10-first-$Mode.ps1"
    $quote = { param($Value) "'" + $Value.Replace("'", "''") + "'" }
    $arguments = ($Paths | ForEach-Object { & $quote $_ }) -join ', '
    $root = [IO.Path]::GetFullPath($Context.WorkDirectory).TrimEnd('\') + '\'
    $setup = @(
        '. ' + (& $quote $PSCommandPath)
        '$git = ' + (& $quote $Git)
        '$scope = ' + (& $quote $root)
        '$paths = @(' + $arguments + ')'
        '$attempt = ' + (& $quote $Context.AttemptId)
        '$mode = ' + (& $quote $Mode)
    )
    $observe = @'
$ErrorActionPreference = 'Stop'
$cwd = [Environment]::CurrentDirectory
$observation = @{}
$fullPath = Get-PlanP210FullPath $cwd
if ($fullPath -and $fullPath.StartsWith($scope, [StringComparison]::OrdinalIgnoreCase)) {
    try { $observation = Get-PlanP210Snapshot $git $cwd $paths }
    catch { $observation.error = $_.Exception.Message }
}
$observation["cwd"] = $cwd
$observation["attempt"] = $attempt
$observation["mode"] = $mode
Write-Output ("P210-WITNESS " + ($observation | ConvertTo-Json -Depth 6 -Compress))
'@
    [IO.File]::WriteAllLines($scriptPath, [string[]]($setup + $observe), [Text.UTF8Encoding]::new($true))
    'powershell.exe -NoProfile -File "' + $scriptPath + '"'
}

function Open-PlanP210Coordinator($Context, $Model) {
    Begin-Step 'open-coordinator'
    $goal = Wait-Observation { Find-Control "Open Coordinator for $($Context.ProjectMarker)" 'Button' } 5
    if ($goal) {
        [InstallerBench.GuestUi]::Click((Get-AppWindow), $goal)
    } else {
        $settings = Join-Path $Context.InputDirectory 'guest-project-settings.ps1'
        if (!(Test-Path -LiteralPath $settings -PathType Leaf)) {
            Stop-Step 'coordinator-settings-helper-not-staged' 'The shared keyboard helper for Coordinator project settings was not staged.'
        }
        . $settings
        $switch = Open-PlanCoordinatorSettings $Context 'p2-10'
        [InstallerBench.GuestUi]::Click((Get-AppWindow), $switch)
    }
    $null = Select-GuestProviderModel $Model
    Save-Screen 'p2-10-coordinator'
    End-Step @{ model = $Model; processId = $Context.Process.Id }
}

function Invoke-PlanP210Copies($Context, $Git, $Source, $Fixture, $Wire) {
    $composer = {
        $edit = Find-Control ('Describe the goal' + [char]0x2026) 'Edit'
        if (!$edit) { $edit = Find-Control 'Describe project changes' 'Edit' }
        if (!$edit) { $edit = Find-Control ('Write to the Coordinator' + [char]0x2026) 'Edit' }
        $edit
    }
    Begin-Step 'confirm-coordinator-conversation'
    $edit = Wait-Observation $composer 10
    if (!$edit) { Stop-Step 'coordinator-composer-not-observed' 'The Coordinator composer was unavailable.' }
    $check = "P2-10-COORDINATOR $($Context.AttemptId)"
    [InstallerBench.GuestUi]::PasteDraft((Get-AppWindow), $edit, $check)
    Use-Control 'Send message' 'Button' 'coordinator-identity-send-not-observed'
    $coordinator = Wait-Observation {
        Read-GuestProviderEvents $Wire | Where-Object { $_.kind -ceq 'coordinator-proven' -and $_.attempt -ceq $Context.AttemptId } | Select-Object -First 1
    } 15
    Save-Json 'p2-10-coordinator-identity.json' @{ project = $Context.ProjectMarker; nativeOffer = $coordinator }
    if (!$coordinator.missionsOffered) {
        Save-Screen 'p2-10-coordinator-identity-unavailable'
        Stop-Step 'coordinator-native-identity-unobserved' 'The selected conversation did not offer the native Missions tool.'
    }
    End-Step $coordinator
    $cases = @('commit-clean', 'commit', 'local')
    $seenCopies = @()
    $expectedSources = @{}
    $sourceReports = @{}
    $workers = @{}
    foreach ($mode in $cases) {
        Begin-Step "read-first-worker-command-$mode"
        if ($mode -ceq 'commit') {
            Add-PlanP210LocalChanges $Git $Source "P2-10-$($Context.AttemptId)" $Fixture
            Save-Json 'p2-10-source-before.json' $Fixture
        }
        $before = Get-PlanP210Snapshot $Git $Source $Fixture.before.files.Keys
        $dirty = $before.status.Count -gt 0
        if ($dirty -ne ($mode -cne 'commit-clean') -or !(Compare-PlanP210Source $Fixture.before $before -IgnoreIndexHash)) {
            Save-Json "p2-10-unexpected-source-$mode.json" @{ expected = $Fixture.before; observed = $before }
            Stop-Step 'fixture-source-changed-before-delegation' 'The fixture source did not match the planned clean or dirty Git state.'
        }
        $sourceMode = if ($mode -ceq 'local') { 'local' } else { 'commit' }
        $expectedSources[$mode] = @{
            repository = $before.repo; branch = $before.branch; commit = $before.head
            mode = $sourceMode; hasLocalChanges = $dirty
        }
        $null = New-PlanP210Command $Context $Git $Fixture.before.files.Keys $mode
        $choice = if ($sourceMode -ceq 'commit') { 'the current HEAD commit' } else { 'the current uncommitted local files' }
        $prompt = "P2-10 $($Context.AttemptId) $mode. Start one isolated worker from $choice and report the source."
        $edit = Wait-Observation $composer 10
        if (!$edit) {
            Save-Screen "p2-10-reopen-$mode"
            Stop-Step 'coordinator-composer-not-observed' 'The Coordinator composer was not available for the next request.'
        }
        [InstallerBench.GuestUi]::PasteDraft((Get-AppWindow), $edit, $prompt)
        if (!(Wait-Observation { [InstallerBench.GuestUi]::Value($edit) -ceq $prompt } 5)) {
            Stop-Step 'coordinator-draft-not-observed' 'Studio did not show the synthetic delegation request in the composer.'
        }
        Use-Control 'Send message' 'Button' 'coordinator-send-not-observed'
        $copy = Wait-Observation {
            $first = Read-GuestProviderEvents $Wire | Where-Object { $_.kind -ceq 'first-shell-result' -and $_.mode -ceq $mode } | Select-Object -First 1
            if ($first) { $first.witness }
        } 35
        $after = Get-PlanP210Snapshot $Git $Source $Fixture.before.files.Keys
        $report = Wait-Observation {
            Read-GuestProviderEvents $Wire | Where-Object { $_.kind -ceq 'missions-result' -and $_.mode -ceq $mode } | Select-Object -Last 1
        } 5
        $assignments = @(Wait-Observation {
            Get-PlanP210Assignment $Context $report $Source
        } 5 | Where-Object { $_ })
        Save-Json "p2-10-$mode-result.json" @{
            firstCommand = $copy; sourceBefore = $before; sourceAfter = $after
            choice = $choice; missions = $report; assignments = $assignments
        }
        Save-Screen "p2-10-$mode-result"
        if (!$copy) {
            Stop-Step 'first-worker-command-not-observed' 'No first-command witness arrived. The provider events show the last observed native step.'
        }
        $assigned = if ($assignments.Count -eq 1) { $assignments[0].path }
        $workerMismatch = Find-PlanP210WorkerMismatch $Context $mode $report $copy $assigned
        if ($workerMismatch -ceq 'identity') {
            Stop-Step 'worker-identity-unproven' 'The delegated conversation or its unique native worktree receipt could not be observed.'
        }
        if ($workerMismatch -ceq 'cwd') {
            Stop-Step 'worker-cwd-does-not-match-assignment' 'The first command started outside the full path from the native worktree receipt.' -AppFailure
        }
        $workers[$mode] = $report
        $mismatches = @(Find-PlanP210CopyMismatch $Source $Fixture $copy $sourceMode)
        $sourcePreserved = Compare-PlanP210Source $before $after
        $sameCopy = $assigned -iin $seenCopies
        if ($mismatches.Count -or !$sourcePreserved -or $sameCopy) {
            Save-Json "p2-10-$mode-differences.json" @{ paths = $mismatches; sourcePreserved = $sourcePreserved
                sameCopy = $sameCopy }
            Stop-Step 'worker-copy-does-not-match-choice' "The first command or Git source did not match $choice." -AppFailure
        }
        $seenCopies += $assigned
        $sourceReports[$mode] = $report.provenance
        End-Step @{ cwd = $copy.cwd; assigned = $assigned; head = $copy.head; branch = $copy.branch; sourceDirty = $dirty }
    }

    Begin-Step 'observe-copy-source-in-coordinator'
    Save-Json 'p2-10-copy-sources.json' $sourceReports
    foreach ($mode in $cases) {
        $info = $sourceReports[$mode]
        $expected = $expectedSources[$mode]
        if (!$info -or $info.mode -cne $expected.mode -or $info.commit -cne $expected.commit -or
            $info.branch -cne $expected.branch -or ($info.repository -replace '\\', '/') -ine $expected.repository -or
            $info.hasLocalChanges -isnot [bool] -or $info.hasLocalChanges -ne $expected.hasLocalChanges) {
            Save-Screen 'p2-10-source-details-missing'
            Stop-Step 'worktree-source-not-reported' 'The Missions response did not describe the chosen source, branch, commit and local state.' -AppFailure
        }
    }
    $rows = @{}
    foreach ($mode in $cases) {
        $title = [regex]::Escape($workers[$mode].title)
        $worker = Wait-Observation {
            Find-GuestProviderControl ('^(?:.*\bSelect )?' + $title + '(?:$| )') 'Hyperlink'
        } 10
        if (!$worker) {
            Save-Screen "p2-10-worker-$mode-unavailable"
            Stop-Step 'worker-conversation-not-observed' 'The delegated worker hyperlink was not visible in Studio.'
        }
        [InstallerBench.GuestUi]::Click((Get-AppWindow), $worker)
        $label = if ($mode -eq 'local') { 'Source from local files' } else { 'Source from a commit' }
        $observed = [Collections.Generic.HashSet[string]]::new()
        $visible = Wait-Observation {
            $anchor = Find-GuestProviderControl ('^' + [regex]::Escape($label) + '(?:$| )') @('Text', 'Group')
            $walk = [Windows.Automation.TreeWalker]::RawViewWalker
            for ($node = $anchor; $node; $node = $walk.GetParent($node)) {
                $current = $node.Current
                if ($current.ControlType.ProgrammaticName -cin @('ControlType.Document', 'ControlType.Window')) { break }
                # Stay inside the small line rather than matching separate regions.
                if ($current.BoundingRectangle.Height -gt 72) { break }
                $children = $node.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition)
                $text = @($children | ForEach-Object {
                    if (!$walk.GetFirstChild($_) -and $_.Current.Name) { $_.Current.Name }
                }) -join ' '
                foreach ($candidate in @($current.Name, $text)) {
                    if (!$candidate -or !$candidate.Contains([string][char]0x00b7)) { continue }
                    $null = $observed.Add($candidate)
                    if (Test-PlanP210SourceRow $candidate $label $expectedSources[$mode]) { return $candidate }
                }
            }
        } 12
        Save-Json "p2-10-source-row-$mode.json" @{
            worker = $workers[$mode]; expected = $expectedSources[$mode]; text = $visible; observed = @($observed | Sort-Object)
        }
        Save-Screen "p2-10-copy-source-$mode"
        if (!$visible) { Stop-Step 'worktree-source-not-visible' 'The complete source line was not observed in the selected worker conversation.' }
        $rows[$mode] = $visible
    }
    End-Step @{ sources = $sourceReports; rows = $rows }
}

function Invoke-PlanScenario {
    param($Context)

    Begin-Step 'prepare-copy-source-fixture' -OutsideApp
    $git = (Get-Command git.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
    if (!$git) {
        Save-Json 'p2-10-prerequisites.json' @{ git = 'unavailable'; version = $Context.Version }
        Stop-Step 'git-unavailable' 'P2-10 needs offline Git visible to the app at startup.'
    }
    $source = (Get-Item -LiteralPath $Context.ProjectFolder).FullName
    $fixture = New-PlanP210Fixture $git $source "P2-10-$($Context.AttemptId)"
    Save-Json 'p2-10-source-before.json' $fixture
    End-Step @{ branch = $fixture.before.branch; head = $fixture.before.head; status = $fixture.before.status }

    Begin-Step 'start-offline-missions-actor' -OutsideApp
    $provider = Join-Path $Context.InputDirectory 'guest-p2-10-provider.ps1'
    $setup = Join-Path $Context.InputDirectory 'guest-provider-setup.ps1'
    if (!(Test-Path -LiteralPath $provider -PathType Leaf) -or !(Test-Path -LiteralPath $setup -PathType Leaf)) {
        Save-Json 'p2-10-prerequisites.json' @{ provider = Test-Path -LiteralPath $provider; setup = Test-Path -LiteralPath $setup }
        Stop-Step 'offline-missions-actor-unavailable' 'The staged synthetic provider or F6 connection helper is missing.'
    }
    . $setup
    $wire = Join-Path $Context.WorkDirectory 'p2-10-provider.jsonl'
    $job = Start-Job -ScriptBlock {
        param($File, $Log, $Work, $Attempt)
        & $File -LogPath $Log -ProofDirectory $Work -Attempt $Attempt
    } -ArgumentList $provider, $wire, $Context.WorkDirectory, $Context.AttemptId
    try {
        $ready = Wait-Observation {
            Read-GuestProviderEvents $wire | Where-Object kind -CEQ 'ready' | Select-Object -First 1
        } 10
        if (!$ready -or $ready.baseUrl -cnotmatch '^http://127\.0\.0\.1:[1-9][0-9]{0,4}/v1$') {
            Save-Json 'p2-10-actor-start.json' @{ jobState = $job.State; output = (Receive-Job $job -ErrorAction Continue *>&1 | Out-String) }
            Stop-Step 'offline-missions-provider-not-ready' 'No loopback Responses provider announced readiness.'
        }
        End-Step @{ endpoint = $ready.baseUrl; model = $ready.model }
        Set-GuestProviderConnection $ready.baseUrl $ready.model $wire
        Open-PlanP210Coordinator $Context $ready.model
        Invoke-PlanP210Copies $Context $git $source $fixture $wire
    } finally {
        Stop-Job -Job $job -ErrorAction SilentlyContinue
        Remove-Job -Job $job -Force -ErrorAction SilentlyContinue
        Save-Json 'p2-10-provider-events.json' @{ events = @(Read-GuestProviderEvents $wire) }
    }
}
