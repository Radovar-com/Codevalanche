function Read-PlanConversationArchive {
    param([string]$Path, [string]$Title, $Expected)
    $file = [IO.File]::ReadAllText($Path)
    $archive = $file | ConvertFrom-Json
    if (![string]::Equals($archive.format, 'codevalanche.conversation.v1', [StringComparison]::Ordinal) -or
        $archive.sha256 -cnotmatch '^[0-9a-f]{64}$' -or
        ![string]::Equals($archive.transcript.title, $Title, [StringComparison]::Ordinal)) {
        throw 'Export format, title or checksum field does not match.'
    }
    $rows = @($archive.transcript.messages)
    if ($rows.Count -ne $Expected.Count) { throw "Expected $($Expected.Count) messages, saw $($rows.Count)." }
    for ($i = 0; $i -lt $rows.Count; $i++) {
        foreach ($field in @('role', 'title', 'body', 'createdAt')) {
            if ($rows[$i].$field -isnot [string] -or
                ![string]::Equals($rows[$i].$field, $Expected[$i].$field, [StringComparison]::Ordinal)) {
                throw "Message $($i + 1) differs in $field or order."
            }
        }
    }
    $payload = [regex]::Match($file, '(?s)^\{"format":"codevalanche\.conversation\.v1","transcript":(?<content>\{.*\}),"sha256":"[0-9a-f]{64}"\}$')
    if (!$payload.Success) { throw 'Could not isolate the exported transcript bytes.' }
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $bytes = [Text.Encoding]::UTF8.GetBytes($payload.Groups['content'].Value)
        $digest = [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant()
    } finally {
        $sha.Dispose()
    }
    if (![string]::Equals($archive.sha256, $digest, [StringComparison]::Ordinal)) { throw 'The exported checksum differs from the transcript bytes.' }
    $archive
}

function Test-PlanConversationSequence {
    param([string[]]$Actual, [string[]]$Expected)
    if ($Actual.Count -ne $Expected.Count) { return $false }
    for ($i = 0; $i -lt $Expected.Count; $i++) {
        if (![string]::Equals($Actual[$i], $Expected[$i], [StringComparison]::Ordinal)) { return $false }
    }
    return $true
}

function Get-PlanConversationUiRows {
    $window = Get-AppWindow
    if ($window -ne [IntPtr]::Zero) {
        @([InstallerBench.GuestUi]::Rows($window) | Select-Object -Skip 1 | ForEach-Object {
            $columns = $_ -split "`t", 5
            [pscustomobject]@{ Kind = $columns[0]; Enabled = $columns[1]; Name = $columns[2] }
        })
    }
}

function Get-PlanConversationPreviewRows {
    $list = Find-Control 'Messages to import' 'List'
    if (!$list) { return }
    $condition = [System.Windows.Automation.PropertyCondition]::new(
        [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
        [System.Windows.Automation.ControlType]::ListItem)
    $list.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition) |
        ForEach-Object { $_.Current.Name }
}

function Open-PlanSeededConversation {
    param([string]$Title)
    $pattern = '(?:^|\s)' + [regex]::Escape($Title) + '(?:\s|$)'
    $link = Wait-Observation {
        $matches = @(Get-PlanConversationUiRows | Where-Object {
            $_.Kind -ceq 'ControlType.Hyperlink' -and $_.Enabled -ceq 'True' -and $_.Name -cmatch $pattern
        })
        if ($matches.Count -eq 1) { Find-Control $matches[0].Name 'Hyperlink' }
    }
    if (!$link) {
        Save-Screen 'fixture-conversation-unavailable'
        Stop-Step 'fixture-conversation-unavailable' 'The seeded conversation did not expose a unique sidebar hyperlink.'
    }
    [InstallerBench.GuestUi]::Click((Get-AppWindow), $link)
}

function Open-PlanConversationMenu {
    param([string]$Title)
    $text = Wait-Observation {
        Find-Control "Conversation options for $Title" 'Button'
    }
    if (!$text) { Save-Screen 'conversation-menu-unavailable'; Stop-Step 'conversation-menu-unavailable' 'The fixture conversation did not expose its options button.' }
    [InstallerBench.GuestUi]::Click((Get-AppWindow), $text)
}

