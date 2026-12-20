function Test-P25ProjectPrompt($ProjectOptions, $Prompt) {
    (Find-Control $ProjectOptions 'Button') -and (Find-Control "Jump to prompt: $Prompt" 'Button')
}

function Open-P25ProjectConversation($Context, $ProjectOptions, $Prompt) {
    $OutputDirectory = $Context.OutputDirectory
    Begin-Step 'open-p2-5-conversation'
    if (!(Wait-Observation { Find-Control $projectOptions 'Button' })) {
        Save-Screen 'p2-5-project-not-active'
        Stop-Step 'p2-5-project-not-active' 'The expected synthetic project sidebar was not active.'
    }
    if ((Find-Control 'Open activity' 'Button') -or (Find-Control 'Close activity' 'Button')) {
        $anchored = Wait-Observation { Test-P25ProjectPrompt $ProjectOptions $Prompt } 5
        Save-Json 'p2-5-conversation.json' @{
            project = $Context.ProjectMarker; prompt = $Prompt; reused = $true; conversationObserved = [bool]$anchored
        }
        if (!$anchored) {
            Save-Screen 'p2-5-conversation-unobserved'
            Stop-Step 'p2-5-existing-conversation-unconfirmed' 'Activity was visible, but the exact prompt was not observed in the expected project.'
        }
        End-Step 'Activity is available in the confirmed synthetic conversation.'
        return
    }
    Save-Screen 'p2-5-project-draft'
    End-Step 'The expected project is active, with no Activity control in its current view.'

    Begin-Step 'p2-5-stage-local-conversation-provider' -OutsideApp
    $setup = Join-Path $Context.InputDirectory 'guest-provider-setup.ps1'
    $fixture = Join-Path $Context.InputDirectory 'guest-provider-fixture.ps1'
    if (!(Test-Path -LiteralPath $setup -PathType Leaf) -or !(Test-Path -LiteralPath $fixture -PathType Leaf)) {
        Save-Json 'p2-5-local-provider-prerequisites.json' @{ setup = $setup; fixture = $fixture }
        Stop-Step 'p2-5-local-provider-not-staged' 'Stage the F6 loopback provider setup and fixture to open a saved conversation through Studio.'
    }
    . $setup
    End-Step 'Loaded the existing F6 loopback setup.'

    Invoke-GuestWithProviderFixture {
        param($Model, $ProviderLog)
        Begin-Step 'p2-5-materialize-conversation'
        if (!(Wait-Observation { Find-Control $projectOptions 'Button' })) {
            Save-Screen 'p2-5-project-not-active'
            Stop-Step 'p2-5-project-not-active' 'The expected project was not active after returning from model setup.'
        }
        $marker = $Context.AttemptId
        Set-GuestProviderField 'Describe project changes' $prompt
        $sendAt = [DateTimeOffset]::UtcNow
        Use-Control 'Send message' 'Button' 'p2-5-local-send-not-observed'
        $receipt = Wait-Observation {
            $witness = Get-GuestProviderWitness @(Read-GuestProviderEvents $ProviderLog) $marker 'send' $Model $prompt "F6REPLY$marker" $sendAt $null
            if ($witness.outcome -cne 'provider-pending') { $witness }
        } 45
        if (!$receipt -or $receipt.outcome -cne 'provider-completed') {
            Save-Json 'p2-5-conversation.json' @{ project = $Context.ProjectMarker; prompt = $prompt; provider = $receipt }
            Save-Screen 'p2-5-conversation-unobserved'
            Stop-Step 'p2-5-local-send-not-observed' 'The F6 loopback provider did not complete one matching synthetic prompt.'
        }
        $anchored = Wait-Observation {
            (Test-P25ProjectPrompt $ProjectOptions $Prompt) -and
                ((Find-Control 'Open activity' 'Button') -or (Find-Control 'Close activity' 'Button'))
        } 25
        Save-Json 'p2-5-conversation.json' @{
            project = $Context.ProjectMarker; prompt = $prompt; provider = $receipt; conversationObserved = [bool]$anchored
        }
        if (!$anchored) {
            Save-Screen 'p2-5-conversation-unobserved'
            Stop-Step 'p2-5-conversation-not-materialized' 'Activity and the exact prompt were not both observed in a conversation of the expected project.'
        }
        Save-Screen 'p2-5-conversation-ready'
        End-Step 'Observed the saved conversation and its Activity control in the expected project.'
    }
}

