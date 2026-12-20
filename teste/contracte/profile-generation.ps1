$ErrorActionPreference='Stop'
Import-Module (Join-Path $PSScriptRoot '../lib/Profil-Test.psm1') -Force
$module=Get-Module Profil-Test
$fixture=Join-Path $env:TEMP ('cv_generation_'+[guid]::NewGuid().ToString('N').Substring(0,8))
New-Item -ItemType Directory -Path $fixture | Out-Null
function Require($condition,[string]$message){if(-not $condition){throw $message}}
function Refuses([scriptblock]$operation,[string]$message){$refused=$false;try{&$operation}catch{$refused=$true};Require $refused $message}
function Fixture([string]$name){
    $base=Join-Path $fixture $name
    $old=Join-Path $base 'creator-desktop-test'
    New-Item -ItemType Directory -Path (Join-Path $old 'control'),(Join-Path $old 'live') -Force|Out-Null
    foreach($lock in @('execution.lock','app.lock')){[IO.File]::WriteAllText((Join-Path $old ('control/'+$lock)),'')}
    [IO.File]::WriteAllText((Join-Path $old 'live/sentinel'),'preserved')
    $settings=Join-Path $base 'local-settings.json'
    [IO.File]::WriteAllText($settings,(@{schema=1;profileRoot=$old}|ConvertTo-Json -Compress))
    & $module {param($path,$root) $script:PlaylistProfileSettingsPath=$path;$script:PlaylistProfileRootCache=$root} $settings $old
    return @{old=$old;new=(Join-Path $base 'qa-generations/20261107/creator-desktop-test');settings=$settings}
}
$f=Fixture 'success'
$sessionPath=Join-Path $f.old 'control/session.json'
$session=@{schema='CODEVALANCHE_PLAYLIST_TEST_MODE_V1';runId='old-session';profile='creator-desktop-test';pid=1234}|ConvertTo-Json -Compress
[IO.File]::WriteAllText($sessionPath,$session)
$webview=Get-Module Owned-WebView -All
Refuses {& $webview {param($root) Assert-PlaylistWebViewDrainProof $root} $f.old} 'Legacy session without drain proof was admitted.'
Switch-PlaylistProfileGeneration -ExpectedRoot $f.old -NewRoot $f.new | Out-Null
$pointer=Get-Content -LiteralPath $f.settings -Raw|ConvertFrom-Json
Require ($pointer.profileRoot -eq $f.new) 'Explicit generation did not update the physical pointer.'
Require ((Get-PlaylistProfileRoot) -eq $f.new) 'Module cache retained the old generation.'
Require ([IO.File]::ReadAllText((Join-Path $f.old 'live/sentinel')) -eq 'preserved') 'Old live changed.'
Require (-not(Test-Path -LiteralPath (Join-Path $f.new 'live'))) 'Migration copied or reset live state.'
$witness=Get-Content -LiteralPath (Join-Path $f.new 'control/contracts/profile-generation.json') -Raw|ConvertFrom-Json
Require ($witness.schema -eq 'playlist.profile-generation.v1' -and $witness.previousState -eq 'legacy-unobserved' -and $witness.decision -eq 'fresh-root') 'Missing truthful migration witness.'
Require (-not(Test-Path -LiteralPath (Join-Path $f.new 'control/webview-drain.json'))) 'Migration fabricated drain proof.'
Require ([IO.File]::ReadAllText($sessionPath) -ceq $session) 'Legacy session evidence changed.'
Require (-not(Test-Path -LiteralPath (Join-Path $f.new 'control/session.json'))) 'Old session was copied into the new generation.'
& $webview {param($root) Assert-PlaylistWebViewDrainProof $root} $f.new
Require (Test-Path -LiteralPath (Join-Path $f.new 'control/contracts/previous-local-settings.json')) 'Old pointer was not preserved.'
Refuses {Switch-PlaylistProfileGeneration -ExpectedRoot $f.old -NewRoot (Join-Path $fixture 'stale/creator-desktop-test')} 'Stale expected pointer was accepted.'
$f=Fixture 'stale-execution-lease'
$repo=Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$layout=New-PlaylistRunLayout -RepoRoot $repo -RunId 'stale-layout' -ReportDirectory (Join-Path $fixture 'stale-report')
Switch-PlaylistProfileGeneration -ExpectedRoot $f.old -NewRoot $f.new|Out-Null
# An independent runner can retain its old module cache across the pointer change.
& $module {param($old) $script:PlaylistProfileRootCache=$old} $f.old
Refuses {
    $stale=Enter-PlaylistExecutionLease -Layout $layout
    $stale.Dispose()
} 'A cached layout acquired the retired generation execution lease.'
$probe=[IO.File]::Open($layout.ExecutionLock,'Open','ReadWrite','None')
$probe.Dispose()
try {
    Reset-PlaylistTestProfile -Layout $layout -Baseline (Join-Path $PSScriptRoot '../date/baseline.json')
    throw 'Stale reset reached the retired generation.'
} catch {
    Require ($_.Exception.Message -match 'playlist_profile_generation_changed') "Reset did not report an active generation mismatch. $($_.Exception.Message)"
}
Require ([IO.File]::ReadAllText((Join-Path $f.old 'live/sentinel')) -eq 'preserved') 'Stale lease attempt touched old live data.'
$f=Fixture 'stale-candidate-lease'
Switch-PlaylistProfileGeneration -ExpectedRoot $f.old -NewRoot $f.new|Out-Null
& $module {param($old) $script:PlaylistProfileRootCache=$old} $f.old
try {
    $stale=Enter-PlaylistExecutionLease -ProfileRoot $f.old
    $stale.Dispose()
    throw 'Stale candidate acquired the retired generation execution lease.'
} catch {
    Require ($_.Exception.Message -match 'playlist_profile_generation_changed') "Candidate lease did not report an active generation mismatch. $($_.Exception.Message)"
}
& $module {param($root) $script:PlaylistProfileRootCache=$root} $f.new
$freshLease=Enter-PlaylistExecutionLease -ProfileRoot $f.new
$freshLease.Dispose()
$f=Fixture 'busy'
$lease=[IO.File]::Open((Join-Path $f.old 'control/app.lock'),'Open','ReadWrite','None')
try {Refuses {Switch-PlaylistProfileGeneration -ExpectedRoot $f.old -NewRoot $f.new} 'Active old app lease was bypassed.'} finally {$lease.Dispose()}
Require ((Get-Content -LiteralPath $f.settings -Raw|ConvertFrom-Json).profileRoot -eq $f.old) 'Failed migration changed pointer.'
$f=Fixture 'nonempty'
New-Item -ItemType Directory -Path $f.new -Force|Out-Null
[IO.File]::WriteAllText((Join-Path $f.new 'sentinel'),'keep')
Refuses {Switch-PlaylistProfileGeneration -ExpectedRoot $f.old -NewRoot $f.new} 'Existing generation data was admitted.'
$f=Fixture 'credentials'
$credentials=Join-Path $f.old 'control/credentials'
New-Item -ItemType Directory -Path $credentials|Out-Null
[IO.File]::WriteAllText((Join-Path $credentials 'anthropic.dpapi'),('A'*128))
[IO.File]::WriteAllText((Join-Path $credentials 'claude-key.ready.json'),(@{schema='creator-playlist-credential-ready@1';kind='claude-key';profile='creator-desktop-test';ready=$true;dedicated=$true;createdAt='2026-11-07T00:00:00Z'}|ConvertTo-Json -Compress))
[IO.File]::WriteAllText((Join-Path $credentials 'account.ready.json'),'not transferable')
Switch-PlaylistProfileGeneration -ExpectedRoot $f.old -NewRoot $f.new -CarryEncryptedClaudeFixture|Out-Null
Require ([IO.File]::ReadAllText((Join-Path $f.new 'control/credentials/anthropic.dpapi')) -eq ('A'*128)) 'Ciphertext was not carried unchanged.'
Require (-not(Test-Path -LiteralPath (Join-Path $f.new 'control/credentials/account.ready.json'))) 'Account readiness leaked into fresh root.'
$f=Fixture 'hardlink'
$credentials=Join-Path $f.old 'control/credentials'
New-Item -ItemType Directory -Path $credentials|Out-Null
[IO.File]::WriteAllText((Join-Path $credentials 'original'),'opaque')
New-Item -ItemType HardLink -Path (Join-Path $credentials 'anthropic.dpapi') -Target (Join-Path $credentials 'original')|Out-Null
Refuses {Switch-PlaylistProfileGeneration -ExpectedRoot $f.old -NewRoot $f.new -CarryEncryptedClaudeFixture} 'Linked encrypted fixture was admitted.'

