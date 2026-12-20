#requires -Version 5.1

function Open-A36Coordinator($Context, [string]$Project, [string]$Model, [switch]$Enable) {
    Begin-Step "a36-open-$Project"
    if (Find-Control 'Continue as guest' 'Button') {
        Use-Control 'Continue as guest' 'Button' 'a36-guest-session-not-observed'
    }
    $open = Wait-Observation { Find-Control "Open Coordinator for $Project" 'Button' } 5
    if ($open) {
        [InstallerBench.GuestUi]::Click((Get-AppWindow), $open)
    } else {
        $projectContext = [pscustomobject]@{ ProjectMarker = $Project; Process = $Context.Process }
        $toggle = Open-PlanCoordinatorSettings $projectContext 'a36'
        $pattern = $null
        $state = if ($toggle.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern, [ref]$pattern)) {
            $pattern.Current.ToggleState.ToString()
        } else { 'Unreadable' }
        Save-Json "a36-coordinator-state-$($Context.Process.Id)-$Project.json" @{ project = $Project; before = $state }
        switch -CaseSensitive ($state) {
            'Off' {
                if (!$Enable) { Stop-Step 'a36-coordinator-not-enabled' 'The previously enabled Coordinator was Off.' }
                [InstallerBench.GuestUi]::Click((Get-AppWindow), $toggle)
                $enabled = Wait-Observation {
                    if (Find-Control 'Project settings' 'Window') { return }
                    $tab = Find-Control $Project 'TabItem'
                    if (!$tab -or [InstallerBench.GuestUi]::Selected($tab) -ne $true) { return }
                    if (Find-Control 'Pick up recent work' 'Button') {
                        [pscustomobject]@{ entry = $null; observation = 'Coordinator starter' }
                    } else {
                        $entry = Find-Control "Open Coordinator for $Project" 'Button'
                        if ($entry) { [pscustomobject]@{ entry = $entry; observation = 'project Coordinator entry' } }
                    }
                } 20
                if (!$enabled) { Stop-Step 'a36-coordinator-activation-not-observed' 'The selected project did not expose its Coordinator after enabling it.' }
                Save-Json "a36-coordinator-activation-$($Context.Process.Id)-$Project.json" @{ project = $Project; before = 'Off'; after = 'On'; observed = $enabled.observation }
                if ($enabled.entry) { [InstallerBench.GuestUi]::Click((Get-AppWindow), $enabled.entry) }
            }
            'On' {
                $modelLink = Wait-Observation { Find-GuestProviderControl "^Change the coordinator's model:" @('Hyperlink', 'Button') }
                if (!$modelLink) { Stop-Step 'a36-coordinator-reopen-not-observed' 'The enabled Coordinator had no model link in Project settings.' }
                [InstallerBench.GuestUi]::Click((Get-AppWindow), $modelLink)
            }
            default { Stop-Step 'a36-coordinator-state-unreadable' 'Project settings did not expose a definite Off or On Coordinator state.' }
        }
    }
    $null = Select-GuestProviderModel $Model
    End-Step @{ project = $Project; model = $Model }
}

function New-A36SecondProject($Context, $Name) {
    Begin-Step 'a36-create-project-b'
    Use-Control 'New project' 'Button' 'a36-new-project-not-observed'
    Set-GuestProviderField 'Name' $Name
    Use-Control 'Choose a folder to work in. Without one, the project gets a new folder of its own.' 'Button' 'a36-project-folder-action-not-observed'
    $folder = (New-Item -ItemType Directory -Path (Join-Path $Context.WorkDirectory $Name)).FullName
    $field = Wait-Observation { Find-Control $null 'Edit' '1152' }
    if (!$field) { Stop-Step 'a36-folder-field-not-observed' 'The native dialog did not expose the folder field.' }
    [InstallerBench.GuestUi]::SetFolder((Get-AppWindow), $field, $folder)
    if ([InstallerBench.GuestUi]::Value($field) -cne $folder) {
        Stop-Step 'a36-folder-value-not-observed' 'The native dialog did not show the exact second synthetic folder.'
    }
    Use-Control 'Select Folder' 'Button' 'a36-folder-confirmation-not-observed'
    Use-Control 'Create project' 'Button' 'a36-project-create-not-observed'
    if (!(Wait-Observation { Find-Control "Open Coordinator for $Name" 'Button' })) {
        Stop-Step 'a36-project-b-unconfirmed' 'The second project did not expose an independent Coordinator.'
    }
    End-Step @{ project = $Name; folder = $folder }
}

