$ErrorActionPreference='Stop'
Import-Module (Join-Path $PSScriptRoot '../lib/Profil-Test.psm1') -Force
$module=Get-Module Profil-Test
$repo=Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$fixture=Join-Path ([IO.Path]::GetTempPath()) ('playlist-lanes-'+[guid]::NewGuid().ToString('N'))
$oldLane=$env:PLAYLIST_LANE
$leases=[Collections.Generic.List[IDisposable]]::new()
$layouts=@()
try {
    foreach($number in 1..4) {
        $env:PLAYLIST_LANE=[string]$number
        $name='creator-desktop-test-'+$number
        $root=Join-Path $fixture ('AppData/Roaming/'+$name)
        # Inject only a synthetic physical root. Exercise the real layout and leases.
        & $module {
            param($root,$fixture,$name)
            $script:PlaylistLaneRoots[$env:PLAYLIST_LANE]=Assert-PlaylistPhysicalLocation $root $fixture $name
        } $root $fixture $name
        $layout=New-PlaylistRunLayout -RepoRoot $repo -ReportDirectory (Join-Path $fixture ('report-'+$number))
        if($layout.Root -cne $root){throw 'Layout escaped its numbered root.'}
        $layouts+= $layout
        $leases.Add((Enter-PlaylistExecutionLease -Layout $layout))
        $app=[IO.File]::Open($layout.AppLock,'OpenOrCreate','ReadWrite','None')
        $leases.Add($app)
        $refused=$false
        try {$duplicate=Enter-PlaylistExecutionLease -Layout $layout; $duplicate.Dispose()} catch {$refused=$true}
        if(-not $refused){throw 'A second runner entered the same lane.'}
    }
    $env:PLAYLIST_LANE='1'
    $refused=$false
    try {$foreign=Enter-PlaylistExecutionLease -Layout $layouts[1]; $foreign.Dispose()} catch {$refused=$true}
    if(-not $refused){throw 'Lane 1 accepted a foreign layout.'}
    foreach($field in 'Root','Live','Stage','AppLock','ExecutionLock','ReportDirectory'){
        if(@($layouts | Select-Object -ExpandProperty $field -Unique).Count -ne 4){throw ('Lanes share '+$field)}
    }
    Write-Output 'PASS: four isolated physical layouts and exclusive runner/app locks.'
} finally {
    foreach($lease in $leases){$lease.Dispose()}
    $env:PLAYLIST_LANE=$oldLane
    $temp=[IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\','/')+'\'
    $target=[IO.Path]::GetFullPath($fixture)
    if($target.StartsWith($temp,[StringComparison]::OrdinalIgnoreCase) -and [IO.Path]::GetFileName($target) -match '^playlist-lanes-[a-f0-9]{32}$' -and (Test-Path -LiteralPath $target)){
        Remove-Item -LiteralPath $target -Recurse -Force
    }
}