function Invoke-PlanScenario {
    param($Context)

    Begin-Step 'prepare-p2-5-repository' -OutsideApp
    $git = Get-Command git.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    Save-Json 'p2-5-prerequisites.json' @{
        version = $Context.Version
        projectFolder = $Context.ProjectFolder
        git = if ($git) { $git.Source } else { $null }
        expectedSyntheticProvider = 'https://api.github.com, reached by the installed native transport'
    }
    if (!$git) { Stop-Step 'git-unavailable' 'The offline Git kit must be available before the guest app starts.' }
    $project = [IO.Path]::GetFullPath($Context.ProjectFolder)
    $work = [IO.Path]::GetFullPath($Context.WorkDirectory).TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
    if (!$project.StartsWith($work, [StringComparison]::OrdinalIgnoreCase) -or
        !(Test-Path -LiteralPath $project -PathType Container) -or
        (Test-Path -LiteralPath (Join-Path $project '.git'))) {
        Stop-Step 'p2-5-project-not-clean' 'Expected a fresh synthetic project within the scenario work directory.'
    }
    $repo = 'https://github.com/installer-bench-fixture/p2-5-' + [guid]::NewGuid().ToString('N') + '.git'

    function Invoke-P25Git {
        $output = & $git.Source -C $project @args
        if ($LASTEXITCODE -ne 0) { throw "Synthetic Git command failed: $($args -join ' ')" }
        $output
    }
    Invoke-P25Git init --quiet --initial-branch=fixture-p2-5
    Invoke-P25Git -c user.name=InstallerBench -c user.email=fixture@example.invalid commit --quiet --allow-empty -m 'Synthetic PR source'
    Invoke-P25Git remote add origin $repo
    Save-Json 'p2-5-repository.json' @{
        branch = Invoke-P25Git branch --show-current
        head = Invoke-P25Git rev-parse HEAD
        remote = Invoke-P25Git remote get-url origin
        version = $Context.Version
    }
    End-Step 'Created the synthetic local source branch and configured an offline-only PR target.'

    $projectOptions = "Project options for $($Context.ProjectMarker)"
    $prompt = "BENCH-SEND-$($Context.AttemptId). Return the synthetic reply for the Activity probe."
    Open-P25ProjectConversation $Context $projectOptions $prompt

    Begin-Step 'open-p2-5-activity'
    if (!(Find-Control 'Close activity' 'Button')) {
        Use-Control 'Open activity' 'Button' 'activity-control-not-observed'
    }
    if (!(Wait-Observation { (Test-P25ProjectPrompt $projectOptions $prompt) -and (Find-Control 'Close activity' 'Button') })) {
        Save-Screen 'p2-5-activity-unobserved'
        Stop-Step 'activity-not-open' 'The Activity panel did not expose its open-state control in the confirmed synthetic conversation.'
    }
    End-Step 'Observed the Activity panel open on the installed application.'

    Begin-Step 'observe-p2-5-provider-reply'
    $observation = Wait-Observation {
        $next = Find-Control 'Next check' 'Text'
        $old = Find-Control 'Pull request state is unavailable.' 'Text'
        $unavailable = Find-Control 'Pull request status is unavailable.' 'Text'
        if ($next -or $old -or $unavailable) {
            [pscustomobject]@{
                nextCheck = [bool]$next
                legacyUnavailable = [bool]$old
                providerUnavailable = [bool]$unavailable
            }
        }
    } 25
    Save-Json 'p2-5-provider-observation.json' @{
        version = $Context.Version
        processId = $Context.Process.Id
        observation = $observation
        fixture = 'The Git repository is synthetic. The installed GitHub HTTPS transport has no fixture reply in offline Sandbox.'
    }
    Save-Screen 'p2-5-activity'
    if (!$observation) {
        Stop-Step 'p2-5-provider-state-not-observed' 'No current PR state was exposed to UI Automation after opening Activity.'
    }
    if ($observation.legacyUnavailable -and !$observation.nextCheck) {
        Stop-Step 'p2-5-next-check-not-shown' 'The PR state is unavailable and Activity shows no next check.' -AppFailure
    }
    if (!$observation.nextCheck -or !($observation.providerUnavailable -or $observation.legacyUnavailable)) {
        Stop-Step 'p2-5-offline-projection-not-observed' 'The installed application did not expose the missing reply together with the next check.'
    }
    End-Step 'Observed a missing provider reply and the next check in Activity.'

    Begin-Step 'observe-p2-5-synthetic-check-and-review'
    Stop-Step 'p2-5-release-fixture-unavailable' 'The release transport could not supply synthetic check and review facts offline. The missing-reply path is captured separately.'
}