# Synthetic pinned executable metadata. Nothing executes this fixture binary.
$toolDir=Join-Path $fixture 'tool-fixtures'
New-Item -ItemType Directory -Path $toolDir|Out-Null
$tool=Join-Path $toolDir 'pwsh.exe'
$toolPayload=Join-Path $toolDir 'payload'
[IO.File]::WriteAllText($toolPayload,'synthetic pinned PowerShell 7 tool')
# Installed MSIX executables can have multiple links to the same verified bytes.
New-Item -ItemType HardLink -Path $tool -Target $toolPayload|Out-Null
$toolHash=(Get-FileHash -LiteralPath $tool -Algorithm SHA256).Hash.ToLowerInvariant()
function Write-ToolFixture($case,[string]$file,[string]$hash) {
    [IO.File]::WriteAllText((Join-Path $case.old 'control/test-tools.json'),(@{schema='playlist.test-tools.v1';powershell7=@{file=$file;sha256=$hash}}|ConvertTo-Json -Compress))
}
function Require-ToolResolution($case) {
    $registry=Join-Path $case.new 'control/test-tools.json'
    Require (Test-Path -LiteralPath $registry -PathType Leaf) 'Fresh generation lost the verified PowerShell 7 registration.'
    $receipt=Get-Content -LiteralPath $registry -Raw|ConvertFrom-Json
    Require ($receipt.schema -ceq 'playlist.test-tools.v1' -and $receipt.powershell7.file -ceq $tool -and $receipt.powershell7.sha256 -ceq $toolHash) 'Fresh registration changed the pinned tool identity.'
    $resolver=Join-Path $PSScriptRoot '../lib/windows-powershell-hosts.ts'
    $probe=@'
import { pathToFileURL } from 'node:url'
const [resolver, root, expected] = process.argv.slice(1)
const { resolvePowerShellHost } = await import(pathToFileURL(resolver).href)
if (resolvePowerShellHost(7, {}, root) !== expected) process.exitCode = 1
'@
    & (Get-Command node -ErrorAction Stop).Source --input-type=module -e $probe $resolver $case.new $tool
    Require ($LASTEXITCODE -eq 0) 'Fresh registration does not resolve without PATH.'
}
$f=Fixture 'verified-powershell7'
Write-ToolFixture $f $tool $toolHash
$result=Switch-PlaylistProfileGeneration -ExpectedRoot $f.old -NewRoot $f.new
Require-ToolResolution $f
Require ($result.powershell7Registration -ceq 'verified-carried') 'Verified tool transfer was not witnessed.'

