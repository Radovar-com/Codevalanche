param([int]$RootId,[string]$OutFile,[int]$Seconds=420)
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class NativeCounters {
  [DllImport("kernel32.dll")] static extern bool GetProcessIoCounters(IntPtr process, [Out] ulong[] counters);
  [DllImport("kernel32.dll")] static extern IntPtr OpenThread(uint access, bool inherit, int id);
  [DllImport("kernel32.dll")] static extern int GetThreadDescription(IntPtr thread, out IntPtr name);
  [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr p);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  public static ulong[] IO(IntPtr process) {
    var values = new ulong[6];
    if (!GetProcessIoCounters(process, values)) throw new InvalidOperationException("IO counters");
    return values;
  }
  public static string Name(int id) {
    var handle=OpenThread(0x0800,false,id);
    if(handle==IntPtr.Zero) return "";
    IntPtr name=IntPtr.Zero;
    try { return GetThreadDescription(handle,out name)>=0 ? Marshal.PtrToStringUni(name) : ""; }
    finally { LocalFree(name); CloseHandle(handle); }
  }
}
"@
$root=Get-Process -Id $RootId
$start=$root.StartTime.ToUniversalTime()
if ($root.ProcessName -ne 'Codevalanche') { throw 'Unexpected root process' }
function Read-BenchCounters {
    $members=@{$RootId=$true}
    $list=Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId
    do {
        $size=$members.Count
        foreach ($row in $list) {
            if ($members.ContainsKey([int]$row.ParentProcessId)) { $members[[int]$row.ProcessId]=$true }
        }
    } while ($members.Count -gt $size)
    $children=@{}
    foreach ($childId in $members.Keys) {
        if ($childId -eq $RootId) {continue}
        try {
            $child=Get-Process -Id $childId
            if ($child.StartTime.ToUniversalTime() -ge $start) {
                $children["$childId"] = @($child.ProcessName,$child.TotalProcessorTime.TotalMilliseconds,$child.StartTime.Ticks.ToString())
            }
        } catch { continue }
    }
    $root.Refresh()
    $io=[NativeCounters]::IO($root.Handle)
    $time=([DateTime]::UtcNow-$start).TotalSeconds
    $cpu=$root.TotalProcessorTime.TotalMilliseconds
    $threads=@{}
    foreach ($thread in $root.Threads) {
        try {
            $threads["$($thread.Id)"]=@([NativeCounters]::Name($thread.Id),$thread.TotalProcessorTime.TotalMilliseconds,$thread.PrivilegedProcessorTime.TotalMilliseconds)
        } catch {continue}
    }
    @{s=$time;cpuMs=$cpu;read=$io[0];write=$io[1];other=$io[2];privateMb=($root.PrivateMemorySize64/1MB);threads=$threads;children=$children}
}
for($i=5;$i -le $Seconds;$i+=5) {
    $wait=($start.AddSeconds($i)-[DateTime]::UtcNow).TotalMilliseconds
    if($wait -gt 0){Start-Sleep -Milliseconds ([int]$wait)}
    if($root.HasExited){throw 'Exited early'}
    $sample=Read-BenchCounters
    $sample.at=$i
    $sample | ConvertTo-Json -Compress -Depth 6 | Add-Content -LiteralPath $OutFile -Encoding utf8
}
