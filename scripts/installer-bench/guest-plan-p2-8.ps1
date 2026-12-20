function Test-P28ExactFocus($Target, $Focus) {
    return ($null -ne $Target -and $null -ne $Focus -and $Focus.hasFocus -and
        $Target.runtimeId -and $Target.runtimeId -ceq $Focus.runtimeId -and
        $Target.name -ceq $Focus.name -and $Target.kind -ceq $Focus.kind)
}

function Seek-P28ChangesControl($Focus, $FilesToggle, $ChangesRegion, $Close, $Controls, [string]$LogName) {
    $trace = [Collections.Generic.List[object]]::new()
    $seen = [Collections.Generic.HashSet[string]]::new()
    $key = if (Test-P28ExactFocus $FilesToggle $Focus) { '+{TAB}' }
           elseif (Test-P28ExactFocus $ChangesRegion $Focus) { '{TAB}' }
    $reached = $null
    for ($step = 0; $step -le 8; $step++) {
        $trace.Add(@{ tabCount = $step; focus = $Focus })
        if (Test-P28ExactFocus $Close $Focus) {
            $reached = $Focus
            break
        }
        if (!$key -or $step -eq 8) { break }
        if ($step -gt 0 -and !($Controls | Where-Object { Test-P28ExactFocus $_ $Focus } | Select-Object -First 1)) { break }
        if (!$seen.Add($Focus.runtimeId)) { break }
        Send-P28Key $key
        Start-Sleep -Milliseconds 90
        $Focus = Read-P28Focus
    }
    Save-Json "$LogName.json" @{
        key = $key; target = $Close; trace = $trace.ToArray(); reached = ($null -ne $reached)
    }
    return $reached
}

function Select-P28ScrollAnchor($Rows) {
    for ($i = 1; $i -lt $Rows.Count - 1; $i++) {
        if ($Rows[$i - 1].visible -and !$Rows[$i].visible -and $Rows[$i].keyboardFocusable) {
            return [pscustomobject]@{
                previous = $Rows[$i - 1]
                target = $Rows[$i]
                next = $Rows[$i + 1]
            }
        }
    }
}

function Compare-P28RowPosition($BeforePane, $BeforeRow, $AfterPane, $AfterRow) {
    $tolerance = 3
    $beforeY = if ($BeforePane -and $BeforeRow -and $BeforeRow.visible) { $BeforeRow.y - $BeforePane.y }
    $afterY = if ($AfterPane -and $AfterRow -and $AfterRow.visible) { $AfterRow.y - $AfterPane.y }
    $sameGeometry = $BeforePane -and $AfterPane -and
        [Math]::Abs($AfterPane.height - $BeforePane.height) -le $tolerance -and
        [Math]::Abs($AfterPane.width - $BeforePane.width) -le $tolerance
    $comparable = $sameGeometry -and $BeforeRow -and $BeforeRow.visible -and $AfterRow -and $BeforeRow.name -ceq $AfterRow.name
    [pscustomobject]@{
        beforeRelativeY = $beforeY
        afterRelativeY = $afterY
        comparable = $comparable
        sameGeometry = $sameGeometry
        samePosition = ($comparable -and $null -ne $beforeY -and $null -ne $afterY -and
            [Math]::Abs($afterY - $beforeY) -le $tolerance)
        tolerancePx = $tolerance
    }
}

