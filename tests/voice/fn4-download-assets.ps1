param([Parameter(Mandatory=$true)][string]$DestinationRoot)
$ErrorActionPreference = 'Stop'
$taskRepositoryRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
$taskAllowedRoot = [IO.Path]::GetFullPath((Join-Path $taskRepositoryRoot '.fn4-tools')) + [IO.Path]::DirectorySeparatorChar
$taskAssetsRoot = [IO.Path]::GetFullPath($DestinationRoot)
if (-not $taskAssetsRoot.StartsWith($taskAllowedRoot, [StringComparison]::OrdinalIgnoreCase)) { throw 'FN4 voice asset fixtures must stay inside this worktree .fn4-tools directory.' }
$taskCatalog = Get-Content -LiteralPath (Join-Path $taskRepositoryRoot 'desktop/native/rust/codevalanche-conversations/src/voice/catalog.json') -Raw | ConvertFrom-Json
foreach ($taskAsset in $taskCatalog.assets) {
    $taskTarget = [IO.Path]::GetFullPath((Join-Path $taskAssetsRoot $taskAsset.relativePath))
    if (-not $taskTarget.StartsWith($taskAssetsRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { throw 'Asset path escaped the generated fixture root.' }
    $taskValid = $false
    if (Test-Path -LiteralPath $taskTarget -PathType Leaf) {
        $taskValid = (Get-Item -LiteralPath $taskTarget).Length -eq $taskAsset.bytes -and (Get-FileHash -LiteralPath $taskTarget -Algorithm SHA256).Hash.ToLowerInvariant() -eq $taskAsset.sha256
    }
    if (-not $taskValid) {
        New-Item -ItemType Directory -Force -Path ([IO.Path]::GetDirectoryName($taskTarget)) | Out-Null
        $taskPart = $taskTarget + '.download-part'
        Invoke-WebRequest -Uri $taskAsset.url -OutFile $taskPart -TimeoutSec 600
        if ((Get-Item -LiteralPath $taskPart).Length -ne $taskAsset.bytes -or (Get-FileHash -LiteralPath $taskPart -Algorithm SHA256).Hash.ToLowerInvariant() -ne $taskAsset.sha256) { throw "Voice fixture integrity mismatch: $($taskAsset.relativePath)" }
        Move-Item -LiteralPath $taskPart -Destination $taskTarget -Force
    }
    [ordered]@{ path=$taskAsset.relativePath; bytes=$taskAsset.bytes; sha256=$taskAsset.sha256; verified=$true } | ConvertTo-Json -Compress
}
