function New-PlanP16Corpus($Tag) {
    $start = [DateTime]::UtcNow.AddDays(-1)
    $longId = "cwc_p16_long_$Tag"
    $otherId = "cwc_p16_other_$Tag"
    $old = "P16ARCHIVE$Tag"
    $latest = "P16LATEST$Tag"
    $resident = "P16RESIDENT$Tag"
    $other = "P16OTHER$Tag"
    $messages = @(for ($index = 1; $index -le 2000; $index++) {
        $role = if ($index % 2) { 'user' } else { 'assistant' }
        $body = switch ($index) {
            1752 { $old }
            1930 { $resident }
            2000 { $latest }
            default { "Synthetic history message $index from the isolated bench project." }
        }
        @{
            id = "p16-${Tag}-$index"; conversationId = $longId; role = $role; title = $role
            body = $body; createdAt = $start.AddSeconds($index).ToString('o')
        }
    })
    $messages += @{
        id = "p16-${Tag}-other"; conversationId = $otherId; role = 'user'; title = 'user'
        body = $other; createdAt = $start.AddSeconds(1).ToString('o')
    }
    @{
        longId = $longId; otherId = $otherId; old = $old; latest = $latest; other = $other
        resident = $resident; after = "P16AFTER$Tag"
        longTitle = "P16 Long $Tag"; otherTitle = "P16 Control $Tag"
        started = $start.ToString('o'); lastUpdated = $start.AddSeconds(2000).ToString('o')
        messages = $messages
    }
}

function Get-PlanP16Transcript($Corpus) {
    $window = Get-AppWindow
    if ($window -eq [IntPtr]::Zero) { return }
    $snapshot = [InstallerBench.P16Ui]::ReadTranscript($window, @($Corpus.latest, $Corpus.old, $Corpus.resident, $Corpus.after))
    if ($snapshot) {
        $markers = @{}
        foreach ($name in $snapshot.Markers.Keys) {
            $sample = $snapshot.Markers[$name]
            $markers[$name] = @{ resident = $sample.Resident; offset = $sample.Offset; box = if ($null -ne $sample.Offset) { $sample.Box.ToString() } }
        }
        @{ viewport = $snapshot.Viewport.ToString(); markers = $markers }
    }
}

function Test-PlanP16ViewportControls($Snapshot, $Corpus) {
    $Snapshot -and $null -ne $Snapshot.markers[$Corpus.latest].offset -and
        $Snapshot.markers[$Corpus.resident].resident -and $null -eq $Snapshot.markers[$Corpus.resident].offset -and
        !$Snapshot.markers[$Corpus.old].resident -and !$Snapshot.markers[$Corpus.after].resident
}

function Wait-PlanP16StablePosition($Corpus, [switch]$DuringReply, [switch]$AfterReply) {
    $previous = @{ offset = $null; count = 0 }
    Wait-Observation {
        $sample = Get-PlanP16Transcript $Corpus
        $offset = if ($sample) { $sample.markers[$Corpus.old].offset }
        $running = ($DuringReply -or $AfterReply) -and [bool](Find-Control 'Stop generating' 'Button')
        if ($null -eq $offset -or (($DuringReply -or $AfterReply) -and !$sample.markers[$Corpus.after].resident) -or
            ($DuringReply -and !$running) -or ($AfterReply -and $running)) {
            $previous.count = 0
            $previous.offset = $null
            return
        }
        $previous.count = if ($null -ne $previous.offset -and [Math]::Abs($offset - $previous.offset) -le 1) { $previous.count + 1 } else { 1 }
        $previous.offset = $offset
        if ($previous.count -ge 3) { $sample }
    } 20
}

function Open-PlanP16Conversation($Title, $UnobservedCode, $EvidenceName = $UnobservedCode) {
    $row = Wait-Observation {
        $window = Get-AppWindow
        if ($window -eq [IntPtr]::Zero) { return }
        [InstallerBench.P16Ui]::FindLink($window, 'sidebar-tabpanel-tasks', $Title, '')
    } 45
    if (!$row) {
        Save-Screen $EvidenceName
        Stop-Step $UnobservedCode "Expected one enabled sidebar hyperlink for '$Title'."
    }
    [InstallerBench.GuestUi]::Click((Get-AppWindow), $row)
}

function Test-PlanP16RequestId($Id) {
    ($Id -is [int] -or $Id -is [long]) -and $Id -gt 0
}

