$ErrorActionPreference='Stop'
Import-Module (Join-Path $PSScriptRoot '../lib/Profil-Test.psm1') -Force
& (Join-Path $PSScriptRoot '../Instaleaza-Desktop.ps1')
& (Join-Path $PSScriptRoot '../Instaleaza-Programare.ps1')
$control=Join-Path (Get-PlaylistProfileRoot) 'control'
$launcher=Get-Content -LiteralPath (Join-Path $control 'Ruleaza-Testele.cmd') -Raw
if($launcher -notmatch 'choice /c 12' -or $launcher -notmatch '-Set Rapid' -or
   $launcher -notmatch '-Set P1 -DupaBuild -DeschideRaport' -or $launcher -match '\bTot\b|\bpause\b'){
    throw 'Launcher must offer Rapid and the QA P1 run.'
}
[xml]$xml=Get-Content -LiteralPath (Join-Path $control 'playlist-noapte.xml') -Raw
$ns=[Xml.XmlNamespaceManager]::new($xml.NameTable)
$ns.AddNamespace('t','http://schemas.microsoft.com/windows/2004/02/mit/task')
if($xml.SelectSingleNode('//t:LogonType',$ns).InnerText -ne 'InteractiveToken'){throw 'Task requires an interactive user token.'}
if($xml.SelectSingleNode('//t:StartBoundary',$ns).InnerText -notmatch 'T03:00:00Z$'){throw 'Task is not scheduled at 03:00 UTC.'}
if($xml.SelectSingleNode('//t:Arguments',$ns).InnerText -notmatch '-Set Tot -DupaBuild$'){throw 'Night task does not bind Tot to a QA build.'}
Write-Output 'PASS: Rapid and P1 desktop preview, Tot at 03:00 UTC on the QA build.'
