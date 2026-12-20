#requires -Version 5.1

function Invoke-PlanP27Git($Git, $Folder, [string[]]$Arguments) {
    $result = & $Git -c core.autocrlf=false -c core.hooksPath=NUL -c commit.gpgSign=false -C $Folder @Arguments
    if ($LASTEXITCODE -ne 0) { throw "Git $($Arguments[0]) exited $LASTEXITCODE in the p2-7 fixture." }
    $result
}

function Invoke-PlanScenario {
    param($Context)

    Begin-Step 'p2-7-prepare-fixture' -OutsideApp
    $git = (Get-Command git.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
    if (!$git) {
        Save-Json 'p2-7-preflight.json' @{ git = 'unavailable'; version = $Context.Version }
        Stop-Step 'git-unavailable' 'The offline Git payload must be available before the app launches.'
    }
    $folder = $Context.ProjectFolder
    $name = 'p2-7-fragment.ts'
    $path = Join-Path $folder $name
    if ((Test-Path -LiteralPath $path) -or (Test-Path -LiteralPath (Join-Path $folder '.git'))) {
        Save-Json 'p2-7-preflight.json' @{ fixture = 'occupied'; version = $Context.Version }
        Stop-Step 'fixture-not-fresh' 'This scenario needs its own fresh synthetic project.'
    }
    $encoding = [Text.UTF8Encoding]::new($false)
    $eol = "`r`n"
    $prefix = "const previous = 'BENCH-P27-$($Context.AttemptId)'"
    $suffix = 'const following = 2'
    $oldLine = 'const corrected = oldChoice'
    $editedLine = 'const corrected = '
    $savedLine = 'const corrected = ``'
    $base = @($prefix, $oldLine, $suffix, '') -join $eol
    $before = @($prefix, $editedLine, $suffix, '') -join $eol
    $expected = @($prefix, $savedLine, $suffix, '') -join $eol
    $null = Invoke-PlanP27Git $git $folder @('init', '--template=', '--initial-branch=bench-p2-7', '--quiet')
    $info = [IO.Directory]::CreateDirectory((Join-Path $folder '.git/info'))
    [IO.File]::AppendAllLines((Join-Path $info.FullName 'exclude'), [string[]]@('/fixture.txt', '/.creator/', '/.creator-worktrees/'))
    [IO.File]::WriteAllText($path, $base, $encoding)
    $null = Invoke-PlanP27Git $git $folder @('add', '--', $name)
    $null = Invoke-PlanP27Git $git $folder @('-c', 'user.name=Installer Bench', '-c', 'user.email=installer-bench@example.invalid',
        'commit', '--quiet', '-m', 'Synthetic baseline')
    [IO.File]::WriteAllText($path, $before, $encoding)
    $status = @(Invoke-PlanP27Git $git $folder @('status', '--porcelain=v1', '--', $name))
    $patch = @(Invoke-PlanP27Git $git $folder @('diff', '--', $name))
    Save-Json 'p2-7-before.json' @{ version = $Context.Version; status = $status; patch = $patch; before = $before; expected = $expected }
    if (($status -join '|') -cne " M $name" -or $patch -cnotcontains "+$editedLine") {
        Stop-Step 'fixture-state-mismatch' 'The file did not reach the expected unstaged diff state.'
    }
    End-Step 'Created one synthetic unstaged TypeScript hunk.'

    Begin-Step 'p2-7-open-working-diff'
    if (!(Find-Control 'Close Changes' 'Button')) {
        $changes = Wait-Observation {
            $button = Find-Control 'Changes, 1 file' 'Button'
            if ($button) { $button } else { Find-Control 'Changes' 'Button' }
        }
        if (!$changes) {
            Save-Screen 'p2-7-changes-unavailable'
            Stop-Step 'changes-control-not-observed' 'The synthetic project did not expose Changes.'
        }
        [InstallerBench.GuestUi]::Click((Get-AppWindow), $changes)
    } elseif ($refresh = Find-Control 'Refresh' 'Button') {
        [InstallerBench.GuestUi]::Click((Get-AppWindow), $refresh)
    }
    $row = Wait-Observation { Find-Control $name 'Button' } 5
    if (!$row) {
        $whole = Find-Control 'Whole folder' 'RadioButton'
        if (!$whole) { $whole = Find-Control 'Whole folder' 'Button' }
        if ($whole) {
            [InstallerBench.GuestUi]::Click((Get-AppWindow), $whole)
            $row = Wait-Observation { Find-Control $name 'Button' }
        }
    }
    if (!$row) {
        Save-Screen 'p2-7-row-unavailable'
        Stop-Step 'working-file-row-not-observed' 'Changes did not show the synthetic file.'
    }
    [InstallerBench.GuestUi]::Click((Get-AppWindow), $row)
    $displayed = Wait-Observation {
        (Find-Control 'Unified' 'Button') -and (Find-Control 'Side by side' 'Button')
    }
    Save-Screen 'p2-7-open-diff'
    if (!$displayed) { Stop-Step 'file-diff-not-observed' 'The selected file diff controls did not appear.' }
    End-Step 'Opened the selected TypeScript working-file diff.'

    Begin-Step 'p2-7-edit-fragment'
    $edit = Wait-Observation { Find-Control 'Edit' 'Button' } 5
    if (!$edit) {
        $unchanged = [IO.File]::ReadAllText($path) -ceq $before
        Save-Screen 'p2-7-no-edit-action'
        Save-Json 'p2-7-no-edit-action.json' @{ file = $name; diffDisplayed = $displayed; editDisplayed = $false; diskUnchanged = $unchanged }
        if ($unchanged) {
            Stop-Step 'working-diff-has-no-edit-action' 'The file diff is visible with its viewing controls. The hunk has no Edit action.' -AppFailure
        }
        Stop-Step 'fixture-changed-before-edit' 'The fixture changed before the editing step could run.'
    }
    [InstallerBench.GuestUi]::Click((Get-AppWindow), $edit)
    $editorLabel = "Code editor for $name"
    $editor = Wait-Observation { Find-Control $editorLabel '' }
    if (!$editor) {
        Save-Screen 'p2-7-editor-unavailable'
        Stop-Step 'fragment-editor-not-observed' 'UI Automation could not identify the editor by its accessible name.'
    }
    $focus = Wait-Observation { $editor.Equals([System.Windows.Automation.AutomationElement]::FocusedElement) } 5
    if (!$focus) {
        Save-Screen 'p2-7-editor-focus'
        Stop-Step 'fragment-editor-focus-unconfirmed' 'The editor did not expose keyboard focus in UI Automation.'
    }
    $clipboard = [Windows.Forms.Clipboard]::GetText()
    try {
        [Windows.Forms.SendKeys]::SendWait('{END}')
        [Windows.Forms.SendKeys]::SendWait([string][char]96)
        [Windows.Forms.SendKeys]::SendWait('^a')
        [Windows.Forms.Clipboard]::SetText('BENCH-P27-CLIPBOARD-UNSET')
        [Windows.Forms.SendKeys]::SendWait('^c')
        $observedEditor = Wait-Observation {
            $value = [Windows.Forms.Clipboard]::GetText()
            if ($value -and $value -cne 'BENCH-P27-CLIPBOARD-UNSET') { $value }
        } 5
    } finally {
        if ($clipboard) { [Windows.Forms.Clipboard]::SetText($clipboard) } else { [Windows.Forms.Clipboard]::Clear() }
    }
    Save-Screen 'p2-7-typed-fragment'
    Save-Json 'p2-7-typed-fragment.json' @{ typed = [string][char]96; observed = $observedEditor; expectedLine = $savedLine }
    if (!$observedEditor) { Stop-Step 'editor-text-not-observed' 'Could not read the selected editor content through the guest clipboard.' }
    if (($observedEditor -split '\r?\n') -cnotcontains $savedLine) {
        Stop-Step 'typescript-pair-not-inserted' 'Typing one backtick in the TypeScript fragment did not insert the template-literal pair.' -AppFailure
    }
    End-Step 'Observed both backticks after typing one in a TypeScript template literal.'

    Begin-Step 'p2-7-save-and-compare'
    Use-Control 'Save' 'Button' 'fragment-save-not-observed'
    $saved = Wait-Observation { [IO.File]::ReadAllText($path) -ceq $expected }
    $bytes = [IO.File]::ReadAllBytes($path)
    $expectedBytes = [Convert]::ToBase64String($encoding.GetBytes($expected))
    $observedBytes = [Convert]::ToBase64String($bytes)
    $savedPatch = @(Invoke-PlanP27Git $git $folder @('diff', '--', $name))
    Save-Json 'p2-7-after.json' @{
        version = $Context.Version; file = $name; observed = $encoding.GetString($bytes); expected = $expected
        byteMatch = $observedBytes -ceq $expectedBytes; patch = $savedPatch
    }
    Save-Screen 'p2-7-after'
    if (!$saved -or $observedBytes -cne $expectedBytes) {
        Stop-Step 'saved-file-mismatch' 'The selected file does not match the expected single correction byte for byte.' -AppFailure
    }
    End-Step 'Confirmed the exact corrected file, including both neighboring lines and their CRLF endings.'
}
