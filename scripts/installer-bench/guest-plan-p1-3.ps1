#requires -Version 5.1

function Get-P1StopJournalWitness($Events, $RunId, $StopAt) {
    $run = @($Events | Where-Object runId -CEQ $RunId)
    $requested = $run | Where-Object kind -CEQ 'run.cancel.requested' | Select-Object -First 1
    $confirmed = $run | Where-Object {
        $requested -and $_.kind -ceq 'run.cancelled' -and $_.seq -gt $requested.seq
    } | Select-Object -First 1
    $starts = @($run | Where-Object kind -CEQ 'tool.started')
    $startsAfterClick = if ($StopAt) { @($starts | Where-Object { [DateTimeOffset]$_.ts -ge $StopAt }).Count }
    [pscustomobject]@{
        runId = $RunId
        requestedSeq = if ($requested) { $requested.seq } else { $null }
        requestedAtUtc = if ($requested) { $requested.ts } else { $null }
        confirmedSeq = if ($confirmed) { $confirmed.seq } else { $null }
        confirmedAtUtc = if ($confirmed) { $confirmed.ts } else { $null }
        starts = $starts.Count
        startsAfterClick = $startsAfterClick
        startsAfterRequest = @($starts | Where-Object { $requested -and $_.seq -gt $requested.seq }).Count
    }
}

function Get-P1StopReceiptsAfterClick($Events, $Marker, [DateTimeOffset]$StopAt) {
    @($Events | Where-Object {
        $_.source -ceq 'synthetic-provider' -and $_.kind -ceq 'prompt-received' -and
            $_.attempt -ceq $Marker -and [DateTimeOffset]$_.atUtc -ge $StopAt
    }).Count
}

function Read-P1StopJournal($Path) {
    $headPath = Join-Path (Split-Path -Parent $Path) 'events.head.json'
    try {
        $head = Get-Content -LiteralPath $headPath -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
        if (!$head.eventCount) { return }
        # The writer appends before publishing the head. Ignore the unpublished tail.
        $lines = @(Get-Content -LiteralPath $Path -Encoding UTF8 -TotalCount $head.eventCount -ErrorAction Stop)
        if ($lines.Count -ne $head.eventCount) { return }
        $rows = @(foreach ($line in $lines) { ConvertFrom-Json -InputObject $line -ErrorAction Stop })
        $rows
    } catch {
        # Poll again if the synthetic profile's journal is still being created or published.
    }
}

