#requires -Version 5.1

function Use-A39Control($Pattern, [string[]]$Kinds, $Code) {
    $control = Wait-Observation {
        foreach ($kind in $Kinds) {
            $match = Find-GuestProviderControl $Pattern $kind
            if ($match) { return $match }
        }
    } 12
    if (!$control) { Stop-Step $Code "Control '$Pattern' was not available." }
    [InstallerBench.GuestUi]::Click((Get-AppWindow), $control)
}

function Get-A39UiNodes($Root, $Name, [string[]]$Kinds, [switch]$IncludeOffscreen) {
    if (!$Root) { return }
    $condition = if ($Name) {
        [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, $Name)
    } else {
        $kind = $Kinds[0]
        [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty,
            [Windows.Automation.ControlType]::$kind)
    }
    $roles = @($Kinds | ForEach-Object { "ControlType.$_" })
    try {
        foreach ($node in $Root.FindAll([Windows.Automation.TreeScope]::Descendants, $condition)) {
            try {
                $info = $node.Current
                if ($info.IsEnabled -and $info.ControlType.ProgrammaticName -cin $roles -and
                    ($IncludeOffscreen -or (!$info.IsOffscreen -and $info.BoundingRectangle.Width -gt 0 -and
                        $info.BoundingRectangle.Height -gt 0))) { $node }
            } catch [Windows.Automation.ElementNotAvailableException] {}
        }
    } catch [Windows.Automation.ElementNotAvailableException] {}
}

function Find-A39UiNode($Root, $Name, $Kinds, [switch]$IncludeOffscreen) {
    $nodes = @(Get-A39UiNodes $Root $Name $Kinds -IncludeOffscreen:$IncludeOffscreen)
    if ($nodes.Count -eq 1) { $nodes[0] }
}

function Get-A39UiParent($Node) {
    if ($Node) {
        try { [Windows.Automation.TreeWalker]::RawViewWalker.GetParent($Node) }
        catch [Windows.Automation.ElementNotAvailableException] {}
    }
}

function Get-A39UiFocus { [Windows.Automation.AutomationElement]::FocusedElement }
function Get-A39UiValue($Node) { [InstallerBench.GuestUi]::Value($Node) }
function Invoke-A39UiClick($Node) { [InstallerBench.GuestUi]::Click((Get-AppWindow), $Node) }
function Set-A39UiFocus($Node) { $Node.SetFocus() }
function Invoke-A39UiTypeahead($Key) { [Windows.Forms.SendKeys]::SendWait($Key) }
function Invoke-A39UiNavigationKey($Key) { [Windows.Forms.SendKeys]::SendWait($Key) }
function Invoke-A39UiEnter { [Windows.Forms.SendKeys]::SendWait('{ENTER}') }

function Get-A39ExpandState($Node) {
    $pattern = $null
    try {
        if ($Node.TryGetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pattern)) {
            $pattern.Current.ExpandCollapseState.ToString()
        }
    } catch [Windows.Automation.ElementNotAvailableException] {}
}

function Find-A39Board {
    $picker = Find-Control 'Runs in' 'ComboBox'
    for ($node = (Get-A39UiParent $picker); $node; $node = Get-A39UiParent $node) {
        if ($node.Current.Name -ceq 'Automations') { return $node }
    }
}

function Get-A39ClosedComboValue($Picker) {
    if (!$Picker -or (Get-A39ExpandState $Picker) -cne 'Collapsed') { return }
    # The visible caption is the selected option in the closed Radix trigger.
    $labels = @(Get-A39UiNodes $Picker $null 'Text' -IncludeOffscreen |
        ForEach-Object { $_.Current.Name } | Where-Object { $_ } | Select-Object -Unique)
    if ($labels.Count -eq 1) { $labels[0] }
    if ($labels.Count -eq 0) { Get-A39UiValue $Picker }
}

function Test-A39ComboValue($Picker, [string[]]$Expected) {
    (Get-A39ClosedComboValue $Picker) -cin $Expected
}

function Read-A39ComboValue($Name) {
    # Radix hides the panel from UIA while the list is open. Its old UIA
    # reference can no longer find descendants when the panel reappears.
    $liveBoard = Find-A39Board
    $picker = Find-A39UiNode $liveBoard $Name 'ComboBox' -IncludeOffscreen
    [pscustomobject]@{ Board = $liveBoard; Value = (Get-A39ClosedComboValue $picker) }
}

function Find-A39PopupList($Picker) {
    if ((Get-A39ExpandState $Picker) -cne 'Expanded') { return }
    # Radix portals the listbox and moves focus into it. Limit the lookup to
    # that list in this process, outside the composer's same-named radio.
    for ($node = (Get-A39UiFocus); $node; $node = Get-A39UiParent $node) {
        if ($node.Current.ProcessId -ne $Picker.Current.ProcessId) { return }
        if ($node.Current.ControlType.ProgrammaticName -ceq 'ControlType.List') { return $node }
    }
}

