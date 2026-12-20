param([switch]$Inventory,[ValidateRange(1,8)][int]$Seconds=4,[string]$Playback)
$ErrorActionPreference='Stop'
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw 'The physical microphone probe requires Windows; use the portable PCM differential test on other platforms.' }
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Diagnostics;
using System.Threading;
public static class Fn4Microphone {
 [StructLayout(LayoutKind.Sequential,Pack=2)] struct Format {public ushort tag,channels;public uint rate,bytesPerSecond;public ushort align,bits,extra;}
 [StructLayout(LayoutKind.Sequential)] struct Header {public IntPtr data;public uint length,recorded;public UIntPtr user;public uint flags,loops;public IntPtr next;public UIntPtr reserved;}
 [DllImport("winmm.dll")] static extern uint waveInGetNumDevs();
 [DllImport("winmm.dll")] static extern uint waveInOpen(out IntPtr handle,uint device,ref Format format,UIntPtr callback,UIntPtr instance,uint flags);
 [DllImport("winmm.dll")] static extern uint waveInPrepareHeader(IntPtr handle,IntPtr header,uint size);
 [DllImport("winmm.dll")] static extern uint waveInUnprepareHeader(IntPtr handle,IntPtr header,uint size);
 [DllImport("winmm.dll")] static extern uint waveInAddBuffer(IntPtr handle,IntPtr header,uint size);
 [DllImport("winmm.dll")] static extern uint waveInStart(IntPtr handle);
 [DllImport("winmm.dll")] static extern uint waveInStop(IntPtr handle);
 [DllImport("winmm.dll")] static extern uint waveInReset(IntPtr handle);
 [DllImport("winmm.dll")] static extern uint waveInClose(IntPtr handle);
 public static uint Count(){return waveInGetNumDevs();}
 static void Check(uint code,string operation){if(code!=0)throw new IOException(operation+" failed with MMRESULT "+code);}
 public static byte[] Capture(int seconds,Action started){
  if(Count()==0)throw new IOException("No physical microphone input device is available.");
  int capacity=checked(seconds*16000*2);IntPtr handle=IntPtr.Zero,buffer=Marshal.AllocHGlobal(capacity),header=Marshal.AllocHGlobal(Marshal.SizeOf(typeof(Header)));bool prepared=false;
  try{
   Format format=new Format{tag=1,channels=1,rate=16000,bytesPerSecond=32000,align=2,bits=16,extra=0};
   Check(waveInOpen(out handle,UInt32.MaxValue,ref format,UIntPtr.Zero,UIntPtr.Zero,0),"waveInOpen");
   Header value=new Header{data=buffer,length=(uint)capacity};Marshal.StructureToPtr(value,header,false);
   Check(waveInPrepareHeader(handle,header,(uint)Marshal.SizeOf(typeof(Header))),"waveInPrepareHeader");prepared=true;
   Check(waveInAddBuffer(handle,header,(uint)Marshal.SizeOf(typeof(Header))),"waveInAddBuffer");
   Check(waveInStart(handle),"waveInStart");started();
   Stopwatch timer=Stopwatch.StartNew();while(timer.ElapsedMilliseconds<seconds*1000)Thread.Sleep(20);
   Check(waveInStop(handle),"waveInStop");Check(waveInReset(handle),"waveInReset");
   value=(Header)Marshal.PtrToStructure(header,typeof(Header));if(value.recorded==0||value.recorded>capacity)throw new IOException("Microphone returned an invalid PCM length.");
   byte[] pcm=new byte[value.recorded];Marshal.Copy(buffer,pcm,0,pcm.Length);return pcm;
  } finally {if(handle!=IntPtr.Zero){waveInReset(handle);if(prepared)waveInUnprepareHeader(handle,header,(uint)Marshal.SizeOf(typeof(Header)));waveInClose(handle);}Marshal.FreeHGlobal(header);Marshal.FreeHGlobal(buffer);}
 }
 public static void Wav(string path,byte[] pcm){using(BinaryWriter writer=new BinaryWriter(File.Open(path,FileMode.CreateNew,FileAccess.Write,FileShare.None))){writer.Write(System.Text.Encoding.ASCII.GetBytes("RIFF"));writer.Write(36+pcm.Length);writer.Write(System.Text.Encoding.ASCII.GetBytes("WAVEfmt "));writer.Write(16);writer.Write((ushort)1);writer.Write((ushort)1);writer.Write(16000);writer.Write(32000);writer.Write((ushort)2);writer.Write((ushort)16);writer.Write(System.Text.Encoding.ASCII.GetBytes("data"));writer.Write(pcm.Length);writer.Write(pcm);}}
}
'@
if ($Inventory) { @{inputDevices=[Fn4Microphone]::Count();api='WinMM waveInGetNumDevs'}|ConvertTo-Json -Compress;exit }
$testRoot=$env:FN4_TEST_ROOT
$captureRoot=$env:FN4_MIC_CAPTURE_ROOT
if (-not [IO.Path]::IsPathRooted($testRoot) -or -not [IO.Path]::IsPathRooted($captureRoot)) { throw 'Set absolute FN4_TEST_ROOT and FN4_MIC_CAPTURE_ROOT paths.' }
$prefix=[IO.Path]::GetFullPath($testRoot).TrimEnd('\')+'\'
if (-not [IO.Path]::GetFullPath($captureRoot).StartsWith($prefix,[StringComparison]::OrdinalIgnoreCase)) { throw 'Microphone data must stay inside FN4_TEST_ROOT.' }
if (-not [IO.Path]::IsPathRooted($Playback) -or -not [IO.Path]::GetFullPath($Playback).StartsWith($prefix,[StringComparison]::OrdinalIgnoreCase)) { throw 'Playback must be an explicit generated fixture inside FN4_TEST_ROOT.' }
$player=New-Object System.Media.SoundPlayer($Playback)
$player.Load()
[IO.Directory]::CreateDirectory($captureRoot)|Out-Null
try { $pcm=[Fn4Microphone]::Capture($Seconds,[Action]{ $player.Play() }) } finally { $player.Stop();$player.Dispose() }
$wav=Join-Path $captureRoot ('microphone-'+[Guid]::NewGuid().ToString()+'.wav')
[Fn4Microphone]::Wav($wav,$pcm)
$sum=0.0;$peak=0
for($i=0;$i+1 -lt $pcm.Length;$i+=2){$sample=[BitConverter]::ToInt16($pcm,$i);$sum+=[double]$sample*$sample;$peak=[Math]::Max($peak,[Math]::Abs([int]$sample))}
$rms=[Math]::Sqrt($sum/($pcm.Length/2))/32768
@{api='WinMM waveInOpen/WAVE_MAPPER';wav=$wav;sampleRate=16000;channels=1;bits=16;bytes=$pcm.Length;seconds=$pcm.Length/32000;normalizedRms=$rms;normalizedPeak=$peak/32768;sha256=(Get-FileHash -LiteralPath $wav -Algorithm SHA256).Hash.ToLowerInvariant();generatedPlaybackSha256=(Get-FileHash -LiteralPath $Playback -Algorithm SHA256).Hash.ToLowerInvariant()}|ConvertTo-Json -Compress
if($peak -eq 0){throw 'The physical microphone returned only zero samples.'}
