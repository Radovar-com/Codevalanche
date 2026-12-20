Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'

function Get-PlaylistExternalBuild {
    param([uint32[]]$ExcludeProcessIds=@($PID))
    # CommandLine is only a server-side predicate. It is never selected,
    # returned, logged or attached to a report. One bounded local snapshot.
    $query=@'
SELECT Name, ProcessId FROM Win32_Process WHERE
Name = 'cargo.exe' OR Name = 'rustc.exe' OR Name = 'makensis.exe' OR
(Name = 'node.exe' AND
 (CommandLine LIKE '%build-codevalanche-desktop-tauri-windows.mjs%' OR
  (CommandLine LIKE '%next%dist%bin%next%' AND
   (CommandLine LIKE '% build %' OR CommandLine LIKE '% build' OR CommandLine LIKE '%"build"%'))))
'@
    # Unit-test compilations (`cargo test|check|clippy` and the rustc they
    # spawn, or any rustc writing to D:\work\target-sdk*) are not an app
    # build: they never touch the EXE under test. Only these predicates read
    # the command line; it is never returned or logged.
    $testCargo=@{}
    $sdkRustc=@{}
    $compilers=@(Get-CimInstance -Query "SELECT Name, ProcessId, ParentProcessId, CommandLine FROM Win32_Process WHERE Name = 'cargo.exe' OR Name = 'rustc.exe'" -OperationTimeoutSec 5 -ErrorAction Stop)
    foreach($process in $compilers) {
        if($process.Name -eq 'cargo.exe' -and [string]$process.CommandLine -match 'cargo(\.exe)?"?\s+(\+\S+\s+)?(test|check|clippy)\b'){$testCargo[[uint32]$process.ProcessId]=$true}
    }
    foreach($process in $compilers) {
        $parent=$process.PSObject.Properties['ParentProcessId']
        if($process.Name -eq 'rustc.exe' -and (($parent -and $testCargo.ContainsKey([uint32]$parent.Value)) -or [string]$process.CommandLine -match 'target-sdk\d*')){$sdkRustc[[uint32]$process.ProcessId]=$true}
    }
    foreach($process in Get-CimInstance -Query $query -OperationTimeoutSec 5 -ErrorAction Stop) {
        if($testCargo.ContainsKey([uint32]$process.ProcessId) -or $sdkRustc.ContainsKey([uint32]$process.ProcessId)){continue}
        if($process.Name -in @('cargo.exe','rustc.exe','makensis.exe','node.exe') -and $process.ProcessId -gt 0 -and $process.ProcessId -notin $ExcludeProcessIds) {
            [pscustomobject]@{Name=[string]$process.Name;ProcessId=[uint32]$process.ProcessId}
        }
    }
}

function Get-PlaylistCandidateTestSource([string]$RepoRoot,[string]$AppSource) {
    $head=& git -C $RepoRoot rev-parse --verify 'HEAD^{commit}' 2>$null
    if($LASTEXITCODE -ne 0 -or $head -cnotmatch '^[a-f0-9]{40}$'){throw 'Sursa probelor nu a putut fi confirmată.'}
    if($head -ne $AppSource) {
        & git -C $RepoRoot merge-base --is-ancestor $AppSource $head 2>$null
        if($LASTEXITCODE -ne 0){throw 'Sursa probelor nu continuă sursa buildului de test.'}
        & git -C $RepoRoot diff --quiet --no-ext-diff --no-textconv $AppSource $head -- . ':(exclude)teste/**' ':(exclude)tests/**' 2>$null
        if($LASTEXITCODE -ne 0){throw 'Sursa aplicației s-a schimbat; este necesar un build de test nou.'}
    }
    return $head
}

