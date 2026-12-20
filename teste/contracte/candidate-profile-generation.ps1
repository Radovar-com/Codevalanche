$ErrorActionPreference='Stop'
Import-Module (Join-Path $PSScriptRoot '../lib/Profil-Test.psm1') -Force
$candidate=Join-Path $PSScriptRoot '../../scripts/build-codevalanche-playlist-candidate.ps1'
$ast=[Management.Automation.Language.Parser]::ParseFile($candidate,[ref]$null,[ref]$null)
foreach($function in $ast.FindAll({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst]},$false)) {
    if($function.Name -in @('Resolve-PlaylistCargoCache','Move-PlaylistGeneratedJunction','Move-PlaylistCargoCache')){. ([scriptblock]::Create($function.Extent.Text))}
}
function Require($condition,[string]$message){if(-not $condition){throw $message}}
function Refuses([scriptblock]$operation,[string]$message){$refused=$false;try{&$operation}catch{$refused=$true};Require $refused $message}
$fixture=Join-Path $env:TEMP ('cv_candidate_'+[guid]::NewGuid().ToString('N').Substring(0,8))
$old=Join-Path $fixture 'old/creator-desktop-test'
$fresh=Join-Path $fixture 'fresh/creator-desktop-test'
$repo=Join-Path $fixture 'repo'
New-Item -ItemType Directory -Path (Join-Path $old 'build-target'),(Join-Path $old 'build'),(Join-Path $old 'control'),(Join-Path $old 'installed'),$fresh,$repo -Force|Out-Null
$exe=Join-Path $old 'installed/Codevalanche.exe'
[IO.File]::WriteAllText($exe,'synthetic-nonexecuted-image')
$sha=(Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()
$source='a'*40
$built=@{status='PASS';identity='rehearsal';exitCode=0;profile=$old;source=$source;finishedUtc='2026-11-07T00:00:00Z'}
$receipt=@{schema='codevalanche-playlist-test-install@1';installed=$true;installIdentity='rehearsal';sourceCommit=$source;exe=$exe;sha256=$sha;installerSha256=('b'*64);verifiedAt='2026-11-07T00:00:01Z'}
$built|ConvertTo-Json|Set-Content -LiteralPath (Join-Path $old 'build/candidate-state.json')
$receipt|ConvertTo-Json|Set-Content -LiteralPath (Join-Path $old 'control/test-install.json')
[IO.File]::WriteAllText((Join-Path $old 'build-target/cache-sentinel'),'mutable cache')
Refuses {Resolve-PlaylistCargoCache -Profile $fresh -ReuseCargoCacheFromProfile $old} 'Cache from a root without a matching migration witness was admitted.'
New-Item -ItemType Directory -Path (Join-Path $fresh 'control/contracts') -Force|Out-Null
@{schema='playlist.profile-generation.v1';decision='fresh-root';previousState='legacy-unobserved';oldRootPreserved=$true;previousRoot=$old;profileRoot=$fresh}|ConvertTo-Json|Set-Content -LiteralPath (Join-Path $fresh 'control/contracts/profile-generation.json')
Require ((Resolve-PlaylistCargoCache -Profile $fresh -ReuseCargoCacheFromProfile $old) -eq (Join-Path $old 'build-target')) 'Validated cache was not reused.'
Require ((Resolve-PlaylistCargoCache -Profile $fresh) -eq (Join-Path $fresh 'build-target')) 'Ordinary build target changed.'
$receipt.sourceCommit='c'*40
$receipt|ConvertTo-Json|Set-Content -LiteralPath (Join-Path $old 'control/test-install.json')
Refuses {Resolve-PlaylistCargoCache -Profile $fresh -ReuseCargoCacheFromProfile $old} 'Mismatched old receipts were admitted.'
$receipt.sourceCommit=$source
$receipt|ConvertTo-Json|Set-Content -LiteralPath (Join-Path $old 'control/test-install.json')
Refuses {Resolve-PlaylistCargoCache -Profile $fresh -ReuseCargoCacheFromProfile 'D:/work/creator-desktop-test'} 'Foreign-drive cache root was admitted.'
$target=Join-Path $old 'build/static-export'
New-Item -ItemType Directory -Path $target,(Join-Path $repo 'desktop/studio-static') -Force|Out-Null
[IO.File]::WriteAllText((Join-Path $target 'old-ui'),'preserve')
$link=Join-Path $repo 'desktop/studio-static/out'
New-Item -ItemType Junction -Path $link -Target $target|Out-Null
$archive=Join-Path $fresh 'preserved-build-inputs/contract'
Move-PlaylistGeneratedJunction -Repo $repo -Relative 'desktop/studio-static/out' -PreviousProfile $old -Archive $archive
Require (-not(Test-Path -LiteralPath $link)) 'Old junction entry was not moved.'
Require ((Get-Item -LiteralPath (Join-Path $archive 'desktop/studio-static/out')).Attributes -band [IO.FileAttributes]::ReparsePoint) 'Preserved entry lost junction identity.'
Require ([IO.File]::ReadAllText((Join-Path $target 'old-ui')) -eq 'preserve') 'Move touched old target contents.'
New-Item -ItemType Junction -Path $link -Target (Join-Path $old 'build-target')|Out-Null
Refuses {Move-PlaylistGeneratedJunction -Repo $repo -Relative 'desktop/studio-static/out' -PreviousProfile $old -Archive $archive} 'Wrong old junction target was rebound.'
Refuses {Move-PlaylistGeneratedJunction -Repo $repo -Relative 'unknown' -PreviousProfile $old -Archive $archive} 'Unknown junction name was authorized.'
$oldTarget=Resolve-PlaylistCargoCache -Profile $fresh -ReuseCargoCacheFromProfile $old
$freshTarget=Join-Path $fresh 'build-target'
New-Item -ItemType Directory -Path $freshTarget|Out-Null
Refuses {Move-PlaylistCargoCache -PreviousTarget $oldTarget -Profile $fresh -Archive $archive} 'An existing Cargo target was overwritten.'
[IO.Directory]::Delete($freshTarget)
New-Item -ItemType HardLink -Path (Join-Path $oldTarget 'internal-hardlink') -Target (Join-Path $oldTarget 'cache-sentinel')|Out-Null
Move-PlaylistCargoCache -PreviousTarget $oldTarget -Profile $fresh -Archive $archive
Require (-not(Test-Path -LiteralPath $oldTarget)) 'Old Cargo directory remained active after the move.'
Require ([IO.File]::ReadAllText((Join-Path $freshTarget 'cache-sentinel')) -eq 'mutable cache') 'Generated Cargo bytes were not preserved under the new deletion boundary.'
Require (Test-Path -LiteralPath (Join-Path $archive 'cargo-cache-move.json')) 'Cargo cache relocation has no receipt.'
Require (Test-Path -LiteralPath $exe) 'Cargo move touched old installed evidence.'
Require ([IO.File]::ReadAllText((Join-Path $freshTarget 'internal-hardlink')) -eq 'mutable cache') 'Internal Cargo hardlink was not preserved.'
$unsafeAdmissions=[Collections.Generic.List[string]]::new()
foreach($kind in @('nested-junction','external-hardlink')) {
    $bad=Join-Path $fixture $kind
    $badOld=Join-Path $bad 'old/creator-desktop-test/build-target'
    $badFresh=Join-Path $bad 'fresh/creator-desktop-test'
    $badArchive=Join-Path $badFresh 'preserved-build-inputs/contract'
    $outside=Join-Path $bad 'outside'
    New-Item -ItemType Directory -Path (Join-Path $badOld 'nested'),$badArchive,$outside -Force|Out-Null
    $outsideFile=Join-Path $outside 'sentinel'
    [IO.File]::WriteAllText($outsideFile,'outside data')
    if($kind -eq 'nested-junction') {
        New-Item -ItemType Junction -Path (Join-Path $badOld 'nested/foreign') -Target $outside|Out-Null
    } else {
        New-Item -ItemType HardLink -Path (Join-Path $badOld 'nested/foreign') -Target $outsideFile|Out-Null
    }
    $refused=$false
    try {Move-PlaylistCargoCache -PreviousTarget $badOld -Profile $badFresh -Archive $badArchive}
    catch {$refused=$true}
    if(-not $refused){$unsafeAdmissions.Add($kind)}
    Require ([IO.File]::ReadAllText($outsideFile) -eq 'outside data') 'Cache refusal touched external data.'
    if($refused){Require (Test-Path -LiteralPath $badOld) 'Cache refusal moved the original cache.'}
}
Require ($unsafeAdmissions.Count -eq 0) ("Unsafe generated cache was moved: "+($unsafeAdmissions -join ', '))
$text=[IO.File]::ReadAllText($candidate)
Require ($text -notmatch 'CARGO_TARGET_DIR\.replace') 'Static export still derives from reused Cargo cache.'
Write-Output 'PASS: actual candidate helpers validate old cache receipts and owned scope; move only known exact junction entries; preserve targets; separate static output.'
