param(
    [Parameter(Mandatory=$true)][ValidateSet('A','B','C')][string]$Slot,
    [Parameter(Mandatory=$true)][ValidatePattern('^[A-Za-z0-9_-]{1,80}$')][string]$RunKey
)
$ErrorActionPreference = 'Stop'
if ($PSScriptRoot -notmatch '(?i)[\\/]creator-desktop-test[\\/]live[\\/]projects[\\/]') {
    throw 'T409 requires the serial QA project directory.'
}
$checkout = Get-Item -LiteralPath $PSScriptRoot
if ($checkout.Parent.Name -cne '.creator-worktrees') { throw 'T409 requires an owned worker checkout.' }
$workspace = $checkout.Parent.Parent
foreach ($item in @($checkout, $checkout.Parent, $workspace)) {
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'T409 checkout is redirected.' }
}
$utf8 = [Text.UTF8Encoding]::new($false)
function Assert-Gate([string]$File) {
    $value = [IO.File]::ReadAllText($File, $utf8)
    if ($value -cne "$RunKey`n" -and $value -cne "$RunKey`r`n") { throw 'T409 gate identity mismatch.' }
}
function Write-New([string]$File, [string]$Text) {
    $handle = [IO.File]::Open($File, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::Read)
    try {
        $bytes = $utf8.GetBytes($Text)
        $handle.Write($bytes, 0, $bytes.Length)
        $handle.Flush($true)
    } finally { $handle.Dispose() }
}

Assert-Gate (Join-Path $PSScriptRoot 'qa-t409-owner.txt')
$phaseTwo = Join-Path $workspace.FullName 'qa-t409-phase-2.txt'
$release = Join-Path $workspace.FullName 'qa-t409-release-2.txt'
$generation = 1
if ([IO.File]::Exists($phaseTwo)) { Assert-Gate $phaseTwo; $generation = 2 }
$receipt = @{ schema = 1; slot = $Slot; generation = $generation; runKey = $RunKey; shellPid = $PID } | ConvertTo-Json -Compress
Write-New (Join-Path $PSScriptRoot "qa-t409-ready-$generation-$Slot.json") "$receipt`n"
$deadline = [DateTime]::UtcNow.AddSeconds(150)
while ([DateTime]::UtcNow -lt $deadline) {
    if ($generation -eq 1) {
        # A stale child can never consume the second-generation release.
        if ([IO.File]::Exists($phaseTwo)) { exit 71 }
    } elseif ([IO.File]::Exists($release)) {
        Assert-Gate $release
        Write-New (Join-Path $PSScriptRoot "qa-t409-result-$Slot.txt") "QA_T409_RESULT_$Slot`n"
        [Console]::Out.WriteLine("QA_T409_${Slot}_DONE")
        exit 0
    }
    Start-Sleep -Milliseconds 100
}
throw 'T409 QA barrier expired.'
