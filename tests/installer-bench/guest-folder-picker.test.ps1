param([string]$WitnessTsv)

$ErrorActionPreference = 'Stop'
$root = Join-Path $PSScriptRoot '..\..\scripts\installer-bench'
. (Join-Path $root 'guest-folder-picker.ps1')

$rows = if ($WitnessTsv) {
    @(Import-Csv -LiteralPath $WitnessTsv -Delimiter ([char]9))
} else {
    @(
        [pscustomobject]@{ type = 'ControlType.Window'; enabled = 'False'; name = 'Codevalanche'; id = '' }
        [pscustomobject]@{ type = 'ControlType.Window'; enabled = 'True'; name = 'Open Local Workspace'; id = '' }
        [pscustomobject]@{ type = 'ControlType.Pane'; enabled = 'True'; name = ''; id = '1152' }
        [pscustomobject]@{ type = 'ControlType.Pane'; enabled = 'True'; name = 'Select Folder'; id = '1' }
        [pscustomobject]@{ type = 'ControlType.Edit'; enabled = 'True'; name = 'Search Box'; id = 'SearchEditBox' }
    )
}
$dialog = $rows | Where-Object name -eq 'Open Local Workspace'
$nativeRows = @($rows | Select-Object -Skip 2 | Where-Object { $_.id -in '1', '1152' })
$otherRows = @($rows | Where-Object id -eq 'SearchEditBox')
$scoped = {
    param($parent, $name, $kind, $id)
    $search = if ($parent -eq $dialog) { $nativeRows } else { $otherRows }
    $matches = @($search | Where-Object {
        $_.enabled -eq 'True' -and $_.type -eq "ControlType.$kind" -and
            ($null -eq $name -or $_.name -eq $name) -and $_.id -eq $id
    })
    if ($matches.Count -eq 1) { $matches[0] }
}
$picker = Resolve-GuestFolderPicker $dialog $scoped
if ($picker.field.id -ne '1152' -or $picker.accept.id -ne '1' -or !$picker.fieldIsNative -or !$picker.acceptIsNative) {
    throw 'The witnessed Pane field and action must use the native path.'
}
$nativeRows[0].type = 'ControlType.Edit'
$nativeRows[1].type = 'ControlType.Button'
$picker = Resolve-GuestFolderPicker $dialog $scoped
if (!$picker.field -or !$picker.accept -or $picker.fieldIsNative -or $picker.acceptIsNative) {
    throw 'Usual Edit and Button controls must retain their UIA path.'
}
$nativeRows[1].name = 'Cancel'
if (Resolve-GuestFolderPicker $dialog $scoped) { throw 'An alternate button cannot submit the project.' }
if (Resolve-GuestFolderPicker $null $scoped) { throw 'Controls outside the dialog must never be used.' }
'PASS: real Pane rows and usual typed controls resolve within the expected native dialog.'