function Save-PlanConversationExport {
    param([string]$Title, [string]$EvidenceName, $Expected)
    $downloads = Join-Path $env:USERPROFILE 'Downloads'
    $pattern = 'codevalanche-conversation*.json'
    $before = @(Get-ChildItem -LiteralPath $downloads -Filter $pattern -ErrorAction SilentlyContinue | ForEach-Object FullName)
    Open-PlanConversationMenu $Title
    $openedMenu = Wait-Observation {
        (Find-Control 'Copy chat link' 'MenuItem') -or (Find-Control 'Rename chat' 'MenuItem')
    } 8
    Save-Screen "$EvidenceName-menu"
    $exportAction = Find-Control 'Export conversation' 'MenuItem'
    if (!$exportAction) {
        if ($openedMenu) {
            Stop-Step 'conversation-export-missing' 'The finished conversation options opened and contained no Export conversation action.' -AppFailure
        }
        Stop-Step 'conversation-menu-not-witnessed' 'Could not prove the finished conversation menu was open.'
    }
    [InstallerBench.GuestUi]::Click((Get-AppWindow), $exportAction)
    $file = Wait-Observation {
        Get-ChildItem -LiteralPath $downloads -Filter $pattern -ErrorAction SilentlyContinue |
            Where-Object { $_.FullName -notin $before -and $_.Length -gt 0 } | Select-Object -First 1
    }
    if (!$file) { Save-Screen "$EvidenceName-no-file"; Stop-Step 'conversation-file-not-observed' 'No new conversation file was observed in guest Downloads.' }
    try {
        $archive = Read-PlanConversationArchive $file.FullName $Title $Expected
    } catch {
        Save-Json "$EvidenceName-mismatch.json" @{ file = $file.Name; message = $_.Exception.Message }
        Stop-Step 'conversation-export-differs' 'The downloaded conversation did not match the fixture. See the mismatch witness.' -AppFailure
    }
    Save-Json "$EvidenceName.json" $archive
    [pscustomobject]@{ Path = $file.FullName; Sha256 = $archive.sha256 }
}

function Select-PlanConversationFile {
    param([string]$Path)
    Use-Control 'Choose file' 'Button' 'choose-transfer-file-missing'
    $field = Wait-Observation {
        $edit = Find-Control '' 'Edit' '1148'
        if (!$edit) { $edit = Find-Control '' 'Edit' '1152' }
        $edit
    } 10
    if (!$field) { Save-Screen 'transfer-file-picker'; Stop-Step 'transfer-file-picker-unavailable' 'The file chooser did not expose its file name field.' }
    [InstallerBench.GuestUi]::SetFolder((Get-AppWindow), $field, $Path)
    Use-Control 'Open' 'Button' 'transfer-file-open-missing'
}