function Find-A39PopupOption($Picker, $Option) {
    Find-A39UiNode (Find-A39PopupList $Picker) $Option 'ListItem'
}

function Read-A39ScheduleFocus($Picker, $Option) {
    $state = [ordered]@{ expanded = (Get-A39ExpandState $Picker); activeList = $false; targetFocused = $false }
    try {
        $focused = (Get-A39UiFocus).Current
        $state.focusName = $focused.Name
        $state.focusRole = $focused.ControlType.ProgrammaticName
        $state.focusProcessId = $focused.ProcessId
        $state.activeList = [bool](Find-A39PopupOption $Picker $Option)
        $state.targetFocused = $state.activeList -and $focused.ProcessId -eq $Picker.Current.ProcessId -and
            $focused.ControlType.ProgrammaticName -ceq 'ControlType.ListItem' -and $focused.Name -ceq $Option
    } catch [Windows.Automation.ElementNotAvailableException] {
        $state.activeList = $false
        $state.sampleError = 'The focused element was replaced during the UIA read.'
    }
    [pscustomobject]$state
}

function Invoke-A39ScheduleSelection($Picker, $Option, $MissingCode, $FocusCode) {
    $trace = [ordered]@{ selector = 'Schedule'; option = $Option; key = 'h'; enterSent = $false }
    try {
        $trace.opened = Wait-Observation {
            $state = Read-A39ScheduleFocus $Picker $Option
            if ($state.activeList) { $state }
        } 12
        if (!$trace.opened) { $trace.opened = Read-A39ScheduleFocus $Picker $Option }
        Save-Screen 'a39-schedule-open'
        $trace.beforeKey = Read-A39ScheduleFocus $Picker $Option
        if (!$trace.beforeKey.activeList) {
            Stop-Step $MissingCode "The active 'Schedule' list did not expose '$Option'."
        }

        Invoke-A39UiTypeahead 'h'
        $trace.afterKey = Wait-Observation {
            $state = Read-A39ScheduleFocus $Picker $Option
            if ($state.targetFocused) { $state }
        } 3
        if (!$trace.afterKey) {
            $trace.afterKey = Read-A39ScheduleFocus $Picker $Option
            Stop-Step $FocusCode "Typeahead did not focus '$Option' in the open 'Schedule' list."
        }
        Save-Screen 'a39-schedule-option-focused'
        $trace.beforeEnter = Read-A39ScheduleFocus $Picker $Option
        if (!$trace.beforeEnter.targetFocused) {
            Stop-Step $FocusCode "Focus left '$Option' before Enter."
        }
        Invoke-A39UiEnter
        $trace.enterSent = $true
    } finally {
        Save-Json 'a39-schedule-focus.json' $trace
    }
}

function Read-A39ModelList($Picker, [string[]]$Labels) {
    try {
        $list = Find-A39PopupList $Picker
        if (!$list) { return }
        $focused = (Get-A39UiFocus).Current
        $names = @(Get-A39UiNodes $list $null 'ListItem' -IncludeOffscreen | ForEach-Object { $_.Current.Name })
        [pscustomobject]@{
            listId = $list.Current.AutomationId
            focusName = $focused.Name
            focusRole = $focused.ControlType.ProgrammaticName
            options = $names
            matches = @($names | Where-Object { ($_ -creplace '\s+Local(?:\s+\u00B7\s+.+)?$', '') -cin $Labels })
        }
    } catch [Windows.Automation.ElementNotAvailableException] {}
}

function Invoke-A39ModelSelection($Picker, [string[]]$Labels, $MissingCode, $FocusCode) {
    $trace = [ordered]@{ selector = 'Model'; expected = $Labels; enterSent = $false; navigation = @() }
    try {
        $trace.opened = Wait-Observation { Read-A39ModelList $Picker $Labels } 12
        Save-Screen 'a39-model-open'
        $list = Read-A39ModelList $Picker $Labels
        if (!$list) { Stop-Step 'a39-model-list-unobserved' 'The active Model list was not observed.' }
        $trace.opened = $list
        if (!$list.matches.Count) { Stop-Step $MissingCode "The active Model list did not offer '$($Labels[0])'." }
        if ($list.matches.Count -ne 1) { Stop-Step 'a39-model-ambiguous' "The active Model list has multiple rows for '$($Labels[0])'." }

        $target = $list.matches[0]
        $targetIndex = [array]::IndexOf($list.options, $target)
        for ($index = 0; $index -le $targetIndex; $index++) {
            $key = if ($index -eq 0) { '{HOME}' } else { '{DOWN}' }
            Invoke-A39UiNavigationKey $key
            $focus = Wait-Observation {
                $state = Read-A39ModelList $Picker $Labels
                if ($state.listId -ceq $list.listId -and $state.focusRole -ceq 'ControlType.ListItem' -and
                    $state.focusName -ceq $list.options[$index]) { $state }
            } 3
            if (!$focus) {
                $trace.failed = Read-A39ModelList $Picker $Labels
                Stop-Step $FocusCode "The Model list did not focus '$($list.options[$index])' after '$key'."
            }
            $trace.navigation += @{ key = $key; focusName = $focus.focusName }
        }
        Save-Screen 'a39-model-option-focused'
        $trace.beforeEnter = Read-A39ModelList $Picker $Labels
        if ($trace.beforeEnter.listId -cne $list.listId -or $trace.beforeEnter.focusRole -cne 'ControlType.ListItem' -or
            $trace.beforeEnter.focusName -cne $target -or $trace.beforeEnter.matches.Count -ne 1 -or
            $trace.beforeEnter.matches[0] -cne $target) {
            Stop-Step $FocusCode "The unique Model row '$target' did not retain focus before Enter."
        }
        Invoke-A39UiEnter
        $trace.enterSent = $true
    } finally {
        Save-Json 'a39-model-focus.json' $trace
    }
}