function Read-PlaylistReadyCandidate($Layout,$Candidate,[string]$Exe,[long]$BirthTicks,[string]$TestSource) {
    try {
        $built=Get-Content -LiteralPath (Assert-PlaylistPlainPath (Join-Path $Layout.Root 'build/candidate-state.json')) -Raw|ConvertFrom-Json
        $installed=Get-Content -LiteralPath (Assert-PlaylistPlainPath (Join-Path $Layout.Control 'test-install.json')) -Raw|ConvertFrom-Json
        if($built.status -ne 'PASS' -or $built.identity -ne 'rehearsal' -or $built.exitCode -ne 0 -or $built.profile -ne $Layout.Root -or $built.source -ne $Candidate.source -or
            $installed.schema -ne 'codevalanche-playlist-test-install@1' -or $installed.installed -ne $true -or $installed.installIdentity -ne 'rehearsal' -or
            $installed.sourceCommit -ne $Candidate.source -or $installed.exe -ne $Exe -or $installed.sha256 -cnotmatch '^[a-f0-9]{64}$' -or $installed.installerSha256 -cnotmatch '^[a-f0-9]{64}$'){return $null}
        # ISO values deserialize as strings in Windows PowerShell and may be
        # DateTime in pwsh. Compare UTC ticks; copied file times are not proof.
        $finished=([DateTimeOffset]$built.finishedUtc).UtcDateTime.Ticks
        $verified=([DateTimeOffset]$installed.verifiedAt).UtcDateTime.Ticks
        if($finished -lt $BirthTicks -or $verified -lt $finished){return $null}
        $null=Assert-PlaylistPlainPath $Exe
        if((Get-FileHash -LiteralPath $Exe -Algorithm SHA256).Hash.ToLowerInvariant() -ne $installed.sha256){return $null}
        return [pscustomobject]@{Exe=$Exe;AppSource=$Candidate.source;TestSource=$TestSource;Sha256=$installed.sha256}
    } catch {
        # An active pipeline may not have published a complete receipt yet.
        # The caller may wait only for its exact owned process, then recheck.
        return $null
    }
}

function Wait-PlaylistOwnedCandidate {
    param([Parameter(Mandatory)]$Layout,[Parameter(Mandatory)][string]$RepoRoot)
    $pipelinePath=Assert-PlaylistPlainPath (Join-Path $Layout.Control 'candidate-pipeline.json')
    $candidate=Get-Content -LiteralPath $pipelinePath -Raw|ConvertFrom-Json
    $installedRoot=[IO.Path]::GetFullPath((Join-Path $Layout.Root 'installed'))+'\'
    $exe=[IO.Path]::GetFullPath([string]$candidate.exe)
    $birthTicks=0L
    if($candidate.schema -ne 'playlist.candidate-pipeline.v1' -or $candidate.profileRoot -ne $Layout.Root -or $candidate.source -cnotmatch '^[a-f0-9]{40}$' -or
        -not $exe.StartsWith($installedRoot,[StringComparison]::OrdinalIgnoreCase) -or [IO.Path]::GetFileName($exe) -ne 'Codevalanche.exe' -or
        [int]$candidate.pid -le 0 -or [int]$candidate.pid -eq $PID -or -not [long]::TryParse([string]$candidate.startedTicks,[ref]$birthTicks) -or $birthTicks -le 0){throw 'Procesul buildului de test nu este identificat sigur.'}
    $testSource=Get-PlaylistCandidateTestSource $RepoRoot $candidate.source
    # Completed receipts stand on their own even if the old PID was reused.
    $ready=Read-PlaylistReadyCandidate $Layout $candidate $exe $birthTicks $testSource
    if($ready){return $ready}

    $process=Get-Process -Id ([int]$candidate.pid) -ErrorAction SilentlyContinue
    if(-not $process){throw 'Procesul buildului de test nu mai este disponibil.'}
    try {
        # Pin the native process before reading identity. Metadata alone can
        # outlive a PID and otherwise let WaitForExit attach to its replacement.
        $handle=$process.Handle
        if($handle -isnot [IntPtr] -or $handle -eq [IntPtr]::Zero -or $handle -eq [IntPtr](-1)){throw 'Handle-ul procesului buildului de test nu a putut fi păstrat.'}
        $process.Refresh()
        if($process.ProcessName -notin @('pwsh','powershell') -or $process.StartTime.ToUniversalTime().Ticks -ne $birthTicks){throw 'Buildul și instalarea de test nu au fost confirmate împreună; procesul așteptat nu mai corespunde.'}
        if(-not $process.WaitForExit(1800000)){throw 'Buildul de test nu s-a încheiat în limita de așteptare.'}
    } finally {$process.Dispose()}
    $testSource=Get-PlaylistCandidateTestSource $RepoRoot $candidate.source
    $ready=Read-PlaylistReadyCandidate $Layout $candidate $exe $birthTicks $testSource
    if(-not $ready){throw 'Buildul și instalarea de test nu au fost confirmate împreună.'}
    return $ready
}

Export-ModuleMember -Function Get-PlaylistExternalBuild,Wait-PlaylistOwnedCandidate
