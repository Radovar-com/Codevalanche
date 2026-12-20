param(
    [Parameter(Mandatory)][string]$CreatorRoot,
    [Parameter(Mandatory)][ValidateSet('_build', '_build2')][string]$Slot,
    [Parameter(Mandatory)][string]$NodeExecutable,
    [Parameter(Mandatory)][string]$NpmCli,
    [Parameter(Mandatory)][string]$EvidenceDirectory
)

$ErrorActionPreference = 'Stop'
$tools = Join-Path $CreatorRoot 'build-tools'
$batons = @((Join-Path $tools 'BASTON.txt'), (Join-Path $tools 'BASTON-2.txt'))
$selected = [int]($Slot -eq '_build2')
$builder = 'scripts/build-codevalanche-desktop-tauri-windows.mjs'
$worktree = (Get-Location).ProviderPath
$guardKey = Split-Path -Leaf $EvidenceDirectory
$guardKeyPattern = 'build-process-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'
if ($guardKey -cnotmatch "^$guardKeyPattern$") { throw 'candidate_invalid_guard_key' }
$ownerStart = (Get-CimInstance Win32_Process -Filter "ProcessId = $PID").CreationDate.ToUniversalTime().Ticks
$tag = "foundation-candidate pid=$PID born=$ownerStart guard=$guardKey $([DateTime]::UtcNow.ToString('o')) node $builder --payload native ($worktree)"

function Open-Baton([string]$File) {
    for ($attempt = 0; ; $attempt++) {
        try {
            return [IO.File]::Open($File, 'Open', 'ReadWrite', 'None')
        } catch [IO.IOException] {
            $code = $_.Exception.GetBaseException().HResult -band 0xffff
            if ($attempt -eq 99 -or $code -notin 32, 33) { throw }
            Start-Sleep -Milliseconds 20
        }
    }
}

function Read-Baton([IO.FileStream]$Stream) {
    $Stream.Position = 0
    $reader = [IO.StreamReader]::new($Stream, [Text.Encoding]::UTF8, $true, 1024, $true)
    try { $reader.ReadToEnd().Trim() } finally { $reader.Dispose() }
}

function Write-Baton([IO.FileStream]$Stream, [string]$Text) {
    $bytes = [Text.Encoding]::UTF8.GetBytes($Text)
    $Stream.Position = 0
    $Stream.Write($bytes, 0, $bytes.Length)
    $Stream.SetLength($bytes.Length)
    $Stream.Flush($true)
}

function Test-DisabledBaton([string]$Text) {
    $Text -match '^dezactivat(?:\s|$)'
}

function Test-AbandonedBaton([string]$Text) {
    if ($Text -cnotmatch "^foundation-candidate pid=(?<id>[1-9][0-9]{0,9}) born=(?<born>[0-9]{18}) guard=(?<guard>$guardKeyPattern) ") {
        return $false
    }
    $ownerId = [uint32]$Matches.id
    $born = [long]$Matches.born
    $guard = $Matches.guard
    $owner = Get-CimInstance Win32_Process -Filter "ProcessId = $ownerId"
    $reusedAt = $null
    if ($owner) {
        if (!$owner.CreationDate) { return $false }
        $reusedAt = $owner.CreationDate.ToUniversalTime().Ticks
        if ($reusedAt -le $born) { return $false }
    }
    # A surviving guard can still be draining its Job Object after PowerShell dies.
    # Its log arguments carry the key even if a Python launcher intervenes.
    $children = Get-CimInstance Win32_Process -Filter "ParentProcessId = $ownerId OR CommandLine LIKE '%$guard%'"
    foreach ($child in $children) {
        if ($child.CommandLine -like "*$guard*" -or !$child.CreationDate) { return $false }
        $childBorn = $child.CreationDate.ToUniversalTime().Ticks
        # A child created strictly after PID reuse can belong to the new process.
        if ($childBorn -ge $born -and ($null -eq $reusedAt -or $childBorn -le $reusedAt)) { return $false }
    }
    return $true
}