function Select-A39ComboOption($Board, $Name, [string[]]$Options, $MissingCode, $UnconfirmedCode,
    [switch]$ModelKeyboard, [switch]$ScheduleTypeahead, [string]$FocusCode = 'a39-hourly-option-focus-unconfirmed') {
    $picker = Wait-Observation { Find-A39UiNode $Board $Name 'ComboBox' } 12
    if (!$picker) { Stop-Step $MissingCode "The '$Name' selector was not visible in Automations." }
    if (Test-A39ComboValue $picker $Options) { return $Board }

    Invoke-A39UiClick $picker
    $option = $Options[0]
    if ($ScheduleTypeahead) {
        Invoke-A39ScheduleSelection $picker $option $MissingCode $FocusCode
    } elseif ($ModelKeyboard) {
        Invoke-A39ModelSelection $picker $Options $MissingCode $FocusCode
    } else {
        $item = Wait-Observation { Find-A39PopupOption $picker $option } 12
        if (!$item) { Stop-Step $MissingCode "Option '$Option' was not available in the open '$Name' list." }
        Invoke-A39UiClick $item
    }
    $readback = Wait-Observation {
        $sample = Read-A39ComboValue $Name
        if ($sample.Value -cin $Options) { $sample }
    } 12
    $observed = if ($readback) { $readback.Value } else { (Read-A39ComboValue $Name).Value }
    if ($ModelKeyboard) {
        Save-Json 'a39-model-readback.json' @{ expected = $Options; observed = $observed; confirmed = [bool]$readback }
    }
    if (!$readback) {
        Stop-Step $UnconfirmedCode "The closed '$Name' selector did not show '$Option'. Observed: '$observed'."
    }
    $readback.Board
}

function Open-A39Board([string]$ProjectMarker) {
    if (Find-Control 'Continue as guest' 'Button') {
        Use-Control 'Continue as guest' 'Button' 'a39-guest-unavailable'
    }
    if (!(Find-Control 'Automations' 'Button')) {
        Use-Control 'Home' 'TabItem' 'a39-home-unavailable'
    }
    Use-Control 'Automations' 'Button' 'a39-board-unavailable'
    $board = Wait-Observation { Find-A39Board } 12
    if (!$board) { Stop-Step 'a39-board-scope-unavailable' "The Automations panel and its 'Runs in' selector were not observed." }
    Select-A39ComboOption $board 'Runs in' $ProjectMarker 'a39-project-scope-unavailable' 'a39-project-scope-unconfirmed'
}

