param([int]$RootId,[string]$OutFile,[int]$Seconds=20)
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @"
using System;
using System.IO;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Collections.Generic;
using System.Threading;
public static class Bursts {
  [DllImport("kernel32.dll")] static extern bool GetProcessIoCounters(IntPtr process, [Out] ulong[] counters);
  [DllImport("kernel32.dll")] static extern IntPtr OpenThread(uint access, bool inherit, int id);
  [DllImport("kernel32.dll")] static extern bool QueryThreadCycleTime(IntPtr thread,out ulong cycles);
  [DllImport("kernel32.dll")] static extern int GetThreadDescription(IntPtr thread, out IntPtr name);
  [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr p);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  public static void Read(int id,string file,int seconds) {
    using(var p=Process.GetProcessById(id))
    using(var log=new StreamWriter(file,false)) {
      if(p.ProcessName!="Codevalanche") throw new Exception("Unexpected process");
      var threads=new Dictionary<int,IntPtr>();
      var names=new Dictionary<int,string>();
      var last=new Dictionary<int,ulong>();
      var io=new ulong[6];
      try {
        void Discover() {
          p.Refresh();
          foreach(ProcessThread t in p.Threads) {
            if (threads.ContainsKey(t.Id)) continue;
            IntPtr h=OpenThread(0x0800,false,t.Id);
            if(h==IntPtr.Zero) continue;
            threads[t.Id]=h;
            IntPtr name;
            names[t.Id]=GetThreadDescription(h,out name)>=0 ? Marshal.PtrToStringUni(name) : "";
            LocalFree(name);
            last[t.Id]=0;
          }
        }
        Discover();
        var sw=Stopwatch.StartNew();
        long nextDiscovery=25;
        log.WriteLine("ms,ops,reads,top,id,cycles,otherCycles,utcMs");
        ulong ops=0,reads=0;
        while(sw.Elapsed.TotalSeconds<seconds && !p.HasExited) {
          // A worker can start and finish entirely between CPU samples.
          if (sw.ElapsedMilliseconds>=nextDiscovery) {
            Discover();
            nextDiscovery=sw.ElapsedMilliseconds+25;
          }
          if(!GetProcessIoCounters(p.Handle,io)) throw new Exception("Counters");
          ulong largest=0,total=0;
          int top=0;
          foreach(var t in threads) {
            ulong current;
            if(!QueryThreadCycleTime(t.Value,out current)) continue;
            ulong delta=current-last[t.Key];
            last[t.Key]=current;
            total+=delta;
            if(delta>largest){largest=delta; top=t.Key;}
          }
          if(ops>0 && io[2]>ops) log.WriteLine($"{sw.ElapsedMilliseconds},{io[2]-ops},{io[0]-reads},{(top==0 ? "" : names[top])},{top},{largest},{total-largest},{DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()}");
          ops=io[2]; reads=io[0];
          Thread.Sleep(1);
        }
      } finally {foreach(var h in threads.Values) CloseHandle(h);}
    }
  }
}
"@
[Bursts]::Read($RootId,$OutFile,$Seconds)
