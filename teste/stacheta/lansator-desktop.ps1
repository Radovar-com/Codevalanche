#requires -Version 5.1
# Pornește aplicația de test pe un desktop Windows separat de al omului. Ferestrele de pe alt desktop nu se văd,
# nu au buton în bara de jos și nu pot deveni fereastra activă a omului, deci nu îi iau tastatura.
# Scrie pe ieșire „PID <n>”, lasă erorile aplicației să curgă pe propria ieșire de erori și se încheie cu codul ei.
param(
  [Parameter(Mandatory)][string]$Exe,
  [Parameter(Mandatory)][string]$Argumente,
  [string]$Desktop = 'CodevalancheTeste'
)
$ErrorActionPreference = 'Stop'
# PowerShell își adaugă la pornire căile lui în PSModulePath; aplicația trebuie să primească mediul dat de test.
if ($null -ne $env:STACHETA_PSMODULEPATH) {
  [Environment]::SetEnvironmentVariable('PSModulePath', $(if ($env:STACHETA_PSMODULEPATH -eq '<lipsa>') { $null } else { $env:STACHETA_PSMODULEPATH }))
  [Environment]::SetEnvironmentVariable('STACHETA_PSMODULEPATH', $null)
}
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class StachetaLansator {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct STARTUPINFO {
    public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
    public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateDesktop(string name, IntPtr device, IntPtr devmode, int flags, uint access, IntPtr security);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CreateProcess(string app, StringBuilder commandLine, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int which);
  [DllImport("kernel32.dll")] static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint ms);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr handle, out uint code);
  public static int Run(string exe, string arguments, string cwd, string desktop) {
    // GENERIC_ALL; mânerul rămâne deschis cât trăiește aplicația, altfel desktopul dispare.
    IntPtr desk = CreateDesktop(desktop, IntPtr.Zero, IntPtr.Zero, 0, 0x10000000, IntPtr.Zero);
    if (desk == IntPtr.Zero) { Console.Error.WriteLine("lansator: CreateDesktop a esuat, cod " + Marshal.GetLastWin32Error()); return 251; }
    IntPtr err = GetStdHandle(-12);
    SetHandleInformation(err, 1, 1);
    STARTUPINFO si = new STARTUPINFO();
    si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
    si.lpDesktop = "WinSta0\\" + desktop;
    si.dwFlags = 0x100; // STARTF_USESTDHANDLES
    si.hStdError = err;
    PROCESS_INFORMATION pi;
    StringBuilder line = new StringBuilder("\"" + exe + "\" " + arguments);
    if (!CreateProcess(exe, line, IntPtr.Zero, IntPtr.Zero, true, 0, IntPtr.Zero, cwd, ref si, out pi)) {
      Console.Error.WriteLine("lansator: CreateProcess a esuat, cod " + Marshal.GetLastWin32Error()); return 252;
    }
    Console.Out.WriteLine("PID " + pi.dwProcessId);
    Console.Out.Flush();
    WaitForSingleObject(pi.hProcess, 0xFFFFFFFF);
    uint code;
    GetExitCodeProcess(pi.hProcess, out code);
    return unchecked((int)code);
  }
}
'@
exit [StachetaLansator]::Run($Exe, $Argumente, (Split-Path -Parent $Exe), $Desktop)