function Initialize-PlanConversationFixture($Context, $Title, $Expected) {
    $work = [IO.Path]::GetFullPath($Context.WorkDirectory).TrimEnd('\')
    $profile = [IO.Path]::GetFullPath($Context.ProfileDirectory).TrimEnd('\')
    $project = [IO.Path]::GetFullPath($Context.ProjectFolder).TrimEnd('\')
    if (!$profile.StartsWith("$work\", [StringComparison]::OrdinalIgnoreCase) -or
        !$project.StartsWith("$work\", [StringComparison]::OrdinalIgnoreCase)) {
        Stop-Step 'fixture-synthetic-path-required' 'Expected both the profile and project under the isolated work directory.'
    }
    $pointers = @(Get-ChildItem -LiteralPath $profile -Recurse -File -Filter workspace-root.json |
        Where-Object { $_.Directory.Name -ceq '.creator' } | Where-Object {
            $root = (Get-Content -LiteralPath $_.FullName -Raw | ConvertFrom-Json).rootDir
            [string]::Equals($root, $project, [StringComparison]::OrdinalIgnoreCase)
        })
    if ($pointers.Count -ne 1) { Stop-Step 'fixture-project-binding-unavailable' 'Expected exactly one registration for the isolated source project.' }
    $metadata = $pointers[0].Directory.FullName
    $workspace = $pointers[0].Directory.Parent.Name
    $index = Join-Path $metadata 'conversations.json'
    $messages = Join-Path $metadata 'conversation-messages.json'
    if ($workspace -cnotmatch '^cws_[A-Za-z0-9_-]+$' -or
        !(Test-Path -LiteralPath (Join-Path $metadata 'workspace.json') -PathType Leaf) -or
        (Test-Path -LiteralPath $messages)) {
        Stop-Step 'fixture-empty-store-unavailable' 'Expected the registered synthetic source without an existing message ledger.'
    }
    $summaries = @(if (Test-Path -LiteralPath $index -PathType Leaf) {
        $existing = Get-Content -LiteralPath $index -Raw | ConvertFrom-Json
        if (![string]::Equals($existing.workspaceId, $workspace, [StringComparison]::Ordinal)) {
            Stop-Step 'fixture-index-workspace-mismatch' 'The existing synthetic summary index belongs to a different project.'
        }
        $existing.conversations
    })
    $id = "cwc_p23_$($Context.AttemptId)"
    $summaries += @{ id = $id; workspaceId = $workspace; title = $Title
        createdAt = $Expected[0].createdAt; updatedAt = $Expected[-1].createdAt }
    $rows = @(for ($i = 0; $i -lt $Expected.Count; $i++) {
        $Expected[$i] + @{ id = "p23-message-$i"; conversationId = $id }
    })
    $encoding = [Text.UTF8Encoding]::new($false)
    [IO.File]::WriteAllText($messages, (@{ workspaceId = $workspace; messages = $rows } | ConvertTo-Json -Compress -Depth 8), $encoding)
    [IO.File]::WriteAllText($index, (@{ workspaceId = $workspace; conversations = $summaries } | ConvertTo-Json -Compress -Depth 8), $encoding)
    Save-Json 'fixture-seed.json' @{ workspaceId = $workspace; conversationId = $id
        messageCount = $rows.Count; sha256 = (Get-FileHash -LiteralPath $messages -Algorithm SHA256).Hash }
}

function Open-PlanConversationDestination($Context, [string]$Name) {
    $folder = Join-Path $Context.WorkDirectory $Name
    [void][IO.Directory]::CreateDirectory($folder)
    [System.Windows.Forms.SendKeys]::SendWait('^o')
    $field = Wait-Observation {
        if (Find-Control 'Open Local Workspace' 'Window') { Find-Control '' 'Edit' '1152' }
    }
    if (!$field) { Save-Screen 'destination-folder-picker'; Stop-Step 'destination-folder-picker-unavailable' 'Open folder did not expose its native path field.' }
    [InstallerBench.GuestUi]::SetFolder((Get-AppWindow), $field, $folder)
    if (![string]::Equals([InstallerBench.GuestUi]::Value($field), $folder, [StringComparison]::Ordinal)) {
        Stop-Step 'destination-folder-mismatch' 'The native file picker did not select the synthetic destination.'
    }
    Use-Control 'Select Folder' 'Button' 'destination-select-folder-unavailable'
    $opened = Wait-Observation { Find-Control "Project options for $Name" 'Button' }
    if (!$opened) { Save-Screen 'destination-project-unavailable'; Stop-Step 'destination-project-unavailable' 'Studio did not open the new synthetic destination project.' }
}

function Invoke-PlanScenario {
    param($Context)
    $title = "P2-3 transcript $($Context.AttemptId)"
    $marker = "P23-$($Context.AttemptId)"
    $expected = @(
        @{ role = 'user'; title = 'Prompt 1'; body = ("$marker Decomposed e" + [char]0x301); createdAt = '2026-01-01T00:00:00.000Z' },
        @{ role = 'assistant'; title = 'Answer 1'; body = "$marker First answer"; createdAt = '2026-01-01T00:00:01.000Z' },
        @{ role = 'user'; title = 'Prompt 2'; body = "$marker Second prompt"; createdAt = '2026-01-01T00:00:02.000Z' },
        @{ role = 'assistant'; title = 'Answer 2'; body = "$marker Final answer"; createdAt = '2026-01-01T00:00:03.000Z' }
    )
    Begin-Step 'seed-finished-conversation' -OutsideApp
    Initialize-PlanConversationFixture $Context $title $expected
    End-Step 'Seeded the four messages in the registered synthetic project.'
    Restart-PlanApp $Context
    Begin-Step 'open-finished-conversation'
    $project = Find-Control $Context.ProjectMarker 'TabItem'
    if ($project -and ![InstallerBench.GuestUi]::Selected($project)) { [InstallerBench.GuestUi]::Click((Get-AppWindow), $project) }
    Open-PlanSeededConversation $title
    $visible = Wait-Observation {
        $actual = @(Get-PlanConversationUiRows | Where-Object {
            $_.Kind -ceq 'ControlType.Text' -and $_.Name.StartsWith("$marker ", [StringComparison]::Ordinal)
        } | ForEach-Object Name)
        Test-PlanConversationSequence $actual @($expected | ForEach-Object { $_.body })
    }
    Save-Screen 'source-messages'
    if (!$visible) { Stop-Step 'fixture-messages-not-observed' 'All synthetic messages must be visible in Studio before looking for Export.' }
    Save-Json 'expected-messages.json' @{ title = $title; messages = $expected }
    End-Step 'Studio showed the four fixture bodies in their expected order.'

    Begin-Step 'export-finished-conversation'
    $source = Save-PlanConversationExport $title 'source-export' $expected
    End-Step 'The downloaded file contains the expected roles and bodies in order.'

    Begin-Step 'preview-and-import-twice'
    $destination = "P23-Destination-$($Context.AttemptId)"
    Open-PlanConversationDestination $Context $destination
    if (!(Wait-Observation { Find-Control 'Tasks 0' 'TabItem' })) {
        Save-Screen 'destination-before-import'
        Stop-Step 'destination-not-empty' 'The destination did not show an empty task list before import.'
    }
    for ($round = 1; $round -le 2; $round++) {
        Use-Control "Project options for $destination" 'Button' 'destination-project-menu-unavailable'
        Use-Control 'Import conversation' 'MenuItem' 'conversation-import-missing'
        Select-PlanConversationFile $source.Path
        $pending = if ($round -eq 1) { $expected.Count } else { 0 }
        $suffix = 'Messages to import: ' + $pending + ' / ' + $expected.Count
        $expectedRows = @(if ($round -eq 1) {
            foreach ($message in $expected) {
                $role = if ($message.role -ceq 'user') { 'User' } else { 'Assistant' }
                @($role, $message.createdAt, $message.title, $message.body) -join ' | '
            }
        })
        $preview = Wait-Observation {
            if (!(Find-Control $suffix '')) { return }
            Test-PlanConversationSequence @(Get-PlanConversationPreviewRows) $expectedRows
        }
        Save-Json "import-$round-preview-rows.json" @{ expected = $expectedRows; observed = @(Get-PlanConversationPreviewRows) }
        Save-Screen "import-$round-preview"
        if (!$preview) { Stop-Step 'conversation-preview-differs' "Did not observe all fixture messages and the expected pending count on attempt $round." -AppFailure }
        Use-Control 'Import' 'Button' 'confirm-transfer-import-unavailable'
        $receipt = Wait-Observation { Find-Control "Imported messages: $pending" '' }
        Save-Screen "import-$round-result"
        if (!$receipt) { Stop-Step 'conversation-import-result-differs' "Did not observe $pending imported messages on attempt $round." -AppFailure }
        Use-Control 'Open conversation' 'Button' 'open-import-unavailable'
        $opened = Wait-Observation { Find-Control "Conversation options for $title" 'Button' }
        if (!$opened) { Stop-Step 'import-conversation-not-open' 'The transferred conversation options did not appear after Open conversation.' }
    }
    $oneTask = Wait-Observation { Find-Control 'Tasks 1' 'TabItem' }
    Save-Screen 'destination-after-import'
    if (!$oneTask) { Stop-Step 'destination-task-count-differs' 'The destination did not show exactly one task after two imports.' -AppFailure }
    End-Step 'The two explicit imports reported four and zero new messages, respectively.'

    Begin-Step 'reexport-imported-conversation'
    $copy = Save-PlanConversationExport $title 'destination-export' $expected
    if ($copy.Sha256 -cne $source.Sha256) {
        Stop-Step 'conversation-roundtrip-checksum-differs' 'The destination conversation re-export has a different checksum.' -AppFailure
    }
    End-Step 'The opened destination conversation re-exported the four expected messages in order with the same checksum.'
}
