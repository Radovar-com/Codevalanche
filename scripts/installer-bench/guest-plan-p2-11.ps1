#requires -Version 5.1

function Get-P2AttachmentActorWitness($Events, $Prompt, $Attempt, $MimeType, $Sha256) {
    $fromFixture = @($Events | Where-Object source -CEQ 'synthetic-provider')
    $turns = @($fromFixture | Where-Object { $_.kind -ceq 'prompt-received' -and $_.attempt -ceq $Attempt })
    $images = @()
    $outcome = if ($turns.Count -eq 0) { 'actor-prompt-not-observed' }
    elseif ($turns.Count -gt 1) { 'actor-prompt-duplicated' }
    elseif ($turns[0].prompt -cne $Prompt -or !$turns[0].requestId) { 'actor-prompt-mismatch' }
    else {
        $images = @($fromFixture | Where-Object { $_.kind -ceq 'attachment-observed' -and $_.requestId -eq $turns[0].requestId })
        if (!$images.Count) { 'actor-image-not-observed' }
        elseif ($images.Count -ne 1 -or $images[0].mimeType -cne $MimeType -or $images[0].sha256 -ine $Sha256) { 'actor-image-mismatch' }
        else { 'actor-image-matched' }
    }
    [pscustomobject]@{ outcome = $outcome; turns = $turns; images = $images; expectedSha256 = $Sha256 }
}

function New-P2AttachmentImage($Path, $Color) {
    $image = [Drawing.Bitmap]::new(16, 16)
    $graphics = [Drawing.Graphics]::FromImage($image)
    try {
        $graphics.Clear($Color)
        $image.Save($Path, [Drawing.Imaging.ImageFormat]::Png)
    } finally {
        $graphics.Dispose()
        $image.Dispose()
    }
    (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
}

function Find-P2AttachmentComposer {
    Find-Control 'Describe project changes' 'Edit'
}

function Open-P2AttachmentPicker($Context, $Path) {
    $composer = Wait-Observation { Find-P2AttachmentComposer }
    if (!$composer) { Stop-Step 'attachment-composer-missing' 'The synthetic project composer is unavailable.' }
    [InstallerBench.GuestUi]::Click((Get-AppWindow), $composer)
    if (!(Wait-Observation { $composer.Equals([Windows.Automation.AutomationElement]::FocusedElement) } 3)) {
        Stop-Step 'attachment-composer-not-focused' 'The composer did not receive keyboard focus.'
    }
    [Windows.Forms.SendKeys]::SendWait('^u')
    $scope = [Windows.Automation.TreeScope]::Children
    $byProcess = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ProcessIdProperty, [int]$Context.Process.Id)
    $picker = Wait-Observation {
        [Windows.Automation.AutomationElement]::RootElement.FindAll($scope, $byProcess) |
            Where-Object { $_.Current.ClassName -eq '#32770' -and !$_.Current.IsOffscreen } |
            Select-Object -First 1
    } 8
    if (!$picker) { Stop-Step 'attachment-picker-missing' 'Ctrl+U did not open a native file dialog in the app process.' }
    $handle = [IntPtr]$picker.Current.NativeWindowHandle
    $fileField = [InstallerBench.GuestUi]::Find($handle, 'File name:', 'Edit', $null)
    $open = [InstallerBench.GuestUi]::Find($handle, 'Open', 'Button', $null)
    if (!$fileField -or !$open) {
        Stop-Step 'attachment-picker-controls-missing' 'The native file dialog did not expose File name and Open.'
    }
    [InstallerBench.GuestUi]::SetFolder((Get-AppWindow), $fileField, $Path)
    [InstallerBench.GuestUi]::Click((Get-AppWindow), $open)
}

function Find-P2AttachmentIndex($Context, $FileName) {
    foreach ($root in @($Context.ProfileDirectory, $Context.ProjectFolder)) {
        Get-ChildItem -LiteralPath $root -Filter 'index.json' -Recurse -File -ErrorAction SilentlyContinue |
            Where-Object { $_.DirectoryName.EndsWith('\.creator\chat-attachments', [StringComparison]::OrdinalIgnoreCase) } |
            Where-Object { (Get-Content -Raw -LiteralPath $_.FullName | ConvertFrom-Json).attachments.fileName -ccontains $FileName }
    }
}

