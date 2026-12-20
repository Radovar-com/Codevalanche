function Open-P32ActivityConversation($Context) {
    $OutputDirectory = $Context.OutputDirectory
    $projectOptions = "Project options for $($Context.ProjectMarker)"
    Begin-Step 'prepare-p3-2-conversation'
    if (!(Wait-Observation { Find-Control $projectOptions 'Button' })) {
        Save-Screen 'p3-2-project-not-active'
        Stop-Step 'p3-2-project-not-active' 'The expected synthetic project is not active.'
    }
    if ((Find-Control 'Open activity' 'Button') -or (Find-Control 'Close activity' 'Button')) {
        Save-Json 'p3-2-conversation.json' @{ project = $Context.ProjectMarker; conversationObserved = $true }
        End-Step 'Observed the Activity control in a conversation of the expected project.'
        return
    }
    $setup = Join-Path $Context.InputDirectory 'guest-provider-setup.ps1'
    $provider = Join-Path $Context.InputDirectory 'guest-provider-fixture.ps1'
    if (!(Test-Path -LiteralPath $setup -PathType Leaf) -or !(Test-Path -LiteralPath $provider -PathType Leaf)) {
        Save-Screen 'p3-2-project-draft'
        Stop-Step 'p3-2-conversation-fixture-not-staged' 'Stage the F6 loopback helpers to open a saved conversation in Studio.'
    }
    . $setup
    End-Step 'Found the synthetic project and loaded the existing F6 loopback setup.'

    Invoke-GuestWithProviderFixture {
        param($Model, $ProviderLog)
        Begin-Step 'open-p3-2-conversation'
        if (!(Wait-Observation { Find-Control $projectOptions 'Button' })) {
            Stop-Step 'p3-2-project-not-active' 'The expected project is no longer active after the fixture setup.'
        }
        $marker = $Context.AttemptId
        $prompt = "BENCH-SEND-$marker. Return the synthetic reply for the GitLab Activity probe."
        Set-GuestProviderField 'Describe project changes' $prompt
        $sendAt = [DateTimeOffset]::UtcNow
        Use-Control 'Send message' 'Button' 'p3-2-synthetic-send-not-observed'
        $reply = Wait-Observation {
            $witness = Get-GuestProviderWitness @(Read-GuestProviderEvents $ProviderLog) $marker 'send' $Model $prompt "F6REPLY$marker" $sendAt $null
            if ($witness.outcome -ceq 'provider-completed') { $witness }
        } 45
        $anchored = $reply -and (Wait-Observation {
            (Find-Control $projectOptions 'Button') -and (Find-Control "Jump to prompt: $prompt" 'Button') -and
                ((Find-Control 'Open activity' 'Button') -or (Find-Control 'Close activity' 'Button'))
        })
        Save-Json 'p3-2-conversation.json' @{ project = $Context.ProjectMarker; provider = $reply; conversationObserved = [bool]$anchored }
        if (!$anchored) {
            Save-Screen 'p3-2-conversation-unobserved'
            Stop-Step 'p3-2-conversation-unobserved' 'The synthetic reply and Activity control were not both observed in the expected project.'
        }
        End-Step 'Observed a saved synthetic conversation and its Activity control.'
    }
}