function Assert-CargoBelongsToPeer([string]$Peer) {
    $cargo = @(Get-Process cargo,rustc -ErrorAction SilentlyContinue)
    if ($cargo.Count -eq 0) { return }
    if ($Peer -notmatch '^foundation-candidate pid=(\d+) ') {
        throw 'candidate_untracked_cargo: another cargo or rustc process is running'
    }
    $peerPid = [int]$Matches[1]
    $parents = @{}
    foreach ($process in Get-CimInstance Win32_Process) {
        $parents[[int]$process.ProcessId] = [int]$process.ParentProcessId
    }
    foreach ($compiler in $cargo) {
        $owner = $compiler.Id
        while ($owner -gt 0 -and $owner -ne $peerPid -and $parents.ContainsKey($owner)) {
            $parent = $parents[$owner]
            # PIDs may be reused. Walk only toward a process that predates its child.
            $childProcess = Get-Process -Id $owner -ErrorAction SilentlyContinue
            $parentProcess = Get-Process -Id $parent -ErrorAction SilentlyContinue
            if (!$childProcess -or !$parentProcess -or $parentProcess.StartTime -ge $childProcess.StartTime) { break }
            $owner = $parent
        }
        if ($owner -ne $peerPid -and (Get-Process -Id $compiler.Id -ErrorAction SilentlyContinue)) {
            throw 'candidate_untracked_cargo: another cargo or rustc process is running'
        }
    }
}

function Assert-BuildAdmission([bool]$AlreadyHeld) {
    # The fixed order makes reading both slots and claiming one a single admission.
    $streams = @()
    try {
        foreach ($file in $batons) { $streams += Open-Baton $file }
        $current = Read-Baton $streams[$selected]
        if (Test-DisabledBaton $current) { throw "candidate_build_slot_disabled: $($batons[$selected])" }
        $availableSlot = if ($AlreadyHeld) { $current -ceq $tag } else {
            $current -ceq 'liber' -or (Test-AbandonedBaton $current)
        }
        if (!$availableSlot) {
            throw "candidate_build_slot_busy: $($batons[$selected])"
        }
        $peer = Read-Baton $streams[1 - $selected]
        $available = (Get-PSDrive ([IO.Path]::GetPathRoot($CreatorRoot).Substring(0,1))).Free
        if ($available -lt 10GB -or ($available -le 20GB -and $peer -cne 'liber' -and
            !(Test-DisabledBaton $peer) -and !(Test-AbandonedBaton $peer))) {
            throw "candidate_build_slot_space: build drive has $available bytes free"
        }
        Assert-CargoBelongsToPeer $peer
        if (!$AlreadyHeld) { Write-Baton $streams[$selected] $tag }
    } finally {
        foreach ($stream in $streams) { $stream.Dispose() }
    }
}

function Invoke-GuardedStage([string]$Name, [string[]]$CommandArgs) {
    $prefix = Join-Path $EvidenceDirectory $Name
    $guard = Join-Path $tools 'guard\run_guarded_build.py'
    # The existing Job Object runner stops only this stage's processes at the disk floor.
    $guardArgs = @('--cwd', $worktree, '--stdout', "$prefix.stdout.log", '--stderr', "$prefix.stderr.log",
        '--result', "$prefix.json", '--deadline', 'inf', '--min-free', '2147483648', '--', $NodeExecutable)
    & python.exe $guard @guardArgs @CommandArgs
    if ($LASTEXITCODE -ne 0) { throw "candidate_guarded_stage_failed: $Name ($LASTEXITCODE), logs in $EvidenceDirectory" }
}

Assert-BuildAdmission $false
try {
    [void][IO.Directory]::CreateDirectory($EvidenceDirectory)
    Invoke-GuardedStage 'npm' @($NpmCli, 'ci', '--no-audit', '--no-fund')
    Assert-BuildAdmission $true
    Invoke-GuardedStage 'builder' @($builder, '--payload', 'native')
} finally {
    $stream = Open-Baton $batons[$selected]
    try {
        if ((Read-Baton $stream) -cne $tag) { throw "candidate_build_slot_owner_changed: $($batons[$selected])" }
        Write-Baton $stream 'liber'
    } finally {
        $stream.Dispose()
    }
}
