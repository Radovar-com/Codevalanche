
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Text;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

public static class AndroidApkSnapshot
{
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafeFileHandle CreateFile(
        string p, uint a, uint s, IntPtr sec, uint c, uint f, IntPtr t);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern uint GetFinalPathNameByHandle(SafeFileHandle h, StringBuilder b, uint n, uint f);

    [StructLayout(LayoutKind.Sequential)]
    struct StandardInfo
    {
        public long AllocationSize, EndOfFile;
        public uint NumberOfLinks;
        public byte DeletePending, Directory;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetFileInformationByHandleEx(SafeFileHandle h, int k, out StandardInfo i, uint n);

    static string Final(SafeFileHandle h)
    {
        var b = new StringBuilder(32768);
        var n = GetFinalPathNameByHandle(h, b, 32768, 0);
        if (n == 0 || n >= 32768) throw new IOException();
        var p = b.ToString();
        if (p.StartsWith(@"\\?\UNC\")) return @"\\" + p.Substring(8);
        return p.StartsWith(@"\\?\") ? p.Substring(4) : p;
    }

    public static void Copy(string expected, string root, string source, string target)
    {
        using (var r = CreateFile(root, 0x80000000, 3, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero))
        {
            if (r.IsInvalid || !String.Equals(
                Final(r).TrimEnd('\\'), expected.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase))
                throw new IOException();

            using (var s = new FileStream(source, FileMode.Open, FileAccess.Read, FileShare.Read))
            {
                StandardInfo info;
                if (!GetFileInformationByHandleEx(
                    s.SafeFileHandle, 1, out info, (uint)Marshal.SizeOf(typeof(StandardInfo))) ||
                    info.NumberOfLinks != 1 || info.Directory != 0 || info.DeletePending != 0)
                    throw new IOException();

                if (!Final(s.SafeFileHandle).StartsWith(
                    expected.TrimEnd('\\') + @"\", StringComparison.OrdinalIgnoreCase) ||
                    s.Length < 1 || s.Length > 2147483648L)
                    throw new IOException();

                using (var d = new FileStream(target, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                {
                    s.CopyTo(d, 65536);
                    d.Flush(true);
                }
            }
        }
    }
}
'@
[AndroidApkSnapshot]::Copy(
    $env:ANDROID_APK_EXPECTED,
    $env:ANDROID_APK_ROOT,
    $env:ANDROID_APK_SOURCE,
    $env:ANDROID_APK_TARGET
)
Write-Output 'ok'
