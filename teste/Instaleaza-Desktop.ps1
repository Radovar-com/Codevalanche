[CmdletBinding()]
param([switch]$Instaleaza)
$ErrorActionPreference='Stop'
Import-Module (Join-Path $PSScriptRoot 'lib/Profil-Test.psm1') -Force
$root=Get-PlaylistProfileRoot -Persist:$Instaleaza
$control=Join-Path $root 'control'
$null=Assert-PlaylistPlainPath $control
New-Item -ItemType Directory -Path $control -Force | Out-Null
$runner=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot 'run.ps1'))
if($runner -match '[%"\r\n]'){throw 'Calea runnerului nu poate fi inclusă în lansator.'}
$content=@"
@echo off
rem CODEVALANCHE_PLAYLIST_LAUNCHER_V1
setlocal
choice /c 12 /n /m "Rapid fara EXE [1] sau P1 pe EXE-ul QA [2]: "
if errorlevel 2 (
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$runner" -Set P1 -DupaBuild -DeschideRaport
) else (
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$runner" -Set Rapid
)
exit /b %errorlevel%
"@
$preview=Join-Path $control 'Ruleaza-Testele.cmd'
$null=Assert-PlaylistPlainPath $preview
Set-Content -LiteralPath $preview -Value $content -Encoding Ascii
if($Instaleaza) {
    $desktop=[Environment]::GetFolderPath([Environment+SpecialFolder]::DesktopDirectory)
    $destination=Join-Path $desktop 'Ruleaza-Testele.cmd'
    $null=Assert-PlaylistPlainPath $destination
    if(Test-Path -LiteralPath $destination) {
        $existing=Get-Content -LiteralPath $destination -Raw
        if(-not $existing.Contains('CODEVALANCHE_PLAYLIST_LAUNCHER_V1') -or -not $existing.Contains($runner)){throw 'Pe Desktop există deja un fișier cu acest nume; a fost păstrat.'}
    }
    Copy-Item -LiteralPath $preview -Destination $destination -Force
    Write-Output 'Lansatorul Ruleaza-Testele.cmd a fost instalat pe Desktop.'
} else {Write-Output ('Lansator pregătit pentru verificare: '+$preview+'. Instalarea se face cu -Instaleaza.')}
