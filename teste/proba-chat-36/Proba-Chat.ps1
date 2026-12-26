#requires -Version 5.1
# PROBA CHAT · COR-P (execuția 36, 5 dec 2026) · partea Chat a recepției Windows pentru 1.1.78.6 (martor: 1.1.78.5).
# Spec: proba-chat-36.spec.ts (grupuri chat | erori | continut | istoric). Verdict: verifica-pasi.mjs al lui COR-T (doar importat).
#
# Pornește-l ÎN AFARA pachetului MSIX (ruleaza-chat.sh face asta și așteaptă lacătul):
#   powershell -NoProfile -ExecutionPolicy Bypass -File E:\work\fixtures\36-d-actualizare\rehearsal\Start-OutsidePackage.ps1 `
#     -Script E:\work\fixtures\mesaje\proba\Proba-Chat.ps1 -Arguments "-Instalator '<Setup.exe>' -Grup chat" -WorkingDirectory E:\work\fixtures\mesaje\repetitie
#
# Instalatorul se despachetează cu 7-Zip (nimic instalat), profil NOU sub E:\work\fixtures\mesaje\profil-corp-<ora>.
# Conectarea Claude a lui Maintainer (~\.claude\.credentials.json) se copiază în profilul de probă DOAR cât rulează proba,
# exact ca Proba-Mesaje/Proba-Stop: dacă proba a reînnoit-o, cea nouă se pune la loc (numai dacă originalul n-a fost
# schimbat între timp), apoi copia se șterge. Grupul „istoric” nu o copiază. Nicio altă conectare (Codex, Gemini) nu se copiază.
#
# CODUL DE IEȘIRE (singurul verdict):
#   0  VERDE: Playwright 0, raportul JSON exact 1 test trecut, verifica-pasi.mjs verde pe toți pașii obligatorii ai grupului,
#      filmarea pe disc, nicio injecție.
#   1  ROȘU: proba a rulat și oricare condiție de mai sus lipsește (inclusiv rulările cu -Injecteaza).
#   2  EROARE DE PREGĂTIRE (instalator, 7-Zip, checkout, film sursă).
#   3  lacătul e ocupat (după -AsteaptaLacat secunde).
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Instalator,
  [Parameter(Mandatory = $true)][ValidateSet('chat', 'erori', 'continut', 'istoric')][string]$Grup,
  [string]$Checkout = 'E:\work\checkouts\mesaje-candidat-2',
  [ValidatePattern('^$|^(esec|omite):[a-z0-9-]+$|^t05:[a-z0-9-]+$')][string]$Injecteaza = '',
  [ValidateRange(0, 30)][int]$T05Stopuri = 3,
  [int]$AsteaptaLacat = 0,
  [string]$Eticheta = '',
  [string]$FilmSursa = 'E:\work\fixtures\mesaje\video\1.1.78.3-c0-05140417-chat.webm',
  [string]$BazaT15 = '',
  [switch]$FaraContClaude,
  # Adaptor non-Claude (6 dec 2026): codex | gemini | local => rulează DOAR T05 (-T05Stopuri pași), cu conectarea acelui adaptor copiată în profilul de probă.
  [ValidateSet('', 'codex', 'gemini', 'local')][string]$Adaptor = '',
  # Doar seria T05 cu Claude (regula lui Maintainer 6 dec: după reparație se reprobează doar ce era roșu).
  [switch]$T05Doar,
  # 1.1.79 (6 dec): cu -Adaptor local, modelul cerut (regex pe id, ex. qwen4 / gemma) și folderul cu copiile modelelor
  # (copii pe E:, nu modelele lui Maintainer) legat prin joncțiuni în profilul de probă. -T05Stopuri 0 = doar răspunsul.
  [string]$ModelLocal = '',
  # 1.1.79.1: proba nu mai apasă „Instalează motorul”; motorul vechi activ trebuie urcat singur la primul răspuns.
  [switch]$FaraInstalareMotor,
  [switch]$LocalLung,
  # 10 dec 2026: cu -Adaptor local, mesajul trimis din mers (Citit de agent vs coadă).
  [switch]$LocalDinMers,
  [switch]$LocalPeste64K,
  [string]$ModeleProba = 'E:\work\tools\modele-proba'
)
$ErrorActionPreference = 'Stop'
$radacina = 'E:\work\fixtures\mesaje'
$lacat = Join-Path $env:LOCALAPPDATA 'codevalanche-ui-probe.lock'
$node = 'E:\work\_mandate-sol\projects-evidence\toolchain\node-v24.24.0-win-x64\node.exe'
$verificator = Join-Path $PSScriptRoot 'verifica-pasi.mjs'
$specNume = 'proba-chat-36.spec.ts'
$stamp = (Get-Date).ToUniversalTime().ToString('ddHHmmss')
$utf8 = New-Object System.Text.UTF8Encoding($false)
$obligatorii = @{
  chat = 'c0-chat-repaus,t02-inainte-primul-caracter,t01-ordine,t01-segmente,t02-doua-consecutive,t02-text-identic,c0-chat-activ,t04-claude-coada,t05-stop-1,t05-stop-2,t05-stop-3,t03-inainte-confirmare,t03-dupa-confirmare,t01-redeschis,t01-segmente-redeschis,t03-istoric-redeschis'
  erori = 't06-pasi,t06-port-liber,t06-port-ocupat,t06-acces-refuzat,t06-esec-blocant,t06-contor-grup,t06-redeschis'
  continut = 't08-pregatire,t08-forme-15,t08-fara-text,t07-actiuni-unice,t07-raspuns-lung,t07-tastatura,t08-selectie-in-flux,s51-video-pauza,s51-video-redare,t08-video-intre-agenti,t13-ctrlf-pliat,t13-iesire-restaurare,t13-ctrlf-dupa-repornire,t14-o-notificare-fundal'
  istoric = 't15-istoric-5000,t03-istoric-format-vechi,t15-30-deschideri,t15-30-pliuri,t15-ancora-paragraf,t15-tastatura,t15-arbore-accesibilitate,t15-contrast-ridicat,t15-zoom-200'
}[$Grup]
if ($Adaptor -and $Grup -ne 'chat') { Write-Host '-Adaptor merge doar cu -Grup chat'; exit 2 }
if ($Adaptor -or $T05Doar) { $obligatorii = ((1..$T05Stopuri | ForEach-Object { "t05-stop-$_" }) -join ',') }
if ($Adaptor -eq 'local') { $obligatorii = (@('local-raspuns') + @(if ($LocalDinMers) { 'local-din-mers' }) + @(if ($T05Stopuri -gt 0) { 1..$T05Stopuri | ForEach-Object { "t05-stop-$_" } })) -join ',' }
elseif ($Grup -eq 'chat' -and $T05Stopuri -ne 3) { $obligatorii = $obligatorii -replace 't05-stop-1,t05-stop-2,t05-stop-3', ((1..$T05Stopuri | ForEach-Object { "t05-stop-$_" }) -join ',') }

