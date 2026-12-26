# Windows chat comparison. Run against an extracted (never installed) kit on E:.
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$Executabil,
  [Parameter(Mandatory)][ValidatePattern('^[0-9a-fA-F]{64}$')][string]$Sha256Asteptat,
  [Parameter(Mandatory)][ValidateSet('revenire','ciorna','c0')][string]$Scenariu,
  [Parameter(Mandatory)][ValidatePattern('^[A-Za-z0-9-]+$')][string]$Eticheta,
  [string]$Variante = '',
  [string]$Laborator = 'E:\work\build\codex-chat-rc1-infrastructura-1180-1'
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath $Laborator).Path
if (!$root.StartsWith('E:\work\build\',[StringComparison]::OrdinalIgnoreCase) -or
    $root.StartsWith('E:\work\build\release-27-product-stage-neon',[StringComparison]::OrdinalIgnoreCase)) {
  throw 'Alege dosarul separat al laboratorului pe E:.'
}
$exe = (Resolve-Path -LiteralPath $Executabil).Path
if (!$exe.StartsWith($root + '\',[StringComparison]::OrdinalIgnoreCase)) { throw 'Executabilul trebuie extras în laboratorul propriu.' }
$hash = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash
if ($hash -ne $Sha256Asteptat) { throw 'Amprenta executabilului este diferită.' }
$node = 'E:\work\tools\node\node-v24.24.0-win-x64\node.exe'
$checkout = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
$lockPath = Join-Path $env:LOCALAPPDATA 'codevalanche-ui-probe.lock'
try {
  $lock = [IO.FileStream]::new($lockPath,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::Read,4096,[IO.FileOptions]::DeleteOnClose)
} catch [IO.IOException] {
  throw 'O altă probă deține lacătul Windows.'
}
try {
  $id = $Eticheta + '-' + $Scenariu + '-' + (Get-Date -Format 'ddHHmmss') + '-' + [Guid]::NewGuid().ToString('N').Substring(0,6)
  $description = [Text.Encoding]::UTF8.GetBytes("CHAT-RC $id PID $PID")
  $lock.Write($description,0,$description.Length)
  $lock.Flush()
  $output = Join-Path $root "rezultate/$id"
  $profile = Join-Path $root "profiluri/$id"
  New-Item -ItemType Directory -Force -Path $output,$profile,(Join-Path $root 'tmp') | Out-Null
  $env:TEMP = $env:TMP = Join-Path $root 'tmp'
  $env:STACHETA_EXE = $exe
  $env:STACHETA_APPDATA = $profile
  $env:STACHETA_REZULTATE = $output
  $env:PROBA_SCENARIU = $Scenariu
  $env:PROBA_ETICHETA = $id
  $env:PROBA_RULARE = $id
  $env:PROBA_VARIANTE = $Variante
  $metadata = Join-Path (Split-Path -Parent $exe) 'resources/build-info/creator-desktop-build-info.json'
  $build = Get-Content -LiteralPath $metadata -Raw | ConvertFrom-Json
  [pscustomobject]@{ id=$id; executabil=$exe; sha256=$hash; profil=$profile; kit=$build;
    checkout=$checkout; head=(& git -C $checkout rev-parse HEAD); scenariu=$Scenariu; variante=$Variante } |
    ConvertTo-Json -Depth 12 | Set-Content -LiteralPath (Join-Path $output 'identitate.json') -Encoding utf8
  Write-Output "DOVEZI=$output"
  Push-Location -LiteralPath $checkout
  try {
    & $node node_modules/playwright/cli.js test '--config=teste/chat-rc/playwright.config.ts' *> (Join-Path $output 'runner.log')
    $code = $LASTEXITCODE
  } finally { Pop-Location }
  Get-Content -LiteralPath (Join-Path $output 'runner.log') -Tail 24
  exit $code
} finally {
  $lock.Dispose()
}
