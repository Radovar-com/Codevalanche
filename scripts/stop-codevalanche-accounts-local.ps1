# Gracefully stops the locally provisioned Codevalanche Accounts infrastructure.

[CmdletBinding()]
param(
  [string]$InstallRoot = (
    Join-Path $env:LOCALAPPDATA "Codevalanche\AccountsInfra"
  )
)

$ErrorActionPreference = "Stop"
$installRootFull = [System.IO.Path]::GetFullPath($InstallRoot)
$configPath = Join-Path $installRootFull "local-infra.json"
if (-not (Test-Path -LiteralPath $configPath -PathType Leaf)) {
  throw "Codevalanche local accounts infrastructure is not installed at $installRootFull"
}

$lifecycleMutex = New-Object System.Threading.Mutex(
  $false,
  "Local\CodevalancheAccountsInfrastructureLifecycleV1"
)
$lifecycleLockAcquired = $false
try {
  try {
    $lifecycleLockAcquired = $lifecycleMutex.WaitOne(0)
  } catch [System.Threading.AbandonedMutexException] {
    $lifecycleLockAcquired = $true
  }
  if (-not $lifecycleLockAcquired) {
    throw "Another Codevalanche accounts start/stop operation is already running"
  }

$config = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
if (-not $config.version -or [int]$config.version -notin @(4, 5)) {
  throw "Local infrastructure config version is unsupported"
}
foreach ($requiredConfigProperty in @(
  "installRoot",
  "postgresHome",
  "accountsData",
  "accountsPort",
  "keycloakData",
  "keycloakDatabasePort",
  "javaHome",
  "keycloakHome",
  "keycloakPort",
  "mailpitPath",
  "mailpitSmtpPort",
  "mailpitUiPort"
)) {
  if (-not ($config.PSObject.Properties.Name -contains $requiredConfigProperty) -or
      [string]::IsNullOrWhiteSpace([string]$config.$requiredConfigProperty)) {
    throw "Local infrastructure config is missing $requiredConfigProperty"
  }
}
if (-not (
  [System.IO.Path]::GetFullPath([string]$config.installRoot).Equals(
    $installRootFull,
    [System.StringComparison]::OrdinalIgnoreCase
  )
)) {
  throw "Local infrastructure config installRoot does not match the requested install"
}
$pgCtl = Join-Path $config.postgresHome "bin\pg_ctl.exe"
$runDir = Join-Path $installRootFull "run"
$keycloakProcessIdPort = if (
  $config.PSObject.Properties.Name -contains "keycloakProcessIdPort"
) {
  [int]$config.keycloakProcessIdPort
} elseif (
  $config.PSObject.Properties.Name -contains "keycloakTransactionStatusPort"
) {
  [int]$config.keycloakTransactionStatusPort
} else {
  9001
}

function Get-KeycloakEncodedCommand {
  param([Parameter(Mandatory = $true)][string]$ScriptPath)
  $escapedPath = [System.IO.Path]::GetFullPath($ScriptPath).Replace("'", "''")
  $command = "& '$escapedPath'"
  return [Convert]::ToBase64String(
    [System.Text.Encoding]::Unicode.GetBytes($command)
  )
}

function Stop-RecordedProcess {
  param(
    [string]$RecordPath,
    [string]$ExpectedExecutable,
    [string]$ExpectedCommandFragment = ""
  )
  if (-not (Test-Path -LiteralPath $RecordPath -PathType Leaf)) {
    return
  }

  try {
    $record = Get-Content -LiteralPath $RecordPath -Raw | ConvertFrom-Json
  } catch {
    throw "Malformed process identity was preserved for investigation: $RecordPath"
  }
  if (-not $record.pid -or -not $record.startedAtUtc) {
    throw "Incomplete process identity was preserved for investigation: $RecordPath"
  }

  $process = Get-Process -Id ([int]$record.pid) -ErrorAction SilentlyContinue
  if (-not $process) {
    Remove-Item -LiteralPath $RecordPath -Force
    return
  }

  try {
    $cimProcess = Get-CimInstance `
      Win32_Process `
      -Filter "ProcessId = $($process.Id)" `
      -ErrorAction Stop
    if (-not $cimProcess.ExecutablePath) {
      throw "live process executable path is unavailable"
    }
    $actualPath = [System.IO.Path]::GetFullPath($cimProcess.ExecutablePath)
    $expectedPath = [System.IO.Path]::GetFullPath($ExpectedExecutable)
    $actualStart = $process.StartTime.ToUniversalTime().ToString("O")
  } catch {
    if (-not (Get-Process -Id ([int]$record.pid) -ErrorAction SilentlyContinue)) {
      Remove-Item -LiteralPath $RecordPath -Force
      return
    }
    throw "Live process identity could not be inspected; record preserved: $RecordPath"
  }
  $pathMatches = $actualPath.Equals(
    $expectedPath,
    [System.StringComparison]::OrdinalIgnoreCase
  )
  $startMatches = $actualStart -eq [string]$record.startedAtUtc
  if (-not $pathMatches -or -not $startMatches) {
    # The PID was reused. The record no longer names the process we started and
    # can be removed without authorizing termination of the new process.
    Remove-Item -LiteralPath $RecordPath -Force
    return
  }

  if ($ExpectedCommandFragment) {
    if (-not $cimProcess.CommandLine -or
        -not $cimProcess.CommandLine.Contains($ExpectedCommandFragment)) {
      throw "Live process command identity did not match; record preserved: $RecordPath"
    }
  }

  try {
    Stop-Process -Id $process.Id -Force -ErrorAction Stop
    $process.WaitForExit(10000) | Out-Null
    if (-not $process.HasExited) {
      throw "process did not exit within 10 seconds"
    }
  } catch {
    throw "Process stop failed; identity record preserved: $RecordPath"
  }
  Remove-Item -LiteralPath $RecordPath -Force
}

function Stop-LocalPostgres {
  param(
    [string]$Name,
    [string]$DataDirectory
  )
  & $pgCtl -D $DataDirectory status *> $null
  if ($LASTEXITCODE -ne 0) {
    return
  }
  & $pgCtl -D $DataDirectory -m fast stop | Out-Host
  if ($LASTEXITCODE -ne 0) {
    throw "$Name PostgreSQL did not stop cleanly"
  }
}

  $stopFailures = @()
  $keycloakScriptPath = Join-Path $PSScriptRoot "start-keycloak-dev.ps1"
  $keycloakEncodedCommand = Get-KeycloakEncodedCommand `
    -ScriptPath $keycloakScriptPath
  $processStops = @(
    @{
      Name = "Keycloak wrapper"
      RecordPath = Join-Path $runDir "keycloak-wrapper.process.json"
      ExpectedExecutable = (Get-Command powershell.exe -CommandType Application).Source
      ExpectedCommandFragment = $keycloakEncodedCommand
    },
    @{
      Name = "Keycloak Java"
      RecordPath = Join-Path $runDir "keycloak-java.process.json"
      ExpectedExecutable = Join-Path $config.javaHome "bin\java.exe"
      ExpectedCommandFragment = [string]$config.keycloakHome
    },
    @{
      Name = "Mailpit"
      RecordPath = Join-Path $runDir "mailpit.process.json"
      ExpectedExecutable = [string]$config.mailpitPath
      ExpectedCommandFragment = ""
    }
  )
  foreach ($processStop in $processStops) {
    try {
      Stop-RecordedProcess `
        -RecordPath $processStop.RecordPath `
        -ExpectedExecutable $processStop.ExpectedExecutable `
        -ExpectedCommandFragment $processStop.ExpectedCommandFragment
    } catch {
      $stopFailures += "$($processStop.Name): $($_.Exception.Message)"
    }
  }

  foreach ($postgresStop in @(
    @{
      Name = "Codevalanche Accounts"
      DataDirectory = [string]$config.accountsData
    },
    @{
      Name = "Keycloak"
      DataDirectory = [string]$config.keycloakData
    }
  )) {
    try {
      Stop-LocalPostgres `
        -Name $postgresStop.Name `
        -DataDirectory $postgresStop.DataDirectory
    } catch {
      $stopFailures += $_.Exception.Message
    }
  }

  $remainingStackPorts = @(
    [int]$config.accountsPort,
    [int]$config.keycloakDatabasePort,
    [int]$config.keycloakPort,
    [int]$config.mailpitSmtpPort,
    [int]$config.mailpitUiPort,
    $keycloakProcessIdPort,
    9000
  ) | Select-Object -Unique
  foreach ($port in $remainingStackPorts) {
    if (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) {
      $stopFailures += "Port $port still has a listener after the stop attempt"
    }
  }
  $expectedJavaPath = Join-Path $config.javaHome "bin\java.exe"
  foreach ($cimProcess in @(
    Get-CimInstance Win32_Process -Filter "Name = 'java.exe'" -ErrorAction SilentlyContinue
  )) {
    if ($cimProcess.ExecutablePath -and
        $cimProcess.CommandLine -and
        $cimProcess.CommandLine.Contains([string]$config.keycloakHome) -and
        [System.IO.Path]::GetFullPath($cimProcess.ExecutablePath).Equals(
          [System.IO.Path]::GetFullPath($expectedJavaPath),
          [System.StringComparison]::OrdinalIgnoreCase
        )) {
      $stopFailures += (
        "Provisioned Keycloak Java PID $($cimProcess.ProcessId) is still running"
      )
    }
  }
  $expectedPowerShellPath = (
    Get-Command powershell.exe -CommandType Application
  ).Source
  foreach ($cimProcess in @(
    Get-CimInstance Win32_Process -ErrorAction SilentlyContinue
  )) {
    if ($cimProcess.ExecutablePath -and
        $cimProcess.CommandLine -and
        [System.IO.Path]::GetFullPath($cimProcess.ExecutablePath).Equals(
          [System.IO.Path]::GetFullPath($expectedPowerShellPath),
          [System.StringComparison]::OrdinalIgnoreCase
        ) -and
        $cimProcess.CommandLine.Contains($keycloakEncodedCommand)) {
      $stopFailures += (
        "Keycloak wrapper PID $($cimProcess.ProcessId) is still running"
      )
    }
    if ($cimProcess.ExecutablePath -and
        [System.IO.Path]::GetFullPath($cimProcess.ExecutablePath).Equals(
          [System.IO.Path]::GetFullPath([string]$config.mailpitPath),
          [System.StringComparison]::OrdinalIgnoreCase
        )) {
      $stopFailures += "Mailpit PID $($cimProcess.ProcessId) is still running"
    }
  }

  if ($stopFailures.Count -gt 0) {
    throw "Codevalanche local accounts stack stop was incomplete: $($stopFailures -join '; ')"
  }
  Write-Host "Codevalanche local accounts stack stopped."
} finally {
  if ($lifecycleLockAcquired) {
    $lifecycleMutex.ReleaseMutex()
  }
  $lifecycleMutex.Dispose()
}