# Eticheta: 1.1.78.5 = „martor”; build de repetiție = „martor-repetitie” / „repetitie”; altfel versiunea.
$ver = [regex]::Match([IO.Path]::GetFileName($Instalator), '\d+\.\d+\.\d+(\.\d+)?').Value
$repetitie = $Instalator -match '(?i)repetitie|rehearsal|-dev\.'
if (!$Eticheta) {
  $Eticheta = if ($ver -eq '1.1.78.5') { if ($repetitie) { '1.1.78.5-martor-repetitie' } else { '1.1.78.5-martor' } } elseif ($repetitie) { "$ver-repetitie" } else { $ver }
}
$sufix = if ($Injecteaza) { '-' + ($Injecteaza -replace ':', '-') } else { '' }
$numeRulare = "$Eticheta-chat-$Grup-$stamp$sufix"
$jurnalRulari = 'E:\work\reports\executie-36\cor-p-rulari.log'

# 0. Lacătul (exclusiv), ținut doar cât rulează aplicația.
$termen = (Get-Date).AddSeconds([Math]::Max(0, $AsteaptaLacat))
while ($true) {
  try {
    $fs = [IO.File]::Open($lacat, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write)
    $b = [Text.Encoding]::UTF8.GetBytes("COR-P $((Get-Date).ToUniversalTime().ToString('o')) proba Chat $numeRulare pe $Instalator")
    $fs.Write($b, 0, $b.Length); $fs.Close(); break
  } catch [System.IO.IOException] {
    if ((Get-Date) -ge $termen) { Write-Host "Lacătul e ocupat: $(Get-Content -LiteralPath $lacat -Raw -ErrorAction SilentlyContinue)"; exit 3 }
    Start-Sleep -Seconds 20
  }
}