function Invoke-P2AttachmentTurn($Context, $Model, $ProviderLog) {
    $token = [Guid]::NewGuid().ToString('N').Substring(0, 12).ToUpperInvariant()
    $kept = "kept-$token.png"
    $interrupted = "interrupted-$token.png"
    $keptPath = Join-Path $Context.WorkDirectory $kept
    $interruptedPath = Join-Path $Context.WorkDirectory $interrupted
    Begin-Step 'attachment-fixture' -OutsideApp
    $sha = New-P2AttachmentImage $keptPath ([Drawing.Color]::Blue)
    $otherSha = New-P2AttachmentImage $interruptedPath ([Drawing.Color]::Orange)
    Save-Json 'attachment-fixtures.json' @{ kept = $kept; keptSha256 = $sha; interrupted = $interrupted; interruptedSha256 = $otherSha }
    End-Step 'Generated two distinct PNG images.'

    Begin-Step 'attachment-saved'
    Open-P2AttachmentPicker $Context $keptPath
    if (!(Wait-Observation { Find-Control "Preview $kept" 'Button' })) {
        Stop-Step 'attachment-preview-missing' 'The selected image did not appear in the composer.'
    }
    $indexes = @(Wait-Observation { @(Find-P2AttachmentIndex $Context $kept) | Select-Object -First 2 })
    if ($indexes.Count -ne 1) {
        Save-Json 'attachment-index-discovery.json' @{ count = $indexes.Count; candidates = @($indexes.FullName) }
        Stop-Step 'attachment-index-not-identified' 'The fixture could not identify one native ledger containing the saved image.'
    }
    $index = $indexes[0].FullName
    $beforeHash = (Get-FileHash -LiteralPath $index -Algorithm SHA256).Hash
    $savedName = 'Draft ' + [char]0x00b7 + ' Saved'
    $savedLabel = [bool](Wait-Observation { Find-Control $savedName '' } 3)
    Save-Screen 'attachment-before-interruption'
    End-Step @{ imagePreview = $kept; ledgerSha256 = $beforeHash; savedLabel = $savedLabel }

    Begin-Step 'attachment-interrupt-save'
    # Keep the incumbent index readable and block its atomic replacement.
    $guard = [IO.File]::Open($index, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
    try {
        Open-P2AttachmentPicker $Context $interruptedPath
        $failed = [bool](Wait-Observation { Find-Control "$interrupted could not be uploaded" '' } 45)
        Save-Screen 'attachment-interrupted'
        $afterHash = (Get-FileHash -LiteralPath $index -Algorithm SHA256).Hash
        Save-Json 'attachment-interruption.json' @{ index = $index; beforeSha256 = $beforeHash; afterSha256 = $afterHash; visibleUploadFailure = $failed }
        if (!$failed -or $beforeHash -cne $afterHash) {
            Stop-Step 'attachment-interruption-not-proved' 'Expected the interrupted card and an intact previous index while the write handle was held.'
        }
    } finally { $guard.Dispose() }
    End-Step 'The second file failed to save and the previous index remained readable.'

    Begin-Step 'attachment-reopen'
    $restart = Restart-PlanApp $Context
    $entry = Wait-Observation {
        (Find-Control 'Continue as guest' 'Button') -or (Find-Control $Context.ProjectMarker 'RadioButton') -or (Find-P2AttachmentComposer)
    } 45
    if (!$entry) { Stop-Step 'attachment-restart-ui-missing' 'The restarted guest did not expose login or the synthetic project.' }
    $login = Find-Control 'Continue as guest' 'Button'
    if ($login) { [InstallerBench.GuestUi]::Click((Get-AppWindow), $login) }
    $project = Wait-Observation { Find-Control $Context.ProjectMarker 'RadioButton' }
    if (!$project) { Stop-Step 'attachment-project-not-restored' 'The original synthetic project could not be found after restart.' }
    if (![InstallerBench.GuestUi]::Selected($project)) { [InstallerBench.GuestUi]::Click((Get-AppWindow), $project) }
    $keptVisible = [bool](Wait-Observation { Find-Control "Preview $kept" 'Button' } 25)
    $interruptedVisible = [bool]((Find-Control "Preview $interrupted" 'Button') -or (Find-Control "$interrupted could not be uploaded" ''))
    $restoredSavedLabel = [bool](Wait-Observation { Find-Control $savedName '' } 3)
    Save-Screen 'attachment-reopened'
    Save-Json 'attachment-reopen.json' @{ restart = $restart; keptVisible = $keptVisible; interruptedVisible = $interruptedVisible; savedLabel = $restoredSavedLabel }
    if (!$keptVisible -or $interruptedVisible) {
        Stop-Step 'attachment-draft-differs-after-restart' 'Expected the saved image to return and the interrupted image to be absent.' -AppFailure
    }
    End-Step 'The composer showed the previously saved image.'

    Begin-Step 'attachment-send-to-actor'
    $null = Select-GuestProviderModel $Model
    $prompt = "BENCH-SEND-$token. P2-11 attachment observation."
    $composer = Wait-Observation { Find-P2AttachmentComposer }
    if (!$composer) { Stop-Step 'attachment-send-composer-missing' 'The reopened composer is unavailable.' }
    [InstallerBench.GuestUi]::PasteDraft((Get-AppWindow), $composer, $prompt)
    if (!(Wait-Observation { [InstallerBench.GuestUi]::Value((Find-P2AttachmentComposer)) -ceq $prompt })) {
        Stop-Step 'attachment-prompt-not-observed' 'Studio did not expose the exact synthetic prompt.'
    }
    Use-Control 'Send message' 'Button' 'attachment-send-not-observed'
    $null = Wait-Observation {
        $observed = Get-P2AttachmentActorWitness @(Read-GuestProviderEvents $ProviderLog) $prompt $token 'image/png' $sha
        if ($observed.outcome -notin 'actor-prompt-not-observed', 'actor-image-not-observed') { $observed }
    } 60
    $witness = Get-P2AttachmentActorWitness @(Read-GuestProviderEvents $ProviderLog) $prompt $token 'image/png' $sha
    $deliveredName = $kept + ' ' + [char]0x00b7 + ' Sent'
    $sentLabel = [bool](Wait-Observation { Find-Control $deliveredName '' } 15)
    Save-Screen 'attachment-after-send'
    Save-Json 'attachment-comparison.json' @{
        actor = $witness; initialSavedLabel = $savedLabel; restoredSavedLabel = $restoredSavedLabel; sentLabel = $sentLabel
    }
    if ($witness.outcome -cne 'actor-image-matched') {
        Stop-Step $witness.outcome 'The loopback actor witness must independently record one PNG of the expected hash for the exact prompt request.'
    }
    End-Step @{ requestId = $witness.turns[0].requestId; sha256 = $sha }

    Begin-Step 'attachment-visible-lifecycle'
    if (!$savedLabel -or !$restoredSavedLabel) {
        Stop-Step 'attachment-saved-label-missing' 'Studio showed the image, and the actor received its bytes, but the composer lacked the saved state.' -AppFailure
    }
    if (!$sentLabel) {
        Stop-Step 'attachment-delivery-label-missing' 'The exact image reached the actor and its Sent state was absent from the transcript.' -AppFailure
    }
    End-Step 'Matched the two composer phases and the transcript receipt against the actor image hash.'
}

function Invoke-PlanScenario {
    param($Context)
    Begin-Step 'attachment-prerequisites' -OutsideApp
    $setup = Join-Path $Context.InputDirectory 'guest-provider-setup.ps1'
    $fixture = Join-Path $Context.InputDirectory 'guest-provider-fixture.ps1'
    if (!(Test-Path -LiteralPath $setup -PathType Leaf) -or !(Test-Path -LiteralPath $fixture -PathType Leaf)) {
        Save-Json 'attachment-prerequisites.json' @{ setup = $setup; fixture = $fixture }
        Stop-Step 'attachment-provider-not-staged' 'Stage the F6 local provider setup and loopback fixture in BenchIn.'
    }
    . $setup
    End-Step 'Found the F6 provider and its UI setup driver.'
    Invoke-GuestWithProviderFixture {
        param($Model, $ProviderLog)
        Invoke-P2AttachmentTurn $Context $Model $ProviderLog
    }
}
