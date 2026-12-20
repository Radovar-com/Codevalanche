#requires -Version 5.1
# Masoara ce simte omul cat ruleaza testele: de cate ori si cat timp fereastra activa de pe desktopul lui
# apartine aplicatiei de test (procesul ei sau un copil al ei). Citeste la 20 ms pana apare fisierul -Stop.
# Rezultat: un rand JSON in -Rezultat, cu numarul de luari de focus si milisecundele pierdute.
param(
  [Parameter(Mandatory)][string]$RadacinaTest,
  [Parameter(Mandatory)][string]$Stop,
  [Parameter(Mandatory)][string]$Rezultat
)
$ErrorActionPreference = 'Stop'
Add-Type -Namespace Stacheta -Name Focus -MemberDefinition @'
[DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(System.IntPtr hwnd, out uint pid);
'@
$radacina = (Resolve-Path -LiteralPath $RadacinaTest).Path.ToLowerInvariant()
$cunoscute = @{}
function AlTestului([uint32]$procesId) {
  if ($cunoscute.ContainsKey($procesId)) { return $cunoscute[$procesId] }
  $al = $false; $nume = '?'; $curent = $procesId
  for ($pas = 0; $pas -lt 6 -and $curent -gt 4; $pas++) {
    $p = Get-CimInstance Win32_Process -Filter "ProcessId=$curent" -ErrorAction SilentlyContinue
    if (-not $p) { break }
    if ($pas -eq 0) { $nume = $p.Name }
    if ($p.ExecutablePath -and $p.ExecutablePath.ToLowerInvariant().StartsWith($radacina)) { $al = $true; break }
    $curent = $p.ParentProcessId
  }
  $cunoscute[$procesId] = @{ al = $al; nume = $nume }
  return $cunoscute[$procesId]
}
$luari = 0; $pierdutMs = 0; $schimbari = 0; $citiri = 0
$ultima = [IntPtr]::Zero; $inTest = $false; $deCand = $null
$ceas = [Diagnostics.Stopwatch]::StartNew()
$episoade = New-Object System.Collections.Generic.List[object]
while (-not (Test-Path -LiteralPath $Stop)) {
  $citiri += 1
  $activa = [Stacheta.Focus]::GetForegroundWindow()
  if ($activa -ne $ultima) {
    $schimbari += 1; $ultima = $activa
    $procesId = 0
    [void][Stacheta.Focus]::GetWindowThreadProcessId($activa, [ref]$procesId)
    $cine = AlTestului $procesId
    if ($cine.al -and -not $inTest) { $inTest = $true; $deCand = $ceas.ElapsedMilliseconds; $luari += 1 }
    elseif (-not $cine.al -and $inTest) { $inTest = $false; $durata = $ceas.ElapsedMilliseconds - $deCand; $pierdutMs += $durata; $episoade.Add(@{ laMs = $deCand; durataMs = $durata }) }
  }
  Start-Sleep -Milliseconds 20
}
if ($inTest) { $durata = $ceas.ElapsedMilliseconds - $deCand; $pierdutMs += $durata; $episoade.Add(@{ laMs = $deCand; durataMs = $durata }) }
@{ luariDeFocus = $luari; pierdutMs = $pierdutMs; schimbariDeFereastra = $schimbari; citiri = $citiri; durataMs = $ceas.ElapsedMilliseconds; episoade = $episoade } |
  ConvertTo-Json -Compress -Depth 4 | Set-Content -LiteralPath $Rezultat -Encoding utf8