function Get-A36TranscriptRows([IntPtr]$Window) {
    if ($Window -eq [IntPtr]::Zero) { return }
    $root = [Windows.Automation.AutomationElement]::FromHandle($Window)
    $kind = [Windows.Automation.AutomationElement]::ControlTypeProperty
    $article = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::LocalizedControlTypeProperty, 'article')
    $group = [Windows.Automation.PropertyCondition]::new($kind, [Windows.Automation.ControlType]::Group)
    $message = [Windows.Automation.OrCondition]::new($article, $group)
    $textNode = [Windows.Automation.PropertyCondition]::new($kind, [Windows.Automation.ControlType]::Text)
    $button = [Windows.Automation.PropertyCondition]::new($kind, [Windows.Automation.ControlType]::Button)
    $content = [Windows.Automation.OrCondition]::new($textNode, $button)
    $walker = [Windows.Automation.TreeWalker]::RawViewWalker

    foreach ($node in $root.FindAll([Windows.Automation.TreeScope]::Descendants, $message)) {
        try {
            $info = $node.Current
            if ($info.AutomationId -cmatch '^(.+)--transcript-message-.+$') {
                $surface = $Matches[1]
                $id = $info.AutomationId
            } elseif ($info.LocalizedControlType -ceq 'article') {
                $parent = $walker.GetParent($node)
                if (!$parent) { continue }
                $surface = $parent.GetRuntimeId() -join '.'
                $id = $node.GetRuntimeId() -join '.'
            } else { continue }
            if (!$surface -or !$id) { continue }
            $copies = @()
            $forks = 0
            $text = @(
                foreach ($part in $node.FindAll([Windows.Automation.TreeScope]::Descendants, $content)) {
                    $child = $part.Current
                    if ($child.ControlType -eq [Windows.Automation.ControlType]::Text) {
                        $child.Name
                    } elseif ($child.IsEnabled -and !$child.IsOffscreen) {
                        if ($child.Name -ceq 'Copy message') { $copies += $part }
                        if ($child.Name -ceq 'Fork from this message') { $forks++ }
                    }
                }
            )
            $role = if ($copies.Count -eq 1 -and $forks -eq 1) { 'assistant' }
                elseif ($copies.Count -eq 1 -and $forks -eq 0) { 'user' }
                else { 'pending' }
            [pscustomobject]@{
                id = $id; surface = $surface; role = $role; text = $text
                visible = !$info.IsOffscreen; copy = $copies | Select-Object -First 1
            }
        } catch [Windows.Automation.ElementNotAvailableException] {}
    }
}

function Find-A36ReplyRow($Rows, $Before, $Prompt, $Reply) {
    $requests = @($Rows | Where-Object {
        $_.visible -and $_.role -ceq 'user' -and $_.text -ccontains $Prompt -and $_.id -cnotin $Before
    })
    if ($requests.Count -ne 1) { return }
    $request = $requests[0]
    $transcript = @($Rows | Where-Object surface -CEQ $request.surface)
    $next = [array]::IndexOf($transcript, $request) + 1
    if ($next -ge $transcript.Count) { return }
    $response = $transcript[$next]
    if ($response.visible -and $response.role -ceq 'assistant' -and $response.copy -and
        $response.id -cnotin $Before -and $response.text -ccontains $Reply) {
        [pscustomobject]@{ request = $request; reply = $response }
    }
}