function Get-PlanP16PromptRunIds($Groups, $ConversationId) {
    # The release anchor replaces the colon in desktop-run-user:<runId> and appends a base-36 digest.
    $pattern = '\Achat-panel-' + [regex]::Escape($ConversationId) +
        '--transcript-message-(?:message-)?desktop-run-user-(?<run>run_[A-Za-z0-9_-]{1,156})-[0-9a-z]{1,7}\z'
    foreach ($group in $Groups) {
        if ($group -cmatch $pattern) { $Matches.run }
    }
}

function Test-PlanP16TimingMs($Value) {
    ($Value -is [int] -or $Value -is [long]) -and $Value -ge 0
}

function Get-PlanP16StartTimingEvidence($TracePath, $ConversationId, $BeforeGroups, $AfterGroups,
    [DateTimeOffset]$SentAt, [DateTimeOffset]$ObservedAt) {
    $evidence = [ordered]@{
        status = 'uia-unavailable'; sendUtc = $SentAt.ToString('o'); sampledUtc = $ObservedAt.ToString('o')
        runId = $null; timing = $null
    }
    if ($null -eq $BeforeGroups -or $null -eq $AfterGroups) { return $evidence }
    $before = @(Get-PlanP16PromptRunIds $BeforeGroups $ConversationId)
    $after = @(Get-PlanP16PromptRunIds $AfterGroups $ConversationId |
        Where-Object { $_ -cnotin $before } | Sort-Object -CaseSensitive -Unique)
    if ($after.Count -ne 1) {
        $evidence.status = if ($after.Count) { 'run-id-ambiguous' } else { 'run-id-not-observed' }
        return $evidence
    }
    $evidence.runId = $after[0]
    if (!(Test-Path -LiteralPath $TracePath -PathType Leaf)) {
        $evidence.status = 'trace-file-not-observed'
        return $evidence
    }

    $wireTime = "yyyy-MM-dd'T'HH:mm:ss.fff'Z'"
    $culture = [Globalization.CultureInfo]::InvariantCulture
    $knownSteps = @(
        'request_checked', 'runs_listed_before', 'conversation_resolved', 'admission_locked', 'replay_checked',
        'busy_and_queue_checked', 'reserved', 'run_started_written', 'prompt_saved', 'replaced_runs_stopped',
        'execute_requested', 'limits_checked', 'worker_dispatched', 'worker_running', 'model_reserved',
        'material_prepared', 'launch_planned', 'actor_launching', 'cli_spawned', 'process_started',
        'handed_to_kept_cli', 'failed_before_process'
    )
    try {
        $rows = @(Get-Content -LiteralPath $TracePath -Encoding UTF8 -ErrorAction Stop | ForEach-Object {
            try { $row = ConvertFrom-Json -InputObject $_ -ErrorAction Stop } catch { return }
            if ($row.runId -isnot [string] -or $row.runId -cne $evidence.runId -or
                $row.step -isnot [string] -or $row.step -cne 'turn_start.timing') { return }
            $time = [DateTimeOffset]::MinValue
            if ($row.time -is [DateTime]) { $time = [DateTimeOffset]$row.time }
            elseif ($row.time -isnot [string] -or ![DateTimeOffset]::TryParseExact($row.time, $wireTime, $culture,
                [Globalization.DateTimeStyles]::AssumeUniversal, [ref]$time)) { return }
            # Release timestamps have millisecond precision.
            $at = $time.ToUnixTimeMilliseconds()
            if ($at -lt $SentAt.ToUnixTimeMilliseconds() -or $at -gt $ObservedAt.ToUnixTimeMilliseconds()) { return }
            $steps = @(foreach ($entry in $row.steps) {
                if ($entry.step -is [string] -and $entry.step -cin $knownSteps -and
                    (Test-PlanP16TimingMs $entry.ms) -and (Test-PlanP16TimingMs $entry.atMs)) {
                    @{ step = $entry.step; ms = $entry.ms; atMs = $entry.atMs }
                }
            })
            if ($steps.Count -and (Test-PlanP16TimingMs $row.totalMs)) {
                @{ timeUtc = $time.UtcDateTime.ToString($wireTime, $culture); totalMs = $row.totalMs; steps = $steps }
            }
        })
    } catch {
        $evidence.status = 'trace-unreadable'
        return $evidence
    }
    if ($rows.Count -ne 1) {
        $evidence.status = if ($rows.Count) { 'timing-ambiguous' } else { 'timing-not-observed' }
        return $evidence
    }
    $evidence.status = 'timing-observed'
    $evidence.timing = $rows[0]
    $evidence
}