$missingTool=Join-Path $toolDir 'missing/pwsh.exe'
$f=Fixture 'stale-powershell7'
Write-ToolFixture $f $missingTool $toolHash
$result=Switch-PlaylistProfileGeneration -ExpectedRoot $f.old -NewRoot $f.new
Require ($result.powershell7Registration -ceq 'legacy-unusable') 'Stale tool registration was not classified.'
Require (-not(Test-Path -LiteralPath (Join-Path $f.new 'control/test-tools.json'))) 'Stale registration followed the fresh root.'

$f=Fixture 'linked-powershell7-receipt'
Write-ToolFixture $f $tool $toolHash
New-Item -ItemType HardLink -Path (Join-Path $f.old 'control/registry-alias') -Target (Join-Path $f.old 'control/test-tools.json')|Out-Null
$result=Switch-PlaylistProfileGeneration -ExpectedRoot $f.old -NewRoot $f.new
Require ($result.powershell7Registration -ceq 'legacy-unusable') 'A hardlinked profile receipt was treated as trusted metadata.'
Require (-not(Test-Path -LiteralPath (Join-Path $f.new 'control/test-tools.json'))) 'A hardlinked profile receipt followed the fresh root.'

$f=Fixture 'explicit-powershell7'
Write-ToolFixture $f $missingTool $toolHash
$result=Switch-PlaylistProfileGeneration -ExpectedRoot $f.old -NewRoot $f.new -PowerShell7Path $tool -PowerShell7Sha256 $toolHash
Require-ToolResolution $f
Require ($result.powershell7Registration -ceq 'verified-explicit') 'Explicit verified replacement was not witnessed.'

$f=Fixture 'wrong-powershell7-hash'
Refuses {Switch-PlaylistProfileGeneration -ExpectedRoot $f.old -NewRoot $f.new -PowerShell7Path $tool -PowerShell7Sha256 ('0'*64)} 'Wrong explicit tool hash was accepted.'
Require ((Get-Content -LiteralPath $f.settings -Raw|ConvertFrom-Json).profileRoot -eq $f.old) 'Wrong tool hash changed the active pointer.'
Require (-not(Test-Path -LiteralPath $f.new)) 'Wrong tool hash wrote a fresh root.'

Write-Output 'PASS: fresh generation CAS, durable witness, stale runner/candidate/reset refusal, old data retained, busy/nonempty refusal, opaque credential allowlist, verified PowerShell 7 tool.'
