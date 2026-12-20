# Codevalanche Desktop - installer process authority (Tauri lane).
#
# WHY THIS FILE EXISTS, measured 2026-08-30.
#
# desktop/electron/installer.nsh performs its verified process stops by passing
# one enormous `powershell.exe -Command "<...>"` string to nsExec, with a
# base64-encoded C# P/Invoke helper embedded in it. Expanded, that command line
# is ~7,528 characters.
#
#   electron-builder's NSIS : NSIS_MAX_STRLEN = 8192   (custom large-strings build)
#   Tauri's NSIS 3.11       : NSIS_MAX_STRLEN = 1024   (stock build)
#
# Both values read from `makensis /HDRINFO` on this machine. So the same
# technique that works in the Electron installer is silently TRUNCATED at 1024
# characters by Tauri's bundled NSIS: the truncated fragment is malformed
# PowerShell, exits non-zero, and the macro aborts the install. That is exactly
# what happened - the first rehearsal install exited 2 after writing only the
# install-gate marker, and the install trace stopped at `preinstall:app-not-running`.
#
# Tauri exposes no way to select a large-strings NSIS, so the fix is to stop
# needing one: the logic lives in this FILE and NSIS invokes it with a short
# `-File` command line. Everything variable still crosses as process-scoped
# ENVIRONMENT, never interpolated into command text, so a path containing an
# apostrophe or a space can never become PowerShell code.
#
# The same move makes the C# readable: the base64 in installer.nsh exists only
# to survive that command-line boundary, and there is no boundary here.
#
# Modes:
#   Find             exit 0 if the exact installed executable is running, 1 if not
#   Close            ask each matching process to close its main window
#   Terminate        terminate each matching process, verified by image + creation identity
#   StopSidecar      stop the contained supervisor/Node tree for this install root
#   RemoveUpdateAside   delete exactly <root>\.cvprev and <root>\.cvfail through \\?\
#
# Environment consumed (all optional per mode):
#   CODEVALANCHE_DESKTOP_INSTALL_TARGET  full path of the installed executable
#   CODEVALANCHE_DESKTOP_INSTALL_ROOT    the install directory
#   CODEVALANCHE_DESKTOP_ASIDE_BUDGET_MS RemoveUpdateAside time budget; 0 or absent = none
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet("Find", "Close", "Terminate", "StopSidecar", "RemoveUpdateAside")]
  [string]$Mode
)

$ErrorActionPreference = "Stop"

# The NSIS System plug-in is extracted as System.dll and can leave $PLUGINSDIR as
# the inherited working directory. Add-Type's compiler then mistakes that native
# DLL for the .NET reference, so the working directory is moved to the
# ACL-protected Windows directory before any compilation happens.
[Environment]::CurrentDirectory = [Environment]::GetFolderPath([Environment+SpecialFolder]::Windows)

# The namespace MUST stay `Codevalanche`: every call site below resolves the type
# as [Codevalanche.DesktopInstallerProcessHandle]. A rename once left this
# declaring `namespace Creator`, Add-Type defined a type no caller could name,
# the force-stop path swallowed the error in its own catch, and the installer
# simply never terminated the running app.
Add-Type -TypeDefinition @'
using System; using System.IO; using System.Runtime.InteropServices; using System.Text;
namespace Codevalanche {
public static class DesktopInstallerProcessHandle {
  private const uint ProcessTerminate = 0x0001;
  private const uint ProcessQueryLimitedInformation = 0x1000;
  private const uint Synchronize = 0x00100000;
  private const uint WaitObject0 = 0x00000000;
  private const uint VerifiedStopWaitMilliseconds = 10000;
  [StructLayout(LayoutKind.Sequential)] private struct NativeFileTime { public uint Low; public uint High; }
  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern IntPtr OpenProcess(uint desiredAccess, [MarshalAs(UnmanagedType.Bool)] bool inheritHandle, int processId);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder imageName, ref uint size);
  [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool GetProcessTimes(IntPtr process, out NativeFileTime creation, out NativeFileTime exit, out NativeFileTime kernel, out NativeFileTime user);
  [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool TerminateProcess(IntPtr process, uint exitCode);
  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
  [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)]
  private static extern bool CloseHandle(IntPtr handle);
  // Opens a process ONLY when its image path and creation time both match what
  // was observed. Either check alone is defeatable: PIDs are reused, and an
  // image path can be shared by an unrelated instance started a moment later.
  public static IntPtr OpenVerifiedProcess(int processId, string expectedImagePath, DateTime observedCreationTime) {
    IntPtr handle = OpenProcess(ProcessTerminate | ProcessQueryLimitedInformation | Synchronize, false, processId);
    if (handle == IntPtr.Zero) return IntPtr.Zero;
    try {
      StringBuilder imageName = new StringBuilder(32768);
      uint size = (uint)imageName.Capacity;
      if (!QueryFullProcessImageName(handle, 0, imageName, ref size)) { CloseHandle(handle); return IntPtr.Zero; }
      string actualPath = Path.GetFullPath(imageName.ToString());
      string expectedPath = Path.GetFullPath(expectedImagePath);
      if (!String.Equals(actualPath, expectedPath, StringComparison.OrdinalIgnoreCase)) { CloseHandle(handle); return IntPtr.Zero; }
      NativeFileTime creation; NativeFileTime exit; NativeFileTime kernel; NativeFileTime user;
      if (!GetProcessTimes(handle, out creation, out exit, out kernel, out user)) { CloseHandle(handle); return IntPtr.Zero; }
      long actualCreation = unchecked((long)(((ulong)creation.High << 32) | creation.Low));
      long observedCreation = observedCreationTime.ToUniversalTime().ToFileTimeUtc();
      long difference = actualCreation >= observedCreation ? actualCreation - observedCreation : observedCreation - actualCreation;
      if (difference > 10) { CloseHandle(handle); return IntPtr.Zero; }
      return handle;
    } catch { CloseHandle(handle); return IntPtr.Zero; }
  }
  public static bool TerminateVerifiedProcess(IntPtr handle) {
    if (handle == IntPtr.Zero) return false;
    if (!TerminateProcess(handle, 1) && WaitForSingleObject(handle, 0) != WaitObject0) return false;
    return WaitForSingleObject(handle, VerifiedStopWaitMilliseconds) == WaitObject0;
  }
  public static bool CloseVerifiedProcess(IntPtr handle) { return handle == IntPtr.Zero || CloseHandle(handle); }
}
}
'@