function Invoke-A36Turn($Wire, $Marker, $Stage, $Check) {
    Begin-Step "a36-$Stage"
    $edit = Wait-Observation { Find-GuestProviderControl '^(Describe project changes|Describe the goal.)$' @('Edit') }
    if (!$edit) { Stop-Step 'a36-coordinator-composer-not-observed' 'No Coordinator composer was available.' }
    $prompt = "A36 $Marker $Stage"
    [InstallerBench.GuestUi]::PasteDraft((Get-AppWindow), $edit, $prompt)
    if (!(Wait-Observation { [InstallerBench.GuestUi]::Value($edit) -ceq $prompt } 5)) {
        Stop-Step 'a36-draft-not-observed' 'The Coordinator composer did not retain the exact synthetic request.'
    }
    $window = Get-AppWindow
    $before = @(Get-A36TranscriptRows $window | ForEach-Object id)
    Use-Control 'Send message' 'Button' 'a36-send-not-observed'
    $callId = "a36_$($Marker)_$Stage"
    $event = Wait-Observation {
        Read-GuestProviderEvents $Wire | Where-Object {
            $_.stage -ceq $Stage -and ($_.kind -ceq 'missions-tool-missing' -or
                ($_.kind -ceq 'tool-result' -and $_.callId -ceq $callId))
        } | Select-Object -First 1
    } 50
    if (!$event) {
        Save-Json "a36-$Stage-wire.json" @(Read-GuestProviderEvents $Wire)
        Stop-Step 'a36-tool-output-not-observed' 'The local provider did not receive a correlated Missions tool result.'
    }
    Save-Json "a36-$Stage.json" $event
    if ($event.kind -ceq 'missions-tool-missing') {
        Stop-Step 'a36-invoke-not-advertised' 'The Coordinator turn did not offer the Missions invocation tool.'
    }
    if (!(& $Check $event.answer)) {
        Stop-Step "a36-$Stage-mismatch" 'The native tool result differed from the scenario expectation.' -AppFailure
    }
    $exchange = @(Read-GuestProviderEvents $Wire | Where-Object { $_.stage -ceq $Stage -and $_.callId -ceq $callId })
    $call = @($exchange | Where-Object kind -CEQ 'tool-call')
    $results = @($exchange | Where-Object kind -CEQ 'tool-result')
    if ($call.Count -ne 1 -or $results.Count -ne 1 -or $call[0].requestId -ge $event.requestId -or
        -not (($call[0].prompt -split '\r?\n') -ccontains $prompt)) {
        Save-Json "a36-$Stage-exchange-unconfirmed.json" $exchange
        Stop-Step 'a36-exchange-unconfirmed' 'The exact sent prompt and a single tool result could not be correlated.'
    }

    $observed = Wait-Observation {
        if ((Get-AppWindow) -eq $window) {
            $rows = @(Get-A36TranscriptRows $window)
            Find-A36ReplyRow $rows $before $prompt ([string]$event.reply)
        }
    } 20
    if (!$observed) {
        Save-Screen "a36-$Stage-ui-unobserved"
        Stop-Step 'a36-reply-not-observed' 'Studio did not expose a new finished assistant message directly after the sent prompt in the same transcript.'
    }

    $sentinel = [guid]::NewGuid().ToString('N')
    [Windows.Forms.Clipboard]::SetText($sentinel)
    [InstallerBench.GuestUi]::Click($window, $observed.reply.copy)
    $copied = Wait-Observation {
        $text = [Windows.Forms.Clipboard]::GetText()
        if ($text -and $text -cne $sentinel) { $text }
    } 5
    Save-Json "a36-$Stage-transcript.json" @{
        callId = $callId; inputRequestId = $call[0].requestId; resultRequestId = $event.requestId
        window = $window.ToInt64(); transcript = $observed.request.surface; priorMessageIds = $before
        promptId = $observed.request.id; prompt = $prompt; finalAssistantId = $observed.reply.id
        expectedReply = $event.reply; copiedReply = $copied
    }
    if ($copied -cne $event.reply) {
        Stop-Step 'a36-reply-copy-mismatch' 'Copy message on the selected assistant row did not return the exact provider reply.'
    }
    End-Step @{ stage = $Stage; requestId = $event.requestId; messageId = $observed.reply.id }
    $event.answer
}

function Restart-A36App($Context) {
    Begin-Step 'a36-restart'
    $previousId = $Context.Process.Id
    $restart = Restart-PlanApp $Context
    $newId = $Context.Process.Id
    Save-Json 'a36-restart.json' @{
        previousProcessId = $restart.previousProcessId
        restartedProcessId = $restart.restartedProcessId
        observedPreviousProcessId = $previousId
        observedRestartedProcessId = $newId
    }
    if (!($previousId -gt 0) -or !($newId -gt 0) -or $previousId -eq $newId -or
        $restart.previousProcessId -ne $previousId -or $restart.restartedProcessId -ne $newId) {
        Stop-Step 'a36-restart-unconfirmed' 'The restart receipt did not match two distinct positive process IDs from the scenario.'
    }
    End-Step $restart
}

