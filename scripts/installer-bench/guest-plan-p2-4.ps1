function Write-P24Ledger($Directory, $File, $Document) {
    $path = Join-Path $Directory $File
    $pending = "$path.p2-4"
    [IO.File]::WriteAllText($pending, ($Document | ConvertTo-Json -Depth 8 -Compress), [Text.UTF8Encoding]::new($false))
    if ([IO.File]::Exists($path)) { [IO.File]::Replace($pending, $path, [NullString]::Value) }
    else { [IO.File]::Move($pending, $path) }
}

function New-P24Conversation($workspaceId, $id, $title, $at, $runId) {
    [ordered]@{
        id = $id; workspaceId = $workspaceId; title = $title; titleSource = 'user'
        createdAt = $at; updatedAt = $at; lastRunId = $runId
        lastActivityId = if ($runId) { "event-$id" } else { $null }
        lastActivityOrder = if ($runId) { "$at|1|event-$id" } else { $null }
        readAt = $null
    }
}

function New-P24Pending($workspaceId, $conversationId, $runId, $at) {
    @{
        id = $runId; workspaceId = $workspaceId; createdAt = $at
        request = @{ workspaceId = $workspaceId }
        originalInput = @{ conversationId = $conversationId }
    }
}

function Get-P24Controls($ControlType) {
    $window = Get-AppWindow
    if ($window -eq [IntPtr]::Zero) { return }
    $root = [Windows.Automation.AutomationElement]::FromHandle($window)
    $condition = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::ControlTypeProperty, $ControlType)
    $root.FindAll([Windows.Automation.TreeScope]::Descendants, $condition)
}

function Get-P24Buttons {
    Get-P24Controls ([Windows.Automation.ControlType]::Button)
}

function Test-P24TaskLinkName($Name, $Title) {
    $label = [regex]::Escape("Select $Title $Title")
    $Name -cmatch "(?:^|\s)$label(?:\s|$)"
}

function Find-P24TaskLink($Title) {
    $links = @(Get-P24Controls ([Windows.Automation.ControlType]::Hyperlink) | Where-Object {
        $info = $_.Current
        $info.IsEnabled -and !$info.IsOffscreen -and (Test-P24TaskLinkName $info.Name $Title)
    })
    if ($links.Count -eq 1) { $links[0] }
}

