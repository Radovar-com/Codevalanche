# Drives the dummy preview installer built by
# scripts/build-codevalanche-installer-preview.mjs and screenshots each page.
#
# It never touches the real product: the preview carries the REHEARSAL uninstall
# GUID and installs to whatever -InstallDir says (a scratch folder), and its
# "main binary" is a copy of charmap.exe.
#
# Pages are advanced by posting BM_CLICK to the installer's own Next button
# (control id 1 on $HWNDPARENT) rather than by synthesising mouse input, so the
# script is deterministic and does not depend on where the window sits.
#
#   powershell -ExecutionPolicy Bypass -File scripts/shoot-codevalanche-installer-preview.ps1 `
#       -Setup <path to the preview exe> -OutDir <shots dir> -InstallDir <scratch install dir>

[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Setup,
  [Parameter(Mandatory = $true)][string]$OutDir,
  [Parameter(Mandatory = $true)][string]$InstallDir,
  [int]$SettleMs = 1400,
  [ValidateSet("", "en", "ro", "ar")][string]$ExpectedLocale = "",
  [int]$TabShots = 0,
  [switch]$Uninstall,
  [switch]$Fresh,
  # Photographs upstream's maintenance page - the 'Already Installed' page a
  # returning user meets - and nothing else. It needs an install to be there, so it
  # is a SECOND run of this script after a plain (non--Uninstall) one, and it never
  # passes -Fresh: the rehearsal uninstall key IS what puts the page on screen.
  # Until 2026-09-05 this page had never been photographed by the lane at all, and
  # it was carrying two un-themed Windows radio buttons.
  [switch]$Maintenance
)

# The uninstall key the PREVIEW writes. It is the rehearsal GUID from
# CODEVALANCHE_DESKTOP_WINDOWS_REHEARSAL_IDENTITY, never the shipped product's
# ea2317f8-... key, and this script only ever touches this one.
$CvRehearsalKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\c0de0000-0000-4000-8000-rehearsal0c0"

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Drawing | Out-Null

