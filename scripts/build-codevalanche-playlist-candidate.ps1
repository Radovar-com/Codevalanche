param([Parameter(Mandatory)][string]$PackageCacheRoot,[switch]$PrepareOnly,[string]$ReuseCargoCacheFromProfile)
$ErrorActionPreference='Stop'
if(Test-Path Variable:PSNativeCommandUseErrorActionPreference){$PSNativeCommandUseErrorActionPreference=$false}

function Resolve-PlaylistCargoCache {
    param([Parameter(Mandatory)][string]$Profile,[string]$ReuseCargoCacheFromProfile)
    $module=Get-Module Profil-Test -ErrorAction Stop
    $user=[Environment]::GetFolderPath([Environment+SpecialFolder]::UserProfile)
    $fresh=& $module {param($root,$user) Assert-PlaylistPhysicalLocation $root $user} $Profile $user
    if(-not $ReuseCargoCacheFromProfile){return (Join-Path $fresh 'build-target')}
    $old=& $module {param($root,$user) Assert-PlaylistPhysicalLocation $root $user} $ReuseCargoCacheFromProfile $user
    if($old.Equals($fresh,[StringComparison]::OrdinalIgnoreCase) -or $fresh.StartsWith($old+'\',[StringComparison]::OrdinalIgnoreCase) -or $old.StartsWith($fresh+'\',[StringComparison]::OrdinalIgnoreCase)){throw 'Cargo cache requires a distinct preserved test generation'}
    $resolver=Join-Path (Split-Path -Parent $module.Path) 'resolve-profile-root.mjs'
    $native=(& node $resolver $old $user)|ConvertFrom-Json
    if($LASTEXITCODE -ne 0 -or -not $old.Equals([string]$native.root,[StringComparison]::OrdinalIgnoreCase)){throw 'Cargo cache profile must be a physical plain path'}
    $generation=Get-Content -LiteralPath (Assert-PlaylistPlainPath (Join-Path $fresh 'control/contracts/profile-generation.json')) -Raw|ConvertFrom-Json
    if($generation.schema -ne 'playlist.profile-generation.v1' -or $generation.decision -ne 'fresh-root' -or $generation.previousState -ne 'legacy-unobserved' -or
        $generation.oldRootPreserved -ne $true -or $generation.previousRoot -ne $old -or $generation.profileRoot -ne $fresh){throw 'Cargo cache requires the matched fresh-generation witness'}
    $target=Assert-PlaylistPlainPath (Join-Path $old 'build-target')
    if(-not(Test-Path -LiteralPath $target -PathType Container)){throw 'Preserved Cargo cache is unavailable'}
    $built=Get-Content -LiteralPath (Assert-PlaylistPlainPath (Join-Path $old 'build/candidate-state.json')) -Raw|ConvertFrom-Json
    $installed=Get-Content -LiteralPath (Assert-PlaylistPlainPath (Join-Path $old 'control/test-install.json')) -Raw|ConvertFrom-Json
    $exe=Assert-PlaylistPlainPath ([string]$installed.exe)
    if($built.status -ne 'PASS' -or $built.identity -ne 'rehearsal' -or $built.exitCode -ne 0 -or $built.profile -ne $old -or $built.source -cnotmatch '^[a-f0-9]{40}$' -or
        $installed.schema -ne 'codevalanche-playlist-test-install@1' -or $installed.installed -ne $true -or $installed.installIdentity -ne 'rehearsal' -or $installed.sourceCommit -ne $built.source -or
        -not $exe.StartsWith((Join-Path $old 'installed')+'\',[StringComparison]::OrdinalIgnoreCase) -or [IO.Path]::GetFileName($exe) -ne 'Codevalanche.exe' -or
        $installed.sha256 -cnotmatch '^[a-f0-9]{64}$' -or $installed.installerSha256 -cnotmatch '^[a-f0-9]{64}$' -or
        ([DateTimeOffset]$installed.verifiedAt) -lt ([DateTimeOffset]$built.finishedUtc) -or
        (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant() -cne $installed.sha256){throw 'Preserved test generation receipts do not authorize Cargo cache reuse'}
    return $target
}

function Move-PlaylistGeneratedJunction {
    param([Parameter(Mandatory)][string]$Repo,[Parameter(Mandatory)][string]$Relative,[Parameter(Mandatory)][string]$PreviousProfile,[Parameter(Mandatory)][string]$Archive)
    $targets=@{'.playlist-build'='build';'desktop/studio-static/.next'='build/next-cache';'desktop/studio-static/out'='build/static-export';'desktop/src-tauri/gen'='build/tauri-gen';'desktop/src-tauri/build-info'='build/build-info'}
    $package=$Relative -cmatch '^\.creator/([A-Za-z0-9][A-Za-z0-9_-]*-package)$'
    if(-not $targets.ContainsKey($Relative) -and -not $package){throw 'Unknown generated junction cannot be moved'}
    $packageName=if($package){$Matches[1]}else{$null}
    $module=Get-Module Profil-Test -ErrorAction Stop
    $user=[Environment]::GetFolderPath([Environment+SpecialFolder]::UserProfile)
    $old=& $module {param($root,$user) Assert-PlaylistPhysicalLocation $root $user} $PreviousProfile $user
    $archive=Assert-PlaylistPlainPath $Archive
    $archiveParent=Split-Path -Parent $archive
    $fresh=& $module {param($root,$user) Assert-PlaylistPhysicalLocation $root $user} (Split-Path -Parent $archiveParent) $user
    if((Split-Path -Leaf $archiveParent) -ne 'preserved-build-inputs' -or $fresh.Equals($old,[StringComparison]::OrdinalIgnoreCase)){throw 'Junction preservation must be outside Live in the new test generation'}
    $source=Join-Path (Assert-PlaylistPlainPath $Repo) $Relative
    $null=Assert-PlaylistPlainPath (Split-Path -Parent $source)
    $item=Get-Item -LiteralPath $source -Force
    $rawTargets=@($item.Target)
    if(-not($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $item.LinkType -ne 'Junction' -or $rawTargets.Count -ne 1 -or -not [IO.Path]::IsPathRooted([string]$rawTargets[0])){throw 'Only a known generated junction entry can be preserved'}
    $actual=[IO.Path]::GetFullPath([string]$rawTargets[0]).TrimEnd('\','/')
    if($package) {
        $prefix=(Join-Path $old 'build/cached-packages')+'\'
        $tail=if($actual.StartsWith($prefix,[StringComparison]::OrdinalIgnoreCase)){$actual.Substring($prefix.Length)}else{''}
        if($tail -cnotmatch ('^[a-f0-9]{40}\\'+[regex]::Escape($packageName)+'$')){throw 'Generated package junction has an unproven previous target'}
    } elseif(-not $actual.Equals((Join-Path $old $targets[$Relative]),[StringComparison]::OrdinalIgnoreCase)){throw 'Generated junction has an unproven previous target'}
    $null=Assert-PlaylistPlainPath $actual
    $destination=Assert-PlaylistPlainPath (Join-Path $archive $Relative)
    if(Test-Path -LiteralPath $destination){throw 'Preserved generated entry already exists'}
    New-Item -ItemType Directory -Path (Split-Path -Parent $destination) -Force|Out-Null
    # Rename the junction itself on the same volume; never enumerate, remove,
    # recursively move or modify its old target directory.
    [IO.Directory]::Move($source,$destination)
}

function Move-PlaylistCargoCache {
    param([Parameter(Mandatory)][string]$PreviousTarget,[Parameter(Mandatory)][string]$Profile,[Parameter(Mandatory)][string]$Archive)
    $old=Assert-PlaylistPlainPath $PreviousTarget
    $fresh=Assert-PlaylistPlainPath (Join-Path $Profile 'build-target')
    $receipt=Assert-PlaylistPlainPath (Join-Path $Archive 'cargo-cache-move.json')
    if([IO.Path]::GetFileName($old) -ne 'build-target' -or [IO.Path]::GetFileName((Split-Path -Parent $old)) -ne 'creator-desktop-test' -or
        [IO.Path]::GetPathRoot($old) -ne [IO.Path]::GetPathRoot($fresh) -or
        -not $receipt.StartsWith((Join-Path $Profile 'preserved-build-inputs')+'\',[StringComparison]::OrdinalIgnoreCase) -or
        -not(Test-Path -LiteralPath $old -PathType Container) -or (Test-Path -LiteralPath $fresh) -or (Test-Path -LiteralPath $receipt)) {throw 'Cargo cache relocation requires an unoccupied same-volume target in the new generation'}
    $module=Get-Module Profil-Test -ErrorAction Stop
    # Windows attributes catch every reparse tag. The identity scan then
    # distinguishes Cargo's internal hardlinks from links outside this tree.
    & $module {param($path) Assert-PlaylistPlainTree $path 2000000} $old
    $verifier=Join-Path (Split-Path -Parent $module.Path) '../../scripts/verify-playlist-cargo-cache-tree.mjs'
    & node $verifier $old
    if($LASTEXITCODE -ne 0){throw 'Cargo cache has unproved filesystem links'}
    # Tauri prunes release/resources with Node. The existing deletion boundary
    # stays on the new profile, so reuse must relocate the generated tree.
    [IO.Directory]::Move($old,$fresh)
    $proof=[ordered]@{schema='playlist.cargo-cache-move.v1';previousTarget=$old;target=$fresh;method='same-volume-directory-rename';movedUtc=[DateTimeOffset]::UtcNow.ToString('o')}
    $bytes=[Text.UTF8Encoding]::new($false).GetBytes(($proof|ConvertTo-Json -Compress)+[Environment]::NewLine)
    $stream=[IO.File]::Open($receipt,'CreateNew','Write','None')
    try {$stream.Write($bytes,0,$bytes.Length);$stream.Flush($true)} finally {$stream.Dispose()}
}

$repo=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
Set-Location -LiteralPath $repo
Import-Module (Join-Path $repo 'teste/lib/Profil-Test.psm1') -Force
$pointer=Assert-PlaylistPlainPath (Join-Path $repo 'teste/local-settings.json')
if(-not(Test-Path -LiteralPath $pointer -PathType Leaf)){throw 'Physical playlist build profile pointer is missing'}
$profile=Get-PlaylistProfileRoot
$cargoTarget=Resolve-PlaylistCargoCache -Profile $profile
$build=Join-Path $profile 'build'
$stamp=[DateTime]::UtcNow.ToString('yyyyMMddTHHmmssfffZ')
$archive=Join-Path $profile ('preserved-build-inputs/'+$stamp)
if (-not [IO.Path]::IsPathFullyQualified($PackageCacheRoot)) { throw 'Pass an absolute path for PackageCacheRoot' }
$cached=(Resolve-Path -LiteralPath $PackageCacheRoot -ErrorAction Stop).ProviderPath
$busy=@(Get-CimInstance -Query "SELECT Name,ProcessId FROM Win32_Process WHERE Name='makensis.exe' OR Name='cargo.exe' OR Name='rustc.exe' OR (Name='node.exe' AND CommandLine LIKE '%build-codevalanche-desktop-tauri-windows.mjs%')")
if($busy.Count){throw 'Another build is active; candidate preparation is stopped'}
$previousLease=$null
$preparationLease=$null
$generationLease=$null
try {
# The Node builder opens its own execution handle after static preparation.
# Keep the pointer stable across that handoff as well as during preparation.
$generationLease=[IO.File]::Open((Assert-PlaylistPlainPath ($pointer+'.migration.lock')),'OpenOrCreate','ReadWrite','None')
$preparationLease=Enter-PlaylistExecutionLease -ProfileRoot $profile
if($ReuseCargoCacheFromProfile) {
    if(Test-Path -LiteralPath $cargoTarget){throw 'New generation already has a Cargo target; omit the one-time cache reuse option'}
    $module=Get-Module Profil-Test -ErrorAction Stop
    $user=[Environment]::GetFolderPath([Environment+SpecialFolder]::UserProfile)
    $old=& $module {param($root,$user) Assert-PlaylistPhysicalLocation $root $user} $ReuseCargoCacheFromProfile $user
    $oldLock=Assert-PlaylistPlainPath (Join-Path $old 'control/execution.lock')
    $previousLease=[IO.File]::Open($oldLock,'Open','ReadWrite','None')
    $previousTarget=Resolve-PlaylistCargoCache -Profile $profile -ReuseCargoCacheFromProfile $old
}
$cachedHead=(git -C $cached rev-parse HEAD).Trim()
$cacheReceipt=Get-Content -Raw -LiteralPath (Join-Path $cached 'dist-tauri/codevalanche-desktop-tauri-build-receipt.json')|ConvertFrom-Json
if($cacheReceipt.commit -ne $cachedHead -or -not $cacheReceipt.releaseBindable -or $cacheReceipt.payloadProfile -ne 'native'){throw 'Completed verified satellite cache unavailable'}
New-Item -ItemType Directory -Path $build,$archive -Force|Out-Null
$moves=[Collections.Generic.List[object]]::new()
function Preserve-Generated([string]$Relative) {
    $source=[IO.Path]::GetFullPath((Join-Path $repo $Relative))
    if(-not $source.StartsWith($repo+'\',[StringComparison]::OrdinalIgnoreCase)){throw 'Preservation source outside checkout'}
    if(-not(Test-Path -LiteralPath $source)){return}
    if(@(git ls-files -- $Relative).Count -gt 0){throw 'Cannot move tracked source'}
    $item=Get-Item -LiteralPath $source -Force
    if($item.Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Existing generated link needs explicit review'}
    $destination=Join-Path $archive $Relative
    if(-not[IO.Path]::GetFullPath($destination).StartsWith($profile+'\',[StringComparison]::OrdinalIgnoreCase)){throw 'Preservation destination outside test profile'}
    New-Item -ItemType Directory -Path (Split-Path -Parent $destination) -Force|Out-Null
    Move-Item -LiteralPath $source -Destination $destination
    $moves.Add([pscustomobject]@{source=$source;preserved=$destination})
}
function Mount-Generated([string]$Relative,[string]$Target,[switch]$ReadOnlyCache) {
    $source=Join-Path $repo $Relative
    if(-not $ReadOnlyCache -and -not[IO.Path]::GetFullPath($Target).StartsWith($profile+'\',[StringComparison]::OrdinalIgnoreCase)){throw 'Generated target outside profile'}
    if(Test-Path -LiteralPath $source){
        $existing=Get-Item -LiteralPath $source -Force
        if($existing.Attributes -band [IO.FileAttributes]::ReparsePoint){
            if([IO.Path]::GetFullPath([string]@($existing.Target)[0]).Equals([IO.Path]::GetFullPath($Target),[StringComparison]::OrdinalIgnoreCase)){return}
            if(-not $ReuseCargoCacheFromProfile){throw 'Different generated junction already exists'}
            Move-PlaylistGeneratedJunction -Repo $repo -Relative $Relative -PreviousProfile $ReuseCargoCacheFromProfile -Archive $archive
            $moves.Add([pscustomobject]@{source=$source;preserved=(Join-Path $archive $Relative);kind='junction-entry'})
        } else {
            Preserve-Generated $Relative
        }
    }
    New-Item -ItemType Directory -Path $Target,(Split-Path -Parent $source) -Force|Out-Null
    New-Item -ItemType Junction -Path $source -Target $Target|Out-Null
}
Mount-Generated '.playlist-build' $build
Mount-Generated 'desktop/studio-static/.next' (Join-Path $build 'next-cache')
Mount-Generated 'desktop/studio-static/out' (Join-Path $build 'static-export')
Mount-Generated 'desktop/studio-static/public' (Join-Path $repo 'public') -ReadOnlyCache
Mount-Generated 'desktop/src-tauri/gen' (Join-Path $build 'tauri-gen')
Mount-Generated 'desktop/src-tauri/build-info' (Join-Path $build 'build-info')
foreach($package in Get-ChildItem -LiteralPath (Join-Path $cached '.creator') -Directory -Filter '*-package'){
    $snapshot=Join-Path $build ('cached-packages/'+$cachedHead+'/'+$package.Name)
    if(-not(Test-Path -LiteralPath $snapshot)){
        New-Item -ItemType Directory -Path (Split-Path -Parent $snapshot) -Force|Out-Null
        Copy-Item -LiteralPath $package.FullName -Destination $snapshot -Recurse
    }
    foreach($file in Get-ChildItem -LiteralPath $package.FullName -File -Recurse){
        $copy=Join-Path $snapshot $file.FullName.Substring($package.FullName.Length+1)
        if((Get-FileHash -Algorithm SHA256 -LiteralPath $file.FullName).Hash -ne (Get-FileHash -Algorithm SHA256 -LiteralPath $copy).Hash){throw 'Satellite snapshot mismatch'}
    }
    Mount-Generated ('.creator/'+$package.Name) $snapshot
}
if((git -C $cached rev-parse HEAD).Trim() -ne $cachedHead){throw 'Satellite cache source changed during snapshot'}
foreach($stale in @('desktop/src-tauri/target','target')){if(Test-Path -LiteralPath (Join-Path $repo $stale)){Preserve-Generated $stale}}
$moves|ConvertTo-Json -Depth 4|Set-Content -LiteralPath (Join-Path $build 'preservation.json') -Encoding utf8
if($ReuseCargoCacheFromProfile){Move-PlaylistCargoCache -PreviousTarget $previousTarget -Profile $profile -Archive $archive}
if($PrepareOnly){Write-Output ('Prepared owned build layout: '+$build);return}
$env:APPDATA=Split-Path -Parent $profile
$env:CODEVALANCHE_PLAYLIST_BUILD='1'
$env:CARGO_TARGET_DIR=$cargoTarget
$env:CODEVALANCHE_PLAYLIST_STATIC_EXPORT_ROOT=Join-Path $build 'static-export'
$env:CARGO_INCREMENTAL='0';$env:CARGO_BUILD_JOBS='2';$env:CARGO_NET_OFFLINE='true';$env:RUSTUP_TOOLCHAIN='1.100.1'
$env:TEMP=Join-Path $build 'temp';$env:TMP=$env:TEMP
$env:CODEVALANCHE_DESKTOP_TAURI_APP_STAGE_DIR=Join-Path $build 'app-stage'
$env:CODEVALANCHE_DESKTOP_TAURI_UNPACKED_ROOT=Join-Path $build 'unpacked'
foreach($folder in @($env:TEMP,$env:CODEVALANCHE_DESKTOP_TAURI_APP_STAGE_DIR,$env:CODEVALANCHE_DESKTOP_TAURI_UNPACKED_ROOT)){New-Item -ItemType Directory -Path $folder -Force|Out-Null}
$guard=([uri](Join-Path $repo 'teste/lib/build-delete-guard.mjs')).AbsoluteUri
$env:NODE_OPTIONS='--max-old-space-size=10240 --import='+$guard
$env:NODE_PATH=Join-Path $repo 'node_modules'
$env:NEXT_TELEMETRY_DISABLED='1'
$env:CODEVALANCHE_DESKTOP_COMMIT=(git rev-parse HEAD).Trim()
$log=Join-Path $build ('candidate-'+$stamp+'.log')
$statePath=Join-Path $build 'candidate-state.json'
$state=[ordered]@{status='RUNNING';profile=$profile;source=$env:CODEVALANCHE_DESKTOP_COMMIT;log=$log;identity='rehearsal';installed=$false;productionAcceptance=$false;startedUtc=[DateTimeOffset]::UtcNow.ToString('o')}
$state|ConvertTo-Json|Set-Content -LiteralPath $statePath -Encoding utf8
try {
  try {
    & node node_modules/next/dist/bin/next build desktop/studio-static --webpack *> $log
    if($LASTEXITCODE -ne 0){throw 'Static UI build failed; inspect candidate log'}
    & node --input-type=module -e "import{writeVerifiedStaticStudioManifest}from './scripts/astra129/build-static-studio.mjs';const{evidence}=await writeVerifiedStaticStudioManifest(process.env.CODEVALANCHE_PLAYLIST_STATIC_EXPORT_ROOT);console.log(JSON.stringify(evidence));" *>> $log
    if($LASTEXITCODE -ne 0){throw 'Static UI manifest failed'}
  } finally {$preparationLease.Dispose();$preparationLease=$null}
  & node scripts/build-codevalanche-desktop-tauri-windows.mjs --rehearsal --install-identity rehearsal --payload native *>> $log
  $state.exitCode=$LASTEXITCODE;$state.status=if($LASTEXITCODE -eq 0){'PASS'}else{'FAIL'}
} catch {
  $state.exitCode=1;$state.status='FAIL'
  $state.finishedUtc=[DateTimeOffset]::UtcNow.ToString('o')
  $state|ConvertTo-Json|Set-Content -LiteralPath $statePath -Encoding utf8
  if(Test-Path -LiteralPath $log){Get-Content -LiteralPath $log -Tail 20}
  throw
}
$state.finishedUtc=[DateTimeOffset]::UtcNow.ToString('o')
$state|ConvertTo-Json|Set-Content -LiteralPath $statePath -Encoding utf8
Get-Content -LiteralPath $log -Tail 18
$state|ConvertTo-Json
exit $state.exitCode
} finally {
    if($preparationLease){$preparationLease.Dispose()}
    if($previousLease){$previousLease.Dispose()}
    if($generationLease){$generationLease.Dispose()}
}