function Get-CodevalancheEnvPath {
  param([string]$Name)
  $value = [Environment]::GetEnvironmentVariable($Name, "Process")
  if ([String]::IsNullOrWhiteSpace($value)) { exit 15 }
  return [IO.Path]::GetFullPath($value)
}

function Find-CodevalancheExactProcesses {
  param([string]$Target)
  return @(Get-CimInstance -ClassName Win32_Process | Where-Object {
    $_.ExecutablePath -and
    [String]::Equals([IO.Path]::GetFullPath($_.ExecutablePath), $Target, [StringComparison]::OrdinalIgnoreCase)
  })
}

switch ($Mode) {
  "Find" {
    $target = Get-CodevalancheEnvPath "CODEVALANCHE_DESKTOP_INSTALL_TARGET"
    # Windows PowerShell 5.1 exposes no Count on a single CIM instance.
    # Preserve the collection at the call site; function output is enumerated.
    if (@(Find-CodevalancheExactProcesses $target).Count -gt 0) { exit 0 } else { exit 1 }
  }

  "Close" {
    $target = Get-CodevalancheEnvPath "CODEVALANCHE_DESKTOP_INSTALL_TARGET"
    foreach ($cim in Find-CodevalancheExactProcesses $target) {
      $handle = [IntPtr]::Zero; $process = $null
      try {
        if ($cim.CreationDate -isnot [DateTime]) { continue }
        $handle = [Codevalanche.DesktopInstallerProcessHandle]::OpenVerifiedProcess([int]$cim.ProcessId, $target, [DateTime]$cim.CreationDate)
        if ($handle -eq [IntPtr]::Zero) { continue }
        $process = [Diagnostics.Process]::GetProcessById([int]$cim.ProcessId)
        [void]$process.CloseMainWindow()
      } catch {
      } finally {
        if ($process) { $process.Dispose() }
        if ($handle -ne [IntPtr]::Zero) { [void][Codevalanche.DesktopInstallerProcessHandle]::CloseVerifiedProcess($handle) }
      }
    }
    exit 0
  }

  "Terminate" {
    $target = Get-CodevalancheEnvPath "CODEVALANCHE_DESKTOP_INSTALL_TARGET"
    foreach ($cim in Find-CodevalancheExactProcesses $target) {
      $handle = [IntPtr]::Zero
      try {
        if ($cim.CreationDate -isnot [DateTime]) { continue }
        $handle = [Codevalanche.DesktopInstallerProcessHandle]::OpenVerifiedProcess([int]$cim.ProcessId, $target, [DateTime]$cim.CreationDate)
        if ($handle -eq [IntPtr]::Zero) { continue }
        if (-not [Codevalanche.DesktopInstallerProcessHandle]::TerminateVerifiedProcess($handle)) { throw "verified process termination failed" }
      } catch {
      } finally {
        if ($handle -ne [IntPtr]::Zero) { [void][Codevalanche.DesktopInstallerProcessHandle]::CloseVerifiedProcess($handle) }
      }
    }
    exit 0
  }

  "StopSidecar" {
    # A packaged sidecar is a child of the exact native supervisor helper. Stop
    # the helper first so closing its kill-on-close Job removes the whole tree.
    # The direct Node match remains for upgrades from older uncontained builds.
    #
    # BOTH server layouts are matched on purpose: the FIRST Tauri installer runs
    # against a machine whose previous build is ELECTRON, whose Next sidecar
    # lives under resources\app.asar.unpacked. Matching only the Tauri layout
    # would leave the incumbent's Node process alive holding the old payload
    # open, and replacement would fail on a file lock after the app was stopped.
    $installRoot = Get-CodevalancheEnvPath "CODEVALANCHE_DESKTOP_INSTALL_ROOT"
    $helperTarget = [IO.Path]::GetFullPath([IO.Path]::Combine($installRoot, 'resources\runtime\process-supervisor\codevalanche-process-supervisor.exe'))
    $nodeTarget = [IO.Path]::GetFullPath([IO.Path]::Combine($installRoot, 'resources\runtime\node\node.exe'))
    $serverTargets = @(
      [IO.Path]::GetFullPath([IO.Path]::Combine($installRoot, 'resources\app.asar.unpacked\.next\standalone\server.js')),
      [IO.Path]::GetFullPath([IO.Path]::Combine($installRoot, 'resources\app\.next\standalone\server.js'))
    )
    $find = {
      @(Get-CimInstance -ClassName Win32_Process | Where-Object {
        $p = $_
        $p.ExecutablePath -and (
          [String]::Equals([IO.Path]::GetFullPath($p.ExecutablePath), $helperTarget, [StringComparison]::OrdinalIgnoreCase) -or
          ($p.CommandLine -and
            [String]::Equals([IO.Path]::GetFullPath($p.ExecutablePath), $nodeTarget, [StringComparison]::OrdinalIgnoreCase) -and
            (@($serverTargets | Where-Object { $p.CommandLine.IndexOf($_, [StringComparison]::OrdinalIgnoreCase) -ge 0 }).Count -gt 0))
        )
      })
    }
    foreach ($cim in (& $find)) {
      $handle = [IntPtr]::Zero
      try {
        if ($cim.CreationDate -isnot [DateTime]) { throw "runtime creation identity unavailable" }
        $expectedPath = [IO.Path]::GetFullPath([string]$cim.ExecutablePath)
        $handle = [Codevalanche.DesktopInstallerProcessHandle]::OpenVerifiedProcess([int]$cim.ProcessId, $expectedPath, [DateTime]$cim.CreationDate)
        if ($handle -eq [IntPtr]::Zero) {
          # A process can exit between enumeration and the handle opening. Only
          # an exact-PID recheck proving absence admits that race; any live PID
          # blocks replacement.
          $pidState = @(Get-CimInstance -ClassName Win32_Process -Filter ('ProcessId = ' + [string]$cim.ProcessId))
          if ($pidState.Count -eq 0) { continue }
          $sameInstance = @($pidState | Where-Object {
            $_.ExecutablePath -and $_.CreationDate -is [DateTime] -and
            [String]::Equals([IO.Path]::GetFullPath([string]$_.ExecutablePath), $expectedPath, [StringComparison]::OrdinalIgnoreCase) -and
            ([DateTime]$_.CreationDate).ToUniversalTime().ToFileTimeUtc() -eq ([DateTime]$cim.CreationDate).ToUniversalTime().ToFileTimeUtc()
          })
          if ($sameInstance.Count -eq 0) { throw "runtime identity changed during verification" }
          throw "verified runtime handle unavailable"
        }
        if (-not [Codevalanche.DesktopInstallerProcessHandle]::TerminateVerifiedProcess($handle)) { throw "verified runtime termination failed" }
      } finally {
        if ($handle -ne [IntPtr]::Zero) { [void][Codevalanche.DesktopInstallerProcessHandle]::CloseVerifiedProcess($handle) }
      }
    }
    $deadline = [DateTime]::UtcNow.AddSeconds(10)
    do {
      if ((& $find).Count -eq 0) { exit 0 }
      Start-Sleep -Milliseconds 100
    } while ([DateTime]::UtcNow -lt $deadline)
    exit 14
  }

  "RemoveUpdateAside" {
    # The update moves the previous payload ASIDE into <root>\.cvprev instead of
    # deleting it, and a rollback moves a partial new payload into <root>\.cvfail
    # (installer-rollback.nsh). Both trees sit one level deeper than the payload
    # budget allows for classic paths, so they are removed only here, through the
    # extended-length namespace. Containment is exact: the two names directly
    # under the install root and nothing else; a reparse point is unlinked, never
    # followed; a read-only file is made writable first (NSIS `File /a` keeps
    # attributes). A file that cannot be deleted (the running recovery
    # executor) is left for the next installer run, which says so by exit code.
    #
    # Exit codes: 0 both trees gone; 16 something is left (budget or a locked
    # file); 12 containment refused. One JSON line on stdout is the measurement.
    $base = Get-CodevalancheEnvPath "CODEVALANCHE_DESKTOP_INSTALL_ROOT"
    $baseTrimmed = $base.TrimEnd('\')
    if ([String]::Equals($baseTrimmed + '\', [IO.Path]::GetPathRoot($base), [StringComparison]::OrdinalIgnoreCase)) { exit 12 }
    $budgetText = [Environment]::GetEnvironmentVariable("CODEVALANCHE_DESKTOP_ASIDE_BUDGET_MS", "Process")
    $budgetMs = 0
    if (-not [String]::IsNullOrWhiteSpace($budgetText) -and -not [int]::TryParse($budgetText, [ref]$budgetMs)) { exit 12 }
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $overBudget = { $budgetMs -gt 0 -and $clock.ElapsedMilliseconds -ge $budgetMs }
    $left = 0
    $removed = 0
    foreach ($leaf in @('.cvprev', '.cvfail')) {
      $target = [IO.Path]::GetFullPath([IO.Path]::Combine($base, $leaf))
      $parent = [IO.Path]::GetDirectoryName($target).TrimEnd('\')
      if (-not [String]::Equals($parent, $baseTrimmed, [StringComparison]::OrdinalIgnoreCase)) { exit 12 }
      if (-not [String]::Equals([IO.Path]::GetFileName($target), $leaf, [StringComparison]::OrdinalIgnoreCase)) { exit 12 }
      $extended = '\\?\' + $target
      if (-not [IO.Directory]::Exists($extended)) { continue }
      $rootAttributes = [IO.File]::GetAttributes($extended)
      if (($rootAttributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        # A link in place of the aside directory: unlink it, never enter it.
        try { [IO.Directory]::Delete($extended, $false) } catch { $left += 1 }
        continue
      }
      # Post-order walk with an explicit stack: children are deleted before the
      # directory that holds them, and a reparse point is removed as an entry.
      $pending = New-Object System.Collections.Generic.Stack[object]
      $pending.Push(@($extended, $false))
      while ($pending.Count -gt 0) {
        if (& $overBudget) { $left += 1; break }
        $frame = $pending.Pop()
        $directory = [string]$frame[0]
        if (-not [bool]$frame[1]) {
          $pending.Push(@($directory, $true))
          $entries = @()
          try { $entries = [IO.Directory]::GetFileSystemEntries($directory) } catch { $left += 1 }
          foreach ($entry in $entries) {
            try {
              $attributes = [IO.File]::GetAttributes($entry)
              $isDirectory = ($attributes -band [IO.FileAttributes]::Directory) -ne 0
              $isLink = ($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0
              if ($isDirectory -and -not $isLink) { $pending.Push(@($entry, $false)); continue }
              if (($attributes -band [IO.FileAttributes]::ReadOnly) -ne 0) {
                [IO.File]::SetAttributes($entry, ($attributes -band (-bnot [IO.FileAttributes]::ReadOnly)))
              }
              if ($isDirectory) { [IO.Directory]::Delete($entry, $false) } else { [IO.File]::Delete($entry) }
              $removed += 1
            } catch { $left += 1 }
          }
          continue
        }
        try {
          $attributes = [IO.File]::GetAttributes($directory)
          if (($attributes -band [IO.FileAttributes]::ReadOnly) -ne 0) {
            [IO.File]::SetAttributes($directory, ($attributes -band (-bnot [IO.FileAttributes]::ReadOnly)))
          }
          [IO.Directory]::Delete($directory, $false)
        } catch { $left += 1 }
      }
      if ([IO.Directory]::Exists($extended)) { $left += 1 }
    }
    $complete = -not [IO.Directory]::Exists('\\?\' + [IO.Path]::Combine($base, '.cvprev')) -and
      -not [IO.Directory]::Exists('\\?\' + [IO.Path]::Combine($base, '.cvfail'))
    [Console]::Out.WriteLine(('{"elapsedMs":' + $clock.ElapsedMilliseconds + ',"removedEntries":' + $removed + ',"complete":' + $complete.ToString().ToLowerInvariant() + '}'))
    if ($complete) { exit 0 } else { exit 16 }
  }
}