$specDir = Join-Path $Checkout 'teste\proba-chat-36'
$credSursa = Join-Path $env:USERPROFILE '.claude\.credentials.json'
$credCopie = $null; $credInainte = $null
$credAd = @()   # adaptoare: perechi (sursa, copie, hash înainte); NICIODATĂ afișate sau citite ca text
$cod = 2
$out = $null
$t = [Diagnostics.Stopwatch]::StartNew()
try {
  try {
    if (!(Test-Path -LiteralPath (Join-Path $Checkout 'node_modules\playwright\cli.js'))) { throw "checkout-ul $Checkout nu are node_modules\playwright" }
    if (!(Test-Path -LiteralPath (Join-Path $Checkout 'teste\stacheta\aplicatie.ts'))) { throw "checkout-ul $Checkout nu are teste\stacheta" }
    if ($Grup -eq 'continut' -and !(Test-Path -LiteralPath $FilmSursa)) { throw "lipsește filmul sursă $FilmSursa" }
    $hash = (Get-FileHash -LiteralPath $Instalator -Algorithm SHA256).Hash.ToLower()
    $exeDir = "$radacina\exe-corp-$($hash.Substring(0,12))"
    if (!(Test-Path -LiteralPath "$exeDir\.sha256")) {
      & 'C:\Program Files\7-Zip\7z.exe' x -y "-o$exeDir" $Instalator *> "$radacina\7z-corp-$($hash.Substring(0,12)).log"
      if ($LASTEXITCODE -ne 0) { throw "7-Zip cod $LASTEXITCODE" }
      Set-Content -LiteralPath "$exeDir\.sha256" -Value $hash -Encoding ascii
    }
    $exe = Get-ChildItem -LiteralPath $exeDir -Filter 'Codevalanche.exe' -Recurse -Depth 2 | Sort-Object { $_.FullName.Length } | Select-Object -First 1
    if (!$exe) { throw "Codevalanche.exe lipsește din $exeDir" }
    $exeHash = (Get-FileHash -LiteralPath $exe.FullName -Algorithm SHA256).Hash.ToLower()
    $buildInfo = Join-Path $exe.DirectoryName 'resources\build-info\creator-desktop-build-info.json'
    $info = if (Test-Path -LiteralPath $buildInfo) { Get-Content -LiteralPath $buildInfo -Raw | ConvertFrom-Json } else { $null }
    $out = "$radacina\rezultate\$numeRulare"
    New-Item -ItemType Directory -Force $out | Out-Null
    $appData = "$radacina\profil-corp-$stamp"
    New-Item -ItemType Directory -Force "$appData\creator-desktop-test\live" | Out-Null
    if ($Adaptor -eq 'codex') { $credAd += ,@((Join-Path $env:USERPROFILE '.codex\auth.json'), "$appData\creator-desktop-test\agent-home\.codex\auth.json", $null) }
    if ($Adaptor -eq 'gemini') { foreach ($f in 'oauth_creds.json', 'google_accounts.json', 'settings.json') { $credAd += ,@((Join-Path $env:USERPROFILE ".gemini\$f"), "$appData\creator-desktop-test\agent-home\.gemini\$f", $null) } }
    if ($Adaptor -eq 'local') {
      # Modul de test mută depozitul de modele în live\models (playlist_mode: CODEVALANCHE_MANAGED_ENGINE_MODEL_STORE=models).
      $mdir = "$appData\creator-desktop-test\live\models"
      New-Item -ItemType Directory -Force $mdir | Out-Null
      # Registrul modelelor aduse din Browse (Qwen4 e unul), ca pe PC-ul lui Maintainer: fără el rularea refuză local_round_lease_binding_unavailable.
      $bi = Join-Path $env:APPDATA 'creator-desktop\codevalanche-local-ai-browse-installs.json'; if (Test-Path -LiteralPath $bi) { Copy-Item -LiteralPath $bi -Destination "$appData\creator-desktop-test\live" -Force }
      # Copii reale (modul de test refuză joncțiunile în profil: playlist_profile_reparse_refused).
      # Starea motorului local ca pe PC-ul lui Maintainer (pachetul b10660 activ, rev 2): proba arată și trecerea pe pachetul nou.
      $rpSrc = Join-Path $env:APPDATA 'creator-desktop\runtime-packs'; $rpDst = "$appData\creator-desktop-test\live\runtime-packs"
      New-Item -ItemType Directory -Force "$rpDst\payloads" | Out-Null
      Get-ChildItem -LiteralPath $rpSrc -File -Filter '*llama-cpp-vulkan-x64*.json' | Copy-Item -Destination $rpDst -Force
      foreach ($j in Get-ChildItem -LiteralPath $rpDst -File -Filter '*llama-cpp-vulkan-x64*.json') {
        # Doar câmpul payloadRoot se schimbă (text), restul octeților rămân ai lui Maintainer.
        $txt = [IO.File]::ReadAllText($j.FullName)
        $txt = [regex]::Replace($txt, '"payloadRoot":\s*"[^"]*?(llama-cpp-vulkan-x64-r\d+)"', { param($mm) '"payloadRoot": ' + (ConvertTo-Json (Join-Path "$rpDst\payloads" $mm.Groups[1].Value)) })
        [IO.File]::WriteAllText($j.FullName, $txt, (New-Object System.Text.UTF8Encoding($false)))
      }
      if ($FaraInstalareMotor) {
        # Starea de dinaintea actualizării: activ e pachetul vechi (rev 2, b10660), rev 3 nu există încă pe disc.
        Copy-Item -LiteralPath "$rpDst\previous-llama-cpp-vulkan-x64.json" -Destination "$rpDst\active-llama-cpp-vulkan-x64.json" -Force
        Remove-Item -LiteralPath "$rpDst\previous-llama-cpp-vulkan-x64.json" -Force
      }
      foreach ($p in Get-ChildItem -LiteralPath "$rpSrc\payloads" -Filter 'llama-cpp-vulkan-x64-r*' | Where-Object { !$FaraInstalareMotor -or $_.Name -notmatch '-r3$' }) { if ($p.PSIsContainer) { robocopy $p.FullName (Join-Path "$rpDst\payloads" $p.Name) /E /NP /NFL /NDL /R:1 /W:1 /XJ | Out-Null } else { Copy-Item -LiteralPath $p.FullName -Destination "$rpDst\payloads" -Force } }
      # Copii reale: modul de test refuză și joncțiunile și legăturile tari în profil (playlist_profile_hardlink_refused).
      foreach ($m in Get-ChildItem -LiteralPath $ModeleProba -Directory) { robocopy $m.FullName (Join-Path $mdir $m.Name) /E /J /NP /NFL /NDL /R:1 /W:1 /XJ | Out-Null; if ($LASTEXITCODE -ge 8) { throw "copierea modelului $($m.Name) a esuat ($LASTEXITCODE)" } }
    }
    foreach ($c in $credAd) {
      if (!(Test-Path -LiteralPath $c[0])) { if ($Adaptor -eq 'gemini' -and $c[0] -notmatch 'oauth_creds') { continue }; throw "conectarea $Adaptor lipsește de pe PC ($(Split-Path -Leaf $c[0]))" }
      New-Item -ItemType Directory -Force (Split-Path $c[1]) | Out-Null
      Copy-Item -LiteralPath $c[0] -Destination $c[1] -Force
      $c[2] = (Get-FileHash -LiteralPath $c[0]).Hash
    }
    if ($Grup -ne 'istoric' -and !$FaraContClaude -and !$Adaptor) {
      if (!(Test-Path -LiteralPath $credSursa)) { throw 'conectarea Claude lipsește de pe PC (~\.claude\.credentials.json)' }
      $credCopie = "$appData\creator-desktop-test\agent-home\.claude\.credentials.json"
      New-Item -ItemType Directory -Force (Split-Path $credCopie) | Out-Null
      Copy-Item -LiteralPath $credSursa -Destination $credCopie -Force
      $credInainte = (Get-FileHash -LiteralPath $credSursa).Hash
    }
    New-Item -ItemType Directory -Force $specDir | Out-Null
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $specNume) -Destination $specDir -Force
    $config = @"
import { defineConfig } from '@playwright/test'
import path from 'node:path'
const results = process.env.STACHETA_REZULTATE!
export default defineConfig({
  testDir: import.meta.dirname, testMatch: ['$specNume'], workers: 1, retries: 0, forbidOnly: true,
  timeout: 80 * 60_000, expect: { timeout: 15_000 }, outputDir: path.join(results, 'dovezi'), preserveOutput: 'always',
  reporter: [['json', { outputFile: path.join(results, 'playwright.json') }], ['list']],
  use: { trace: 'off', video: 'off', screenshot: 'off', actionTimeout: 20_000, navigationTimeout: 45_000 },
})
"@
    [IO.File]::WriteAllText((Join-Path $specDir 'playwright.config.ts'), $config, $utf8)
    $ff = Get-ChildItem -LiteralPath (Join-Path $env:LOCALAPPDATA 'ms-playwright') -Filter 'ffmpeg-win64.exe' -Recurse -Depth 1 -ErrorAction SilentlyContinue | Sort-Object FullName -Descending | Select-Object -First 1
    $env:STACHETA_EXE = $exe.FullName; $env:STACHETA_APPDATA = $appData; $env:STACHETA_REZULTATE = $out; $env:STACHETA_VERSIUNE = ''; $env:STACHETA_FEREASTRA = 'desktop'
    $env:PROBA_VIDEO_DIR = "$radacina\video"; $env:PROBA_ETICHETA = $numeRulare; $env:PROBA_FFMPEG = $(if ($ff) { $ff.FullName } else { '' })
    $env:PROBA_DIR = $PSScriptRoot; $env:PROBA_RULARE = "$numeRulare-$([guid]::NewGuid().ToString('N').Substring(0, 8))"
    # Motorul aplicatiei lui Maintainer tine portul 11540; proba locala porneste motorul ei pe alt port.
    $env:CODEVALANCHE_MANAGED_ENGINE_PORT = $(if ($Adaptor -eq 'local') { '11641' } else { '' }); $env:CODEVALANCHE_MANAGED_LLAMA_SERVER_PORT = $(if ($Adaptor -eq 'local') { '11642' } else { '' })
    $env:PROBA_ADAPTOR = $Adaptor; $env:PROBA_MODEL_LOCAL = $ModelLocal; $env:PROBA_FARA_INSTALARE_MOTOR = $(if ($FaraInstalareMotor) { '1' } else { '' }); $env:PROBA_LOCAL_DIN_MERS = $(if ($LocalDinMers) { '1' } else { '' }); $env:PROBA_LOCAL_LUNG = $(if ($LocalLung -or $LocalPeste64K) { '1' } else { '' }); $env:PROBA_LOCAL_64K = $(if ($LocalPeste64K) { '1' } else { '' }); $env:PROBA_T05_DOAR = $(if ($T05Doar) { '1' } else { '' }); $env:PROBA_INJECTEAZA = $Injecteaza; $env:PROBA_T05_STOPURI = "$T05Stopuri"; $env:PROBA_GRUP = $Grup; $env:PROBA_FILM_SURSA = $FilmSursa; $env:PROBA_BAZA_T15 = $BazaT15
    [IO.File]::WriteAllLines("$out\info.txt", @("eticheta=$numeRulare", "rulare=$($env:PROBA_RULARE)", "grup=$Grup", "instalator=$Instalator", "sha256-instalator=$hash",
      "exe=$($exe.FullName)", "sha256-exe=$exeHash", "versiune=$($info.version)", "commit=$($info.commit)", "checkout=$Checkout", "appdata=$appData",
      "adaptor=$(if ($Adaptor) { $Adaptor } else { 'claude (implicit)' })", "agent=$(if ($Adaptor) { "adaptor $Adaptor real, conectarea copiată temporar în profilul de probă" } elseif ($Grup -eq 'istoric') { 'fara agent (istoric generat)' } else { 'Claude Code real (Haiku), conectarea copiata temporar' })",
      "injectie=$(if ($Injecteaza) { $Injecteaza } else { 'niciuna' })"), $utf8)
  } catch {
    Write-Host "EROARE DE PREGĂTIRE: $_"
    if (!$out) { $out = "$radacina\rezultate\$numeRulare"; New-Item -ItemType Directory -Force $out | Out-Null }
    [IO.File]::WriteAllText("$out\VERDICT.md", "# $numeRulare`n`nEROARE DE PREGĂTIRE (cod 2): $_`n`n$($_.ScriptStackTrace)", $utf8)
    $cod = 2
    throw
  }

  $cod = 1
  Push-Location -LiteralPath $Checkout
  try {
    $ErrorActionPreference = 'Continue'
    & $node node_modules/playwright/cli.js test '--config=teste/proba-chat-36/playwright.config.ts' 2>&1 | ForEach-Object { "$_" } | Out-File -LiteralPath "$out\runner.log" -Encoding utf8
    $pwCod = $LASTEXITCODE
  } finally { $ErrorActionPreference = 'Stop'; Pop-Location }
  if ($null -eq $pwCod) { $pwCod = -1 }

  $pwJson = "$out\playwright.json"; $stats = $null
  if (Test-Path -LiteralPath $pwJson) { try { $stats = (Get-Content -LiteralPath $pwJson -Raw -Encoding utf8 | ConvertFrom-Json).stats } catch { $stats = $null } }
  $pwVerde = $pwCod -eq 0 -and $stats -and $stats.expected -eq 1 -and $stats.unexpected -eq 0 -and $stats.flaky -eq 0 -and $stats.skipped -eq 0

  $vJson = & $node $verificator "$out\pasi.jsonl" "--obligatorii=$obligatorii"
  $vCod = $LASTEXITCODE
  [IO.File]::WriteAllText("$out\verdict-ps1.json", "$vJson", $utf8)
  $v = $null; try { $v = "$vJson" | ConvertFrom-Json } catch { }

  $video = "$radacina\video\$numeRulare.webm"
  $videoOk = (Test-Path -LiteralPath $video) -and ((Get-Item -LiteralPath $video).Length -gt 0)

  # Filmarea nu mai intră în verdict (decizia ownerului 5 dec): doar jurnal de depanare.
  $verde = $pwVerde -and $vCod -eq 0 -and $v -and $v.ok -eq $true -and !$Injecteaza
  $neprobatF = Join-Path $out 'neprobat.json'
  $neprobat = if (Test-Path -LiteralPath $neprobatF) { try { Get-Content -LiteralPath $neprobatF -Raw -Encoding utf8 | ConvertFrom-Json } catch { $null } } else { $null }
  if ($neprobat) { $verde = $false }
  $cod = if ($verde) { 0 } elseif ($neprobat) { 4 } else { 1 }
  # Rândurile informative/deschise (nu obligatorii) din pasi.jsonl, pentru VERDICT.
  $deschise = @()
  if (Test-Path -LiteralPath "$out\pasi.jsonl") {
    $deschise = @(Get-Content -LiteralPath "$out\pasi.jsonl" -Encoding utf8 | Where-Object { $_.Trim() } | ForEach-Object { try { $_ | ConvertFrom-Json } catch { $null } } |
      Where-Object { $_ -and $_.informativ -and $_.pas -ne 'rulare' } | ForEach-Object { "- $($_.pas): $(if ($_.stare) { $_.stare } elseif ($_.ok) { 'ok' } else { 'fals' })$(if ($_.p95) { " · p95 $($_.p95) ms" })" })
  }
  # Prima cauză DOAR dintre pașii obligatorii (rândurile informative „deschis: …” nu sunt cauze).
  $primaCauza = '—'
  if (Test-Path -LiteralPath "$out\pasi.jsonl") {
    $listaOblig = @("$obligatorii" -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    $prima = Get-Content -LiteralPath "$out\pasi.jsonl" -Encoding utf8 | Where-Object { $_.Trim() } | ForEach-Object { try { $_ | ConvertFrom-Json } catch { $null } } |
      Where-Object { $_ -and !$_.informativ -and ($listaOblig -contains $_.pas) -and $_.ok -ne $true } | Select-Object -First 1
    if ($prima) { $primaCauza = "$($prima.pas): $(if ($prima.motiv) { $prima.motiv } elseif ($prima.eroare) { $prima.eroare } else { $prima.stare })" }
    elseif ($v -and $v.primaCauza) { $primaCauza = "$($v.primaCauza.pas): $($v.primaCauza.eroare)" }
  }
  $tick = [char]96
  $md = @("# Proba Chat COR-P · $numeRulare", '',
    "Verdict: **$(if ($verde) { 'VERDE' } elseif ($neprobat) { 'NEPROBAT' } else { 'ROȘU' })**$(if ($neprobat) { " · motiv: $($neprobat.motiv)" })$(if ($Adaptor) { " · adaptor $Adaptor" }) · cod de ieșire PowerShell: **$cod**$(if ($Eticheta -like '*martor*') { ' · rulare **martor** (nu e recepție)' } elseif ($Eticheta -like '*repetitie*') { ' · rulare **repetiție** (nu e recepție)' })", '',
    "- Versiune: $($info.version) · commit $($info.commit) · grup $Grup",
    "- EXE: $tick$($exe.FullName)$tick · SHA-256 $exeHash (instalator $hash)",
    "- Injecție controlată: $(if ($Injecteaza) { $Injecteaza } else { 'niciuna' })",
    "- Playwright: cod $pwCod · stats $(if ($stats) { "expected=$($stats.expected) unexpected=$($stats.unexpected) flaky=$($stats.flaky) skipped=$($stats.skipped)" } else { 'lipsă' }) · [runner.log](runner.log)",
    "- pasi.jsonl: verificator cod $vCod · $($v.obligatoriiVerzi)/$($v.obligatoriiTotal) obligatorii verzi · prima cauză: $primaCauza",
    "- Filmare (doar jurnal de depanare, nu intră în verdict): $(if ($videoOk) { "$tick$video$tick" } else { 'LIPSĂ' })",
    "- Durata: $([int]$t.Elapsed.TotalSeconds) s", '', '| Pas obligatoriu | Stare |', '|---|---|')
  if ($v -and $v.pasi) { foreach ($p in $v.pasi.PSObject.Properties) { $md += "| $($p.Name) | $($p.Value -replace '\|', '/') |" } }
  if ($v -and $v.motive) { $md += ''; $md += '## Motive'; foreach ($m in $v.motive) { $md += "- $($m -replace '\|', '/')" } }
  if ($deschise.Count) { $md += ''; $md += '## Informativ / rămâne deschis (nu intră în verdict)'; $md += $deschise }
  [IO.File]::WriteAllLines("$out\VERDICT.md", $md, $utf8)
  Write-Host ($md -join "`n")
} catch {
  if ($cod -eq 0) { $cod = 1 }
  Write-Host "Proba întreruptă: $_"
  if ($out -and !(Test-Path -LiteralPath "$out\VERDICT.md")) { [IO.File]::WriteAllText("$out\VERDICT.md", "# $numeRulare`n`nÎNTRERUPTĂ (cod $cod): $_", $utf8) }
} finally {
  Remove-Item -LiteralPath $specDir -Recurse -Force -ErrorAction SilentlyContinue
  if ($credCopie -and $credInainte -and (Test-Path -LiteralPath $credCopie)) {
    if ((Get-FileHash -LiteralPath $credCopie).Hash -ne $credInainte -and (Get-FileHash -LiteralPath $credSursa).Hash -eq $credInainte) {
      Copy-Item -LiteralPath $credCopie -Destination $credSursa -Force
      Write-Host 'Conectarea Claude reînnoită de probă a fost pusă la loc.'
    }
    Remove-Item -LiteralPath $credCopie -Force
  }
  foreach ($c in $credAd) {
    if ($c[2] -and (Test-Path -LiteralPath $c[1])) {
      if ((Get-FileHash -LiteralPath $c[1]).Hash -ne $c[2] -and (Get-FileHash -LiteralPath $c[0]).Hash -eq $c[2]) { Copy-Item -LiteralPath $c[1] -Destination $c[0] -Force; Write-Host "Conectarea $Adaptor reînnoită de probă a fost pusă la loc." }
      Remove-Item -LiteralPath $c[1] -Force -ErrorAction SilentlyContinue
    }
  }
  Remove-Item -LiteralPath $lacat -Force -ErrorAction SilentlyContinue
  try { Add-Content -LiteralPath $jurnalRulari -Encoding utf8 -Value "$((Get-Date).ToUniversalTime().ToString('o')) $numeRulare cod=$cod durata=$([int]$t.Elapsed.TotalSeconds)s" } catch { }
}
Write-Host "COD-IESIRE=$cod"
exit $cod
