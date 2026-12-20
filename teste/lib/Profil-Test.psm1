Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
Import-Module (Join-Path $PSScriptRoot 'Owned-WebView.psm1')
$script:PlaylistProfileRootCache=$null
$script:PlaylistLaneRoots=@{}
$script:PlaylistProfileSettingsPath=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../local-settings.json'))

function Assert-PlaylistPhysicalLocation([string]$Root,[string]$UserProfile,[string]$ProfileName='creator-desktop-test') {
    $full=[IO.Path]::GetFullPath($Root).TrimEnd('\','/')
    $appData=[IO.Path]::GetFullPath((Join-Path $UserProfile 'AppData')).TrimEnd('\','/')+'\'
    if([IO.Path]::GetFileName($full) -ne $ProfileName -or -not $full.StartsWith($appData,[StringComparison]::OrdinalIgnoreCase)) {throw 'Profilul de test trebuie să fie în AppData al utilizatorului real și să aibă numele creator-desktop-test.'}
    foreach($part in ((Split-Path -Parent $full) -split '[\\/]')) {
        if($part -match '^(creator-desktop|creator-desktop-test(?:-[1-4])?|creator desktop|creatordesktop|codevalanche|codevalanchedesktop|codevalanche desktop)$'){throw 'Profilul de test nu poate fi plasat într-un profil sau director de producție.'}
    }
    return (Assert-PlaylistPlainPath $full)
}

function Save-PlaylistProfileSettings([string]$Root) {
    $settings=Assert-PlaylistPlainPath $script:PlaylistProfileSettingsPath
    if(Test-Path -LiteralPath $settings) {
        $existing=Get-Content -LiteralPath $settings -Raw | ConvertFrom-Json
        if($existing.schema -ne 1 -or -not ([string]$existing.profileRoot).Equals($Root,[StringComparison]::OrdinalIgnoreCase)){throw 'Pointerul local existent nu corespunde profilului fizic; a fost păstrat.'}
        return
    }
    $bytes=[Text.UTF8Encoding]::new($false).GetBytes((@{schema=1;profileRoot=$Root} | ConvertTo-Json -Compress)+[Environment]::NewLine)
    $file=[IO.File]::Open($settings,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
    try {$file.Write($bytes,0,$bytes.Length);$file.Flush($true)} finally {$file.Dispose()}
}

function Confirm-PlaylistPowerShell7Tool([string]$File,[string]$Sha256) {
    if($File -notmatch '^[A-Za-z]:[\\/]' -or [IO.Path]::GetFileName($File) -ine 'pwsh.exe' -or $Sha256 -notmatch '^[a-f0-9]{64}$'){
        throw 'Instrumentul PowerShell 7 necesită o cale locală absolută și un SHA-256 verificabil.'
    }
    $full=[IO.Path]::GetFullPath($File)
    $null=Assert-PlaylistPlainPath ([IO.Path]::GetDirectoryName($full))
    if(-not(Test-Path -LiteralPath $full -PathType Leaf)){
        throw 'Instrumentul PowerShell 7 înregistrat lipsește.'
    }
    # This is a read-only installed tool, not a profile-owned data file.
    # Windows package binaries can be hardlinked. Verify their pinned bytes.
    $item=Get-Item -LiteralPath $full -Force
    if(($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or (Get-FileHash -LiteralPath $full -Algorithm SHA256).Hash -ine $Sha256){
        throw 'Instrumentul PowerShell 7 înregistrat lipsește sau s-a schimbat.'
    }
    return @{file=$full;sha256=$Sha256.ToLowerInvariant()}
}

# An operator-only generation change. This never certifies the legacy browser
# tree as drained and never resets, copies or retires the previous live profile.
function Switch-PlaylistProfileGeneration {
    param([Parameter(Mandatory)][string]$ExpectedRoot,[Parameter(Mandatory)][string]$NewRoot,[switch]$CarryEncryptedClaudeFixture,
        [string]$PowerShell7Path,[string]$PowerShell7Sha256)
    $user=[Environment]::GetFolderPath([Environment+SpecialFolder]::UserProfile)
    $old=Assert-PlaylistPhysicalLocation $ExpectedRoot $user
    $fresh=Assert-PlaylistPhysicalLocation $NewRoot $user
    if($fresh.Equals($old,[StringComparison]::OrdinalIgnoreCase) -or $fresh.StartsWith($old+'\',[StringComparison]::OrdinalIgnoreCase) -or $old.StartsWith($fresh+'\',[StringComparison]::OrdinalIgnoreCase)){throw 'Generația nouă trebuie să fie fizică și separată de profilul păstrat.'}
    $settings=Assert-PlaylistPlainPath $script:PlaylistProfileSettingsPath
    $leases=[Collections.Generic.List[IDisposable]]::new()
    try {
        $leases.Add([IO.File]::Open((Assert-PlaylistPlainPath ($settings+'.migration.lock')),'OpenOrCreate','ReadWrite','None'))
        $original=[IO.File]::ReadAllBytes($settings)
        $pointer=[Text.Encoding]::UTF8.GetString($original).TrimStart([char]0xfeff)|ConvertFrom-Json
        if($pointer.schema -ne 1 -or @($pointer.PSObject.Properties.Name).Count -ne 2 -or -not ([string]$pointer.profileRoot).Equals($old,[StringComparison]::OrdinalIgnoreCase)){throw 'Pointerul local s-a schimbat; migrarea explicită a fost refuzată.'}
        foreach($name in @('execution.lock','app.lock')) {
            $leases.Add([IO.File]::Open((Assert-PlaylistPlainPath (Join-Path $old ('control/'+$name))),'Open','ReadWrite','None'))
        }
        $node=(Get-Command node -ErrorAction Stop).Source
        $native=(& $node (Join-Path $PSScriptRoot 'resolve-profile-root.mjs') $old $user)|ConvertFrom-Json
        if($LASTEXITCODE -ne 0 -or -not $old.Equals([string]$native.root,[StringComparison]::OrdinalIgnoreCase)){throw 'Profilul anterior nu este calea fizică atestată.'}
        $null=Assert-PlaylistPhysicalLocation $fresh $native.user
        $tool=$null
        $toolDisposition='absent'
        if($PSBoundParameters.ContainsKey('PowerShell7Path') -or $PSBoundParameters.ContainsKey('PowerShell7Sha256')) {
            $tool=Confirm-PlaylistPowerShell7Tool $PowerShell7Path $PowerShell7Sha256
            $toolDisposition='verified-explicit'
        } else {
            $legacyRegistry=Join-Path $old 'control/test-tools.json'
            if(Test-Path -LiteralPath $legacyRegistry) {
                $toolDisposition='legacy-unusable'
                try {
                    $registry=Get-Item -LiteralPath (Assert-PlaylistPlainPath $legacyRegistry)
                    if($registry.PSIsContainer -or $registry.Length -gt 4096){throw 'Registrul instrumentelor este invalid.'}
                    $prior=Get-Content -LiteralPath $registry.FullName -Raw|ConvertFrom-Json
                    $registryFields=($prior.PSObject.Properties.Name|Sort-Object)-join '|'
                    $toolFields=($prior.powershell7.PSObject.Properties.Name|Sort-Object)-join '|'
                    if($prior.schema -cne 'playlist.test-tools.v1' -or $registryFields -cne 'powershell7|schema' -or $toolFields -cne 'file|sha256'){
                        throw 'Registrul instrumentelor este invalid.'
                    }
                    $tool=Confirm-PlaylistPowerShell7Tool $prior.powershell7.file $prior.powershell7.sha256
                    $toolDisposition='verified-carried'
                } catch {
                    # An optional stale registration must not block a fresh root.
                    # Only a verified executable identity is transferred.
                }
            }
        }
        if(Test-Path -LiteralPath $fresh) {
            if(-not(Test-Path -LiteralPath $fresh -PathType Container) -or @(Get-ChildItem -LiteralPath $fresh -Force).Count){throw 'Generația nouă trebuie să fie goală; datele existente sunt păstrate.'}
        } else {New-Item -ItemType Directory -Path $fresh -Force|Out-Null}
        $resolved=(& $node (Join-Path $PSScriptRoot 'resolve-profile-root.mjs') $fresh $user)|ConvertFrom-Json
        if($LASTEXITCODE -ne 0 -or -not $fresh.Equals([string]$resolved.root,[StringComparison]::OrdinalIgnoreCase)){throw 'Generația nouă nu este o cale fizică simplă.'}
        $control=Join-Path $fresh 'control'
        New-Item -ItemType Directory -Path $control|Out-Null
        foreach($name in @('execution.lock','app.lock')) {$leases.Add([IO.File]::Open((Join-Path $control $name),'CreateNew','ReadWrite','None'))}
        $contracts=Join-Path $control 'contracts'
        New-Item -ItemType Directory -Path $contracts|Out-Null
        if($tool) {
            $registry=@{schema='playlist.test-tools.v1';powershell7=$tool}
            $bytes=[Text.UTF8Encoding]::new($false).GetBytes(($registry|ConvertTo-Json -Compress)+[Environment]::NewLine)
            $stream=[IO.File]::Open((Join-Path $control 'test-tools.json'),'CreateNew','Write','None')
            try {$stream.Write($bytes,0,$bytes.Length);$stream.Flush($true)} finally {$stream.Dispose()}
        }
        $credentialDisposition='unavailable'
        if($CarryEncryptedClaudeFixture) {
            $source=Join-Path $old 'control/credentials'
            $blob=Assert-PlaylistPlainPath (Join-Path $source 'anthropic.dpapi')
            $ready=Assert-PlaylistPlainPath (Join-Path $source 'claude-key.ready.json')
            $hasBlob=Test-Path -LiteralPath $blob -PathType Leaf
            $hasReady=Test-Path -LiteralPath $ready -PathType Leaf
            if($hasBlob -ne $hasReady){throw 'Fixture-ul criptat dedicat este incomplet; pointerul a fost păstrat.'}
            if($hasBlob) {
                $blobInfo=Get-Item -LiteralPath $blob
                $readyInfo=Get-Item -LiteralPath $ready
                if($blobInfo.Length -lt 80 -or $blobInfo.Length -gt 65538 -or $readyInfo.Length -gt 4096){throw 'Dimensiunea fixture-ului criptat dedicat nu este validă.'}
                $receipt=Get-Content -LiteralPath $ready -Raw|ConvertFrom-Json
                $created=[DateTimeOffset]::MinValue
                $fields=($receipt.PSObject.Properties.Name|Sort-Object)-join '|'
                if($fields -cnotin @('createdAt|dedicated|kind|profile|ready|schema','createdAt|dedicated|kind|pid|profile|ready|runId|schema') -or
                    $receipt.schema -cne 'creator-playlist-credential-ready@1' -or $receipt.kind -cne 'claude-key' -or $receipt.profile -cne 'creator-desktop-test' -or
                    $receipt.ready -isnot [bool] -or -not $receipt.ready -or $receipt.dedicated -isnot [bool] -or -not $receipt.dedicated -or
                    -not [DateTimeOffset]::TryParse([string]$receipt.createdAt,[ref]$created) -or
                    ($fields.Contains('|pid|') -and ($receipt.pid -isnot [int] -and $receipt.pid -isnot [long] -or $receipt.pid -le 0 -or $receipt.runId -cnotmatch '^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$'))){throw 'Receipt-ul fixture-ului dedicat nu este valid.'}
                $destination=Join-Path $control 'credentials'
                New-Item -ItemType Directory -Path $destination|Out-Null
                # CurrentUser DPAPI with null entropy is path-independent. Copy
                # only opaque ciphertext plus its existing dedicated receipt;
                # account/browser login state is deliberately not transferred.
                foreach($file in @($blob,$ready)) {[IO.File]::Copy((Assert-PlaylistPlainPath $file),(Join-Path $destination ([IO.Path]::GetFileName($file))),$false)}
                $credentialDisposition='encrypted-claude-fixture-only'
            }
        }
        $sha256=[Security.Cryptography.SHA256]::Create()
        try {$hash=[BitConverter]::ToString($sha256.ComputeHash($original)).Replace('-','').ToLowerInvariant()} finally {$sha256.Dispose()}
        $witness=[ordered]@{schema='playlist.profile-generation.v1';decision='fresh-root';previousState='legacy-unobserved';previousRoot=$old;profileRoot=$fresh;previousSettingsSha256=$hash;oldRootPreserved=$true;account='unavailable';claudeFixture=$credentialDisposition;powershell7Registration=$toolDisposition;createdUtc=[DateTimeOffset]::UtcNow.ToString('o')}
        $witnessBytes=[Text.UTF8Encoding]::new($false).GetBytes(($witness|ConvertTo-Json -Compress)+[Environment]::NewLine)
        $stream=[IO.File]::Open((Join-Path $contracts 'profile-generation.json'),'CreateNew','Write','None')
        try {$stream.Write($witnessBytes,0,$witnessBytes.Length);$stream.Flush($true)} finally {$stream.Dispose()}
        $temporary=Assert-PlaylistPlainPath ($settings+'.'+[guid]::NewGuid().ToString('N')+'.tmp')
        $bytes=[Text.UTF8Encoding]::new($false).GetBytes((@{schema=1;profileRoot=$fresh}|ConvertTo-Json -Compress)+[Environment]::NewLine)
        $stream=[IO.File]::Open($temporary,'CreateNew','Write','None')
        try {$stream.Write($bytes,0,$bytes.Length);$stream.Flush($true)} finally {$stream.Dispose()}
        $current=[IO.File]::ReadAllBytes($settings)
        if([Convert]::ToBase64String($current) -cne [Convert]::ToBase64String($original)){throw 'Pointerul local s-a schimbat; generația pregătită rămâne neactivată.'}
        [IO.File]::Replace($temporary,$settings,(Join-Path $contracts 'previous-local-settings.json'))
        $script:PlaylistProfileRootCache=$fresh
        return [pscustomobject]$witness
    } finally {for($index=$leases.Count-1;$index -ge 0;$index--){$leases[$index].Dispose()}}
}

function Get-PlaylistProfileRoot {
    param([switch]$Persist)
    if($env:PLAYLIST_LANE) {
        if($env:PLAYLIST_LANE -cnotmatch '^[1-4]$'){throw 'Bandă de test invalidă.'}
        if(-not $script:PlaylistLaneRoots.ContainsKey($env:PLAYLIST_LANE)) {
            $name='creator-desktop-test-'+$env:PLAYLIST_LANE
            $user=[Environment]::GetFolderPath([Environment+SpecialFolder]::UserProfile)
            $appData=[Environment]::GetFolderPath([Environment+SpecialFolder]::ApplicationData)
            $candidate=Assert-PlaylistPhysicalLocation (Join-Path $appData $name) $user $name
            New-Item -ItemType Directory -Path $candidate -Force|Out-Null
            $node=(Get-Command node -ErrorAction Stop).Source
            $resolved=& $node (Join-Path $PSScriptRoot 'resolve-profile-root.mjs') $candidate $user
            if($LASTEXITCODE -ne 0){throw 'Directorul fizic al benzii nu a putut fi confirmat.'}
            $native=$resolved | ConvertFrom-Json
            $script:PlaylistLaneRoots[$env:PLAYLIST_LANE]=Assert-PlaylistPhysicalLocation $native.root $native.user $name
        }
        return $script:PlaylistLaneRoots[$env:PLAYLIST_LANE]
    }
    if(-not $script:PlaylistProfileRootCache) {
        $userProfile=[Environment]::GetFolderPath([Environment+SpecialFolder]::UserProfile)
        $settings=Assert-PlaylistPlainPath $script:PlaylistProfileSettingsPath
        if(Test-Path -LiteralPath $settings) {
            $pointer=Get-Content -LiteralPath $settings -Raw | ConvertFrom-Json
            if($pointer.schema -ne 1 -or [string]::IsNullOrWhiteSpace($pointer.profileRoot)){throw 'Pointerul local al profilului de test nu este valid.'}
            $candidate=Assert-PlaylistPhysicalLocation $pointer.profileRoot $userProfile
            if(-not(Test-Path -LiteralPath $candidate -PathType Container)){throw 'Profilul fizic indicat nu există; pointerul nu este înlocuit automat.'}
        } else {
            $appData=[Environment]::GetFolderPath([Environment+SpecialFolder]::ApplicationData)
            if([string]::IsNullOrWhiteSpace($appData)){throw 'Nu este disponibil folderul de date al utilizatorului.'}
            $candidate=Assert-PlaylistPhysicalLocation (Join-Path $appData 'creator-desktop-test') $userProfile
            New-Item -ItemType Directory -Path $candidate -Force | Out-Null
        }
        # MSIX redirects Roaming without a symlink. Only realpathSync.native
        # opens the existing path by handle and reveals the physical directory.
        # Run once per module, never once per ancestor/layout assertion.
        $node=(Get-Command node -ErrorAction Stop).Source
        $resolved=& $node (Join-Path $PSScriptRoot 'resolve-profile-root.mjs') $candidate $userProfile
        if($LASTEXITCODE -ne 0){throw 'Directorul fizic al profilului de test nu a putut fi confirmat.'}
        $native=$resolved | ConvertFrom-Json
        $physical=Assert-PlaylistPhysicalLocation $native.root $native.user
        if((Test-Path -LiteralPath $settings) -and -not $physical.Equals($candidate,[StringComparison]::OrdinalIgnoreCase)){throw 'Pointerul local trebuie să conțină calea fizică, nu aliasul virtualizat.'}
        $script:PlaylistProfileRootCache=$physical
    }
    if($Persist){Save-PlaylistProfileSettings $script:PlaylistProfileRootCache}
    return $script:PlaylistProfileRootCache
}

function Assert-PlaylistPlainPath([Parameter(Mandatory)][string]$Path) {
    $full=[IO.Path]::GetFullPath($Path)
    if($full.StartsWith('\\') -or $full.Contains([char]0)){throw 'Calea de test trebuie să fie locală.'}
    $cursor=$full
    while(-not [string]::IsNullOrEmpty($cursor)) {
        if(Test-Path -LiteralPath $cursor) {
            $item=Get-Item -LiteralPath $cursor -Force
            if(($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0){throw 'O cale de test conține o legătură sau un punct de redirecționare.'}
            $linkType=$item.PSObject.Properties['LinkType']
            if(-not $item.PSIsContainer -and $linkType -and $linkType.Value -eq 'HardLink'){throw 'Un fișier de test este legat fizic de altă cale; operația a fost refuzată.'}
        }
        $parent=[IO.Path]::GetDirectoryName($cursor)
        if($parent -eq $cursor){break}
        $cursor=$parent
    }
    return $full
}

function Assert-PlaylistOwnedRoot([string]$Root) {
    $full=Assert-PlaylistPlainPath $Root
    $fixed=Get-PlaylistProfileRoot
    # Nested roots are used only by the small, non-app contract fixtures. The
    # runner always uses the exact fixed OS root and never accepts an override.
    if(-not ($full.Equals($fixed,[StringComparison]::OrdinalIgnoreCase) -or (-not $env:PLAYLIST_LANE -and $full.StartsWith($fixed+'\',[StringComparison]::OrdinalIgnoreCase)))) {
        throw 'Operația este permisă numai în profilul separat creator-desktop-test.'
    }
    return $full
}

function Assert-PlaylistActiveGeneration([string]$ExpectedRoot) {
    # Numbered lanes have fixed physical roots and no generation pointer.
    if($env:PLAYLIST_LANE){return}
    # An already-resolved physical root is only a snapshot. Read the persisted
    # pointer under the lease that a generation change must also acquire.
    $settings=Assert-PlaylistPlainPath $script:PlaylistProfileSettingsPath
    $pointer=Get-Content -LiteralPath $settings -Raw|ConvertFrom-Json
    if($pointer.schema -ne 1 -or @($pointer.PSObject.Properties.Name).Count -ne 2 -or
        -not ([string]$pointer.profileRoot).Equals($ExpectedRoot,[StringComparison]::OrdinalIgnoreCase)){
        throw 'playlist_profile_generation_changed: Generația activă a profilului de test s-a schimbat.'
    }
}

function Assert-PlaylistPlainTree([string]$Path,[int]$EntryLimit=0) {
    $null=Assert-PlaylistPlainPath $Path
    if(-not(Test-Path -LiteralPath $Path)){return}
    $queue=[Collections.Generic.Stack[string]]::new()
    $queue.Push($Path)
    $entryCount=0
    while($queue.Count -gt 0) {
        $current=$queue.Pop()
        foreach($item in Get-ChildItem -LiteralPath $current -Force) {
            if($EntryLimit -gt 0 -and (++$entryCount) -gt $EntryLimit){throw 'Arborele generat depășește limita de inspecție.'}
            if(($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0){throw 'Resetarea a fost refuzată: profilul de test conține o redirecționare.'}
            if($item.PSIsContainer){$queue.Push($item.FullName)}
        }
    }
}

function Assert-PlaylistLayout($Layout) {
    $root=Assert-PlaylistOwnedRoot $Layout.Root
    if($Layout.RunId -notmatch '^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$'){throw 'Identificator de rulare invalid.'}
    $expected=@{
        Live=(Join-Path $root 'live'); Control=(Join-Path $root 'control')
        AppLock=(Join-Path $root 'control/app.lock'); ExecutionLock=(Join-Path $root 'control/execution.lock')
        Stage=(Join-Path $root ('artifacts/'+$Layout.RunId))
        ReportStage=(Join-Path $root ('artifacts/'+$Layout.RunId+'/report'))
    }
    foreach($key in $expected.Keys) {
        $actual=[IO.Path]::GetFullPath([string]$Layout.$key)
        if(-not $actual.Equals([IO.Path]::GetFullPath($expected[$key]),[StringComparison]::OrdinalIgnoreCase)){throw 'Structura rulării nu corespunde lease-urilor și profilului de test.'}
        $null=Assert-PlaylistPlainPath $actual
    }
}

function Initialize-PlaylistReportDirectory($Layout) {
    $final=Assert-PlaylistPlainPath $Layout.ReportDirectory
    $marker=Assert-PlaylistPlainPath (Join-Path $final '.playlist-run.json')
    if(Test-Path -LiteralPath $marker) {
        $owner=Get-Content -LiteralPath $marker -Raw | ConvertFrom-Json
        if($owner.schema -ne 'CODEVALANCHE_PLAYLIST_REPORT_OWNER_V1' -or $owner.runId -ne $Layout.RunId){throw 'Raportul aparține altei rulări; a fost păstrat.'}
        return
    }
    if((Test-Path -LiteralPath $final) -and @(Get-ChildItem -LiteralPath $final -Force).Count -gt 0){throw 'Raportul anterior este păstrat; exportul nu îl suprascrie.'}
    New-Item -ItemType Directory -Path $final -Force | Out-Null
    $bytes=[Text.UTF8Encoding]::new($false).GetBytes((@{schema='CODEVALANCHE_PLAYLIST_REPORT_OWNER_V1';runId=$Layout.RunId}|ConvertTo-Json -Compress)+[Environment]::NewLine)
    $file=[IO.File]::Open($marker,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
    try {$file.Write($bytes,0,$bytes.Length);$file.Flush($true)} finally {$file.Dispose()}
}

function New-PlaylistRunLayout {
    param(
        [Parameter(Mandatory)][string]$RepoRoot,
        [string]$RunId=([DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss')+'-'+[guid]::NewGuid().ToString('N').Substring(0,8)),
        [string]$ProfileRoot=(Get-PlaylistProfileRoot),
        [string]$ReportDirectory
    )
    if($RunId -notmatch '^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$'){throw 'Identificatorul rulării nu este valid.'}
    $root=Assert-PlaylistOwnedRoot $ProfileRoot
    $repo=[IO.Path]::GetFullPath($RepoRoot)
    $control=Join-Path $root 'control'
    $live=Join-Path $root 'live'
    $stage=Join-Path $root ('artifacts/'+$RunId)
    foreach($folder in @($root,$control,$stage)) {
        $null=Assert-PlaylistPlainPath $folder
        if($folder -eq $stage -and (Test-Path -LiteralPath $folder) -and @(Get-ChildItem -LiteralPath $folder -Force).Count -gt 0){throw 'Rularea există deja; dovezile anterioare sunt păstrate.'}
        New-Item -ItemType Directory -Path $folder -Force | Out-Null
    }
    if([string]::IsNullOrWhiteSpace($ReportDirectory)) {
        $romanian=[TimeZoneInfo]::FindSystemTimeZoneById('GTB Standard Time')
        $stamp=[TimeZoneInfo]::ConvertTimeFromUtc([DateTime]::UtcNow,$romanian).ToString('yyyy-MM-dd_HHmm')
        $reports=Join-Path (Split-Path -Parent $repo) '_teste/rapoarte'
        $ReportDirectory=Join-Path $reports $stamp
        $suffix=1
        while(Test-Path -LiteralPath $ReportDirectory){$suffix++;$ReportDirectory=Join-Path $reports ($stamp+'_'+$suffix.ToString('00'))}
    }
    $final=Assert-PlaylistPlainPath $ReportDirectory
    if((Test-Path -LiteralPath $final) -and @(Get-ChildItem -LiteralPath $final -Force).Count -gt 0){throw 'Folderul raportului conține deja fișiere; nimic nu va fi suprascris.'}
    $layout=[pscustomobject]@{
        RepoRoot=$repo; RunId=$RunId; Root=$root; Live=$live; Control=$control; Stage=$stage
        ReportStage=(Join-Path $stage 'report'); ReportDirectory=$final
        AppLock=(Join-Path $control 'app.lock'); ExecutionLock=(Join-Path $control 'execution.lock')
    }
    # Reserve the fresh final directory now; a later busy runner cannot claim
    # this run's minute-named folder while its first fixture is still starting.
    Initialize-PlaylistReportDirectory $layout
    return $layout
}

function Enter-PlaylistExecutionLease {
    [CmdletBinding(DefaultParameterSetName='Layout')]
    param(
        [Parameter(Mandatory,ParameterSetName='Layout')]$Layout,
        [Parameter(Mandatory,ParameterSetName='Profile')][string]$ProfileRoot
    )
    $expected=Get-PlaylistProfileRoot
    if($PSCmdlet.ParameterSetName -eq 'Layout') {
        Assert-PlaylistLayout $Layout
        $lock=Assert-PlaylistPlainPath $Layout.ExecutionLock
    } else {
        $root=Assert-PlaylistPlainPath $ProfileRoot
        if(-not $root.Equals($expected,[StringComparison]::OrdinalIgnoreCase)){throw 'Lease-ul cere profilul fizic de test selectat.'}
        $control=Assert-PlaylistPlainPath (Join-Path $root 'control')
        if(-not(Test-Path -LiteralPath $control -PathType Container)){New-Item -ItemType Directory -Path $control|Out-Null}
        $lock=Assert-PlaylistPlainPath (Join-Path $control 'execution.lock')
    }
    try {$lease=[IO.File]::Open($lock,[IO.FileMode]::OpenOrCreate,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)}
    catch [IO.IOException] {throw 'O compilare sau altă rulare de teste este deja în curs. Profilul nu a fost resetat.'}
    try {Assert-PlaylistActiveGeneration $expected}
    catch {$lease.Dispose();throw}
    return $lease
}

function Reset-PlaylistTestProfile {
    param([Parameter(Mandatory)]$Layout,[Parameter(Mandatory)][string]$Baseline)
    Assert-PlaylistLayout $Layout
    $root=Assert-PlaylistOwnedRoot $Layout.Root
    $live=[IO.Path]::GetFullPath($Layout.Live)
    if(-not $live.Equals((Join-Path $root 'live'),[StringComparison]::OrdinalIgnoreCase)){throw 'Resetarea poate atinge numai directorul live al profilului de test.'}
    $null=Assert-PlaylistPlainPath $Layout.AppLock
    $baselinePath=Assert-PlaylistPlainPath $Baseline
    $allowedData=[IO.Path]::GetFullPath((Join-Path $Layout.RepoRoot 'teste/date'))+'\'
    if(-not $baselinePath.StartsWith($allowedData,[StringComparison]::OrdinalIgnoreCase)){throw 'Datele congelate trebuie să provină din teste/date.'}
    $blueprint=Get-Content -LiteralPath $baselinePath -Raw | ConvertFrom-Json
    if($blueprint.schemaVersion -ne 1 -or $blueprint.kind -ne 'codevalanche-playlist-fixture' -or $blueprint.mode -ne 'guest' -or @($blueprint.projects).Count -ne 2){throw 'Datele congelate nu sunt o configurație Guest declarativă validă.'}
    foreach($property in $blueprint.PSObject.Properties.Name){if($property -notin @('schemaVersion','kind','mode','projects','preconditions')){throw 'Datele congelate pot conține numai proiecte și conversații declarative, fără conturi sau chei.'}}
    $preconditions=$blueprint.preconditions
    if((@($preconditions.PSObject.Properties.Name | Sort-Object) -join '|') -cne 'measuredBoot|nativeConnections|newTopBar' -or $preconditions.newTopBar -isnot [bool] -or $preconditions.newTopBar -ne $true -or $preconditions.measuredBoot -cne 'restart-after-setup' -or @($preconditions.nativeConnections).Count -ne 2){throw 'Precondițiile congelate trebuie să fie numai preferința publică și observarea CLI-urilor oficiale.'}
    $required=@(@{source='codex-primary';harnessId='codex';driverId='codex'},@{source='claude-primary';harnessId='claude-code';driverId='anthropic-cli'})
    for($i=0;$i -lt 2;$i++) {
        $entry=$preconditions.nativeConnections[$i]
        if((@($entry.PSObject.Properties.Name | Sort-Object) -join '|') -cne 'driverId|harnessId|source' -or $entry.source -cne $required[$i].source -or $entry.harnessId -cne $required[$i].harnessId -or $entry.driverId -cne $required[$i].driverId){throw 'Precondițiile CLI nu pot conține chei, conturi sau alte câmpuri.'}
    }
    foreach($project in $blueprint.projects) {
        foreach($property in $project.PSObject.Properties.Name){if($property -notin @('key','name','relativeRoot','conversations')){throw 'Un proiect congelat conține câmpuri care nu sunt declarative.'}}
        if([string]::IsNullOrWhiteSpace($project.key) -or [string]::IsNullOrWhiteSpace($project.name) -or $project.relativeRoot -match '(^[\\/]|[:]|(^|[\\/])\.\.([\\/]|$))'){throw 'Calea proiectului de probă nu este relativă și sigură.'}
        foreach($conversation in $project.conversations){foreach($property in $conversation.PSObject.Properties.Name){if($property -ne 'title'){throw 'Conversațiile congelate declară numai titlul; mesajele și autentificarea nu sunt fabricate.'}}}
    }
    try {$appLease=[IO.File]::Open($Layout.AppLock,[IO.FileMode]::OpenOrCreate,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)}
    catch [IO.IOException] {throw 'Aplicația de test este încă deschisă. Resetarea a fost refuzată.'}
    try {
        Assert-PlaylistActiveGeneration (Get-PlaylistProfileRoot)
        # A prior teardown may have failed after releasing the main app lease.
        Assert-PlaylistWebViewAbsent -ProfileRoot $root
        Assert-PlaylistPlainTree $live
        # Resolve/check immediately before the only recursive deletion. This
        # target is always root/live, never the root/control or artifact tree.
        $target=Assert-PlaylistPlainPath $live
        if(-not $target.Equals((Join-Path $root 'live'),[StringComparison]::OrdinalIgnoreCase)){throw 'Ținta resetării s-a schimbat.'}
        if(Test-Path -LiteralPath $target){Remove-Item -LiteralPath $target -Recurse -Force}
        New-Item -ItemType Directory -Path (Join-Path $live 'fixtures') -Force | Out-Null
        Copy-Item -LiteralPath $baselinePath -Destination (Join-Path $live 'fixtures/baseline.json')
        # Test mode declares this exact path. A missing explicitly declared file
        # is correctly read-only in the native authority; seed official defaults.
        $settingsBaseline=Assert-PlaylistPlainPath (Join-Path $PSScriptRoot '../date/settings.json')
        Copy-Item -LiteralPath $settingsBaseline -Destination (Join-Path $live 'settings.json')
        # Native/UI owners create actual projects and conversations from this
        # blueprint. There is no fabricated database, session or authentication.
    } finally {$appLease.Dispose()}
}

function Export-PlaylistReport {
    param([Parameter(Mandatory)]$Layout)
    Assert-PlaylistLayout $Layout
    Assert-PlaylistPlainTree $Layout.ReportStage
    $stage=[IO.Path]::GetFullPath($Layout.ReportStage)
    if(-not $stage.StartsWith($Layout.Stage+'\',[StringComparison]::OrdinalIgnoreCase)){throw 'Raportul nu aparține stagingului acestei rulări.'}
    if(-not(Test-Path -LiteralPath (Join-Path $stage 'rezultat.json'))){throw 'Raportul nu conține un rezultat verificabil.'}
    $final=Assert-PlaylistPlainPath $Layout.ReportDirectory
    Initialize-PlaylistReportDirectory $Layout
    $queue=[Collections.Generic.Stack[string]]::new()
    $queue.Push($stage)
    while($queue.Count -gt 0) {
        foreach($item in Get-ChildItem -LiteralPath $queue.Pop() -Force) {
            $null=Assert-PlaylistPlainPath $item.FullName
            $relative=$item.FullName.Substring($stage.Length).TrimStart('\','/')
            $destination=Join-Path $final $relative
            $null=Assert-PlaylistPlainPath $destination
            if($item.PSIsContainer){New-Item -ItemType Directory -Path $destination -Force | Out-Null;$queue.Push($item.FullName)}
            else {
                $mutable=$relative -in @('rezultat.json','raport.html')
                if((Test-Path -LiteralPath $destination) -and -not $mutable) {
                    if((Get-Item -LiteralPath $destination).Length -ne $item.Length){throw 'O dovadă publicată anterior nu poate fi înlocuită.'}
                } else {[IO.File]::Copy($item.FullName,$destination,$mutable)}
            }
        }
    }
    return (Join-Path $final 'raport.html')
}

Export-ModuleMember -Function Get-PlaylistProfileRoot,Assert-PlaylistPlainPath,New-PlaylistRunLayout,Enter-PlaylistExecutionLease,Reset-PlaylistTestProfile,Export-PlaylistReport,Switch-PlaylistProfileGeneration