function Invoke-PlanScenario {
    param($Context)

    Begin-Step 'prepare-p3-2-gitlab-fixture' -OutsideApp
    $git = Get-Command git.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (!$git) { Stop-Step 'p3-2-git-unavailable' 'Load the offline F6 Git kit before launching the guest app.' }
    $project = [IO.Path]::GetFullPath($Context.ProjectFolder)
    $work = [IO.Path]::GetFullPath($Context.WorkDirectory).TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
    if (!$project.StartsWith($work, [StringComparison]::OrdinalIgnoreCase) -or
        !(Test-Path -LiteralPath $project -PathType Container) -or
        (Test-Path -LiteralPath (Join-Path $project '.git'))) {
        Stop-Step 'p3-2-project-not-clean' 'Expected a fresh synthetic project in the scenario work directory.'
    }
    $fixture = $null
    $previousGlobal = $env:GIT_CONFIG_GLOBAL
    $previousNoSystem = $env:GIT_CONFIG_NOSYSTEM
    function Invoke-P32Git {
        $output = & $git.Source -C $project -c 'user.name=P3-2 Synthetic' -c 'user.email=p3-2@example.invalid' -c 'commit.gpgsign=false' @args
        if ($LASTEXITCODE -ne 0) { throw "P3-2 synthetic Git command failed with exit $LASTEXITCODE." }
        $output
    }
    try {
        . (Join-Path $Context.InputDirectory 'guest-plan-p3-2-fixture.ps1')
        $env:GIT_CONFIG_GLOBAL = Join-Path $Context.WorkDirectory 'p3-2-empty.gitconfig'
        $env:GIT_CONFIG_NOSYSTEM = '1'
        [IO.File]::WriteAllText($env:GIT_CONFIG_GLOBAL, '')
        Invoke-P32Git init --quiet --initial-branch=main --template=
        Invoke-P32Git commit --quiet --allow-empty -m 'P3-2 synthetic base'
        Invoke-P32Git switch --quiet -c 'work/p3-2'
        [IO.File]::WriteAllText((Join-Path $project 'p3-2.txt'), 'Synthetic change for the GitLab contract.')
        Invoke-P32Git add -- p3-2.txt
        Invoke-P32Git commit --quiet -m 'P3-2 synthetic change'
        $branch = Invoke-P32Git branch --show-current
        $head = Invoke-P32Git rev-parse HEAD
        $fixture = Start-P32GitLabFixture $Context.WorkDirectory $head $branch
        Invoke-P32Git remote add origin ($fixture.Origin + '/synthetic/nested/project.git')
        Save-Json 'p3-2-repository.json' @{
            version = $Context.Version; processId = $Context.Process.Id; visitId = $Context.VisitId
            branch = $branch; head = $head; remote = Invoke-P32Git remote get-url origin
            api = $fixture.Origin; source = 'synthetic GitLab API fixture on loopback'
        }
        End-Step 'Created a local Git branch and started the synthetic GitLab API on loopback.'

        Open-P32ActivityConversation $Context
        Begin-Step 'open-p3-2-activity'
        if (!(Find-Control 'Close activity' 'Button')) {
            Use-Control 'Open activity' 'Button' 'p3-2-activity-control-not-observed'
        }
        if (!(Wait-Observation { (Find-Control "Project options for $($Context.ProjectMarker)" 'Button') -and (Find-Control 'Close activity' 'Button') })) {
            Save-Screen 'p3-2-activity-unobserved'
            Stop-Step 'p3-2-activity-not-open' 'Activity did not expose its open-state control.'
        }
        End-Step 'Observed Activity open in the installed application.'

        Begin-Step 'read-p3-2-merge-request'
        $observation = Wait-Observation {
            $mr = (Find-Control 'Synthetic MR for P3-2' 'Text') -or
                (Find-Control 'Synthetic MR for P3-2 !37' 'Button') -or
                (Find-Control 'Synthetic MR for P3-2!37' 'Button')
            $pipeline = Find-Control 'Merge request pipeline' 'Text'
            $running = Find-Control 'Running' 'Text'
            $source = Find-Control $fixture.Origin 'Text'
            if ($mr -and $pipeline -and $running -and $source) {
                [pscustomobject]@{ mr = [bool]$mr; pipeline = [bool]$pipeline; running = [bool]$running; source = [bool]$source }
            }
        } 20
        Save-Json 'p3-2-running.json' @{ observation = $observation; requests = @(Get-P32GitLabEvents $fixture) }
        Save-Screen 'p3-2-activity'
        if (!$observation) {
            Stop-Step 'p3-2-mr-not-observed' 'The GitLab MR, running pipeline and source were not all exposed to UI Automation.'
        }
        End-Step 'Observed the installed app display the synthetic MR, running pipeline and GitLab API origin.'

        Begin-Step 'refresh-p3-2-pipeline-status'
        [IO.File]::WriteAllText($fixture.ModeFile, 'failed')
        Use-Control 'Refresh' 'Button' 'p3-2-refresh-not-observed'
        $failed = Wait-Observation { (Find-Control 'Failed' 'Text') -and !(Find-Control 'Running' 'Text') }
        Save-Json 'p3-2-failed.json' @{ observation = [bool]$failed; requests = @(Get-P32GitLabEvents $fixture) }
        Save-Screen 'p3-2-pipeline-failed'
        if (!$failed) { Stop-Step 'p3-2-pipeline-transition-not-observed' 'The pipeline did not change from Running to Failed in Activity.' }
        End-Step 'Observed the refreshed pipeline status change to Failed.'

        Begin-Step 'refresh-p3-2-empty-and-unavailable'
        [IO.File]::WriteAllText($fixture.ModeFile, 'empty')
        Use-Control 'Refresh' 'Button' 'p3-2-refresh-not-observed'
        $empty = Wait-Observation { Find-Control 'No open GitLab merge request for this branch.' 'Text' }
        Save-Screen 'p3-2-no-open-mr'
        if (!$empty) { Stop-Step 'p3-2-empty-mr-not-observed' 'Activity did not display the empty MR result.' }

        [IO.File]::WriteAllText($fixture.ModeFile, 'unavailable')
        Use-Control 'Refresh' 'Button' 'p3-2-refresh-not-observed'
        $unavailable = Wait-Observation { Find-Control 'GitLab merge request status is unavailable.' 'Text' }
        $events = @(Get-P32GitLabEvents $fixture)
        $finalHead = Invoke-P32Git rev-parse HEAD
        Save-Json 'p3-2-app-and-contract.json' @{
            version = $Context.Version; processId = $Context.Process.Id; head = $head; finalHead = $finalHead
            endpoint = $fixture.Origin; fixture = 'synthetic GitLab API responses'
            observation = $observation; failed = [bool]$failed; empty = [bool]$empty; unavailable = [bool]$unavailable
            requests = $events
        }
        Save-Screen 'p3-2-api-unavailable'
        if (!$unavailable) { Stop-Step 'p3-2-unavailable-not-observed' 'Activity did not report the provider failure.' }
        if ($finalHead -ne $head -or
            !($events | Where-Object { $_.mode -eq 'running' -and $_.route -eq 'detail' -and $_.status -eq '200 OK' }) -or
            !($events | Where-Object { $_.mode -eq 'failed' -and $_.route -eq 'detail' -and $_.status -eq '200 OK' }) -or
            !($events | Where-Object { $_.mode -eq 'empty' -and $_.route -eq 'list' -and $_.status -eq '200 OK' }) -or
            !($events | Where-Object { $_.mode -eq 'unavailable' -and $_.route -eq 'list' -and $_.status -eq '503 Service Unavailable' }) -or
            ($events | Where-Object { $_.credentialHeaderPresent -or $_.route -eq 'unexpected' })) {
            Stop-Step 'p3-2-contract-not-observed' 'The expected read-only API transitions and unchanged local Git HEAD were not all recorded.'
        }
        End-Step 'Observed the distinct empty and unavailable states while local Git retained the same HEAD.'
    } finally {
        if ($fixture) { Stop-P32GitLabFixture $fixture }
        $env:GIT_CONFIG_GLOBAL = $previousGlobal
        $env:GIT_CONFIG_NOSYSTEM = $previousNoSystem
    }
}
