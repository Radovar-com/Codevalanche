function Resolve-GuestFolderPicker($Dialog, [scriptblock]$FindWithin) {
    if (!$Dialog) { return }
    $field = & $FindWithin $Dialog $null 'Edit' '1152'
    $accept = & $FindWithin $Dialog 'Select Folder' 'Button' '1'
    $fieldIsNative = !$field
    $acceptIsNative = !$accept
    if ($fieldIsNative) { $field = & $FindWithin $Dialog $null 'Pane' '1152' }
    if ($acceptIsNative) { $accept = & $FindWithin $Dialog 'Select Folder' 'Pane' '1' }
    if ($field -and $accept) {
        [pscustomobject]@{
            dialog = $Dialog; field = $field; accept = $accept
            fieldIsNative = $fieldIsNative; acceptIsNative = $acceptIsNative
        }
    }
}
