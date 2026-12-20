# Written while an external build was active. Run only after coordinator IDLE.
$ErrorActionPreference='Stop'
$module=Import-Module (Join-Path $PSScriptRoot '../lib/Runner-BuildGuard.psm1') -Force -PassThru
& $module {
    $script:FixtureRows=@(
        [pscustomobject]@{Name='node.exe';ProcessId=41;CommandLine='private synthetic value never returned'},
        [pscustomobject]@{Name='cargo.exe';ProcessId=42;CommandLine='private synthetic value never returned'},
        [pscustomobject]@{Name='makensis.exe';ProcessId=43;CommandLine='private synthetic value never returned'},
        [pscustomobject]@{Name='chrome.exe';ProcessId=44;CommandLine='private synthetic value never returned'}
    )
    function script:Get-CimInstance {
        param($Query,$OperationTimeoutSec,$ErrorAction)
        $script:ObservedQuery=$Query
        if($OperationTimeoutSec -ne 5){throw 'CIM must have a bounded operation timeout.'}
        return $script:FixtureRows
    }
}
$selected=@(Get-PlaylistExternalBuild -ExcludeProcessIds 41)
if($selected.Count -ne 2 -or @($selected | Where-Object {($_.PSObject.Properties.Name -join ',') -ne 'Name,ProcessId'}).Count){throw 'Build projection/exclusion leaked data or selected a non-build process.'}
$query=& $module {$script:ObservedQuery}
if($query -notmatch '^SELECT Name, ProcessId FROM Win32_Process' -or $query -notmatch 'WHERE' -or $query -notmatch 'build-codevalanche-desktop-tauri-windows.mjs'){throw 'Known-build server-side predicate or restricted projection is missing.'}
& $module {$script:FixtureRows=@(
    [pscustomobject]@{Name='cargo.exe';ProcessId=51;ParentProcessId=1;CommandLine='"C:\x\cargo.exe" test -p codevalanche-missions'},
    [pscustomobject]@{Name='rustc.exe';ProcessId=52;ParentProcessId=51;CommandLine='rustc --crate-name a'},
    [pscustomobject]@{Name='rustc.exe';ProcessId=53;ParentProcessId=9;CommandLine='rustc --out-dir D:\work\target-sdk3\debug'},
    [pscustomobject]@{Name='cargo.exe';ProcessId=54;ParentProcessId=1;CommandLine='"C:\x\cargo.exe" build --release'})}
$unit=@(Get-PlaylistExternalBuild)
if($unit.Count -ne 1 -or $unit[0].ProcessId -ne 54){throw 'Unit-test compilations must not block a run, while an app build still does.'}
& $module {$script:FixtureRows=@()}
if(@(Get-PlaylistExternalBuild).Count){throw 'An idle snapshot was reported as occupied.'}
& $module {function script:Get-CimInstance {param($Query,$OperationTimeoutSec,$ErrorAction);throw 'synthetic CIM unavailable'}}
$refused=$false
try {Get-PlaylistExternalBuild | Out-Null}catch{$refused=$true}
if(-not $refused){throw 'An unavailable process snapshot was treated as idle.'}
Write-Output 'PASS: bounded WQL selects Name/PID only, known builds are projected, excluded/non-build rows removed, idle empty, unavailable fails closed. No real CIM query or app launch.'