function Complete-PlanP16Response($Corpus, $Delivery, $Landed, $ReleasePath, $ProviderLog, $ReleasedAt, $Encoding) {
    Begin-Step 'p16-finish-response'
    $requestId = $Delivery.requestId
    $completionRelease = $null
    $completion = if (Test-PlanP16RequestId $requestId) {
        $completionReleasedAt = [DateTimeOffset]::UtcNow
        $completionRelease = $completionReleasedAt.ToString('o')
        [IO.File]::WriteAllText("$ReleasePath.complete", $completionRelease, $Encoding)
        Wait-Observation {
            Read-GuestProviderEvents $ProviderLog | Where-Object {
                $_.kind -ceq 'response-completed' -and $_.source -ceq 'synthetic-provider' -and
                (Test-PlanP16RequestId $_.requestId) -and $_.requestId -eq $requestId -and $_.attempt -ceq $Delivery.attempt -and
                $_.reply -ceq $Corpus.after -and [DateTimeOffset]$_.atUtc -ge $completionReleasedAt
            } | Select-Object -First 1
        } 15
    }
    $afterReply = if ($completion) { Wait-PlanP16StablePosition $Corpus -AfterReply }
    $last = Get-PlanP16Transcript $Corpus
    Save-Json 'p16-response-after-jump.json' @{
        release = $ReleasedAt.ToString('o'); delivery = $Delivery; landed = $Landed; after = $afterReply; last = $last
        completionRelease = $completionRelease; completion = $completion
    }
    if (!$completion) {
        Stop-Step 'p16-provider-completion-unobserved' "Expected a terminal provider receipt after release for request $($Delivery.requestId)."
    }
    if (!$last -or !$last.markers[$Corpus.after].resident) {
        Stop-Step 'p16-new-content-not-observed' 'The transcript did not expose the unique reply emitted after release.'
    }
    if (!$afterReply -or [Math]::Abs($afterReply.markers[$Corpus.old].offset - $Landed.markers[$Corpus.old].offset) -gt 2) {
        Save-Screen 'p16-position-after-reply'
        Stop-Step 'p16-position-lost-after-reply' 'New content reached the transcript and the old marker moved out of position.' -AppFailure
    }
    End-Step $afterReply
    $afterReply
}

