[CmdletBinding()]
param([switch]$Instaleaza)
$ErrorActionPreference='Stop'
Import-Module (Join-Path $PSScriptRoot 'lib/Profil-Test.psm1') -Force
$root=Get-PlaylistProfileRoot -Persist:$Instaleaza
$control=Join-Path $root 'control'
$null=Assert-PlaylistPlainPath $control
New-Item -ItemType Directory -Path $control -Force | Out-Null
$runner=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot 'run.ps1'))
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$now=[DateTime]::UtcNow
$boundary=$now.Date.AddHours(3)
if($boundary -le $now){$boundary=$boundary.AddDays(1)}
$command=[Security.SecurityElement]::Escape((Join-Path $env:SystemRoot 'System32/WindowsPowerShell/v1.0/powershell.exe'))
$arguments=[Security.SecurityElement]::Escape('-NoProfile -ExecutionPolicy Bypass -File "'+$runner+'" -Set Tot -DupaBuild')
$xml=@"
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Playlist Codevalanche pe EXE instalat, numai profilul separat de test, zilnic la 03:00 UTC.</Description></RegistrationInfo>
  <Triggers><CalendarTrigger><StartBoundary>$($boundary.ToString("yyyy-MM-ddTHH:mm:ss'Z'"))</StartBoundary><Enabled>true</Enabled><ScheduleByDay><DaysInterval>1</DaysInterval></ScheduleByDay></CalendarTrigger></Triggers>
  <Principals><Principal id="PlaylistUser"><UserId>$sid</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT8H</ExecutionTimeLimit><Enabled>true</Enabled></Settings>
  <Actions Context="PlaylistUser"><Exec><Command>$command</Command><Arguments>$arguments</Arguments></Exec></Actions>
</Task>
"@
$preview=Join-Path $control 'playlist-noapte.xml'
$null=Assert-PlaylistPlainPath $preview
Set-Content -LiteralPath $preview -Value $xml -Encoding Unicode
if($Instaleaza) {
    $taskName='Codevalanche-Playlist-Noapte'
    $existing=Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if($existing) {
        $current=Export-ScheduledTask -TaskName $taskName
        if(-not $current.Contains([Security.SecurityElement]::Escape($runner)) -or -not $current.Contains($sid)){throw 'Există o altă programare cu acest nume; a fost păstrată.'}
    }
    Register-ScheduledTask -TaskName $taskName -Xml $xml -Force | Out-Null
    Write-Output 'Programarea zilnică la 03:00 UTC a fost instalată pentru sesiunea interactivă.'
} else {Write-Output ('Programare pregătită pentru verificare: '+$preview+'. Activarea se face cu -Instaleaza.')}