function Invoke-PlanScenario {
    param($Context)
    Begin-Step 'a36-preflight' -OutsideApp
    $setup = Join-Path $Context.InputDirectory 'guest-provider-setup.ps1'
    $settings = Join-Path $Context.InputDirectory 'guest-project-settings.ps1'
    $actor = Join-Path $Context.InputDirectory 'guest-plan-a36-provider.ps1'
    if (!(Test-Path -LiteralPath $setup -PathType Leaf) -or !(Test-Path -LiteralPath $settings -PathType Leaf) -or
        !(Test-Path -LiteralPath $actor -PathType Leaf)) {
        Stop-Step 'a36-fixture-not-staged' 'The shared provider or Project settings helper, or the private A36 actor, is missing.'
    }
    . $setup
    . $settings
    $marker = [guid]::NewGuid().ToString('N').Substring(0, 12)
    $witness = [guid]::NewGuid().ToString('N')
    $wire = Join-Path $Context.WorkDirectory 'a36-provider.jsonl'
    $job = Start-Job -ScriptBlock {
        param($Path, $Log, $Marker, $Witness)
        & $Path -LogPath $Log -Marker $Marker -Witness $Witness
    } -ArgumentList $actor, $wire, $marker, $witness
    try {
        $ready = Wait-Observation {
            if ($job.State -in 'Failed', 'Stopped', 'Completed') {
                Save-Json 'a36-provider-error.json' @{ output = (Receive-Job $job -ErrorAction Continue 2>&1 | Out-String) }
                Stop-Step 'a36-provider-exited' 'The local actor ended before declaring readiness.'
            }
            Read-GuestProviderEvents $wire | Where-Object kind -CEQ 'ready' | Select-Object -First 1
        } 15
        if (!$ready -or $ready.baseUrl -cnotmatch '^http://127\.0\.0\.1:(?!8080/)[1-9][0-9]{0,4}/v1$') {
            Stop-Step 'a36-loopback-not-ready' 'The actor did not declare an eligible loopback endpoint.'
        }
        End-Step @{ model = $ready.model; projectA = $Context.ProjectMarker; scenario = $Context.Scenario }

        Set-GuestProviderConnection $ready.baseUrl $ready.model $wire
        Open-A36Coordinator $Context $Context.ProjectMarker $ready.model -Enable
        $saved = Invoke-A36Turn $wire $marker 'save' {
            param($answer)
            $answer.ok -ceq $true -and $answer.result.id -cmatch '^[a-f0-9]{64}$' -and
                $answer.result.source.conversationId -and $answer.result.source.runId -and
                $answer.result.source.callId -and $answer.result.savedAtMs -gt 0
        }

        Restart-A36App $Context

        Open-A36Coordinator $Context $Context.ProjectMarker $ready.model
        $null = Invoke-A36Turn $wire $marker 'list-a' {
            param($answer)
            $matches = @($answer.results | Where-Object {
                $_.id -ceq $saved.result.id -and $_.title -ceq $saved.result.title -and
                    $_.source.runId -ceq $saved.result.source.runId
            })
            $answer.ok -ceq $true -and $matches.Count -eq 1
        }
        $null = Invoke-A36Turn $wire $marker 'read-a' {
            param($answer)
            $answer.ok -ceq $true -and $answer.result.id -ceq $saved.result.id -and
                $answer.result.content -ceq "Synthetic result $witness" -and
                $answer.result.source.conversationId -ceq $saved.result.source.conversationId -and
                $answer.result.source.runId -ceq $saved.result.source.runId -and
                $answer.result.source.callId -ceq $saved.result.source.callId
        }
        Begin-Step 'a36-confirm-new-turn'
        $readId = "a36_$($marker)_read-a"
        $readCalls = @(Read-GuestProviderEvents $wire | Where-Object {
            $_.kind -ceq 'tool-call' -and $_.stage -ceq 'read-a' -and $_.callId -ceq $readId
        })
        if ($readCalls.Count -ne 1 -or $readCalls[0].prompt.Contains($witness)) {
            Stop-Step 'a36-reuse-prompt-unconfirmed' 'The new read turn must be observed without the artifact witness in its prompt.'
        }
        Save-Json 'a36-new-turn.json' $readCalls[0]
        Save-Screen 'a36-result-reused'
        End-Step @{ requestId = $readCalls[0].requestId }

        $projectB = "A36 isolated $marker"
        New-A36SecondProject $Context $projectB
        Open-A36Coordinator $Context $projectB $ready.model
        $control = Invoke-A36Turn $wire $marker 'save-b' {
            param($answer)
            $answer.ok -ceq $true -and $answer.result.id -cmatch '^[a-f0-9]{64}$' -and
                $answer.result.id -cne $saved.result.id -and $answer.result.source.conversationId -and
                $answer.result.source.conversationId -cne $saved.result.source.conversationId
        }
        $null = Invoke-A36Turn $wire $marker 'list-b' {
            param($answer)
            $answer.ok -ceq $true -and $answer.results -is [array] -and $answer.results.Count -eq 1 -and
                $answer.results[0].id -ceq $control.result.id
        }
        $null = Invoke-A36Turn $wire $marker 'read-b-own' {
            param($answer)
            $answer.ok -ceq $true -and $answer.result.id -ceq $control.result.id -and
                $answer.result.content -ceq "Control result $witness"
        }
        $null = Invoke-A36Turn $wire $marker 'read-b' {
            param($answer)
            $answer.ok -ceq $false -and $answer.code -ceq 'missions_result_not_found' -and
                $null -eq $answer.PSObject.Properties['result']
        }
        Save-Screen 'a36-project-b-denial'
    } finally {
        Stop-Job $job -ErrorAction SilentlyContinue
        Remove-Job $job -ErrorAction SilentlyContinue
    }
}