function Invoke-PlanScenario {
    param($Context)

    Begin-Step 'p16-prepare-history' -OutsideApp
    if (!('InstallerBench.P16Ui' -as [type])) {
        $assemblies = @('UIAutomationClient', 'UIAutomationTypes', 'WindowsBase')
        Add-Type -AssemblyName $assemblies
        $references = @([AppDomain]::CurrentDomain.GetAssemblies() | Where-Object { $_.GetName().Name -in $assemblies } |
            Select-Object -ExpandProperty Location)
        Add-Type -LiteralPath (Join-Path $Context.InputDirectory 'guest-plan-p1-6-uia.cs') -ReferencedAssemblies $references
    }
    $profile = [IO.Path]::GetFullPath($Context.ProfileDirectory).TrimEnd('\')
    $work = [IO.Path]::GetFullPath($Context.WorkDirectory).TrimEnd('\')
    $project = [IO.Path]::GetFullPath($Context.ProjectFolder).TrimEnd('\')
    if (!$profile.StartsWith("$work\", [StringComparison]::OrdinalIgnoreCase) -or
        !$project.StartsWith("$work\", [StringComparison]::OrdinalIgnoreCase)) {
        Stop-Step 'p16-isolated-profile-required' 'Expected a synthetic profile and project restricted to WorkDirectory.'
    }
    $pointers = @(Get-ChildItem -LiteralPath $profile -Recurse -File -Filter workspace-root.json |
        Where-Object { $_.Directory.Name -ceq '.creator' } | Where-Object {
            (Get-Content -LiteralPath $_.FullName -Raw | ConvertFrom-Json).rootDir -eq $project
        })
    if ($pointers.Count -ne 1) {
        Save-Json 'p16-fixture-binding.json' @{ count = $pointers.Count; project = $Context.ProjectMarker }
        Stop-Step 'p16-project-binding-not-observed' 'The synthetic profile did not contain one registration for the bench project.'
    }
    $metadata = $pointers[0].Directory.FullName
    $workspaceId = $pointers[0].Directory.Parent.Name
    $manifest = Join-Path $metadata 'workspace.json'
    $conversationFile = Join-Path $metadata 'conversations.json'
    $messageFile = Join-Path $metadata 'conversation-messages.json'
    if ($workspaceId -cnotmatch '^cws_[A-Za-z0-9_-]+$' -or !(Test-Path -LiteralPath $manifest -PathType Leaf) -or
        (Test-Path -LiteralPath $messageFile)) {
        Save-Json 'p16-fixture-binding.json' @{ workspaceId = $workspaceId; hasManifest = (Test-Path -LiteralPath $manifest); hasMessages = (Test-Path -LiteralPath $messageFile) }
        Stop-Step 'p16-empty-store-not-observed' 'Expected the registered synthetic workspace sidecar without a message ledger.'
    }

    $tag = [Guid]::NewGuid().ToString('N').Substring(0, 12).ToUpperInvariant()
    $corpus = New-PlanP16Corpus $tag
    $summaries = @(if (Test-Path -LiteralPath $conversationFile) {
        $existing = Get-Content -LiteralPath $conversationFile -Raw | ConvertFrom-Json
        if ($existing.workspaceId -cne $workspaceId) {
            Stop-Step 'p16-conversation-binding-mismatch' 'The synthetic conversation ledger did not match the registered workspace.'
        }
        $existing.conversations
    })
    $summaries += @(
        @{ id = $corpus.longId; workspaceId = $workspaceId; title = $corpus.longTitle; createdAt = $corpus.started; updatedAt = $corpus.lastUpdated },
        @{ id = $corpus.otherId; workspaceId = $workspaceId; title = $corpus.otherTitle; createdAt = $corpus.started; updatedAt = $corpus.started }
    )
    $encoding = [Text.UTF8Encoding]::new($false)
    [IO.File]::WriteAllText($messageFile, (@{ workspaceId = $workspaceId; messages = $corpus.messages } | ConvertTo-Json -Compress -Depth 8), $encoding)
    [IO.File]::WriteAllText($conversationFile, (@{ workspaceId = $workspaceId; conversations = $summaries } | ConvertTo-Json -Compress -Depth 8), $encoding)
    $seed = @{
        conversation = $corpus.longId; messages = @($corpus.messages | Where-Object conversationId -CEQ $corpus.longId).Count
        oldMarker = $corpus.old; oldOrdinal = 1752; latestMarker = $corpus.latest
        residentControlMarker = $corpus.resident; residentControlOrdinal = 1930
        sha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $messageFile).Hash
    }
    Save-Json 'p16-history-seed.json' $seed
    End-Step $seed
    $null = Restart-PlanApp $Context

    Begin-Step 'p16-open-history'
    Open-PlanP16Conversation $corpus.longTitle 'p16-long-thread-not-observed' 'p16-project-after-seed'
    $initial = Wait-Observation {
        $sample = Get-PlanP16Transcript $corpus
        if ($sample -and $null -ne $sample.markers[$corpus.latest].offset) { $sample }
    }
    Save-Json 'p16-initial-viewport.json' $initial
    if (!(Test-PlanP16ViewportControls $initial $corpus)) {
        Save-Screen 'p16-initial-viewport'
        Stop-Step 'p16-initial-window-not-qualified' 'Expected the newest marker in the viewport, the off-screen control in the transcript UIA tree, and the old marker absent from that tree.'
    }
    End-Step $initial

    Begin-Step 'p16-provider-helper' -OutsideApp
    $providerSetup = Join-Path $Context.InputDirectory 'guest-provider-setup.ps1'
    if (!(Test-Path -LiteralPath $providerSetup -PathType Leaf)) {
        Save-Json 'p16-provider-helper.json' @{ staged = $false; file = 'guest-provider-setup.ps1' }
        Stop-Step 'p16-provider-helper-not-staged' 'The existing offline F6 loopback helper is required.'
    }
    . $providerSetup
    $provider = Join-Path $Context.InputDirectory 'guest-plan-p1-6-provider.ps1'
    $providerLog = Join-Path $Context.OutputDirectory 'p16-provider.jsonl'
    $releasePath = Join-Path $Context.WorkDirectory 'p16-release'
    $job = Start-Job -ScriptBlock { param($File, $Tag, $Log, $Release) & $File $Tag $Log $Release } -ArgumentList $provider, $tag, $providerLog, $releasePath
    try {
        $ready = Wait-Observation { Read-GuestProviderEvents $providerLog | Where-Object kind -CEQ 'ready' | Select-Object -First 1 } 20
        if (!$ready -or $ready.baseUrl -cnotmatch '^http://127\.0\.0\.1:[1-9][0-9]{0,4}/v1$') {
            Save-Json 'p16-provider-start.json' @{ state = [string]$job.State; diagnostics = (Receive-Job $job -ErrorAction Continue 2>&1 | Out-String) }
            Stop-Step 'p16-provider-not-ready' 'The gated synthetic Responses provider did not announce a loopback endpoint.'
        }
        End-Step $ready
        Set-GuestProviderConnection $ready.baseUrl $ready.model $providerLog

        Begin-Step 'p16-hold-response'
        if (!(Wait-Observation { Test-PlanP16ViewportControls (Get-PlanP16Transcript $corpus) $corpus } 10)) {
            Save-Screen 'p16-thread-after-provider-setup'
            Stop-Step 'p16-long-thread-not-active' 'After loopback setup, the long thread was no longer showing its newest marker.'
        }
        $prompt = "P16-$tag. Continue with a synthetic answer."
        $composer = Wait-Observation { Find-Control 'Describe project changes' 'Edit' }
        if (!$composer) { Stop-Step 'p16-composer-not-observed' 'The long thread did not expose an editable composer.' }
        [InstallerBench.GuestUi]::PasteDraft((Get-AppWindow), $composer, $prompt)
        $send = Wait-Observation { Find-Control 'Send message' 'Button' }
        if (!$send) { Stop-Step 'p16-send-not-observed' "Enabled Button 'Send message' was not observed." }
        $beforeSend = [InstallerBench.P16Ui]::ReadPromptGroups((Get-AppWindow), $prompt)
        $sentAt = [DateTimeOffset]::UtcNow
        [InstallerBench.GuestUi]::Click((Get-AppWindow), $send)
        $held = Wait-Observation {
            Read-GuestProviderEvents $providerLog | Where-Object {
                $_.kind -ceq 'response-held' -and $_.attempt -ceq $tag -and (Test-PlanP16RequestId $_.requestId)
            } | Select-Object -First 1
        } 20
        $heldWithStop = $held -and (Find-Control 'Stop generating' 'Button')
        $afterSend = [InstallerBench.P16Ui]::ReadPromptGroups((Get-AppWindow), $prompt)
        $startTiming = Get-PlanP16StartTimingEvidence (Join-Path $profile 'logs/run-trace.log') $corpus.longId $beforeSend $afterSend $sentAt ([DateTimeOffset]::UtcNow)
        Save-Json 'p16-turn-start.json' $startTiming
        if (!$heldWithStop) {
            Save-Screen 'p16-response-not-held'
            Stop-Step 'p16-response-not-held' 'The loopback provider and transcript did not both confirm an open response.'
        }
        End-Step $held

        Begin-Step 'p16-search-unloaded-history'
        # Ctrl+F is also handled by the transcript's find-in-page code, which
        # can prefetch all history. Use the ordinary project search button.
        $searchLabel = 'Search this project' + [char]0x2026
        Use-Control $searchLabel 'Button' 'p16-project-search-not-observed'
        $search = Wait-Observation { Find-Control $searchLabel 'Edit' }
        if (!$search) {
            Save-Screen 'p16-search-field'
            Stop-Step 'p16-search-field-not-observed' 'Project search did not expose the Studio search field.'
        }
        [InstallerBench.GuestUi]::PasteDraft((Get-AppWindow), $search, $corpus.old)
        $hit = Wait-Observation { [InstallerBench.P16Ui]::FindLink((Get-AppWindow), '', $corpus.longTitle, $corpus.old) } 15
        if (!$hit) {
            Save-Screen 'p16-search-result-missing'
            Stop-Step 'p16-body-hit-not-observed' 'Studio did not expose a clickable result with the exact old marker.'
        }
        Save-Screen 'p16-search-result'
        $hitName = $hit.Current.Name
        $beforeClick = Wait-Observation { Get-PlanP16Transcript $corpus } 5
        Save-Json 'p16-before-result.json' @{ transcriptUiAutomation = $beforeClick; historyPageRequest = 'not-observable-in-release-bench' }
        if (!$beforeClick -or !$beforeClick.markers[$corpus.resident].resident -or $beforeClick.markers[$corpus.old].resident) {
            Stop-Step 'p16-old-marker-tree-not-qualified-at-click' 'The transcript UIA tree must still expose the control and omit the old marker just before the search-result click.'
        }
        [InstallerBench.GuestUi]::Click((Get-AppWindow), $hit)
        $landed = Wait-PlanP16StablePosition $corpus
        $last = Get-PlanP16Transcript $corpus
        $running = [bool](Find-Control 'Stop generating' 'Button')
        Save-Json 'p16-search-landing.json' @{ hit = $hitName; beforeClick = $beforeClick; landed = $landed; last = $last; responseActive = $running }
        if (!$landed) {
            Save-Screen 'p16-search-landing-missing'
            if ($last -and $null -ne $last.markers[$corpus.latest].offset -and !(Find-Control $searchLabel 'Edit')) {
                Stop-Step 'p16-result-opened-newest-end' 'The matched result opened its conversation at the newest end without revealing the old marker.' -AppFailure
            }
            Stop-Step 'p16-landing-not-observed' 'The matched result was clicked but the transcript landing could not be confirmed.'
        }
        if (!$running) { Stop-Step 'p16-response-ended-before-landing' 'The old marker appeared after the active response was no longer visible.' }
        if ($landed.markers[$corpus.after].resident) { Stop-Step 'p16-reply-arrived-before-release' 'The controlled reply was already present at landing.' }
        End-Step $landed

        Begin-Step 'p16-response-arrived-after-jump'
        $releasedAt = [DateTimeOffset]::UtcNow
        [IO.File]::WriteAllText($releasePath, $releasedAt.ToString('o'), $encoding)
        $delivery = Wait-Observation {
            Read-GuestProviderEvents $providerLog | Where-Object {
                $_.kind -ceq 'response-delta' -and (Test-PlanP16RequestId $_.requestId) -and $_.requestId -eq $held.requestId -and
                $_.attempt -ceq $tag -and $_.reply -ceq $corpus.after -and [DateTimeOffset]$_.atUtc -ge $releasedAt
            } | Select-Object -First 1
        } 15
        $duringReply = Wait-PlanP16StablePosition $corpus -DuringReply
        $last = Get-PlanP16Transcript $corpus
        $active = [bool](Find-Control 'Stop generating' 'Button')
        Save-Json 'p16-response-during-stream.json' @{ delivery = $delivery; landed = $landed; during = $duringReply; last = $last; active = $active }
        if (!$delivery -or !$last -or !$last.markers[$corpus.after].resident -or !$active) {
            Stop-Step 'p16-stream-delta-unobserved' 'Expected the new text in the transcript while the response was still active.'
        }
        if (!$duringReply -or [Math]::Abs($duringReply.markers[$corpus.old].offset - $landed.markers[$corpus.old].offset) -gt 2) {
            Save-Screen 'p16-position-during-stream'
            Stop-Step 'p16-position-lost-during-stream' 'The active response added new text and the old marker moved out of position.' -AppFailure
        }
        End-Step $duringReply

        $afterReply = Complete-PlanP16Response $corpus $delivery $landed $releasePath $providerLog $releasedAt $encoding

        Begin-Step 'p16-return-to-marker'
        Open-PlanP16Conversation $corpus.otherTitle 'p16-control-thread-not-observed'
        if (!(Wait-Observation { Find-Control $corpus.other 'Text' })) {
            Save-Screen 'p16-control-thread'
            Stop-Step 'p16-control-marker-not-observed' 'The control conversation did not show its own marker.'
        }
        Open-PlanP16Conversation $corpus.longTitle 'p16-return-thread-not-observed'
        $returned = Wait-PlanP16StablePosition $corpus -AfterReply
        $last = Get-PlanP16Transcript $corpus
        Save-Json 'p16-position.json' @{ landed = $landed; afterReply = $afterReply; returned = $returned; last = $last; tolerancePx = 2 }
        if (!$returned -or [math]::Abs($returned.markers[$corpus.old].offset - $landed.markers[$corpus.old].offset) -gt 2) {
            Save-Screen 'p16-return-position'
            if ($last -and $last.markers[$corpus.after].resident) {
                Stop-Step 'p16-reader-position-lost' 'The confirmed thread returned at a different position.' -AppFailure
            }
            Stop-Step 'p16-return-viewport-not-observed' 'Could not confirm the transcript viewport after return.'
        }
        Save-Screen 'p16-verified-viewport'
        End-Step $returned
    } finally {
        Stop-Job $job -ErrorAction SilentlyContinue
        Remove-Job $job -ErrorAction SilentlyContinue
        $providerEvents = @(Read-GuestProviderEvents $providerLog)
        if ($providerEvents.Count) { Save-Json 'p16-provider-events.json' $providerEvents }
    }
}
