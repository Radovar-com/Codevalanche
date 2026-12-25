#requires -Version 5.1
# PROBA REDESCHIS (11 dec 2026): doar pasul t01-segmente-redeschis din proba Chat, pe un profil de probă vechi (se rulează pe loc, cu copie de siguranță)
# (cel care are deja conversația „Examen C”), fără Claude și fără conturi. Nu pornește nimic în profilul lui Maintainer.
#
# Pornește-l ÎN AFARA pachetului MSIX:
#   powershell -NoProfile -ExecutionPolicy Bypass -File E:\work\fixtures\36-d-actualizare\rehearsal\Start-OutsidePackage.ps1 `
#     -Script <acest fișier> -Arguments "-ProfilVechi E:\work\fixtures\mesaje\profil-corp-10152935" -WorkingDirectory E:\work\fixtures\mesaje\repetitie
# Cod de ieșire: 0 verde, 1 roșu, 2 eroare de pregătire, 3 lacătul e ocupat.
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$ProfilVechi,
  [string]$Exe = 'E:\work\fixtures\mesaje\exe-corp-8a8bc68830e1\$R8\Codevalanche.exe',
  [string]$Checkout = 'E:\work\checkouts\mesaje-candidat-2',
  [string]$IdPas = 'claude:toolu_01Ja5oS65ZRESvh62hUNSdCr',
  [string]$Eticheta = 'redeschis',
  [string]$Rezultate = 'E:\work\fixtures\reparatii-probe-10d\rezultate'
)
$ErrorActionPreference = 'Stop'
$lacat = Join-Path $env:LOCALAPPDATA 'codevalanche-ui-probe.lock'
$node = 'E:\work\tools\node\node-v24.24.0-win-x64\node.exe'
$proba = 'E:\work\fixtures\mesaje\proba'
$stamp = (Get-Date).ToUniversalTime().ToString('ddHHmmss')
$nume = "$Eticheta-$stamp"
$out = Join-Path $Rezultate $nume
$specDir = Join-Path $Checkout 'teste\proba-chat-36'
$cod = 2
try { $fs = [IO.File]::Open($lacat, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write); $fs.Close() } catch { Write-Host 'Lacătul e ocupat'; exit 3 }
try {
  if (!(Test-Path -LiteralPath $Exe)) { throw "lipsește $Exe" }
  if (!(Test-Path -LiteralPath (Join-Path $ProfilVechi 'creator-desktop-test'))) { throw "$ProfilVechi nu e un profil de probă" }
  New-Item -ItemType Directory -Force $out | Out-Null
  # Proiectul din profil are rootDir ABSOLUT în profilul vechi, deci profilul se rulează pe loc (o copie la altă cale: „The project could not be loaded”).
  # Întâi o copie de siguranță a profilului vechi; apoi se scot orice conectări rămase (profilul probei nu le are, copiile nu păstrează credențiale).
  $appData = $ProfilVechi
  robocopy $ProfilVechi (Join-Path $out 'profil-inainte') /E /NP /NFL /NDL /NJH /NJS /R:1 /W:1 /XJ | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "robocopy cod $LASTEXITCODE" }
  foreach ($c in '.claude\.credentials.json', '.codex\auth.json') {
    $p = Join-Path $appData "creator-desktop-test\agent-home\$c"; if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Force }
  }
  New-Item -ItemType Directory -Force $specDir | Out-Null
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'proba-chat-36.spec.ts') -Destination $specDir -Force
  $config = @"
import { defineConfig } from '@playwright/test'
import path from 'node:path'
const results = process.env.STACHETA_REZULTATE!
export default defineConfig({
  testDir: import.meta.dirname, testMatch: ['proba-chat-36.spec.ts'], workers: 1, retries: 0, forbidOnly: true,
  timeout: 20 * 60_000, expect: { timeout: 15_000 }, outputDir: path.join(results, 'dovezi'), preserveOutput: 'always',
  reporter: [['json', { outputFile: path.join(results, 'playwright.json') }], ['list']],
  use: { trace: 'off', video: 'off', screenshot: 'off', actionTimeout: 20_000, navigationTimeout: 45_000 },
})
"@
  [IO.File]::WriteAllText((Join-Path $specDir 'playwright.config.ts'), $config, (New-Object System.Text.UTF8Encoding($false)))
  $env:STACHETA_EXE = $Exe; $env:STACHETA_APPDATA = $appData; $env:STACHETA_REZULTATE = $out; $env:STACHETA_VERSIUNE = ''; $env:STACHETA_FEREASTRA = 'desktop'
  $env:PROBA_VIDEO_DIR = "$out\video"; $env:PROBA_ETICHETA = $nume; $env:PROBA_FFMPEG = ''; $env:PROBA_DIR = $proba; $env:PROBA_RULARE = "$nume-$([guid]::NewGuid().ToString('N').Substring(0, 8))"
  $env:PROBA_GRUP = 'chat'; $env:PROBA_REDESCHIS_DOAR = '1'; $env:PROBA_ID_PAS = $IdPas
  $env:PROBA_ADAPTOR = ''; $env:PROBA_T05_STOPURI = '3'; $env:PROBA_INJECTEAZA = ''
} catch {
  Write-Host "EROARE DE PREGĂTIRE: $_"; Remove-Item -LiteralPath $lacat -Force -ErrorAction SilentlyContinue; exit 2
}
try {
  Push-Location -LiteralPath $Checkout
  $ErrorActionPreference = 'Continue'
  & $node node_modules/playwright/cli.js test '--config=teste/proba-chat-36/playwright.config.ts' 2>&1 | ForEach-Object { "$_" } | Out-File -LiteralPath "$out\runner.log" -Encoding utf8
  $pw = $LASTEXITCODE
  Pop-Location
  $vJson = & $node (Join-Path $proba 'verifica-pasi.mjs') "$out\pasi.jsonl" '--obligatorii=t01-segmente-redeschis'
  $vCod = $LASTEXITCODE
  [IO.File]::WriteAllText("$out\verdict-ps1.json", "$vJson", (New-Object System.Text.UTF8Encoding($false)))
  Write-Host "Playwright: $pw · verificator: $vCod · $out"
  $cod = if ($pw -eq 0 -and $vCod -eq 0) { 0 } else { 1 }
} finally {
  Remove-Item -LiteralPath $specDir -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $lacat -Force -ErrorAction SilentlyContinue
}
exit $cod