function Open-A39HourlyForm($Board, [string]$ProjectMarker, [string]$Model, [string]$Marker) {
    $new = Wait-Observation {
        $button = Find-A39UiNode $Board 'New' 'Button'
        if ($button) { $button } else { Find-A39UiNode $Board 'New automation' 'Button' }
    } 12
    if (!$new) { Stop-Step 'a39-new-unavailable' 'The confirmed Automations panel did not offer a New action.' }
    Invoke-A39UiClick $new

    if (!(Wait-Observation {
        (Find-A39UiNode $Board 'New automation' 'Text') -and
            (Find-A39UiNode $Board 'Name' 'Edit') -and (Find-A39UiNode $Board 'Instructions' 'Edit')
    } 12)) {
        Stop-Step 'a39-new-form-unconfirmed' 'The New automation form with Name and Instructions was not observed in Automations.'
    }
    $Board = Select-A39ComboOption $Board 'Schedule' 'Hourly' 'a39-hourly-unavailable' 'a39-hourly-form-unconfirmed' -ScheduleTypeahead
    Save-Screen 'a39-schedule-selected'
    if (!(Wait-Observation {
        $scope = Find-A39UiNode $Board 'Runs in' 'ComboBox' -IncludeOffscreen
        (Test-A39ComboValue $scope $ProjectMarker) -and (Find-A39UiNode $Board 'At minute' @('Edit', 'Spinner'))
    } 12)) {
        Stop-Step 'a39-hourly-form-unconfirmed' "The selected project and 'At minute' field were not both observed."
    }

    $instructions = "$Marker. Check the synthetic inventory."
    Set-GuestProviderField 'Name' $Marker
    Set-GuestProviderField 'Instructions' $instructions
    $modelLabels = @($Model, "$Model (local)")
    $Board = Select-A39ComboOption $Board 'Model' $modelLabels 'a39-model-unavailable' 'a39-model-unconfirmed' `
        -ModelKeyboard -FocusCode 'a39-model-option-focus-unconfirmed'
    Save-Screen 'a39-model-selected'

    $create = Wait-Observation {
        $scope = Find-A39UiNode $Board 'Runs in' 'ComboBox' -IncludeOffscreen
        $schedule = Find-A39UiNode $Board 'Schedule' 'ComboBox' -IncludeOffscreen
        $modelPicker = Find-A39UiNode $Board 'Model' 'ComboBox' -IncludeOffscreen
        $nameField = Find-A39UiNode $Board 'Name' 'Edit' -IncludeOffscreen
        $instructionsField = Find-A39UiNode $Board 'Instructions' 'Edit' -IncludeOffscreen
        if ((Test-A39ComboValue $scope $ProjectMarker) -and (Test-A39ComboValue $schedule 'Hourly') -and
            (Test-A39ComboValue $modelPicker $modelLabels) -and
            (Get-A39UiValue $nameField) -ceq $Marker -and (Get-A39UiValue $instructionsField) -ceq $instructions -and
            (Find-A39UiNode $Board 'At minute' @('Edit', 'Spinner') -IncludeOffscreen)) {
            Find-A39UiNode $Board 'Create automation' 'Button' -IncludeOffscreen
        }
    } 12
    if (!$create) {
        $pending = (Get-A39UiNodes $Board $null 'Text' -IncludeOffscreen | Where-Object {
            $_.Current.Name -clike 'Still needed:*'
        } | Select-Object -First 1).Current.Name
        Stop-Step 'a39-hourly-form-unconfirmed' "The project and filled Hourly form through 'Create automation' were not all confirmed. $pending"
    }
    Save-Screen 'a39-hourly-form'
    if (!(Find-A39UiNode $Board 'Create automation' 'Button')) {
        Set-A39UiFocus $create
        if (!(Wait-Observation { Find-A39UiNode $Board 'Create automation' 'Button' } 5)) {
            Stop-Step 'a39-hourly-form-footer-unobserved' "The 'Create automation' button could not be brought into view."
        }
        Save-Screen 'a39-hourly-form-footer'
        $minute = Find-A39UiNode $Board 'At minute' @('Edit', 'Spinner') -IncludeOffscreen
        if ($minute) { Set-A39UiFocus $minute }
    }
    Save-Json 'a39-hourly-form.json' @{
        projectMarker = $ProjectMarker; schedule = 'Hourly'; model = $Model; name = $Marker; instructions = $instructions
        controls = @('Name', 'Instructions', 'Model', 'At minute', 'Create automation')
    }
    $Board
}

function Confirm-A39StopConditionField($Board) {
    if (!(Wait-Observation {
        Find-A39UiNode $Board 'Stop condition (optional)' 'Edit' -IncludeOffscreen
    } 10)) {
        Stop-Step 'a39-stop-condition-unobserved' 'The confirmed hourly form did not expose the Stop condition edit in its UI Automation tree.'
    }
}

function Get-A39Due([int]$MinutesFromNow) {
    $due = [DateTimeOffset]::Now.AddMinutes($MinutesFromNow)
    $due.AddTicks(-($due.Ticks % [TimeSpan]::TicksPerMinute))
}

function Open-A39BeforeDue($Context, $Restart, [DateTimeOffset]$Due, [string]$Marker) {
    $board = Open-A39Board $Context.ProjectMarker
    $ready = Wait-Observation {
        $scope = Find-A39UiNode $board 'Runs in' 'ComboBox' -IncludeOffscreen
        (Test-A39ComboValue $scope $Context.ProjectMarker) -and (Find-A39UiNode $board "$Marker active" @('CheckBox', 'Button'))
    } 15
    $appReadyAt = [DateTimeOffset]::UtcNow
    $startedAt = [DateTimeOffset]$Context.Process.StartTime
    $witness = @{
        previousProcessId = $Restart.previousProcessId; restartedProcessId = $Restart.restartedProcessId
        projectMarker = $Context.ProjectMarker; automationMarker = $Marker; automationObserved = [bool]$ready
        startedAt = $startedAt.ToString('o'); appReadyAt = $appReadyAt.ToString('o'); due = $Due.ToString('o')
    }
    Save-Json "a39-restart-before-due-$($Context.Process.Id).json" $witness
    if (!$ready -or $Restart.previousProcessId -eq $Restart.restartedProcessId -or
        $Restart.restartedProcessId -ne $Context.Process.Id -or $appReadyAt -ge $Due -or $startedAt -ge $Due) {
        Stop-Step 'a39-restarted-app-not-ready-before-due' 'The new app process must show the scoped A39 card before the due time.'
    }
    Save-Screen "a39-restart-board-$($Context.Process.Id)"
    $witness
}

function Set-A39Minute([int]$Minute) {
    $field = Wait-Observation { Find-GuestProviderControl '^At minute$' @('Edit', 'Spinner') } 10
    if (!$field) { Stop-Step 'a39-hourly-minute-unavailable' 'The hourly minute field was not visible.' }
    [InstallerBench.GuestUi]::Click((Get-AppWindow), $field)
    [Windows.Forms.SendKeys]::SendWait('^a')
    [Windows.Forms.SendKeys]::SendWait([string]$Minute)
}

function Read-A39State($Context, [string]$Marker) {
    $roots = @($Context.ProjectFolder, $Context.ProfileDirectory)
    foreach ($file in (Get-ChildItem -LiteralPath $roots -Filter 'automations.json' -File -Recurse -Force)) {
        if ($file.Directory.Name -cne 'automations' -or $file.Directory.Parent.Name -cne '.creator') { continue }
        try {
            $definitions = Get-Content -LiteralPath $file.FullName -Raw -Encoding UTF8 | ConvertFrom-Json
            $definition = $definitions | Where-Object { $_.name -ceq $Marker -and $_.workspaceRoot -ieq $Context.ProjectFolder } |
                Select-Object -First 1
            if (!$definition) { continue }
            $runsFile = Join-Path $file.Directory.FullName 'runs.json'
            $runs = if (Test-Path -LiteralPath $runsFile -PathType Leaf) {
                $rows = Get-Content -LiteralPath $runsFile -Raw -Encoding UTF8 | ConvertFrom-Json
                $rows | Where-Object automationId -CEQ $definition.id
            }
            [pscustomobject]@{ definition = $definition; runs = @($runs | Where-Object { $_ }) }
        } catch [System.IO.IOException] {
            # The application may be replacing either ledger.
        }
    }
}

function Confirm-A39VerdictCopy($Expected, $Reason, $Label) {
    $expectedCopy = switch ($Expected) {
        'continue' { "The model chose to continue. $Reason" }
        'invalid' { 'The model returned an invalid decision.' }
        'stop' { "The model chose to stop. $Reason" }
    }
    $visible = Wait-Observation {
        $window = Get-AppWindow
        if ($window -ne [IntPtr]::Zero) {
            $row = [InstallerBench.GuestUi]::Rows($window) | Where-Object { ($_ -split '\t', 5)[2] -ceq $expectedCopy } | Select-Object -First 1
            if ($row) { $true }
        }
    } 15
    Save-Screen "a39-verdict-$Label"
    if (!$visible) {
        Stop-Step "a39-verdict-$Label-copy-unobserved" 'The durable decision was verified, but its exact UI text was not observed.'
    }
}

function Test-A39Receipt($Run, $Request, $Reply, $Prior) {
    if (!$Run.runId -or !$Run.nativeDelivery.deliveryId -or !$Request.requestId -or
        $Reply.requestId -ne $Request.requestId -or !$Run.summary) { return $false }
    $saved = $Run.summary.Replace(([string][char]13 + [char]10), [string][char]10).Trim()
    $receivedMs = ([DateTimeOffset]$Request.atUtc).ToUnixTimeMilliseconds()
    if ($saved -cne $Reply.reply -or $receivedMs -lt ([DateTimeOffset]$Run.startedAt).ToUnixTimeMilliseconds() -or
        $receivedMs -gt ([DateTimeOffset]$Run.finishedAt).ToUnixTimeMilliseconds()) { return $false }
    foreach ($previous in $Prior) {
        if ($previous.runId -ceq $Run.runId -or $previous.deliveryId -ceq $Run.nativeDelivery.deliveryId -or
            $previous.requestId -eq $Request.requestId) { return $false }
    }
    return $true
}

function Test-A39SameStopRun($Run, $Receipt) {
    return ($Run -and $Receipt -and $Run.automationId -ceq $Receipt.automationId -and
        $Run.runId -ceq $Receipt.runId -and $Run.nativeDelivery.deliveryId -ceq $Receipt.deliveryId -and
        $Run.definition.revision -eq $Receipt.revision -and $Run.outcome -ceq 'success' -and
        $Run.stopDecision.decision -ceq 'stop' -and $Run.stopDecision.reason -ceq $Receipt.reason)
}

function Find-A39ReappearedSchedule($State, $Receipt, $Due) {
    if (!$Due -or !$State -or $State.definition.id -cne $Receipt.automationId) { return }
    if (!($State.runs | Where-Object { Test-A39SameStopRun $_ $Receipt } | Select-Object -First 1)) { return }
    $State.runs | Where-Object {
        $_.automationId -ceq $Receipt.automationId -and $_.runId -and $_.runId -cne $Receipt.runId -and
        $_.nativeDelivery.deliveryId -and $_.nativeDelivery.deliveryId -cne $Receipt.deliveryId -and
        $_.triggerFired -cin @('schedule', 'catch_up') -and $_.scheduledFor -and [DateTimeOffset]$_.scheduledFor -eq $Due
    } | Select-Object -First 1
}

function Wait-A39Verdict($Context, $Marker, $LogPath, [int]$Number, $Expected, $Reason, [bool]$Enabled, $Trigger, $Condition, [int]$Timeout, $Prior, $Timing, $StopDue) {
    $observed = @{ raw = $null; rawAt = $null; last = $null; lastAt = $null; lastReadAvailable = $false }
    $isStop = $Expected -ceq 'stop'
    $null = Wait-Observation {
        $candidate = Read-A39State $Context $Marker
        $at = [DateTimeOffset]::UtcNow
        $observed.lastReadAvailable = [bool]$candidate
        if ($candidate) {
            $observed.last = $candidate
            $observed.lastAt = $at.ToString('o')
        }
        $events = @(Read-GuestProviderEvents $LogPath)
        $turns = @($events | Where-Object kind -CEQ 'automation-turn')
        if (!$observed.raw -and $candidate -and $candidate.runs.Count -ge $Number -and
            $turns.Count -ge $Number -and ($isStop -or $candidate.runs[0].outcome -ne 'running')) {
            $request = $turns[$Number - 1]
            $replies = @($events | Where-Object { $_.kind -ceq 'response-completed' -and $_.requestId -eq $request.requestId })
            if ($replies.Count) {
                $run = if ($isStop) {
                    $candidate.runs | Where-Object {
                        $_.outcome -ne 'running' -and (Test-A39Receipt $_ $request $replies[0] $Prior)
                    } | Select-Object -First 1
                } else {
                    $candidate.runs[0]
                }
                if ($run) {
                    $observed.raw = $candidate
                    $observed.rawAt = $at.ToString('o')
                }
                if ($run -and ($replies.Count -ne 1 -or
                    (!$isStop -and ($turns.Count -ne $Number -or $candidate.runs.Count -ne $Number -or
                        !(Test-A39Receipt $run $request $replies[0] $Prior))) -or
                    !$request.prompt.Contains($Condition) -or !$request.prompt.Contains('CODEVALANCHE_AUTOMATION_DECISION') -or
                    $run.outcome -cne 'success' -or $run.triggerFired -cne $Trigger -or
                    $run.stopDecision.decision -cne $Expected -or $run.stopDecision.reason -cne $Reason -or
                    (!$isStop -and $candidate.definition.enabled -ne $Enabled))) {
                    $observed.issue = "a39-run-$Number-mismatch"
                    return $true
                }
                if ($run -and $Timing -and (!$run.scheduledFor -or [DateTimeOffset]$run.scheduledFor -ne [DateTimeOffset]$Timing.due -or
                    [DateTimeOffset]$request.atUtc -lt [DateTimeOffset]$Timing.appReadyAt -or
                    [DateTimeOffset]$request.atUtc -lt [DateTimeOffset]$Timing.due)) {
                    $observed.issue = 'a39-scheduled-time-mismatch'
                    return $true
                }
                if ($run) {
                    $observed.receipt = [pscustomobject]@{ runId = $run.runId; deliveryId = $run.nativeDelivery.deliveryId
                        requestId = $request.requestId; automationId = $run.automationId; revision = $run.definition.revision
                        reason = $Reason; finishedAt = $run.finishedAt }
                    if (!$isStop) { return $true }
                }
            }
        }
        if (!$isStop) { return }
        $receipt = $observed.receipt
        if ($receipt -and ($reappeared = Find-A39ReappearedSchedule $candidate $receipt $StopDue)) {
            $observed.reappeared = $reappeared
            $observed.issue = 'a39-schedule-reappeared'
            return $true
        }
        if ($StopDue -and ($at -ge $StopDue -or ($receipt -and [DateTimeOffset]$receipt.finishedAt -ge $StopDue))) {
            $observed.issue = 'a39-stop-too-late'
            return $true
        }
        # The verdict retains its captured revision. Applying the stop advances
        # the live definition exactly once, as does an explicit disable.
        if ($receipt -and $null -ne $receipt.revision -and $candidate -and
            $candidate.definition.id -ceq $receipt.automationId -and
            $candidate.definition.enabled -eq $false -and $candidate.definition.revision -eq ($receipt.revision + 1) -and
            $candidate.runs.Count -eq $Number -and $turns.Count -eq $Number -and
            (Test-A39SameStopRun $candidate.runs[0] $receipt)) {
            $observed.settledAt = $at.ToString('o')
            return $true
        }
    } $Timeout
    $checkedAt = [DateTimeOffset]::UtcNow
    if (!$observed.issue -and $isStop -and !$observed.settledAt) {
        $observed.issue = if ($StopDue -and $checkedAt -ge $StopDue) { 'a39-stop-too-late' } else { 'a39-stop-recovery-unobserved' }
    }
    Save-Json "a39-run-$Number.json" @{ state = $observed.last; raw = $observed.raw; rawAt = $observed.rawAt
        lastAt = $observed.lastAt; checkedAt = $checkedAt.ToString('o')
        lastReadAvailable = $observed.lastReadAvailable; settledAt = $observed.settledAt
        issue = $observed.issue; receipt = $observed.receipt; reappeared = $observed.reappeared; due = $StopDue
        events = @(Read-GuestProviderEvents $LogPath); processId = $Context.Process.Id }
    switch -CaseSensitive ($observed.issue) {
        'a39-schedule-reappeared' { Stop-Step $observed.issue 'A distinct scheduled delivery reappeared for the same automation at the due time.' -AppFailure }
        'a39-stop-too-late' { Stop-Step $observed.issue 'The same stop and disabled definition were not both observed before the due time.' }
        'a39-stop-recovery-unobserved' { Stop-Step $observed.issue 'The same stop and disabled definition were not both observed within the existing wait.' }
        'a39-scheduled-time-mismatch' { Stop-Step $observed.issue 'The scheduled delivery did not align with the expected term and the new process.' -AppFailure }
    }
    if ($observed.issue) {
        Stop-Step $observed.issue 'The persisted result or active schedule differs from the synthetic decision.' -AppFailure
    }
    if (!$observed.receipt) { Stop-Step "a39-run-$Number-unobserved" 'The provider turn and settled run could not both be observed.' }
    Confirm-A39VerdictCopy $Expected $Reason $Number
    $observed.receipt
}

function Confirm-A39StopAfterRestart($Context, $Marker, $LogPath, $Stop, $Restart, [DateTimeOffset]$Due) {
    $observeThrough = $Due.AddSeconds(75)
    $windowSeconds = [Math]::Max(5, [int][Math]::Ceiling(($observeThrough - [DateTimeOffset]::Now).TotalSeconds) + 5)
    $observed = @{ raw = $null; last = $null; lastAt = $null; through = $false }
    $null = Wait-Observation {
        $candidate = Read-A39State $Context $Marker
        $at = [DateTimeOffset]::UtcNow
        if ($candidate) {
            if (!$observed.raw) { $observed.raw = $candidate }
            $observed.last = $candidate
        }
        $observed.lastReadAvailable = [bool]$candidate
        $observed.lastAt = $at.ToString('o')
        $Context.Process.Refresh()
        if ($Context.Process.HasExited) { return $true }
        if ($candidate -and ($reappeared = Find-A39ReappearedSchedule $candidate $Stop $Due)) {
            $observed.reappeared = $reappeared
            return $true
        }
        if ($at -ge $observeThrough -and $candidate) {
            $observed.through = $true
            return $true
        }
    } $windowSeconds
    $events = @(Read-GuestProviderEvents $LogPath)
    $requests = @($events | Where-Object kind -CEQ 'automation-turn')
    $unexpected = @($events | Where-Object kind -CEQ 'unexpected-request')
    $final = $observed.last
    $sameStop = $final -and $final.definition.id -ceq $Stop.automationId -and (Test-A39SameStopRun $final.runs[0] $Stop)
    if ($observed.reappeared -or ($observed.through -and $sameStop -and
        $final.definition.enabled -eq $true -and $final.definition.revision -in @($Stop.revision, ($Stop.revision + 1)))) {
        $observed.issue = 'a39-schedule-reappeared'
    } elseif (!$observed.through -or $Context.Process.HasExited -or !$sameStop -or
        $final.definition.enabled -ne $false -or $final.definition.revision -ne ($Stop.revision + 1) -or
        $final.runs.Count -ne 3 -or $requests.Count -ne 3 -or $unexpected.Count) {
        $observed.issue = 'a39-stop-recovery-unobserved'
    }
    Save-Json 'a39-restart.json' @{ restart = $Restart; state = $final; raw = $observed.raw; observedUntil = $observed.lastAt
        lastReadAvailable = $observed.lastReadAvailable; requests = $requests; unexpected = $unexpected
        reappeared = $observed.reappeared; issue = $observed.issue; due = $Due.ToString('o'); processExited = $Context.Process.HasExited }
    if ($observed.issue -ceq 'a39-schedule-reappeared') {
        Stop-Step $observed.issue 'The same automation was active again or made a distinct scheduled delivery after restart.' -AppFailure
    }
    if ($observed.issue) {
        Stop-Step $observed.issue 'The same disabled schedule and receipt could not be confirmed at the end of the observation window.'
    }
    $requests.Count
}

function Invoke-PlanScenario {
    param($Context)

    $setup = Join-Path $Context.InputDirectory 'guest-provider-setup.ps1'
    $fixture = Join-Path $Context.InputDirectory 'guest-plan-a39-provider.ps1'
    Begin-Step 'a39-provider' -OutsideApp
    if (!(Test-Path -LiteralPath $setup -PathType Leaf) -or !(Test-Path -LiteralPath $fixture -PathType Leaf)) {
        Stop-Step 'a39-provider-not-staged' 'A39 requires its provider and the standard provider setup helper.'
    }
    . $setup
    $marker = 'A39-' + ([guid]::NewGuid().ToString('N').Substring(0, 12).ToUpperInvariant())
    $condition = "Stop when all synthetic inventory entries for $marker are verified."
    $logPath = Join-Path $Context.OutputDirectory 'a39-provider.jsonl'
    $job = Start-Job -ScriptBlock { param($File, $Log, $Marker) & $File -LogPath $Log -Marker $Marker } -ArgumentList $fixture, $logPath, $marker
    try {
        $ready = Wait-Observation { Read-GuestProviderEvents $logPath | Where-Object kind -CEQ 'ready' | Select-Object -First 1 } 15
        if (!$ready -or $ready.baseUrl -cnotmatch '^http://127\.0\.0\.1:[1-9][0-9]{0,4}/v1$') {
            Stop-Step 'a39-provider-not-ready' 'The synthetic provider did not start on loopback.'
        }
        End-Step @{ model = $ready.model; endpoint = $ready.baseUrl }
        Set-GuestProviderConnection $ready.baseUrl $ready.model $logPath

        Begin-Step 'a39-create-and-continue'
        $board = Open-A39Board $Context.ProjectMarker
        $board = Open-A39HourlyForm $board $Context.ProjectMarker $ready.model $marker
        $firstDue = Get-A39Due 3
        Set-A39Minute $firstDue.Minute
        Confirm-A39StopConditionField $board
        Set-GuestProviderField 'Stop condition (optional)' $condition
        Use-Control 'Create automation' 'Button' 'a39-create-unavailable'
        $created = Wait-Observation { Read-A39State $Context $marker } 15
        if (!$created -or !$created.definition.enabled -or $created.definition.stopCondition -cne $condition -or
            $created.definition.trigger.time -cnotmatch (':0?' + $firstDue.Minute + '$')) {
            Stop-Step 'a39-definition-unobserved' 'The scoped hourly automation and its stop condition were not persisted.'
        }
        Use-Control 'Run now' 'Button' 'a39-first-run-unavailable'
        $first = Wait-A39Verdict $Context $marker $logPath 1 'continue' 'Two entries remain' $true 'manual' $condition 70 @() $null
        End-Step @{ receipt = $first; due = $firstDue.ToString('o') }

        Begin-Step 'a39-restart-and-scheduled-invalid'
        $restart = Open-A39BeforeDue $Context (Restart-PlanApp $Context) $firstDue $marker
        $second = Wait-A39Verdict $Context $marker $logPath 2 'invalid' $null $true 'schedule' $condition 250 @($first) $restart
        End-Step @{ restart = $restart; receipt = $second }

        Begin-Step 'a39-invalid-copy-while-paused'
        $toggle = '^' + [regex]::Escape("$marker active") + '$'
        Use-A39Control $toggle @('CheckBox', 'Button') 'a39-pause-unavailable'
        $paused = Wait-Observation {
            $candidate = Read-A39State $Context $marker
            if ($candidate -and $candidate.definition.enabled -eq $false -and
                $candidate.runs[0].runId -ceq $second.runId -and $candidate.runs[0].stopDecision.decision -ceq 'invalid') { $candidate }
        } 15
        if (!$paused) { Stop-Step 'a39-pause-unobserved' 'The paused definition and its unchanged invalid verdict were not observed.' }
        Save-Json 'a39-invalid-paused.json' $paused
        Confirm-A39VerdictCopy 'invalid' $null 'paused'
        Use-A39Control $toggle @('CheckBox', 'Button') 'a39-resume-unavailable'
        if (!(Wait-Observation { $candidate = Read-A39State $Context $marker; $candidate -and $candidate.definition.enabled } 15)) {
            Stop-Step 'a39-resume-unobserved' 'The schedule did not resume.'
        }
        End-Step @{ receipt = $second; paused = $true }

        Begin-Step 'a39-stop-and-restart'
        Use-Control 'Edit' 'Button' 'a39-edit-unavailable'
        $nextDue = Get-A39Due 3
        Set-A39Minute $nextDue.Minute
        Use-Control 'Save changes' 'Button' 'a39-edit-save-unavailable'
        $updated = Wait-Observation {
            $candidate = Read-A39State $Context $marker
            if ($candidate -and $candidate.definition.enabled -and
                $candidate.definition.trigger.time -cmatch (':0?' + $nextDue.Minute + '$')) { $candidate }
        } 15
        if (!$updated) { Stop-Step 'a39-next-slot-unobserved' 'The next test occurrence was not scheduled.' }

        Use-Control 'Run now' 'Button' 'a39-third-run-unavailable'
        $third = Wait-A39Verdict $Context $marker $logPath 3 'stop' 'All entries verified' $false 'manual' $condition 70 @($first, $second) $null $nextDue
        $restart = Open-A39BeforeDue $Context (Restart-PlanApp $Context) $nextDue $marker
        $requests = Confirm-A39StopAfterRestart $Context $marker $logPath $third $restart $nextDue
        End-Step @{ restart = $restart; receipt = $third; requests = $requests; due = $nextDue.ToString('o') }
    } finally {
        Stop-Job $job -ErrorAction SilentlyContinue
        Remove-Job $job -ErrorAction SilentlyContinue
        if (Test-Path -LiteralPath $logPath -PathType Leaf) { $evidence.Add('a39-provider.jsonl') }
    }
}
