# Run against Chrome for Testing, using a fresh profile and a temporary,
# uniquely named test host. The user's Codevalanche registration is untouched.
param([Parameter(Mandatory=$true)][string]$Probe,[string]$Evidence,[string]$Package)
$ErrorActionPreference = 'Stop'
$Root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$Exe = (Resolve-Path -LiteralPath $Probe).Path
if ((Split-Path -Leaf $Exe) -ne 'bridge_probe.exe') { throw 'Expected bridge_probe.exe' }
$Name = 'com.codevalanche.test_' + [guid]::NewGuid().ToString('N')
$Directory = Join-Path ([IO.Path]::GetTempPath()) $Name
$Key = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$Name"
$Manifest = Join-Path $Directory "$Name.json"
if ((Test-Path -LiteralPath $Key) -or (Test-Path -LiteralPath $Directory)) {throw 'Test name collision'}
New-Item -ItemType Directory -Path $Directory | Out-Null
try {
    $Extension = Join-Path $Directory 'extension'
    if ($Package) {
        Expand-Archive -LiteralPath $Package -DestinationPath $Extension
    } else {
        Copy-Item -LiteralPath (Join-Path $Root 'browser-extension') -Destination $Extension -Recurse
    }
    $Worker = Join-Path $Extension 'service-worker.js'
    $Source = [IO.File]::ReadAllText($Worker)
    [IO.File]::WriteAllText($Worker,$Source.Replace('com.codevalanche.browser',$Name),[Text.UTF8Encoding]::new($false))
    $HostConfig = @{name=$Name;description='Codevalanche local fixture';path=$Exe;type='stdio';allowed_origins=@('chrome-extension://ddeibnjiopllmlakfchocghemffinakg/')}
    [IO.File]::WriteAllText($Manifest,(ConvertTo-Json $HostConfig -Compress),[Text.UTF8Encoding]::new($false))
    New-Item -Path $Key -Value $Manifest -Force | Out-Null
    & node (Join-Path $Root 'tests/adapters/real-browser/chrome-e2e.mjs') $Exe $Extension $Evidence
    if ($LASTEXITCODE -ne 0) {throw "Chrome fixture failed ($LASTEXITCODE)"}
} finally {
    if ((Test-Path -LiteralPath $Key) -and (Get-Item -LiteralPath $Key).GetValue('') -eq $Manifest) {
        Remove-Item -LiteralPath $Key
    }
    $Resolved = (Resolve-Path -LiteralPath $Directory).Path
    if ($Resolved -eq $Directory -and (Split-Path $Resolved -Leaf) -eq $Name) {
        Remove-Item -LiteralPath $Resolved -Recurse -Force
    }
}
