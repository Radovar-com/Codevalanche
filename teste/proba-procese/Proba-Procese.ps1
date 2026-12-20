#requires -Version 5.1
# P13 T4 (execuție 36, worker E): numără procesele aplicației după ieșire și după cădere, pe copia EXACTĂ a unui
# instalator (despachetat cu 7-Zip, nimic instalat), pe un profil de probă nou sub E:\work\fixtures\36-e-procese.
# Nu atinge profilul lui Maintainer și nu folosește contul lui. Ține lacătul probei reale cât rulează.
# Ieșire: cod 0 = VERDE (zero procese rămase), 1 = ROȘU. Chitanța: <Iesire>\chitanta-<versiune>-<ora>\CHITANTA.md
# Exemplu: powershell -NoProfile -ExecutionPolicy Bypass -File teste\proba-procese\Proba-Procese.ps1 -Instalator E:\...\Setup.exe
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Instalator,
  [string]$Iesire = 'E:/work/fixtures/36-e-procese/chitante',
  [string]$Litera = 'E'
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$checkout = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$node = (Get-Command node.exe).Source
$sevenZip = 'C:/Program Files/7-Zip/7z.exe'
$lacat = Join-Path $env:LOCALAPPDATA 'codevalanche-ui-probe.lock'
$stamp = (Get-Date).ToUniversalTime().ToString('ddHHmmss')
$lucru = "E:/work/fixtures/36-e-procese/$stamp"

try { $fs = [IO.File]::Open($lacat, 'CreateNew', 'Write') } catch { Write-Host "Lacătul probei reale e luat: $(Get-Content -LiteralPath $lacat -Raw -ErrorAction SilentlyContinue)"; exit 2 }
$b = [Text.Encoding]::UTF8.GetBytes("$Litera $((Get-Date).ToString('o')) Proba-Procese`n"); $fs.Write($b, 0, $b.Length); $fs.Close()
try {
  New-Item -ItemType Directory -Force $lucru | Out-Null
  $hash = (Get-FileHash -LiteralPath $Instalator -Algorithm SHA256).Hash.ToLower()
  & $sevenZip x -y "-o$lucru/despachetat" $Instalator *> "$lucru/7z.log"
  if ($LASTEXITCODE -ne 0) { throw "7-Zip nu a despachetat instalatorul (cod $LASTEXITCODE)" }
  $exe = Get-ChildItem -LiteralPath "$lucru/despachetat" -Filter 'Codevalanche.exe' -Recurse -Depth 2 | Select-Object -First 1
  if (!$exe) { throw 'Instalatorul nu conține Codevalanche.exe' }
  $versiune = try { (Get-Content -LiteralPath (Join-Path $exe.DirectoryName 'resources/build-info/creator-desktop-build-info.json') -Raw | ConvertFrom-Json).version } catch { '?' }
  $out = Join-Path $Iesire "chitanta-$versiune-$stamp"
  New-Item -ItemType Directory -Force $out | Out-Null
  $env:STACHETA_EXE = $exe.FullName; $env:STACHETA_APPDATA = "$lucru/profil"; $env:STACHETA_REZULTATE = $out; $env:STACHETA_VERSIUNE = ''
  $t = [Diagnostics.Stopwatch]::StartNew()
  Push-Location -LiteralPath $checkout
  try { $ErrorActionPreference = 'Continue'; & $node node_modules/playwright/cli.js test --config=teste/proba-procese/playwright.config.ts *> (Join-Path $out 'runner.log') }
  finally { $ErrorActionPreference = 'Stop'; Pop-Location }
  $rows = @()
  $jl = Join-Path $out 'procese.jsonl'
  if (Test-Path -LiteralPath $jl) { $rows = @(Get-Content -LiteralPath $jl -Encoding utf8 | Where-Object { $_.Trim() } | ForEach-Object { $_ | ConvertFrom-Json }) }
  $verde = $rows.Count -eq 2
  $md = @("# Proba procese (P13 T4) — $versiune", '', "Instalator: ``$Instalator`` (sha256 $hash)", "Durata: $([int]$t.Elapsed.TotalSeconds) s", '',
    '| Ieșire | Procese în arbore | Rămase după 20 s | Care |', '|---|---|---|---|')
  foreach ($r in $rows) { if ($r.ramase -ne 0) { $verde = $false }; $md += "| $($r.iesire) | $($r.procese) ($($r.nume -join ', ')) | $($r.ramase) | $($r.ramaseNume -join ', ') |" }
  $md += ''; $md += "**Verdict: $(if ($verde) { 'VERDE — zero procese rămase' } else { 'ROȘU' })**"
  [IO.File]::WriteAllLines((Join-Path $out 'CHITANTA.md'), $md, (New-Object System.Text.UTF8Encoding($false)))
  Write-Host ($md -join "`n"); Write-Host "Chitanța: $(Join-Path $out 'CHITANTA.md')"
  if ($verde) { exit 0 } else { exit 1 }
} finally { Remove-Item -LiteralPath $lacat -Force -ErrorAction SilentlyContinue }