function Invoke-PlanScenario {
    param($Context)

    Begin-Step 'p2-4-seed-sandbox-inbox' -OutsideApp
    $workRoot = [IO.Path]::GetFullPath($Context.WorkDirectory).TrimEnd('\') + '\'
    $profile = [IO.Path]::GetFullPath($Context.ProfileDirectory)
    $project = [IO.Path]::GetFullPath($Context.ProjectFolder).TrimEnd('\')
    if (!$profile.StartsWith($workRoot, [StringComparison]::OrdinalIgnoreCase) -or
        !$project.StartsWith($workRoot, [StringComparison]::OrdinalIgnoreCase)) {
        Save-Json 'p2-4-fixture.json' @{ version = $Context.Version; isolatedPaths = $false }
        Stop-Step 'p2-4-isolated-paths-missing' 'The project and profile must be inside the disposable scenario workspace.'
    }
    $registry = Join-Path $profile '.creator-workspaces'
    $manifests = @()
    if (Test-Path -LiteralPath $registry -PathType Container) {
        $manifests += @(Get-ChildItem -LiteralPath $registry -Recurse -Filter workspace.json -File |
            Where-Object { $_.Directory.Name -eq '.creator' })
    }
    $localManifest = Join-Path $project '.creator\workspace.json'
    if (Test-Path -LiteralPath $localManifest -PathType Leaf) { $manifests += Get-Item -LiteralPath $localManifest }
    $matchedProjects = @(foreach ($file in $manifests) {
        $entry = Get-Content -LiteralPath $file.FullName -Raw | ConvertFrom-Json
        if ($entry.id -like 'cws_*' -and $entry.rootDir -and $entry.rootDir.TrimEnd('\') -eq $project) {
            [pscustomobject]@{ Id = $entry.id; Directory = $file.Directory.FullName }
        }
    })
    if ($matchedProjects.Count -ne 1) {
        Save-Json 'p2-4-fixture.json' @{ version = $Context.Version; manifestsFound = $manifests.Count; matched = $matchedProjects.Count }
        Stop-Step 'p2-4-project-metadata-unresolved' 'The disposable project did not resolve to one metadata directory.'
    }
    $workspaceId = $matchedProjects[0].Id
    $metadata = $matchedProjects[0].Directory
    $now = [DateTime]::UtcNow
    $clock = { param($minutes) $now.AddMinutes($minutes).ToString('yyyy-MM-ddTHH:mm:ss.fffZ') }
    $homeTitle = 'P24 Inbox home'
    $gap = " $([char]0x2014) "
    $waitingSuffix = $gap + 'Waiting for your answer'
    $failureLabel = 'P24 Failure' + $gap + 'Failed'
    $arrivalLabel = 'P24 New question' + $waitingSuffix
    $anchorTitle = 'P24 Question 26'
    $anchorLabel = $anchorTitle + $waitingSuffix
    $questions = @(0..31 | ForEach-Object {
        $title = 'P24 Question {0:D2}' -f $_
        New-P24Conversation $workspaceId "p24-question-$_" $title (& $clock (-10 - $_)) "p24-run-$_"
    })
    $hostConversation = New-P24Conversation $workspaceId 'p24-home' $homeTitle (& $clock 0) $null
    $pending = @($questions | ForEach-Object { New-P24Pending $workspaceId $_.id $_.lastRunId $_.updatedAt })
    Write-P24Ledger $metadata 'paused-agent-runs.json' @{ workspaceId = $workspaceId; pausedRuns = $pending }
    Write-P24Ledger $metadata 'conversations.json' @{ workspaceId = $workspaceId; conversations = @($hostConversation) + $questions }
    Save-Json 'p2-4-fixture.json' @{ version = $Context.Version; workspaceId = $workspaceId; initialQuestions = $questions.Count; anchor = $anchorTitle }
    End-Step 'Published synthetic run and conversation ledgers in the disposable profile.'

    Begin-Step 'p2-4-open-real-inbox'
    Restart-PlanApp $Context
    $task = Wait-Observation { Find-P24TaskLink $homeTitle } 12
    if (!$task) {
        $projectTab = Find-Control $Context.ProjectMarker 'RadioButton'
        if ($projectTab) { [InstallerBench.GuestUi]::Click((Get-AppWindow), $projectTab) }
        $task = Wait-Observation { Find-P24TaskLink $homeTitle }
    }
    if (!$task) {
        Save-Screen 'p2-4-host-task-missing'
        Stop-Step 'p2-4-fixture-not-observed' 'The seeded host task link was not uniquely visible in the reopened project.'
    }
    [InstallerBench.GuestUi]::Click((Get-AppWindow), $task)
    $open = Wait-Observation {
        $toggle = Find-Control 'Open activity' 'Button'
        if (!$toggle) { $toggle = Find-Control 'Close activity' 'Button' }
        $toggle
    }
    if (!$open) {
        Save-Screen 'p2-4-activity-toggle-missing'
        Stop-Step 'p2-4-activity-not-observed' 'The Activity control was absent after opening the synthetic host conversation.'
    }
    if ($open.Current.Name -eq 'Open activity') { [InstallerBench.GuestUi]::Click((Get-AppWindow), $open) }
    $topLabel = $questions[0].title + $waitingSuffix
    $first = Wait-Observation { Find-Control $topLabel 'Button' } 15
    if (!$first) {
        Save-Json 'p2-4-initial-missing.json' @{
            hostConversationObserved = $true
            activityOpen = [bool](Find-Control 'Close activity' 'Button')
            expectedRow = $topLabel
            activityRows = @(Get-P24Buttons | Where-Object { $_.Current.Name -like "P24*$gap*" } | ForEach-Object { $_.Current.Name })
        }
        Save-Screen 'p2-4-initial-missing'
        if (!(Find-Control 'Close activity' 'Button')) {
            Stop-Step 'p2-4-panel-not-open' 'The Activity panel did not stay open.'
        }
        Stop-Step 'p2-4-inbox-questions-missing' 'Activity opened on the synthetic project, but the known waiting rows were absent.' -AppFailure
    }
    End-Step 'Activity opened and showed a pending question from another conversation.'

    Begin-Step 'p2-4-anchor-and-refresh'
    $anchor = Get-P24Buttons | Where-Object { $_.Current.Name -eq $anchorLabel } | Select-Object -First 1
    if ($anchor) {
        $scroll = $null
        if ($anchor.TryGetCurrentPattern([Windows.Automation.ScrollItemPattern]::Pattern, [ref]$scroll)) { $scroll.ScrollIntoView() }
        $anchor.SetFocus()
    }
    $anchor = Wait-Observation { Find-Control $anchorLabel 'Button' } 8
    if (!$anchor -or !$anchor.Current.HasKeyboardFocus -or (Find-Control $topLabel 'Button')) {
        Save-Screen 'p2-4-anchor-unavailable'
        Stop-Step 'p2-4-scroll-or-focus-unobserved' 'UI Automation could not focus a scrolled row with the first row offscreen.'
    }
    $before = $anchor.Current.BoundingRectangle.Top
    Save-Screen 'p2-4-before-refresh'
    $arrival = New-P24Conversation $workspaceId 'p24-arrival' 'P24 New question' (& $clock 1) 'p24-run-arrival'
    $failure = New-P24Conversation $workspaceId 'p24-failure' 'P24 Failure' (& $clock 2) 'p24-run-failure'
    $failure.lastRunFailed = $true
    $anchorRow = $questions[26]
    $anchorRow.lastRunId = 'p24-replacement-run'
    $pending[26] = New-P24Pending $workspaceId $anchorRow.id $anchorRow.lastRunId $anchorRow.updatedAt
    $pending += New-P24Pending $workspaceId $arrival.id $arrival.lastRunId $arrival.updatedAt
    Write-P24Ledger $metadata 'paused-agent-runs.json' @{ workspaceId = $workspaceId; pausedRuns = $pending }
    Write-P24Ledger $metadata 'conversations.json' @{ workspaceId = $workspaceId; conversations = @($hostConversation) + $questions + @($arrival, $failure) }

    $readRows = { @(Get-P24Buttons | ForEach-Object { $_.Current.Name } | Where-Object { $_ -like "P24*$gap*" }) }
    $null = Wait-Observation {
        $labels = & $readRows
        if ($labels -contains $arrivalLabel -and $labels -contains $failureLabel) { $true }
    } 20
    $actual = @(& $readRows)
    $expected = @($arrivalLabel) + @($questions | ForEach-Object { $_.title + $waitingSuffix }) + @($failureLabel)
    $anchor = Find-Control $anchorLabel 'Button'
    $focused = $null -ne $anchor -and $anchor.Current.HasKeyboardFocus
    $after = if ($anchor) { $anchor.Current.BoundingRectangle.Top } else { $null }
    Save-Json 'p2-4-refresh.json' @{ expected = $expected; observed = $actual; anchor = $anchorLabel; beforeY = $before; afterY = $after; focused = $focused }
    Save-Screen 'p2-4-after-refresh'
    if (($expected -join "|") -cne ($actual -join "|")) {
        Stop-Step 'p2-4-refresh-order' 'The refreshed Activity rows did not put the questions before the new, more recent failure.' -AppFailure
    }
    if (!$focused -or $null -eq $after -or [Math]::Abs($after - $before) -gt 2) {
        Stop-Step 'p2-4-refresh-anchor' 'The selected conversation lost focus or moved in the viewport after refresh.' -AppFailure
    }
    End-Step 'The installed Activity inbox kept order, focus and screen position when incidents changed.'

    Begin-Step 'p2-4-resolve-focused-question'
    $nextLabel = $questions[27].title + $waitingSuffix
    # Keep the list tall enough to preserve the anchor without hitting its bottom.
    $replacement = New-P24Conversation $workspaceId 'p24-replacement' 'P24 Replacement failure' (& $clock -60) 'p24-run-replacement'
    $replacement.lastRunFailed = $true
    Write-P24Ledger $metadata 'conversations.json' @{
        workspaceId = $workspaceId; conversations = @($hostConversation) + $questions + @($arrival, $failure, $replacement)
    }
    $pending = @($pending | Where-Object { $_.originalInput.conversationId -ne $anchorRow.id })
    Write-P24Ledger $metadata 'paused-agent-runs.json' @{ workspaceId = $workspaceId; pausedRuns = $pending }

    $replacementLabel = $replacement.title + $gap + 'Failed'
    $null = Wait-Observation {
        $labels = & $readRows
        if ($labels -notcontains $anchorLabel -and $labels -contains $replacementLabel) { $true }
    } 20
    $labels = @(& $readRows)
    $nextRow = Find-Control $nextLabel 'Button'
    $nextFocused = $null -ne $nextRow -and $nextRow.Current.HasKeyboardFocus
    $nextY = if ($nextRow) { $nextRow.Current.BoundingRectangle.Top } else { $null }
    Save-Json 'p2-4-resolved-anchor.json' @{
        removed = $anchorLabel; expectedNeighbor = $nextLabel; expectedReplacement = $replacementLabel
        observed = $labels; beforeY = $after; afterY = $nextY; focused = $nextFocused
    }
    Save-Screen 'p2-4-resolved-anchor'
    if ($labels -contains $anchorLabel -or $labels -notcontains $replacementLabel) {
        Stop-Step 'p2-4-resolved-refresh' 'Activity did not show the refresh after resolving the focused question.' -AppFailure
    }
    if (!$nextFocused -or $null -eq $nextY -or [Math]::Abs($nextY - $after) -gt 2) {
        Stop-Step 'p2-4-resolved-anchor' 'The next question did not take focus in the same viewport slot.' -AppFailure
    }
    End-Step 'The next question kept the focus and screen position after the selected question was resolved.'
}
