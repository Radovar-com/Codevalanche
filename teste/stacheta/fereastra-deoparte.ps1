#requires -Version 5.1
# Ține fereastra aplicației de test departe de ochii omului: o mută în afara tuturor monitoarelor, fără s-o
# activeze, și dă înapoi focusul ferestrei în care lucra omul. Fereastra rămâne „vizibilă” pentru Windows
# (nu e minimizată și nu e ascunsă), ca WebView2 să deseneze și capturile să iasă.
# Rulează cât trăiește procesul aplicației: aplicația își poate reașeza fereastra la repornirea paginii.
# Pornește ÎNAINTEA aplicației (ca să fie gata când se naște fereastra): scrie -Gata când e pregătit, apoi
# așteaptă numărul procesului în -FisierPid.
param([Parameter(Mandatory)][string]$FisierPid, [Parameter(Mandatory)][string]$Gata, [string]$Jurnal = '')
$ErrorActionPreference = 'Stop'
Add-Type -Namespace Stacheta -Name Win -MemberDefinition @'
public delegate bool EnumProc(System.IntPtr hwnd, System.IntPtr lparam);
[DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc proc, System.IntPtr lparam);
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(System.IntPtr hwnd, out uint pid);
[DllImport("user32.dll")] public static extern bool IsWindowVisible(System.IntPtr hwnd);
[DllImport("user32.dll")] public static extern bool GetWindowRect(System.IntPtr hwnd, out RECT rect);
[DllImport("user32.dll")] public static extern bool SetWindowPos(System.IntPtr hwnd, System.IntPtr after, int x, int y, int cx, int cy, uint flags);
[DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(System.IntPtr hwnd);
[DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
[DllImport("user32.dll")] public static extern bool AttachThreadInput(uint from, uint to, bool attach);
[DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
[DllImport("user32.dll")] public static extern void SwitchToThisWindow(System.IntPtr hwnd, bool altTab);
[DllImport("user32.dll")] public static extern bool IsWindow(System.IntPtr hwnd);
[DllImport("user32.dll")] public static extern bool EnableWindow(System.IntPtr hwnd, bool enable);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(System.IntPtr hwnd, System.Text.StringBuilder name, int max);
[DllImport("user32.dll", EntryPoint="GetWindowLongPtrW")] public static extern System.IntPtr GetWindowLongPtr(System.IntPtr hwnd, int index);
[DllImport("user32.dll", EntryPoint="SetWindowLongPtrW")] public static extern System.IntPtr SetWindowLongPtr(System.IntPtr hwnd, int index, System.IntPtr value);
[StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
'@
function Scrie([string]$text) { if ($Jurnal) { Add-Content -LiteralPath $Jurnal -Value ("{0:HH:mm:ss.fff} {1}" -f [DateTime]::UtcNow, $text) -Encoding utf8 } }
function FerestreleProcesului {
  $found = New-Object System.Collections.Generic.List[System.IntPtr]
  $callback = [Stacheta.Win+EnumProc]{ param($hwnd, $lparam)
    $owner = 0
    [void][Stacheta.Win]::GetWindowThreadProcessId($hwnd, [ref]$owner)
    # Și ferestrele încă ascunse: prinsă înainte să fie arătată, fereastra nu mai apare deloc pe ecran.
    if ($owner -eq $ProcessId) { $found.Add($hwnd) }
    return $true }
  [void][Stacheta.Win]::EnumWindows($callback, [IntPtr]::Zero)
  return $found
}
$inainte = [Stacheta.Win]::GetForegroundWindow()
Set-Content -LiteralPath $Gata -Value 'gata' -Encoding ascii
$ProcessId = 0
$limita = [DateTime]::UtcNow.AddSeconds(30)
while ($ProcessId -eq 0 -and [DateTime]::UtcNow -lt $limita) {
  if (Test-Path -LiteralPath $FisierPid) { $citit = (Get-Content -LiteralPath $FisierPid -Raw -ErrorAction SilentlyContinue); if ($citit -match '^\s*(\d+)\s*$') { $ProcessId = [int]$Matches[1] } }
  if ($ProcessId -eq 0) { Start-Sleep -Milliseconds 5 }
}
if ($ProcessId -eq 0) { Scrie 'fara pid in 30 s'; exit 1 }
Remove-Item -LiteralPath $FisierPid, $Gata -ErrorAction SilentlyContinue
# Ce avea omul în față când a pornit testul. Dacă e deja fereastra aplicației de test, nu avem ce da înapoi.
$alOmului = 0
[void][Stacheta.Win]::GetWindowThreadProcessId($inainte, [ref]$alOmului)
if ($alOmului -eq $ProcessId) { $inainte = [IntPtr]::Zero }
$mutari = 0
$ture = 0
$marcate = New-Object System.Collections.Generic.HashSet[System.IntPtr]
$sir = 0
while (Get-Process -Id $ProcessId -ErrorAction SilentlyContinue) {
  # Dincolo de marginea dreaptă a tuturor monitoarelor (SM_XVIRTUALSCREEN=76, SM_CXVIRTUALSCREEN=78).
  $afara = [Stacheta.Win]::GetSystemMetrics(76) + [Stacheta.Win]::GetSystemMetrics(78) + 200
  foreach ($hwnd in FerestreleProcesului) {
    $rect = New-Object Stacheta.Win+RECT
    if (-not [Stacheta.Win]::GetWindowRect($hwnd, [ref]$rect)) { continue }
    # Fereastra mare a aplicației primește o singură dată „nu mă activa” și „fără buton în bara de jos”
    # (WS_EX_NOACTIVATE 0x08000000 | WS_EX_TOOLWINDOW 0x80), cât e încă ascunsă: nu ia focusul când apare
    # și nu clipește în taskbar.
    if (($rect.Right - $rect.Left) -gt 200 -and -not $marcate.Contains($hwnd)) {
      [void]$marcate.Add($hwnd)
      $stil = [Stacheta.Win]::GetWindowLongPtr($hwnd, -20).ToInt64()
      [void][Stacheta.Win]::SetWindowLongPtr($hwnd, -20, [IntPtr]($stil -bor 0x08000080))
      [void][Stacheta.Win]::EnableWindow($hwnd, $false)
      Scrie "marcat $hwnd fara activare, stil $('{0:X}' -f $stil) -> $('{0:X}' -f ([Stacheta.Win]::GetWindowLongPtr($hwnd, -20).ToInt64()))"
    }
    if ($rect.Left -ge $afara) { continue }
    # SWP_NOSIZE 0x1 | SWP_NOZORDER 0x4 | SWP_NOACTIVATE 0x10
    [void][Stacheta.Win]::SetWindowPos($hwnd, [IntPtr]::Zero, $afara, 100, 0, 0, 0x15)
    $mutari += 1
    Scrie "mutat $hwnd de la $($rect.Left),$($rect.Top) ($($rect.Right-$rect.Left)x$($rect.Bottom-$rect.Top)) vizibila=$([Stacheta.Win]::IsWindowVisible($hwnd))"
  }
  # Fereastra de test nu se vede, deci nu are ce căuta în față: tastele omului ar ajunge într-un loc nevăzut.
  # Se ține minte ultima fereastră a omului și i se dă focusul înapoi ori de câte ori îl ia aplicația de test.
  $activa = [Stacheta.Win]::GetForegroundWindow()
  $proprietar = 0
  $firActiv = [Stacheta.Win]::GetWindowThreadProcessId($activa, [ref]$proprietar)
  if ($proprietar -ne $ProcessId -and $sir -gt 0) { Scrie "focusul a plecat de la aplicatie dupa $sir incercari nereusite"; $sir = 0 }
  if ($proprietar -ne $ProcessId) { if ($activa -ne [IntPtr]::Zero -and [Stacheta.Win]::IsWindowVisible($activa)) { $inainte = $activa } }
  elseif ($inainte -ne [IntPtr]::Zero) {
    # Windows nu lasă un proces din fundal să schimbe fereastra activă; legat de firul ferestrei active, are voie.
    $firMeu = [Stacheta.Win]::GetCurrentThreadId()
    [void][Stacheta.Win]::AttachThreadInput($firMeu, $firActiv, $true)
    $dat = [Stacheta.Win]::SetForegroundWindow($inainte)
    [void][Stacheta.Win]::AttachThreadInput($firMeu, $firActiv, $false)
    $cale = 'SetForegroundWindow'
    if ([Stacheta.Win]::GetForegroundWindow() -ne $inainte) { [Stacheta.Win]::SwitchToThisWindow($inainte, $true); Start-Sleep -Milliseconds 15; $cale = 'SwitchToThisWindow' }
    $reusit = [Stacheta.Win]::GetForegroundWindow() -eq $inainte
    # Un rând la prima încercare dintr-un șir și unul la reușită, nu câte unul la fiecare 4 ms.
    if ($reusit -or $sir -eq 0) { $clasa = New-Object System.Text.StringBuilder 128; [void][Stacheta.Win]::GetClassName($inainte, $clasa, 128); Scrie "focus inapoi la $inainte ($clasa, exista=$([Stacheta.Win]::IsWindow($inainte))) : reusit=$reusit prin $cale dupa $sir incercari" }
    $sir = $(if ($reusit) { 0 } else { $sir + 1 })
  }
  # Des la început, cât se nasc ferestrele; apoi rar.
  $ture += 1
  Start-Sleep -Milliseconds $(if ($ture -lt 3000) { 4 } else { 100 })
}