function Get-P1StopActiveRun($Events, $PriorRunIds, $Folder) {
    $rootRef = 'local:' + $Folder.Replace('/', '\').TrimEnd('\')
    $ids = @($Events | Where-Object {
        $_.kind -ceq 'run.started' -and $_.runId -cnotin $PriorRunIds -and
            ([string]$_.payload.workspace.rootRef).Replace('/', '\').TrimEnd('\') -ieq $rootRef
    } | ForEach-Object runId)
    if ($ids.Count -eq 1) { $ids[0] }
}

function Get-P1StopTerminalCopy($Rows, $Prompt, $RunId) {
    $runPattern = [WildcardPattern]::Escape($RunId)
    $userGroup = "*--transcript-message-message-desktop-run-user-$runPattern-*"
    $durableReplyGroup = "*--transcript-message-message-desktop-run-assistant-$runPattern-*"
    $terminalCopies = 'The run was stopped.', 'The run was stopped before it produced an answer.'
    $inUser = $false
    $matchedPrompt = $false
    $inReply = $false
    foreach ($row in $Rows) {
        $type, $enabled, $name, $id = $row -split "`t", 5
        if ($type -ceq 'ControlType.Group' -and $id -clike '*--transcript-message-*') {
            if ($inReply) { return }
            if ($matchedPrompt) {
                $inReply = $id -clike $durableReplyGroup -or $id -clike '*--transcript-message-desktop-assistant-*'
                if (!$inReply) { return }
            }
            $inUser = $id -clike $userGroup
        } elseif ($type -ceq 'ControlType.Text') {
            if ($inUser -and $name -ceq $Prompt) { $matchedPrompt = $true }
            if ($inReply -and $name -cin $terminalCopies) { return $name }
        }
    }
}

function Invoke-P1StopActiveTurn($Context, $Model, $ProviderLog) {
    $marker = [Guid]::NewGuid().ToString('N').Substring(0, 12).ToUpperInvariant()
    $prompt = "BENCH-STOP-$marker. Hold the synthetic response until Stop."
    $journal = Join-Path $Context.ProfileDirectory 'agent-events-v2/events.jsonl'
    $priorRunIds = @(Read-P1StopJournal $journal | Where-Object kind -CEQ 'run.started' | ForEach-Object runId)

    Begin-Step 'p1-3-active-send'
    $edit = Wait-Observation { Find-Control 'Describe project changes' 'Edit' }
    if (!$edit) { Stop-Step 'composer-not-observed' 'The synthetic project composer was not available.' }
    [InstallerBench.GuestUi]::PasteDraft((Get-AppWindow), $edit, $prompt)
    if (!(Wait-Observation { [InstallerBench.GuestUi]::Value((Find-Control 'Describe project changes' 'Edit')) -ceq $prompt })) {
        Stop-Step 'prompt-not-observed' 'The composer did not contain the exact probe prompt.'
    }
    $send = Wait-Observation { Find-Control 'Send message' 'Button' }
    if (!$send) {
        Save-Screen 'p1-3-send-missing'
        Stop-Step 'send-control-not-observed' 'The enabled Send control did not appear for the synthetic model.'
    }
    $sendAt = [DateTimeOffset]::UtcNow
    [InstallerBench.GuestUi]::Click((Get-AppWindow), $send)
    End-Step @{ marker = $marker; sentAtUtc = $sendAt.ToString('o') }

    Begin-Step 'p1-3-active-barrier'
    $held = Wait-Observation {
        $witness = Get-GuestProviderWitness @(Read-GuestProviderEvents $ProviderLog) $marker 'stop' $Model $prompt $null $sendAt $null
        if ($witness.outcome -cne 'provider-pending') { $witness }
    } 55
    if (!$held -or $held.outcome -cne 'provider-held') {
        Save-Json 'p1-3-active-barrier.json' @{ provider = $held; journalPresent = (Test-Path -LiteralPath $journal) }
        Save-Screen 'p1-3-active-barrier-missing'
        Stop-Step 'active-provider-barrier-not-observed' 'The provider did not hold one matching active turn.'
    }
    $runId = Wait-Observation { Get-P1StopActiveRun @(Read-P1StopJournal $journal) $priorRunIds $Context.ProjectFolder } 5
    if (!$runId) {
        Save-Json 'p1-3-active-barrier.json' @{ provider = $held; journalPresent = (Test-Path -LiteralPath $journal) }
        Stop-Step 'active-journal-run-not-observed' 'The held prompt could not be correlated to one fresh run in this guest project.'
    }
    $stop = Wait-Observation { Find-Control 'Stop generating' 'Button' } 8
    if (!$stop) {
        Save-Screen 'p1-3-stop-missing'
        Stop-Step 'active-stop-control-not-observed' 'Stop generating was not visible while the provider held the turn.'
    }
    Save-Screen 'p1-3-active-before-stop'
    $before = Get-P1StopJournalWitness @(Read-P1StopJournal $journal) $runId
    End-Step @{ provider = $held; native = $before }

    Begin-Step 'p1-3-active-stop'
    $stopAt = [DateTimeOffset]::UtcNow
    [InstallerBench.GuestUi]::Click((Get-AppWindow), $stop)
    $observations = @{
        firstRequest = $null; nativePendingObserved = $false; stoppingVisible = $false; stoppedVisible = $false; stoppedCopy = $null
        native = $null; provider = $null; receiptsAfterClick = $null
    }
    $null = Wait-Observation {
        $events = @(Read-GuestProviderEvents $ProviderLog)
        $native = Get-P1StopJournalWitness @(Read-P1StopJournal $journal) $runId $stopAt
        $observations.native = $native
        if ($native.requestedSeq -and !$observations.firstRequest) { $observations.firstRequest = $native }
        if ($native.requestedSeq -and !$native.confirmedSeq) { $observations.nativePendingObserved = $true }
        $observations.provider = Get-GuestProviderWitness $events $marker 'stop' $Model $prompt $null $sendAt $stopAt
        $observations.receiptsAfterClick = Get-P1StopReceiptsAfterClick $events $marker $stopAt
        $window = Get-AppWindow
        if ($window -ne [IntPtr]::Zero) {
            $rows = [InstallerBench.GuestUi]::Rows($window)
            $names = @($rows | ForEach-Object { ($_ -split "`t", 5)[2] })
            if ($names -cmatch '^Stopping(?:[.… ]|$)') { $observations.stoppingVisible = $true }
            $terminalCopy = Get-P1StopTerminalCopy $rows $prompt $runId
            if ($terminalCopy) {
                $observations.stoppedCopy = $terminalCopy
                $observations.stoppedVisible = $true
            }
        }
        if ($native.confirmedSeq -and $observations.provider.outcome -cne 'provider-pending' -and
            $observations.stoppedVisible) { $true }
    } 45
    $observations.stopClickedAtUtc = $stopAt.ToString('o')
    Save-Json 'p1-3-active-stop.json' $observations
    Save-Screen 'p1-3-active-after-stop'
    if ($before.requestedSeq -or $before.starts -ne 1 -or !$observations.native.confirmedSeq -or
        $observations.native.starts -ne 1 -or $observations.native.startsAfterClick -ne 0 -or
        $observations.native.startsAfterRequest -ne 0 -or
        $observations.provider.outcome -cne 'provider-disconnected' -or $observations.receiptsAfterClick -ne 0) {
        Stop-Step 'active-stop-witness-incomplete' 'The native journal and provider did not agree on one stopped turn.' -AppFailure
    }
    if (!$observations.stoppedVisible) {
        Stop-Step 'active-stop-copy-unobserved' 'The native turn stopped. Review the saved Studio screenshot for the explicit terminal label.'
    }
    End-Step @{ runId = $runId; requestedSeq = $observations.native.requestedSeq; confirmedSeq = $observations.native.confirmedSeq }
}

function Invoke-PlanScenario {
    param($Context)
    $OutputDirectory = $Context.OutputDirectory
    $helper = Join-Path $PSScriptRoot 'guest-provider-setup.ps1'
    if (!(Test-Path -LiteralPath $helper -PathType Leaf)) {
        Begin-Step 'p1-3-provider-helper' -OutsideApp
        Save-Json 'p1-3-prerequisites.json' @{ missing = 'guest-provider-setup.ps1' }
        Stop-Step 'provider-helper-not-staged' 'Stage the F6 provider setup and fixture beside the P1-3 scenario.'
    }
    . $helper
    Invoke-GuestWithProviderFixture {
        param($model, $providerLog)
        Invoke-P1StopActiveTurn $Context $model $providerLog
    }

    Begin-Step 'p1-3-before-handoff'
    Save-Json 'p1-3-before-handoff.json' @{
        version = $Context.Version; attempt = $Context.AttemptId
        lastProvenBarrier = 'active-provider-response'
        missing = 'native-before-handoff-barrier'
        startsAfterStop = $null; receiptsAfterStop = $null
    }
    Stop-Step 'pre-handoff-barrier-unavailable' 'The F6 fixture holds a response only after accepting a prompt. This installer probe cannot hold the native start before handoff.'
}