function Invoke-PlanScenario {
    param($Context)

    function Read-P28Node($Node) {
        if ($null -eq $Node) { return }
        try {
            $info = $Node.Current
            $bounds = $info.BoundingRectangle
            [pscustomobject]@{
                name = $info.Name
                kind = $info.ControlType.ProgrammaticName
                runtimeId = ($Node.GetRuntimeId() -join '.')
                hasFocus = $info.HasKeyboardFocus
                keyboardFocusable = $info.IsEnabled -and $info.IsKeyboardFocusable
                visible = !$info.IsOffscreen -and !$bounds.IsEmpty
                x = $(if (!$bounds.IsEmpty) { $bounds.X })
                y = $(if (!$bounds.IsEmpty) { $bounds.Y })
                width = $(if (!$bounds.IsEmpty) { $bounds.Width })
                height = $(if (!$bounds.IsEmpty) { $bounds.Height })
            }
        } catch [Windows.Automation.ElementNotAvailableException] {}
    }

    function Read-P28Focus {
        Read-P28Node ([Windows.Automation.AutomationElement]::FocusedElement)
    }

    function Send-P28Key([string]$Key) {
        [Windows.Forms.SendKeys]::SendWait($Key)
    }

    function Read-P28FileButtons {
        $pane = Find-Control 'Files' 'Group'
        if (!$pane) { return }
        $group = Read-P28Node $pane
        if (!$group) { return }
        $buttons = [Windows.Automation.PropertyCondition]::new(
            [Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::Button)
        foreach ($node in $pane.FindAll([Windows.Automation.TreeScope]::Descendants, $buttons)) {
            $row = Read-P28Node $node
            if ($row) {
                $center = $row.y + $row.height / 2
                $row.visible = $row.visible -and $center -ge $group.y -and $center -lt ($group.y + $group.height)
                $row
            }
        }
    }

    function Read-P28NamedControls($Group, [string[]]$Names) {
        if (!$Group) { return }
        foreach ($name in $Names) {
            $condition = [Windows.Automation.PropertyCondition]::new(
                [Windows.Automation.AutomationElement]::NameProperty, $name)
            foreach ($node in $Group.FindAll([Windows.Automation.TreeScope]::Descendants, $condition)) {
                $control = Read-P28Node $node
                if ($control -and $control.visible -and
                    $control.kind -in @('ControlType.Button', 'ControlType.TabItem', 'ControlType.Hyperlink') -and
                    $control.keyboardFocusable) { $control }
            }
        }
    }

    function Find-P28File($Name) {
        $rows = @(Read-P28FileButtons | Where-Object { $_.name -ceq $Name })
        if ($rows.Count -eq 1) { return $rows[0] }
    }

    function Seek-P28Exact($Target, $LogName, [int]$Limit = 100) {
        $trace = [Collections.Generic.List[object]]::new()
        $reached = $null
        for ($step = 0; $step -le $Limit; $step++) {
            $focus = Read-P28Focus
            $trace.Add(@{ tabCount = $step; focus = $focus })
            if (Test-P28ExactFocus $Target $focus) {
                $reached = $focus
                break
            }
            if ($step -lt $Limit) {
                Send-P28Key '{TAB}'
                Start-Sleep -Milliseconds 90
            }
        }
        Save-Json "$LogName.json" @{ target = $Target; trace = $trace.ToArray(); reached = ($null -ne $reached) }
        return $reached
    }

    function Focus-P28Anchor($Selection, $LogName) {
        $previous = Find-P28File $Selection.previous.name
        $target = Find-P28File $Selection.target.name
        if (!$previous -or !$target -or !(Seek-P28Exact $previous "$LogName-from")) {
            Save-Screen "$LogName-blocked"
            Stop-Step 'p2-8-tab-start-unconfirmed' 'The driver could not establish exact keyboard focus on the row immediately before the anchor.'
        }
        Send-P28Key '{TAB}'
        $focused = Wait-Observation {
            $focus = Read-P28Focus
            if (Test-P28ExactFocus (Find-P28File $Selection.target.name) $focus) { $focus }
        } 2
        if (!$focused) {
            $observed = Read-P28Focus
            $next = Find-P28File $Selection.next.name
            Save-Json "$LogName-unreached.json" @{
                previous = $previous; target = $target; next = $next; focused = $observed
                landedOnNext = (Test-P28ExactFocus $next $observed)
            }
            Save-Screen "$LogName-unreached"
            Stop-Step 'p2-8-tab-transition-unconfirmed' 'Tab did not establish exact focus on the anchor during scenario preparation.'
        }
        return $focused
    }

    function Visit-P28ChangesFromFiles([string]$FileName, [string]$LogName) {
        $row = Find-P28File $FileName
        $focus = Read-P28Focus
        Save-Json "$LogName-changes-departure.json" @{ expectedRow = $row; focused = $focus }
        if (!(Test-P28ExactFocus $row $focus)) {
            Save-Screen "$LogName-changes-departure-unqualified"
            Stop-Step 'p2-8-changes-departure-unqualified' 'The qualified Files row did not have exact focus at departure.'
        }
        Send-P28Key '^2'
        if (!(Wait-Observation { if ((Find-Control 'Changes' 'Group') -and (Find-Control 'Files' 'Group')) { $true } })) {
            Save-Screen "$LogName-changes-split-unobserved"
            Stop-Step 'p2-8-changes-split-unobserved' 'Ctrl+2 did not open Changes alongside Files before the focus handoff.'
        }
        Send-P28Key '^1'
        if (!(Wait-Observation { if (!(Find-Control 'Files' 'Group')) { $true } })) {
            Save-Screen "$LogName-files-close-unobserved"
            Stop-Step 'p2-8-files-close-unobserved' 'Ctrl+1 did not close the Files region.'
        }
        $changes = Find-Control 'Changes' 'Group'
        $filesToggle = @(Read-P28NamedControls (Find-Control 'Panes' 'Group') @('Files') |
            Where-Object { $_.kind -eq 'ControlType.Button' })
        $controls = @(Read-P28NamedControls $changes @('Changes', 'Refresh', 'Maximize', 'Close Changes',
            'Initialize Git', 'Install Git', 'Retry'))
        $close = @($controls | Where-Object { $_.name -ceq 'Close Changes' -and $_.kind -eq 'ControlType.Button' })
        $changesRegion = Read-P28Node $changes
        # Release restores the Files bar button as Files closes. The candidate
        # enters Changes on Ctrl+2 and retains that focus as Files closes.
        $origin = if ($filesToggle.Count -eq 1) { $filesToggle[0] }
        $focused = Wait-Observation {
            $focus = Read-P28Focus
            if ((Test-P28ExactFocus $origin $focus) -or (Test-P28ExactFocus $changesRegion $focus) -or
                ($close.Count -eq 1 -and (Test-P28ExactFocus $close[0] $focus))) { $focus }
        } 2
        if (!$focused) { $focused = Read-P28Focus }
        if ($close.Count -ne 1) {
            Save-Json "$LogName-changes-target.json" @{ group = $changesRegion; observed = $controls; focused = $focused }
            Save-Screen "$LogName-changes-target-unqualified"
            Stop-Step 'p2-8-changes-target-unqualified' 'The Changes group did not expose one visible focusable Close Changes button.'
        }
        if (!(Seek-P28ChangesControl $focused $origin $changesRegion $close[0] $controls "$LogName-changes-tab")) {
            Save-Screen "$LogName-changes-focus-unobserved"
            Stop-Step 'p2-8-changes-focus-unobserved' 'The bounded keyboard route from the exact pane landmark did not reach Close Changes.'
        }
        Send-P28Key '^2'
        if (!(Wait-Observation { if (!(Find-Control 'Changes' 'Group')) { $true } })) {
            Save-Screen "$LogName-changes-close-unobserved"
            Stop-Step 'p2-8-changes-close-unobserved' 'Ctrl+2 did not close the Changes region.'
        }
    }

    Begin-Step 'prepare-scrollable-pane-fixture' -OutsideApp
    $folder = [IO.Path]::GetFullPath($Context.ProjectFolder)
    $work = [IO.Path]::GetFullPath($Context.WorkDirectory).TrimEnd('\') + '\'
    if (!$folder.StartsWith($work, [StringComparison]::OrdinalIgnoreCase) -or
        !(Test-Path -LiteralPath $folder -PathType Container)) {
        Stop-Step 'p2-8-project-fixture-missing' 'Expected the synthetic project inside the scenario work directory.'
    }
    $prefix = 'p28-'
    for ($index = 1; $index -le 50; $index++) {
        $name = '{0}{1:D2}.txt' -f $prefix, $index
        [IO.File]::WriteAllText((Join-Path $folder $name), "Synthetic pane row $index")
    }
    End-Step 'Wrote 50 synthetic rows in the scenario project.'

    Begin-Step 'qualify-exact-files-row-from-filter-and-keyboard'
    Save-Screen 'p2-8-studio-start'
    Send-P28Key '^1'
    $filter = Wait-Observation { Find-Control 'Filter files' 'Edit' }
    if (!$filter -or !(Seek-P28Exact (Read-P28Node $filter) 'p2-8-filter-tab')) {
        Save-Screen 'p2-8-filter-focus-unobserved'
        Stop-Step 'p2-8-filter-focus-unobserved' 'The driver could not establish exact keyboard focus on Filter files.'
    }
    Send-P28Key '^a'
    Send-P28Key $prefix
    if (!(Wait-Observation { ([InstallerBench.GuestUi]::Value($filter) -ceq $prefix) })) {
        Save-Screen 'p2-8-filter-keystrokes-unobserved'
        Stop-Step 'p2-8-filter-keystrokes-unobserved' 'Filter files did not reflect the synthetic prefix typed by the driver.'
    }
    $filePattern = '^' + [regex]::Escape($prefix) + '[0-9]{2}\.txt(?:\s|$)'
    $selection = Wait-Observation {
        $rows = @(Read-P28FileButtons | Where-Object { $_.name -match $filePattern })
        Select-P28ScrollAnchor $rows
    } 4
    $fileButtons = @(Read-P28FileButtons)
    Save-Json 'p2-8-qualified-tree.json' @{ filter = $prefix; buttons = $fileButtons; selection = $selection }
    if (!$selection) {
        Save-Screen 'p2-8-scroll-anchor-unqualified'
        Stop-Step 'p2-8-scroll-anchor-unqualified' 'No eligible offscreen file after a visible neighbor was found in the filtered UI Automation tree.'
    }
    $before = Focus-P28Anchor $selection 'p2-8-initial-anchor'
    $beforeRow = Wait-Observation {
        $row = Find-P28File $selection.target.name
        if ($row -and $row.visible -and (Test-P28ExactFocus $row (Read-P28Focus))) { $row }
    } 3
    $beforePane = Read-P28Node (Find-Control 'Files' 'Group')
    if (!$beforeRow -or !$beforePane) {
        Save-Json 'p2-8-anchor-visibility.json' @{ focus = $before; row = $beforeRow; pane = $beforePane }
        Save-Screen 'p2-8-anchor-not-revealed'
        Stop-Step 'p2-8-anchor-not-revealed' 'Exact focus was observed but the driver could not confirm that the row scrolled into view.'
    }
    $beforeY = $beforeRow.y - $beforePane.y
    Save-Screen 'p2-8-before'
    End-Step @{ focused = $before; paneRelativeY = $beforeY }

    Begin-Step 'return-to-files-and-measure-exact-focus-and-position'
    Visit-P28ChangesFromFiles $selection.target.name 'p2-8-return'
    Send-P28Key '^1'
    $reopenedRow = Wait-Observation { Find-P28File $selection.target.name }
    if (!$reopenedRow) {
        Save-Screen 'p2-8-return-row-unobserved'
        Stop-Step 'p2-8-return-row-unobserved' 'The qualified row was not observable after reopen.'
    }
    $returned = Wait-Observation {
        $focus = Read-P28Focus
        if (Test-P28ExactFocus (Find-P28File $selection.target.name) $focus) { $focus }
    } 4
    if (!$returned) { $returned = Read-P28Focus }
    $reopenedRow = Find-P28File $selection.target.name
    $sameControl = Test-P28ExactFocus $reopenedRow $returned
    $afterPane = Read-P28Node (Find-Control 'Files' 'Group')
    $position = Compare-P28RowPosition $beforePane $beforeRow $afterPane $reopenedRow
    Save-Json 'p2-8-return.json' @{
        version = $Context.Version; visitedPane = 'Changes'; before = $before; after = $returned; expectedRow = $reopenedRow
        beforeRelativeY = $position.beforeRelativeY; afterRelativeY = $position.afterRelativeY
        sameControl = $sameControl; sameGeometry = $position.sameGeometry
        samePosition = $position.samePosition; tolerancePx = $position.tolerancePx
    }
    Save-Screen 'p2-8-after'
    if (!$reopenedRow) {
        Stop-Step 'p2-8-return-row-unconfirmed' 'The driver could not match one exact file row while measuring focus after reopen.'
    }
    End-Step @{ sameControl = $sameControl; samePosition = $position.samePosition; comparable = $position.comparable }

    Begin-Step 'measure-return-when-the-file-control-disappeared'
    # A failed first return must not prevent measuring the missing-row case.
    if (!$sameControl -or !$position.samePosition) {
        Focus-P28Anchor $selection 'p2-8-missing-requalify' | Out-Null
    }
    $neighborBefore = Find-P28File $selection.previous.name
    $paneBeforeRemoval = Read-P28Node (Find-Control 'Files' 'Group')
    if (!$neighborBefore -or !$neighborBefore.visible -or !$paneBeforeRemoval) {
        Save-Json 'p2-8-missing-position-unqualified.json' @{ neighbor = $neighborBefore; pane = $paneBeforeRemoval }
        Save-Screen 'p2-8-missing-position-unqualified'
        Stop-Step 'p2-8-missing-position-unqualified' 'The surviving row immediately above the anchor was not visible before removal.'
    }
    Visit-P28ChangesFromFiles $selection.target.name 'p2-8-missing'
    $anchor = ($selection.target.name -split '\s+', 2)[0]
    Move-Item -LiteralPath (Join-Path $folder $anchor) -Destination (Join-Path $work $anchor) -ErrorAction Stop
    Send-P28Key '^1'
    $refreshed = Wait-Observation {
        $names = @(Read-P28FileButtons | ForEach-Object { $_.name })
        if ($names -ccontains $selection.previous.name -and $names -cnotcontains $selection.target.name) { $true }
    }
    if (!$refreshed) {
        Save-Screen 'p2-8-missing-refresh-unobserved'
        Stop-Step 'p2-8-missing-refresh-unobserved' 'The Files pane did not show an updated file tree after reopen.'
    }
    $missingFocus = Wait-Observation {
        $focus = Read-P28Focus
        if (Test-P28ExactFocus (Read-P28Node (Find-Control 'Files' 'Group')) $focus) { $focus }
    } 4
    if (!$missingFocus) { $missingFocus = Read-P28Focus }
    $paneAfterRemoval = Read-P28Node (Find-Control 'Files' 'Group')
    $fallback = Test-P28ExactFocus $paneAfterRemoval $missingFocus
    $neighborAfter = Find-P28File $selection.previous.name
    $positionAfterRemoval = Compare-P28RowPosition $paneBeforeRemoval $neighborBefore $paneAfterRemoval $neighborAfter
    Save-Json 'p2-8-missing.json' @{
        version = $Context.Version; visitedPane = 'Changes'; missing = $anchor; anchorAbsent = $true
        expectedRegion = $paneAfterRemoval
        focused = $missingFocus
        exactRegionFocused = $fallback
        neighborBefore = $neighborBefore; neighborAfter = $neighborAfter
        paneBefore = $paneBeforeRemoval
        position = $positionAfterRemoval
    }
    Save-Screen 'p2-8-missing'
    End-Step @{ exactRegionFocused = $fallback; samePosition = $positionAfterRemoval.samePosition
        comparable = $positionAfterRemoval.comparable }

    Begin-Step 'assess-files-return-from-changes'
    if (!$sameControl) {
        Stop-Step 'p2-8-exact-focus-lost' 'The exact qualified row is exposed after reopen, but it did not receive keyboard focus.' -AppFailure
    }
    if ($position.comparable -and !$position.samePosition) {
        Stop-Step 'p2-8-scroll-position-lost' 'The exact row regained focus but did not return to its visible position in the same pane geometry.' -AppFailure
    }
    if (!$fallback) {
        Stop-Step 'p2-8-files-fallback-lost' 'After the qualified row disappeared, reopening by keyboard did not focus the Files region.' -AppFailure
    }
    if (!$position.comparable) {
        Stop-Step 'p2-8-position-unconfirmed' 'The driver could not identify the same row and pane geometry after reopen.'
    }
    if (!$positionAfterRemoval.comparable) {
        Stop-Step 'p2-8-missing-position-unconfirmed' 'The driver could not identify the surviving row in the same pane geometry after removal.'
    }
    if (!$positionAfterRemoval.samePosition) {
        Stop-Step 'p2-8-missing-scroll-position-lost' 'Files regained focus after the anchor disappeared, but the surviving row did not return to its visible position.' -AppFailure
    }
    End-Step 'Both returns preserved the saved position. Focus returned to the exact row and fell back to Files when that row disappeared.'
}
