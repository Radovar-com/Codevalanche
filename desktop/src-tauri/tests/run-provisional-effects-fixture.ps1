param([Parameter(Mandatory=$true)][string]$TargetDir,[Parameter(Mandatory=$true)][string]$FixtureRoot)
$ErrorActionPreference='Stop'
$repoRoot=(Resolve-Path (Join-Path $PSScriptRoot '../../..')).Path
$env:CARGO_TARGET_DIR=$TargetDir
$env:CARGO_INCREMENTAL='0'
$env:FN3_TEST_ROOT=$FixtureRoot
New-Item -ItemType Directory -Path $TargetDir,$FixtureRoot -Force | Out-Null
$buildLog=Join-Path $TargetDir 'provisional-effects-build.jsonl'
# Only these fixture dependencies, with one feature graph and private outputs.
& cargo +1.100.1 build --manifest-path (Join-Path $repoRoot 'desktop/native/rust/Cargo.toml') --offline --locked -j 1 -p codevalanche-agent-runtime -p codevalanche-missions --lib --message-format=json > $buildLog
if($LASTEXITCODE -ne 0){exit $LASTEXITCODE}
$artifacts=@{}
$dependencyPaths=[System.Collections.Generic.HashSet[string]]::new()
$nativePaths=[System.Collections.Generic.HashSet[string]]::new()
Get-Content -LiteralPath $buildLog | ForEach-Object {
    $entry=$_ | ConvertFrom-Json
    if($entry.reason -eq 'compiler-artifact'){
        # Cargo 1.100 gives every crate its own output folder.
        foreach($filename in $entry.filenames){[void]$dependencyPaths.Add((Split-Path -Parent $filename))}
        if($entry.target.name -eq 'serde_json' -and -not $entry.package_id.StartsWith('registry+')){return}
        foreach($filename in $entry.filenames){if($filename.EndsWith('.rlib')){$artifacts[$entry.target.name]=$filename}}
    }
    if($entry.reason -eq 'build-script-executed'){
        foreach($path in $entry.linked_paths){[void]$nativePaths.Add($path)}
    }
}
$binary=Join-Path $TargetDir 'provisional-effects-tests.exe'
$argsList=@('--edition=2021','--test',(Join-Path $PSScriptRoot 'provisional_effects_fixture.rs'),'-o',$binary)
foreach($path in $dependencyPaths){$argsList+=@('-L',"dependency=$path")}
foreach($path in $nativePaths){$argsList+=@('-L',$path)}
foreach($name in @('codevalanche_agent_runtime','codevalanche_missions','codevalanche_store','serde_json')){
    if(-not $artifacts.ContainsKey($name)){throw "Missing fixture library: $name"}
    $argsList+=@('--extern',("$name="+$artifacts[$name]))
}
# One folder per crate no longer fits on a Windows command line.
$argsFile=Join-Path $TargetDir 'provisional-effects-rustc.args'
[System.IO.File]::WriteAllLines($argsFile,[string[]]$argsList)
& rustc +1.100.1 "@$argsFile"
if($LASTEXITCODE -ne 0){exit $LASTEXITCODE}
& $binary --test-threads=1
exit $LASTEXITCODE