# BEFORE any window call. PowerShell is DPI-unaware, so on this machine (a 200%
# display) GetWindowRect handed back virtualized coordinates while
# Graphics.CopyFromScreen blitted physical ones - the first two runs of this
# script photographed the desktop at half the window's real position and the
# result looked like an empty screenshot. Per-monitor-v2 makes both physical.
Add-Type -Namespace CvShot -Name Dpi -MemberDefinition @"
[DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
"@
# DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4
if (-not [CvShot.Dpi]::SetProcessDpiAwarenessContext([IntPtr](-4))) {
  [void][CvShot.Dpi]::SetProcessDPIAware()
}

if (-not (Test-Path -LiteralPath $Setup)) { throw "setup not found: $Setup" }
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

Add-Type -Namespace CvShot -Name Win -MemberDefinition @"
[DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
[DllImport("user32.dll")] public static extern IntPtr GetDlgItem(IntPtr h, int id);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, System.Text.StringBuilder s, int n);
[DllImport("user32.dll")] public static extern IntPtr SendMessageW(IntPtr h, uint m, IntPtr w, IntPtr l);
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
[DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr h);
[DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int c, uint f);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr FindWindowExW(IntPtr p, IntPtr c, string cls, string t);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, System.Text.StringBuilder s, int n);
[DllImport("user32.dll")] public static extern int GetDlgCtrlID(IntPtr h);
[DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
[DllImport("user32.dll")] public static extern IntPtr GetNextDlgTabItem(IntPtr dlg, IntPtr ctl, bool prev);
[DllImport("user32.dll")] public static extern bool AttachThreadInput(uint attach, uint attachTo, bool doIt);
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, IntPtr pid);
[DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
[DllImport("user32.dll")] public static extern int GetWindowLongW(IntPtr h, int index);
[StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
[StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
"@

Add-Type -Namespace CvShot -Name Kb -MemberDefinition @"
[DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
[DllImport("user32.dll")] public static extern bool GetGUIThreadInfo(uint tid, ref GUITHREADINFO info);
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, IntPtr pid);
[StructLayout(LayoutKind.Sequential)] public struct RECT2 { public int Left, Top, Right, Bottom; }
[StructLayout(LayoutKind.Sequential)] public struct GUITHREADINFO {
  public int cbSize; public int flags;
  public IntPtr hwndActive, hwndFocus, hwndCapture, hwndMenuOwner, hwndMoveSize, hwndCaret;
  public RECT2 rcCaret;
}
"@

# The capture is a real screen grab, so the window has to actually be on top:
# the first run of this script photographed the terminal that was covering it.
function Raise-Window([IntPtr]$hwnd) {
  # HWND_TOPMOST = -1, SWP_NOMOVE|SWP_NOSIZE|SWP_SHOWWINDOW = 0x0043
  [void][CvShot.Win]::SetWindowPos($hwnd, [IntPtr](-1), 0, 0, 0, 0, 0x0043)
  # SetForegroundWindow from a process that is NOT already in the foreground is
  # refused by the foreground lock and returns false. MEASURED 2026-09-05: that is
  # why -TabShots reported the focus never moving - the Tab keys keybd_event
  # synthesised went to whatever window WAS in front (the terminal), not to the
  # installer, and the run was recorded as a product defect. Attaching this
  # thread to the installer thread s input queue lifts the lock.
  # Three things together, because none of them is enough on its own: a tap on
  # ALT (which resets this thread's foreground lock timeout), attaching this
  # thread's input queue to the thread that currently OWNS the foreground, and
  # attaching it to the installer's. MEASURED 2026-09-05: with only the last of
  # the three, every -TabShots row still read NOT FOREGROUND.
  $mine = [CvShot.Win]::GetCurrentThreadId()
  $theirs = [CvShot.Win]::GetWindowThreadProcessId($hwnd, [IntPtr]::Zero)
  $front = [CvShot.Win]::GetWindowThreadProcessId([CvShot.Win]::GetForegroundWindow(), [IntPtr]::Zero)
  # VK_MENU = 0x12, KEYEVENTF_KEYUP = 2
  [CvShot.Kb]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero)
  [CvShot.Kb]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)
  if ($front -ne 0 -and $front -ne $mine) { [void][CvShot.Win]::AttachThreadInput($mine, $front, $true) }
  if ($theirs -ne 0 -and $theirs -ne $mine) { [void][CvShot.Win]::AttachThreadInput($mine, $theirs, $true) }
  [void][CvShot.Win]::SetForegroundWindow($hwnd)
  if ($theirs -ne 0 -and $theirs -ne $mine) { [void][CvShot.Win]::AttachThreadInput($mine, $theirs, $false) }
  if ($front -ne 0 -and $front -ne $mine) { [void][CvShot.Win]::AttachThreadInput($mine, $front, $false) }
}

# True if the installer really owns the foreground. keybd_event is a queue-level
# call: if this is false the keys land somewhere else and any tab result is a lie.
function Test-Foreground([IntPtr]$hwnd) {
  return ([CvShot.Win]::GetForegroundWindow() -eq $hwnd)
}

# The dialog manager s own tab chain, read with GetNextDlgTabItem across the
# process boundary. This is ground truth and needs no keystrokes: it is exactly
# what IsDialogMessage walks when the user presses Tab.
function Dump-TabChain([IntPtr]$dlg, [int]$steps) {
  $cur = [IntPtr]::Zero
  for ($i = 0; $i -lt $steps; $i++) {
    $next = [CvShot.Win]::GetNextDlgTabItem($dlg, $cur, $false)
    if ($next -eq [IntPtr]::Zero) { Write-Output ("tabchain {0}: <end>" -f $i); return }
    $cls = New-Object System.Text.StringBuilder 128
    [void][CvShot.Win]::GetClassNameW($next, $cls, 128)
    $txt = New-Object System.Text.StringBuilder 200
    [void][CvShot.Win]::GetWindowTextW($next, $txt, 200)
    $r = New-Object CvShot.Win+RECT
    [void][CvShot.Win]::GetWindowRect($next, [ref]$r)
    Write-Output ("tabchain {0}: {1} id={2} vis={3} en={4} [{5},{6} {7}x{8}] {9}" -f $i, $cls.ToString(),
      [CvShot.Win]::GetDlgCtrlID($next), [CvShot.Win]::IsWindowVisible($next), [CvShot.Win]::IsWindowEnabled($next),
      $r.Left, $r.Top, ($r.Right - $r.Left), ($r.Bottom - $r.Top), $txt.ToString())
    $cur = $next
  }
}

# The installer shell owns several #32770 children (NSIS keeps the previous
# page's dialog around); the live page is the visible one.
function Get-PageDialog([IntPtr]$parent) {
  $c = [IntPtr]::Zero
  for (;;) {
    $c = [CvShot.Win]::FindWindowExW($parent, $c, "#32770", [NullString]::Value)
    if ($c -eq [IntPtr]::Zero) { return [IntPtr]::Zero }
    if ([CvShot.Win]::IsWindowVisible($c)) { return $c }
  }
}

# First descendant of the given window class, depth first.
function Find-Descendant([IntPtr]$root, [string]$class) {
  $child = [IntPtr]::Zero
  for (;;) {
    $child = [CvShot.Win]::FindWindowExW($root, $child, [NullString]::Value, [NullString]::Value)
    if ($child -eq [IntPtr]::Zero) { return [IntPtr]::Zero }
    $sb = New-Object System.Text.StringBuilder 128
    [void][CvShot.Win]::GetClassNameW($child, $sb, 128)
    if ($sb.ToString() -eq $class -and [CvShot.Win]::IsWindowVisible($child)) { return $child }
    $deep = Find-Descendant $child $class
    if ($deep -ne [IntPtr]::Zero) { return $deep }
  }
}

# Every descendant, with class, control id, visibility and rectangle. The button
# bar and the checkboxes are flat STATICs now (installer-ui.nsh explains why), so
# "which control is which" cannot be read off the class alone.
function Dump-Tree([IntPtr]$root, [int]$depth) {
  $child = [IntPtr]::Zero
  for (;;) {
    $child = [CvShot.Win]::FindWindowExW($root, $child, [NullString]::Value, [NullString]::Value)
    if ($child -eq [IntPtr]::Zero) { return }
    $cls = New-Object System.Text.StringBuilder 128
    [void][CvShot.Win]::GetClassNameW($child, $cls, 128)
    $txt = New-Object System.Text.StringBuilder 200
    [void][CvShot.Win]::GetWindowTextW($child, $txt, 200)
    $r = New-Object CvShot.Win+RECT
    [void][CvShot.Win]::GetWindowRect($child, [ref]$r)
    Write-Output ("{0}{1} id={2} vis={3} [{4},{5} {6}x{7}] '{8}'" -f (" " * ($depth * 2)), $cls.ToString(),
      [CvShot.Win]::GetDlgCtrlID($child), [CvShot.Win]::IsWindowVisible($child), $r.Left, $r.Top,
      ($r.Right - $r.Left), ($r.Bottom - $r.Top), $txt.ToString())
    Dump-Tree $child ($depth + 1)
  }
}

# Every direct child of a window with the given class, in z-order. The maintenance
# page's two choices are BUTTONs on the page dialog (upstream's own radio buttons,
# painted over by installer-ui.nsh), so this is how they are reached without
# depending on a control id nsDialogs hands out by position.
function Get-ChildrenOfClass([IntPtr]$parent, [string]$class) {
  $out = @()
  $c = [IntPtr]::Zero
  for (;;) {
    $c = [CvShot.Win]::FindWindowExW($parent, $c, $class, [NullString]::Value)
    if ($c -eq [IntPtr]::Zero) { return $out }
    $out += $c
  }
}

# BM_GETCHECK = 0x00F0. Reads the check state of a real Win32 button across the
# process boundary - which is the point of the redesign: the drawn box is only a
# picture of THIS number.
function Get-CheckState([IntPtr]$hwnd) {
  return [int][CvShot.Win]::SendMessageW($hwnd, 0x00F0, [IntPtr]::Zero, [IntPtr]::Zero)
}

# Every zero-size BUTTON under a window. Those are this UI's keyboard hit targets
# and, on the removal page, the real BS_AUTOCHECKBOX that decides whether the
# user's application data is deleted.
function Get-ZeroSizeButtons([IntPtr]$root) {
  $out = @()
  foreach ($b in (Get-ChildrenOfClass $root 'Button')) {
    $r = New-Object CvShot.Win+RECT
    [void][CvShot.Win]::GetWindowRect($b, [ref]$r)
    if (($r.Right - $r.Left) -eq 0 -and ($r.Bottom - $r.Top) -eq 0) { $out += $b }
  }
  return $out
}

# The drawn face of a zero-size switch: the smallest visible square STATIC beside
# it. Found from the control itself, so it holds at every scale and in RTL.
function Get-SwitchFace([IntPtr]$page, [IntPtr]$box) {
  $at = New-Object CvShot.Win+RECT
  [void][CvShot.Win]::GetWindowRect($box, [ref]$at)
  $face = [IntPtr]::Zero
  $best = [int]::MaxValue
  foreach ($c in (Get-ChildrenOfClass $page "Static")) {
    if (-not [CvShot.Win]::IsWindowVisible($c)) { continue }
    $r = New-Object CvShot.Win+RECT
    [void][CvShot.Win]::GetWindowRect($c, [ref]$r)
    $side = $r.Right - $r.Left
    if ($side -le 0 -or $side -ne ($r.Bottom - $r.Top) -or $side -ge $best) { continue }
    $dx = [Math]::Min([Math]::Abs($r.Left - $at.Left), [Math]::Abs($r.Right - $at.Left))
    if ($dx -le $side -and [Math]::Abs($r.Top - $at.Top) -le $side) { $face = $c; $best = $side }
  }
  if ($face -eq [IntPtr]::Zero) { throw "the switch has no drawn face beside it" }
  return $face
}

# Clicks the middle of a window by sending the button pair straight to it, after
# checking that nothing covers it. No cursor is moved and no input is synthesised,
# so the run does not depend on where the mouse is.
function Click-Face([IntPtr]$target) {
  $r = New-Object CvShot.Win+RECT
  [void][CvShot.Win]::GetWindowRect($target, [ref]$r)
  $x = [int](($r.Left + $r.Right) / 2)
  $y = [int](($r.Top + $r.Bottom) / 2)
  $hit = [CvShot.Win]::WindowFromPoint((New-Object CvShot.Win+POINT -Property @{ X = $x; Y = $y }))
  if ($hit -ne $target) { throw "the switch's face is covered at ${x},${y}" }
  # WM_LBUTTONDOWN = 0x0201, WM_LBUTTONUP = 0x0202, MK_LBUTTON = 1
  [void][CvShot.Win]::SendMessageW($target, 0x0201, [IntPtr]1, [IntPtr]0)
  [void][CvShot.Win]::SendMessageW($target, 0x0202, [IntPtr]0, [IntPtr]0)
  Write-Output ("click on the switch's face at {0},{1}" -f $x, $y)
}

function Get-InstallerWindow([System.Diagnostics.Process]$proc) {
  for ($i = 0; $i -lt 120; $i++) {
    $proc.Refresh()
    if ($proc.HasExited) { return [IntPtr]::Zero }
    if ($proc.MainWindowHandle -ne [IntPtr]::Zero) { return $proc.MainWindowHandle }
    Start-Sleep -Milliseconds 250
  }
  throw "the installer never showed a window"
}

function Save-WindowShot([IntPtr]$hwnd, [string]$file) {
  $rect = New-Object CvShot.Win+RECT
  if (-not [CvShot.Win]::GetWindowRect($hwnd, [ref]$rect)) { throw "GetWindowRect failed" }
  $w = $rect.Right - $rect.Left
  $h = $rect.Bottom - $rect.Top
  if ($w -le 0 -or $h -le 0) { throw "window has no area: ${w}x${h}" }
  $bmp = New-Object System.Drawing.Bitmap($w, $h)
  $gfx = [System.Drawing.Graphics]::FromImage($bmp)
  $gfx.CopyFromScreen($rect.Left, $rect.Top, 0, 0, (New-Object System.Drawing.Size($w, $h)))
  $gfx.Dispose()
  $bmp.Save($file, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
  Write-Output ("shot {0} {1}x{2} at {3},{4}" -f (Split-Path -Leaf $file), $w, $h, $rect.Left, $rect.Top)
}

# A checked box holds the text "a", Marlett's tick. The text alone proves nothing:
# in RTL the box once held it and drew an empty square. So this looks for light
# pixels on the box's dark fill, and fails when the page has none to look at.
function Assert-TickDrawn([IntPtr]$page, [string]$name) {
  $seen = 0
  foreach ($c in (Get-ChildrenOfClass $page "Static")) {
    if (-not [CvShot.Win]::IsWindowVisible($c)) { continue }
    $sb = New-Object System.Text.StringBuilder 8
    [void][CvShot.Win]::GetWindowTextW($c, $sb, 8)
    if ($sb.ToString() -cne "a") { continue }
    $r = New-Object CvShot.Win+RECT
    [void][CvShot.Win]::GetWindowRect($c, [ref]$r)
    $w = $r.Right - $r.Left
    $h = $r.Bottom - $r.Top
    $bmp = New-Object System.Drawing.Bitmap($w, $h)
    $gfx = [System.Drawing.Graphics]::FromImage($bmp)
    $gfx.CopyFromScreen($r.Left, $r.Top, 0, 0, (New-Object System.Drawing.Size($w, $h)))
    $gfx.Dispose()
    $light = 0
    for ($y = 0; $y -lt $h; $y++) {
      for ($x = 0; $x -lt $w; $x++) { if ($bmp.GetPixel($x, $y).GetBrightness() -gt 0.7) { $light++ } }
    }
    $bmp.Dispose()
    Write-Output ("tick on {0}: {1} light pixels of {2}" -f $name, $light, ($w * $h))
    if ($light -lt 10 -or $light -gt ($w * $h / 2)) { throw "the checked box on $name does not show its tick" }
    $seen++
  }
  if ($seen -eq 0) { throw "no checked box on $name" }
}

function Get-CtlText([IntPtr]$parent, [int]$id) {
  $c = [CvShot.Win]::GetDlgItem($parent, $id)
  if ($c -eq [IntPtr]::Zero) { return "<no control $id>" }
  $sb = New-Object System.Text.StringBuilder 512
  [void][CvShot.Win]::GetWindowTextW($c, $sb, 512)
  $vis = [CvShot.Win]::IsWindowVisible($c)
  $en = [CvShot.Win]::IsWindowEnabled($c)
  return ("id={0} visible={1} enabled={2} text='{3}'" -f $id, $vis, $en, $sb.ToString())
}

# Real Tab keys. Dialog navigation happens in the shell's own message loop
# (IsDialogMessage), so a posted WM_KEYDOWN does nothing - the key has to go
# through the input queue with the installer in the foreground. VK_TAB = 0x09,
# KEYEVENTF_KEYUP = 2.
function Get-FocusHwnd([IntPtr]$hwnd) {
  $info = New-Object CvShot.Kb+GUITHREADINFO
  $info.cbSize = [System.Runtime.InteropServices.Marshal]::SizeOf($info)
  $tid = [CvShot.Kb]::GetWindowThreadProcessId($hwnd, [IntPtr]::Zero)
  if (-not [CvShot.Kb]::GetGUIThreadInfo($tid, [ref]$info)) { return [IntPtr]::Zero }
  return $info.hwndFocus
}

function Send-Tab([IntPtr]$hwnd, [int]$times = 1) {
  Raise-Window $hwnd
  for ($i = 0; $i -lt $times; $i++) {
    $before = Get-FocusHwnd $hwnd
    if (Test-Foreground $hwnd) {
      [CvShot.Kb]::keybd_event(0x09, 0, 0, [UIntPtr]::Zero)
      [CvShot.Kb]::keybd_event(0x09, 0, 2, [UIntPtr]::Zero)
      Start-Sleep -Milliseconds 250
      # MEASURED 2026-09-05: GetForegroundWindow can say the installer owns the
      # foreground while the synthesised key still lands somewhere else - two runs
      # in a row printed "real VK_TAB" beside a focus that never moved, once
      # stalling on the path field and once never leaving the action button. A key
      # that changed nothing is not evidence, so the walk falls back to the message
      # IsDialogMessage itself sends and SAYS SO.
      if ((Get-FocusHwnd $hwnd) -eq $before) {
        [void][CvShot.Win]::SendMessageW($hwnd, 0x0028, [IntPtr]::Zero, [IntPtr]::Zero)
        $script:CvLastTabHow = "VK_TAB moved nothing; WM_NEXTDLGCTL"
      } else {
        $script:CvLastTabHow = "real VK_TAB"
      }
    } else {
      # A headless agent session cannot take the foreground (SetForegroundWindow
      # is refused and there is nothing to click with), so a synthesised Tab would
      # land in whatever window IS in front and the run would report a focus that
      # never moved - which is exactly how 2026-09-05 16:xx recorded 'Tab does not
      # reach the page's controls' as a product defect when GetNextDlgTabItem was
      # already walking into it. WM_NEXTDLGCTL is what IsDialogMessage itself
      # sends on VK_TAB, so this drives the SAME code in the installer's process.
      # WM_NEXTDLGCTL = 0x0028, wParam 0 = 'the next tab item'.
      [void][CvShot.Win]::SendMessageW($hwnd, 0x0028, [IntPtr]::Zero, [IntPtr]::Zero)
      $script:CvLastTabHow = "WM_NEXTDLGCTL (no foreground in a headless session)"
    }
    Start-Sleep -Milliseconds 300
  }
}

# What has the keyboard focus, as "class id=N 'text' at [x,y wxh]". GetFocus is
# per thread, so it is read through GetGUIThreadInfo, which works across
# processes.
function Get-FocusDescription([IntPtr]$hwnd) {
  $info = New-Object CvShot.Kb+GUITHREADINFO
  $info.cbSize = [System.Runtime.InteropServices.Marshal]::SizeOf($info)
  $tid = [CvShot.Kb]::GetWindowThreadProcessId($hwnd, [IntPtr]::Zero)
  if (-not [CvShot.Kb]::GetGUIThreadInfo($tid, [ref]$info)) { return "<no thread info>" }
  $f = $info.hwndFocus
  if ($f -eq [IntPtr]::Zero) { return "<no focus>" }
  $cls = New-Object System.Text.StringBuilder 128
  [void][CvShot.Win]::GetClassNameW($f, $cls, 128)
  $txt = New-Object System.Text.StringBuilder 256
  [void][CvShot.Win]::GetWindowTextW($f, $txt, 256)
  $r = New-Object CvShot.Win+RECT
  [void][CvShot.Win]::GetWindowRect($f, [ref]$r)
  return ("{0} id={1} '{2}' at [{3},{4} {5}x{6}]" -f $cls.ToString(), [CvShot.Win]::GetDlgCtrlID($f),
    $txt.ToString(), $r.Left, $r.Top, ($r.Right - $r.Left), ($r.Bottom - $r.Top))
}

function Click-Ctl([IntPtr]$parent, [int]$id) {
  $c = [CvShot.Win]::GetDlgItem($parent, $id)
  if ($c -eq [IntPtr]::Zero) { throw "control $id not found" }
  # BM_CLICK = 0x00F5. Ids 1/2/3 are still real pushbuttons - invisible, with a
  # flat chip painted underneath them - so the button message is still the right
  # one and still drives NSIS's own page flow.
  # WM_CANCELMODE = 0x001F first. Raise-Window taps ALT, and ALT can leave the
  # installer in menu mode: the page then closes on BM_CLICK and the next one never
  # opens, because the menu's own message loop is the one running.
  [void][CvShot.Win]::SendMessageW($parent, 0x001F, [IntPtr]::Zero, [IntPtr]::Zero)
  [void][CvShot.Win]::SendMessageW($c, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero)
}

# Without this the preview finds its own previous rehearsal install and opens on
# upstream's "Already Installed" maintenance page instead of the welcome page -
# which is what the 2026-09-05 10:57 run photographed.
if ($Fresh) {
  if (Test-Path -LiteralPath $CvRehearsalKey) {
    $prev = (Get-ItemProperty -LiteralPath $CvRehearsalKey).InstallLocation
    Remove-Item -LiteralPath $CvRehearsalKey -Recurse -Force
    Write-Output "fresh: removed rehearsal uninstall key (was $prev)"
  }
  # Anything still RUNNING out of the scratch install directory has to go first.
  # MEASURED 2026-09-05: the finish page launches the stand-in binary, and when a run
  # threw before the step that stops it again, the copy stayed alive - after which
  # every following install sat waiting for the app to close and the harness reported
  # "the finish page never appeared" three runs in a row while nothing was wrong with
  # the installer. Stopped by PATH, never by image name.
  Get-Process | Where-Object { $_.Path -like (Join-Path $InstallDir "*") } | ForEach-Object {
    Write-Output ("fresh: stopping leftover {0} (pid {1})" -f $_.Path, $_.Id)
    Stop-Process -Id $_.Id -Force
  }
  Start-Sleep -Milliseconds 300
  Remove-Item -Recurse -Force -LiteralPath $InstallDir -ErrorAction SilentlyContinue
}

if ($Maintenance) {
  if (-not (Test-Path -LiteralPath $CvRehearsalKey)) {
    throw "the maintenance page needs an existing rehearsal install: run this script once without -Maintenance and without -Uninstall first"
  }
  $mp = Start-Process -FilePath $Setup -PassThru
  $mh = Get-InstallerWindow $mp
  Raise-Window $mh
  Start-Sleep -Milliseconds $SettleMs
  $mr = New-Object CvShot.Win+RECT
  [void][CvShot.Win]::GetWindowRect($mh, [ref]$mr)
  Write-Output ("maintenance window {0}x{1} at {2},{3}" -f ($mr.Right - $mr.Left), ($mr.Bottom - $mr.Top), $mr.Left, $mr.Top)
  Save-WindowShot $mh (Join-Path $OutDir "06-maintenance.png")
  Dump-Tree $mh 0 | ForEach-Object { Write-Output ("maint-tree " + $_) }
  Dump-TabChain $mh 6
  Write-Output ("maint focus: " + (Get-FocusDescription $mh))
  $page = Get-PageDialog $mh
  $radios = @(Get-ChildrenOfClass $page 'Button')
  Write-Output ("maintenance choices: {0} button(s) on the page" -f $radios.Count)
  for ($i = 0; $i -lt $radios.Count; $i++) {
    $r = New-Object CvShot.Win+RECT
    [void][CvShot.Win]::GetWindowRect($radios[$i], [ref]$r)
    $sb = New-Object System.Text.StringBuilder 200
    [void][CvShot.Win]::GetWindowTextW($radios[$i], $sb, 200)
    Write-Output ("choice {0}: id={1} checked={2} en={3} [{4},{5} {6}x{7}] {8}" -f $i,
      [CvShot.Win]::GetDlgCtrlID($radios[$i]), (Get-CheckState $radios[$i]), [CvShot.Win]::IsWindowEnabled($radios[$i]),
      ($r.Left - $mr.Left), ($r.Top - $mr.Top), ($r.Right - $r.Left), ($r.Bottom - $r.Top), $sb.ToString())
  }
  # The second choice, selected the way a user selects it. BM_CLICK = 0x00F5 goes
  # to the REAL radio button underneath the drawn mark, which is the whole point:
  # if the mark did not follow the control, this shot would show two empty boxes.
  if ($radios.Count -ge 2) {
    [void][CvShot.Win]::SendMessageW($radios[1], 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero)
    Start-Sleep -Milliseconds 400
    Save-WindowShot $mh (Join-Path $OutDir "06b-maintenance-second.png")
    Write-Output ("after clicking choice 2: checked=({0},{1})" -f (Get-CheckState $radios[0]), (Get-CheckState $radios[1]))
    [void][CvShot.Win]::SendMessageW($radios[0], 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero)
    Start-Sleep -Milliseconds 400
    Save-WindowShot $mh (Join-Path $OutDir "06c-maintenance-first.png")
    Write-Output ("after clicking choice 1: checked=({0},{1})" -f (Get-CheckState $radios[0]), (Get-CheckState $radios[1]))
  }
  # Leave without touching the install: Cancel, never Install.
  Click-Ctl $mh 2
  $mp.WaitForExit(20000) | Out-Null
  # NSIS asks nothing on Cancel here, but a page that refuses to close would leave
  # the exe locked and the NEXT build would fail with a bare EPERM (measured
  # 2026-09-05: two orphaned previews held the output file). Stopped by its own
  # process id, never by image name.
  if (-not $mp.HasExited) {
    Write-Output ("maintenance run did not exit; stopping pid {0}" -f $mp.Id)
    Stop-Process -Id $mp.Id -Force
    $mp.WaitForExit(5000) | Out-Null
  }
  Write-Output ("maintenance run exit code: {0}" -f $mp.ExitCode)
  return
}

$proc = Start-Process -FilePath $Setup -PassThru
$hwnd = Get-InstallerWindow $proc
Raise-Window $hwnd
Start-Sleep -Milliseconds $SettleMs

$rect = New-Object CvShot.Win+RECT
[void][CvShot.Win]::GetWindowRect($hwnd, [ref]$rect)
Write-Output ("window {0}x{1}" -f ($rect.Right - $rect.Left), ($rect.Bottom - $rect.Top))

# 1. the ONE page in its `ready` state. There is no welcome page any more
# (BRAND-SPEC-20260905 section 9), so this is the first thing the user sees.
if ($ExpectedLocale) {
  $catalog = Get-Content -Raw -Encoding UTF8 (Join-Path $PSScriptRoot "../desktop/src-tauri/installer-locales.json") | ConvertFrom-Json
  $expected = $catalog.messages.CV_TXT_BTN_INSTALL.$ExpectedLocale
  $buttonText = New-Object System.Text.StringBuilder 512
  [void][CvShot.Win]::GetWindowTextW([CvShot.Win]::GetDlgItem($hwnd, 1), $buttonText, 512)
  $actual = $buttonText.ToString()
  if ($actual -ne $expected) { throw "Wrong installer language: expected '$expected', got '$actual'" }
  $rtl = ([CvShot.Win]::GetWindowLongW($hwnd, -20) -band 0x00400000) -ne 0
  if ($rtl -ne ($ExpectedLocale -eq "ar")) { throw "Unexpected installer RTL layout" }
  $pathEdit = Find-Descendant $hwnd "Edit"
  if ($pathEdit -eq [IntPtr]::Zero) { throw "Install path field is missing" }
  if (([CvShot.Win]::GetWindowLongW($pathEdit, -20) -band 0x00403000) -ne 0) { throw "Install path must remain LTR" }
  Write-Output "PASS language=$ExpectedLocale RTL=$rtl path=LTR"
}
Save-WindowShot $hwnd (Join-Path $OutDir "01-ready.png")
Assert-TickDrawn (Get-PageDialog $hwnd) "01-ready"
foreach ($id in 1, 2, 3) { Write-Output ("ready    " + (Get-CtlText $hwnd $id)) }
Dump-Tree $hwnd 0 | ForEach-Object { Write-Output ("ready-tree " + $_) }

# The focus ring, photographed. -TabShots N presses Tab N times and saves a shot
# after each, with what actually holds the focus written next to it, so the ring
# can be measured on the rendered pixels rather than asserted.
if ($TabShots -gt 0) {
  # The chain the dialog manager itself will walk, before a single key is sent.
  Dump-TabChain $hwnd ($TabShots + 2)
  Write-Output ("focus 0 (no tab yet): " + (Get-FocusDescription $hwnd))
  Save-WindowShot $hwnd (Join-Path $OutDir "01t-focus-0.png")
  for ($t = 1; $t -le $TabShots; $t++) {
    Send-Tab $hwnd 1
    Start-Sleep -Milliseconds 400
    $how = $script:CvLastTabHow
    Write-Output ("focus $t ($how): " + (Get-FocusDescription $hwnd))
    Save-WindowShot $hwnd (Join-Path $OutDir ("01t-focus-{0}.png" -f $t))
  }
}

# Type the scratch install directory into the page's own edit control.
#
# The search starts at the SHELL, not at "the visible page dialog": NSIS keeps
# the previous page's dialog alive and visible until the new one is up, so
# Get-PageDialog returned the welcome page - which has no edit - and the run of
# 2026-09-05 11:2x reported "the install location field is missing" while the
# screenshot it had just taken showed the field.
$edit = Find-Descendant $hwnd "Edit"
if ($edit -eq [IntPtr]::Zero) { throw "the options page has no edit control - the install location field is missing" }
# WM_SETTEXT = 0x000C
Add-Type -Namespace CvShot -Name Str -MemberDefinition @"
[DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr SendMessageW(IntPtr h, uint m, IntPtr w, string l);
"@
[void][CvShot.Str]::SendMessageW($edit, 0x000C, [IntPtr]::Zero, $InstallDir)
Start-Sleep -Milliseconds 300
Save-WindowShot $hwnd (Join-Path $OutDir "01b-ready-dir.png")

# 3. progress -> 4. finish
#
# The progress page hands over to the finish page by itself (SetAutoClose true in
# CvInstFilesShow), and a two-file payload installs in well under a second, so
# the page is photographed in a burst rather than after a fixed sleep: the single
# 500 ms shot of 2026-09-05 caught the finish page every time.
Click-Ctl $hwnd 1
for ($i = 0; $i -lt 6; $i++) {
  Start-Sleep -Milliseconds 40
  Save-WindowShot $hwnd (Join-Path $OutDir ("02-installing-{0}.png" -f $i))
}
# WAIT for the finish page instead of sleeping a fixed time. MEASURED 2026-09-05:
# a freshly built uninstaller is written and then scanned before the section ends,
# and the install took longer than the 2.8 s this used to wait - three runs in a
# row photographed the page mid-transition (an empty band) and reported "installed
# files:" empty while the install had in fact succeeded seconds later. The finish
# page is the one whose action chip reads Close.
$deadline = (Get-Date).AddSeconds(120)
for (;;) {
  $state = Get-CtlText $hwnd 1
  $closeLabel = if ($ExpectedLocale) { $catalog.messages.CV_TXT_BTN_CLOSE.$ExpectedLocale } else { "Close" }
  if ($state.Contains("text='$closeLabel'")) { break }
  if ((Get-Date) -gt $deadline) { throw "the finish page never appeared: button 1 is $state" }
  Start-Sleep -Milliseconds 250
}
Write-Output "finish page reached"
Start-Sleep -Milliseconds 400
Save-WindowShot $hwnd (Join-Path $OutDir "03-installed.png")
Assert-TickDrawn (Get-PageDialog $hwnd) "03-installed"
foreach ($id in 1, 2, 3) { Write-Output ("installed " + (Get-CtlText $hwnd $id)) }

Dump-Tree $hwnd 0 | ForEach-Object { Write-Output ("installed-tree " + $_) }
Click-Ctl $hwnd 1
$proc.WaitForExit(20000) | Out-Null
# "Launch" is left checked on purpose: it is the only way to prove the finish
# page's toggle still reaches RunMainBinary. The stand-in binary is a copy of
# charmap.exe inside the scratch install directory, and it is stopped here by
# its own path - never by image name.
Get-Process | Where-Object { $_.Path -like (Join-Path $InstallDir "*") } | ForEach-Object {
  Write-Output ("launched: {0} (pid {1}) - stopping" -f $_.Path, $_.Id)
  Stop-Process -Id $_.Id -Force
}
Write-Output ("installer exit code: {0}" -f $proc.ExitCode)
Write-Output ("installed files: " + ((Get-ChildItem -LiteralPath $InstallDir -File -ErrorAction SilentlyContinue).Name -join ", "))

if ($Uninstall) {
  $un = Join-Path $InstallDir "uninstall.exe"
  if (-not (Test-Path -LiteralPath $un)) { throw "uninstaller not found at $un" }
  # An NSIS uninstaller copies itself to %TEMP%\~nsu.tmp\Au_.exe, runs THAT and
  # exits, so the process started here owns no window for more than an instant.
  # The GUI belongs to Au_.exe; that is the process to wait for.
  $up = Start-Process -FilePath $un -PassThru
  # The GUI belongs to %TEMP%\~nsuN.tmp\Un.exe, and it is matched by PATH, never
  # by window title: a title match photographed a LEFTOVER uninstaller window
  # from an earlier round on 2026-09-05 and reported an unchanged page.
  $au = $null
  for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Milliseconds 250
    $au = Get-Process | Where-Object {
      $_.MainWindowHandle -ne [IntPtr]::Zero -and $_.Path -like "*\~nsu*.tmp\*"
    } | Select-Object -First 1
    if ($au) { break }
    if ($up.HasExited -eq $false -and $up.MainWindowHandle -ne [IntPtr]::Zero) { $au = $up; break }
  }
  if (-not $au) { throw "the uninstaller GUI never appeared" }
  $up = $au
  $uh = Get-InstallerWindow $up
  Raise-Window $uh
  Start-Sleep -Milliseconds $SettleMs
  Save-WindowShot $uh (Join-Path $OutDir "04-remove.png")
  Dump-Tree $uh 0 | ForEach-Object { Write-Output ("un-tree " + $_) }
  # The 'delete the application data' switch, in BOTH states, because the state
  # that carries a colour is the one nobody had photographed: the checked box was
  # the Windows system accent until 2026-09-05. It is a real, zero-size
  # BS_AUTOCHECKBOX on the page dialog and the drawn box is a picture of its
  # BM_GETCHECK, so both numbers are printed beside both shots.
  $unPage = Get-PageDialog $uh
  $unData = @(Get-ZeroSizeButtons $unPage) | Select-Object -First 1
  if ($unData) {
    $unState = Get-CheckState $unData
    Write-Output ("app-data switch before: {0}" -f $unState)
    if ($unState -ne 0) { throw "the app-data switch starts checked: $unState" }
    $unFace = Get-SwitchFace $unPage $unData
    # Clicked the way a user clicks it: on the drawn face, which is a nsDialogs
    # label with SS_NOTIFY sitting on the box.
    Click-Face $unFace
    Start-Sleep -Milliseconds 400
    $unState = Get-CheckState $unData
    Write-Output ("app-data switch after one click: {0}" -f $unState)
    if ($unState -ne 1) { throw "one click did not check the app-data switch: $unState" }
    Save-WindowShot $uh (Join-Path $OutDir "04b-remove-checked.png")
    Assert-TickDrawn $unPage "04b-remove-checked"
    # Put it back BEFORE the uninstall runs: this switch deletes data.
    Click-Face $unFace
    Start-Sleep -Milliseconds 400
    $unState = Get-CheckState $unData
    Write-Output ("app-data switch restored: {0}" -f $unState)
    if ($unState -ne 0) { throw "a second click did not clear the app-data switch: $unState" }
    Save-WindowShot $uh (Join-Path $OutDir "04c-remove-unchecked.png")
  } else {
    throw "app-data switch: no zero-size button on the removal page"
  }
  Click-Ctl $uh 1
  # The removal page closes itself the moment it is done (SetAutoClose true in
  # un.CvInstFilesShow) and a two-file payload is gone in well under a second,
  # so the window may already be destroyed: a burst, and a missed shot is not an
  # error.
  for ($i = 0; $i -lt 4; $i++) {
    Start-Sleep -Milliseconds 60
    try { Save-WindowShot $uh (Join-Path $OutDir ("05-removing-{0}.png" -f $i)) }
    catch { Write-Output ("uninstall progress shot {0}: window already gone" -f $i); break }
  }
  $up.WaitForExit(30000) | Out-Null
  # The removal is WAITED for, like the install. MEASURED 2026-09-05: a 30 s wait
  # printed "install dir still present: True" for a directory that was gone moments
  # later - the removal page is as slow to start as the install page (see V5 in
  # RECEIPT-installer-redesign.md) and a fixed wait reported a failure that was not one.
  $deadline = (Get-Date).AddSeconds(180)
  while ((Test-Path -LiteralPath $InstallDir) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }
  $up.WaitForExit(5000) | Out-Null
  Write-Output ("uninstaller exit code: {0}" -f $up.ExitCode)
  Write-Output ("install dir still present: {0}" -f (Test-Path -LiteralPath $InstallDir))
}
