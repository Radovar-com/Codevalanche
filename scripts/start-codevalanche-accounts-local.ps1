# Starts the provisioned local Codevalanche Accounts stack in the background:
# two PostgreSQL clusters, Mailpit, and Keycloak over trusted HTTPS.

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
if (-not $config.version -or [int]$config.version -ne 5) {
  throw "Local infrastructure requires an upgrade; run npm run accounts:local:upgrade"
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
  "keycloakBaseUrl",
  "keycloakPort",
  "keycloakProcessIdPort",
  "keycloakRealmConfigVersion",
  "keycloakRealmStatePath",
  "mailpitPath",
  "mailpitSmtpPort",
  "mailpitUiPort",
  "mailpitUiBaseUrl",
  "mailpitUiAuthFile",
  "tlsCert",
  "tlsKey",
  "secretsPath",
  "desktopEnvPath",
  "repoRoot"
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

function Assert-PathWithinInstallRoot {
  param([Parameter(Mandatory = $true)][string]$Path)
  $resolved = [System.IO.Path]::GetFullPath($Path)
  $prefix = $installRootFull.TrimEnd(
    [System.IO.Path]::DirectorySeparatorChar
  ) + [System.IO.Path]::DirectorySeparatorChar
  if (-not $resolved.StartsWith(
    $prefix,
    [System.StringComparison]::OrdinalIgnoreCase
  )) {
    throw "Local infrastructure configuration points outside its install root"
  }
  return $resolved
}

foreach ($containedConfigPathName in @(
  "postgresHome",
  "accountsData",
  "keycloakData",
  "javaHome",
  "keycloakHome",
  "mailpitPath",
  "tlsCert",
  "tlsKey",
  "secretsPath",
  "desktopEnvPath",
  "mailpitUiAuthFile",
  "keycloakRealmStatePath"
)) {
  Assert-PathWithinInstallRoot `
    -Path ([string]$config.$containedConfigPathName) | Out-Null
}

$secretsPath = Assert-PathWithinInstallRoot -Path ([string]$config.secretsPath)
$mailpitUiAuthFile = Assert-PathWithinInstallRoot `
  -Path ([string]$config.mailpitUiAuthFile)
foreach ($requiredFile in @(
  $secretsPath,
  $mailpitUiAuthFile,
  [string]$config.tlsCert,
  [string]$config.tlsKey,
  [string]$config.mailpitPath
)) {
  if (-not (Test-Path -LiteralPath $requiredFile -PathType Leaf)) {
    throw "Required local infrastructure file is missing: $requiredFile"
  }
}

foreach ($configuredPortName in @(
  "accountsPort",
  "keycloakDatabasePort",
  "keycloakPort",
  "keycloakProcessIdPort",
  "mailpitSmtpPort",
  "mailpitUiPort"
)) {
  $configuredPort = 0
  if (-not [int]::TryParse(
    [string]$config.$configuredPortName,
    [ref]$configuredPort
  ) -or $configuredPort -lt 1 -or $configuredPort -gt 65535) {
    throw "Local infrastructure config has an invalid $configuredPortName"
  }
}
$allReservedPorts = @(
  [int]$config.accountsPort,
  [int]$config.keycloakDatabasePort,
  [int]$config.keycloakPort,
  [int]$config.keycloakProcessIdPort,
  [int]$config.mailpitSmtpPort,
  [int]$config.mailpitUiPort,
  9000
)
if (@($allReservedPorts | Select-Object -Unique).Count -ne
    $allReservedPorts.Count) {
  throw "Local infrastructure ports must be unique"
}

$mailpitUiUri = [Uri]([string]$config.mailpitUiBaseUrl)
if (-not $mailpitUiUri.IsAbsoluteUri -or
    $mailpitUiUri.Scheme -ne "https" -or
    $mailpitUiUri.Port -ne [int]$config.mailpitUiPort -or
    $mailpitUiUri.Host -notin @("localhost", "127.0.0.1", "::1")) {
  throw "Mailpit UI base URL must be the configured local HTTPS origin"
}

$keycloakUri = $null
try {
  $keycloakUri = [Uri]([string]$config.keycloakBaseUrl)
} catch {
  throw "Keycloak base URL must be the configured local HTTPS origin"
}
$expectedKeycloakOrigin = "https://localhost:$([int]$config.keycloakPort)"
if (-not $keycloakUri.IsAbsoluteUri -or
    $keycloakUri.Scheme -ne "https" -or
    $keycloakUri.Host -ne "localhost" -or
    $keycloakUri.Port -ne [int]$config.keycloakPort -or
    $keycloakUri.AbsolutePath -ne "/" -or
    -not [string]::IsNullOrEmpty($keycloakUri.UserInfo) -or
    -not [string]::IsNullOrEmpty($keycloakUri.Query) -or
    -not [string]::IsNullOrEmpty($keycloakUri.Fragment) -or
    -not ([string]$config.keycloakBaseUrl).Equals(
      $expectedKeycloakOrigin,
      [System.StringComparison]::OrdinalIgnoreCase
    )) {
  throw "Keycloak base URL must be the configured local HTTPS origin"
}

# Realm configuration version this starter provisions. Version 2 adds the
# Codevalanche login theme and GitHub/Apple broker reconciliation. Version 3 sets
# the password directly on the registration form (recorded owner decision,
# 2026-08-08: Z.ai-parity sign-up; admission still requires a verified
# email). Version 4 gives email action links humane lifespans (reset links
# 30 minutes, verify-email links 12 hours) instead of the 5-minute default.
# Version 5 stays a reserved no-op slot. Version 6 adds the offline
# leaked/common-password blacklist to the password policy. Version 7
# registers the Codevalanche iOS native PKCE client (landed after v6 shipped,
# so the reserved v5 slot could no longer carry it).
# The install config records the baseline the setup shipped with; the
# starter migrates any older applied realm state forward.
$supportedRealmConfigVersion = 7
$codevalanchePasswordBlacklistFile = "codevalanche-common-passwords.txt"
$codevalanchePasswordPolicy = (
  "length(12) and notUsername(undefined) and notEmail(undefined) and " +
  "passwordHistory(3) and passwordBlacklist($codevalanchePasswordBlacklistFile)"
)
$installedRealmConfigBaseline = 0
if (-not [int]::TryParse(
  [string]$config.keycloakRealmConfigVersion,
  [ref]$installedRealmConfigBaseline
) -or $installedRealmConfigBaseline -lt 1 -or
    $installedRealmConfigBaseline -gt $supportedRealmConfigVersion) {
  throw "Keycloak realm configuration version is unsupported"
}
$desiredRealmConfigVersion = $supportedRealmConfigVersion
$keycloakRealmDefinitionPath = [System.IO.Path]::GetFullPath(
  (Join-Path $PSScriptRoot "..\infra\keycloak\codevalanche-realm.json")
)
if (-not (Test-Path -LiteralPath $keycloakRealmDefinitionPath -PathType Leaf)) {
  throw "Keycloak realm definition is missing"
}
$keycloakRealmDefinitionSha256 = (
  Get-FileHash -LiteralPath $keycloakRealmDefinitionPath -Algorithm SHA256
).Hash.ToLowerInvariant()
$keycloakRealmStatePath = Assert-PathWithinInstallRoot `
  -Path ([string]$config.keycloakRealmStatePath)
$keycloakRealmStateDirectory = Split-Path -Parent $keycloakRealmStatePath
if (-not (Test-Path -LiteralPath $keycloakRealmStateDirectory -PathType Container)) {
  throw "Keycloak realm state directory is missing"
}
$realmMigrationRequired = $true
if (Test-Path -LiteralPath $keycloakRealmStatePath -PathType Leaf) {
  try {
    $realmState = Get-Content `
      -LiteralPath $keycloakRealmStatePath `
      -Raw | ConvertFrom-Json
    $appliedRealmConfigVersion = 0
    if ($realmState.version -ne 1 -or
        $realmState.realm -ne "creator" -or
        $realmState.clientId -ne "creator-desktop" -or
        -not [int]::TryParse(
          [string]$realmState.appliedRealmConfigVersion,
          [ref]$appliedRealmConfigVersion
        )) {
      throw "invalid realm state"
    }
    if ($appliedRealmConfigVersion -gt $desiredRealmConfigVersion) {
      throw "Keycloak realm state is newer than this starter supports"
    }
    $realmMigrationRequired = (
      $appliedRealmConfigVersion -lt $desiredRealmConfigVersion
    )
    # Within one version the realm definition stays frozen: an edited file
    # without a version bump is a hard error. A pending migration is expected
    # to carry the new definition hash forward when it completes.
    if (-not $realmMigrationRequired -and
        $realmState.sourceSha256 -ne $keycloakRealmDefinitionSha256) {
      throw "invalid realm state"
    }
  } catch {
    if ($_.Exception.Message -eq
        "Keycloak realm state is newer than this starter supports") {
      throw
    }
    throw "Keycloak realm migration state is malformed"
  }
}

$secrets = Get-Content -LiteralPath $secretsPath -Raw | ConvertFrom-Json
foreach ($requiredSecretProperty in @(
  "keycloakDbPassword",
  "keycloakBootstrapAdminUsername",
  "keycloakBootstrapAdminPassword",
  "mailpitUiUsername",
  "mailpitUiPassword"
)) {
  if (-not ($secrets.PSObject.Properties.Name -contains $requiredSecretProperty) -or
      [string]::IsNullOrWhiteSpace([string]$secrets.$requiredSecretProperty)) {
    throw "Local infrastructure secrets require an upgrade"
  }
}

# Optional operator-supplied identity-broker credentials, next to the
# generated secrets and under the same protective ACL. Shape:
#   { "github": { "clientId": "...", "clientSecret": "..." },
#     "google": { ... }, "apple": { ... } }
# Values feed the Keycloak process environment (fresh realm import) and the
# realm migration reconciliation. Nothing from this file is ever printed.
$brokerCredentialsPath = Join-Path (Split-Path -Parent $secretsPath) "idp-brokers.json"
$brokerCredentials = $null
if (Test-Path -LiteralPath $brokerCredentialsPath -PathType Leaf) {
  try {
    $brokerCredentials = Get-Content -LiteralPath $brokerCredentialsPath -Raw | ConvertFrom-Json
  } catch {
    throw "Broker credentials file is not valid JSON: $brokerCredentialsPath"
  }
}

function Resolve-BrokerCredential {
  param(
    [Parameter(Mandatory = $true)][string]$Broker,
    [Parameter(Mandatory = $true)][string]$Property,
    [Parameter(Mandatory = $true)][string]$EnvironmentName
  )
  if ($brokerCredentials) {
    $entry = $brokerCredentials.$Broker
    if ($entry) {
      $value = [string]$entry.$Property
      if (-not [string]::IsNullOrWhiteSpace($value)) {
        return $value
      }
    }
  }
  $fromEnvironment = [Environment]::GetEnvironmentVariable($EnvironmentName, "Process")
  if (-not [string]::IsNullOrWhiteSpace($fromEnvironment)) {
    return $fromEnvironment
  }
  return $null
}

$pgCtl = Join-Path $config.postgresHome "bin\pg_ctl.exe"
$postgresExe = Join-Path $config.postgresHome "bin\postgres.exe"
foreach ($requiredExecutable in @($pgCtl, $postgresExe)) {
  if (-not (Test-Path -LiteralPath $requiredExecutable -PathType Leaf)) {
    throw "Provisioned PostgreSQL executable is missing: $requiredExecutable"
  }
}
$runDir = Join-Path $installRootFull "run"
$logsDir = Join-Path $installRootFull "logs"
New-Item -ItemType Directory -Path $runDir -Force | Out-Null
New-Item -ItemType Directory -Path $logsDir -Force | Out-Null

function Test-PostgresRunning {
  param([string]$DataDirectory)
  & $pgCtl -D $DataDirectory status *> $null
  return $LASTEXITCODE -eq 0
}

function Assert-PostgresListener {
  param(
    [string]$Name,
    [string]$DataDirectory,
    [int]$Port
  )
  $pidPath = Join-Path $DataDirectory "postmaster.pid"
  if (-not (Test-Path -LiteralPath $pidPath -PathType Leaf)) {
    throw "$Name PostgreSQL is missing postmaster.pid"
  }
  $postmasterPid = [int](Get-Content -LiteralPath $pidPath -TotalCount 1)
  $postmaster = Get-Process -Id $postmasterPid -ErrorAction Stop
  if (-not $postmaster.Path -or -not (
    [System.IO.Path]::GetFullPath($postmaster.Path).Equals(
      [System.IO.Path]::GetFullPath($postgresExe),
      [System.StringComparison]::OrdinalIgnoreCase
    )
  )) {
    throw "$Name PostgreSQL PID is not the provisioned postmaster"
  }
  $listeners = @(
    Get-NetTCPConnection `
      -OwningProcess $postmasterPid `
      -State Listen `
      -ErrorAction SilentlyContinue
  )
  $expectedListener = $listeners |
    Where-Object {
      $_.LocalPort -eq $Port -and
      $_.LocalAddress -eq "127.0.0.1"
    } |
    Select-Object -First 1
  $unexpectedListener = $listeners |
    Where-Object {
      $_.LocalPort -ne $Port -or
      $_.LocalAddress -ne "127.0.0.1"
    } |
    Select-Object -First 1
  $portOwners = @(
    Get-NetTCPConnection `
      -LocalPort $Port `
      -State Listen `
      -ErrorAction SilentlyContinue |
      Select-Object -ExpandProperty OwningProcess -Unique
  )
  if (-not $expectedListener -or
      $unexpectedListener -or
      $portOwners.Count -ne 1 -or
      [int]$portOwners[0] -ne $postmasterPid) {
    throw "$Name PostgreSQL listener containment failed on port $Port"
  }
}

function Start-LocalPostgres {
  param(
    [string]$Name,
    [string]$DataDirectory,
    [int]$Port,
    [string]$LogPath,
    [ref]$StartedHere
  )
  $StartedHere.Value = $false
  if (Test-PostgresRunning -DataDirectory $DataDirectory) {
    Assert-PostgresListener `
      -Name $Name `
      -DataDirectory $DataDirectory `
      -Port $Port
    Write-Host "$Name PostgreSQL is already running and contained."
    return
  }
  if (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) {
    throw "Port $Port is occupied by a process outside the provisioned $Name cluster"
  }
  & $pgCtl `
    -D $DataDirectory `
    -l $LogPath `
    -o "-p $Port -h 127.0.0.1" `
    start
  if ($LASTEXITCODE -ne 0) {
    if (Test-PostgresRunning -DataDirectory $DataDirectory) {
      $StartedHere.Value = $true
      & $pgCtl -D $DataDirectory -m fast stop *> $null
      $rollbackExitCode = $LASTEXITCODE
      if ($rollbackExitCode -eq 0 -or
          -not (Test-PostgresRunning -DataDirectory $DataDirectory)) {
        $StartedHere.Value = $false
      } else {
        throw (
          "$Name PostgreSQL start returned an error and its exact cluster " +
          "also failed rollback stop"
        )
      }
    }
    throw "$Name PostgreSQL failed to start; inspect $LogPath"
  }
  $StartedHere.Value = $true
  try {
    Assert-PostgresListener `
      -Name $Name `
      -DataDirectory $DataDirectory `
      -Port $Port
  } catch {
    $containmentError = $_
    & $pgCtl -D $DataDirectory -m fast stop *> $null
    $rollbackExitCode = $LASTEXITCODE
    if ($rollbackExitCode -ne 0 -and
        (Test-PostgresRunning -DataDirectory $DataDirectory)) {
      throw (
        "$($containmentError.Exception.Message) The newly started cluster " +
        "also failed its rollback stop"
      )
    }
    $StartedHere.Value = $false
    throw $containmentError
  }
}

function Stop-LocalPostgresForRollback {
  param(
    [string]$Name,
    [string]$DataDirectory
  )
  & $pgCtl -D $DataDirectory -m fast stop *> $null
  $rollbackExitCode = $LASTEXITCODE
  if ($rollbackExitCode -ne 0 -and
      (Test-PostgresRunning -DataDirectory $DataDirectory)) {
    throw "$Name PostgreSQL rollback stop failed"
  }
}

function Test-LoopbackListener {
  param([int]$Port)
  return [bool](
    Get-NetTCPConnection `
      -LocalPort $Port `
      -State Listen `
      -ErrorAction SilentlyContinue |
      Where-Object LocalAddress -in @("127.0.0.1", "::1") |
      Select-Object -First 1
  )
}

function Get-RecordedExactProcess {
  param(
    [string]$RecordPath,
    [string]$ExpectedExecutable,
    [string]$ExpectedCommandFragment = ""
  )
  if (-not (Test-Path -LiteralPath $RecordPath -PathType Leaf)) {
    return $null
  }
  try {
    $record = Get-Content -LiteralPath $RecordPath -Raw | ConvertFrom-Json
    $process = Get-Process -Id ([int]$record.pid) -ErrorAction Stop
    if (-not $process.Path -or -not $record.startedAtUtc) {
      return $null
    }
    $actualPath = [System.IO.Path]::GetFullPath($process.Path)
    $expectedPath = [System.IO.Path]::GetFullPath($ExpectedExecutable)
    if (-not $actualPath.Equals(
      $expectedPath,
      [System.StringComparison]::OrdinalIgnoreCase
    )) {
      return $null
    }
    $actualStart = $process.StartTime.ToUniversalTime().ToString("O")
    if ($actualStart -ne [string]$record.startedAtUtc) {
      return $null
    }
    if ($ExpectedCommandFragment) {
      $cimProcess = Get-CimInstance `
        Win32_Process `
        -Filter "ProcessId = $($process.Id)" `
        -ErrorAction Stop
      if (-not $cimProcess.CommandLine -or
          -not $cimProcess.CommandLine.Contains($ExpectedCommandFragment)) {
        return $null
      }
    }
    return $process
  } catch {
    return $null
  }
}

function Write-ProcessIdentity {
  param(
    [string]$RecordPath,
    [System.Diagnostics.Process]$Process,
    [string]$ExpectedExecutable
  )
  $liveProcess = Get-Process -Id $Process.Id -ErrorAction Stop
  $cimProcess = Get-CimInstance `
    Win32_Process `
    -Filter "ProcessId = $($Process.Id)" `
    -ErrorAction Stop
  if (-not $cimProcess.ExecutablePath) {
    throw "Started process executable path is unavailable"
  }
  $actualExecutable = [System.IO.Path]::GetFullPath(
    [string]$cimProcess.ExecutablePath
  )
  if (-not $actualExecutable.Equals(
    [System.IO.Path]::GetFullPath($ExpectedExecutable),
    [System.StringComparison]::OrdinalIgnoreCase
  )) {
    throw "Started process executable did not match the expected component"
  }
  $record = [ordered]@{
    version = 1
    pid = $liveProcess.Id
    executablePath = $actualExecutable
    startedAtUtc = $liveProcess.StartTime.ToUniversalTime().ToString("O")
  }
  $temporary = "$RecordPath.tmp-$([Guid]::NewGuid().ToString('N'))"
  $encoding = New-Object System.Text.UTF8Encoding($false)
  try {
    [System.IO.File]::WriteAllText(
      $temporary,
      ($record | ConvertTo-Json),
      $encoding
    )
    Move-Item -LiteralPath $temporary -Destination $RecordPath -Force
  } finally {
    Remove-Item -LiteralPath $temporary -Force -ErrorAction SilentlyContinue
  }
}

function Stop-ExactStartedProcess {
  param(
    [System.Diagnostics.Process]$Process,
    [string]$ExpectedExecutable
  )
  $live = Get-Process -Id $Process.Id -ErrorAction SilentlyContinue
  if (-not $live) {
    return
  }
  $cimProcess = Get-CimInstance `
    Win32_Process `
    -Filter "ProcessId = $($live.Id)" `
    -ErrorAction Stop
  $samePath = $cimProcess.ExecutablePath -and (
    [System.IO.Path]::GetFullPath($cimProcess.ExecutablePath).Equals(
      [System.IO.Path]::GetFullPath($ExpectedExecutable),
      [System.StringComparison]::OrdinalIgnoreCase
    )
  )
  $sameStart = (
    $live.StartTime.ToUniversalTime().ToString("O") -eq
    $Process.StartTime.ToUniversalTime().ToString("O")
  )
  if (-not $samePath -or -not $sameStart) {
    throw "Rollback process identity no longer matches PID $($Process.Id)"
  }
  Stop-Process -Id $live.Id -Force -ErrorAction Stop
  $live.WaitForExit(10000) | Out-Null
  if (-not $live.HasExited) {
    throw "Rollback process PID $($live.Id) did not exit"
  }
}

function Get-WebStatusCode {
  param(
    [Parameter(Mandatory = $true)][string]$Uri,
    [hashtable]$Headers = @{}
  )
  try {
    $response = Invoke-WebRequest `
      -UseBasicParsing `
      -Uri $Uri `
      -Headers $Headers `
      -TimeoutSec 3
    return [int]$response.StatusCode
  } catch {
    if ($_.Exception.Response -and $_.Exception.Response.StatusCode) {
      return [int]$_.Exception.Response.StatusCode
    }
    return 0
  }
}

function Test-MailpitReady {
  if (-not (Test-LoopbackListener -Port ([int]$config.mailpitUiPort)) -or
      -not (Test-LoopbackListener -Port ([int]$config.mailpitSmtpPort))) {
    return $false
  }
  return (
    (Get-WebStatusCode -Uri "$($config.mailpitUiBaseUrl)/readyz") -eq 200
  )
}

function Assert-MailpitContainment {
  param([System.Diagnostics.Process]$Process)
  $listeners = @(
    Get-NetTCPConnection `
      -OwningProcess $Process.Id `
      -State Listen `
      -ErrorAction SilentlyContinue
  )
  $expectedUiListener = $listeners |
    Where-Object {
      $_.LocalPort -eq [int]$config.mailpitUiPort -and
      $_.LocalAddress -in @("127.0.0.1", "::1")
    } |
    Select-Object -First 1
  $expectedSmtpListener = $listeners |
    Where-Object {
      $_.LocalPort -eq [int]$config.mailpitSmtpPort -and
      $_.LocalAddress -in @("127.0.0.1", "::1")
    } |
    Select-Object -First 1
  $unexpectedListener = $listeners |
    Where-Object {
      $_.LocalPort -notin @(
        [int]$config.mailpitUiPort,
        [int]$config.mailpitSmtpPort
      ) -or
      $_.LocalAddress -notin @("127.0.0.1", "::1")
      } |
    Select-Object -First 1
  $mailpitPortOwnersValid = $true
  foreach ($mailpitPort in @(
    [int]$config.mailpitUiPort,
    [int]$config.mailpitSmtpPort
  )) {
    $globalPortListeners = @(
      Get-NetTCPConnection `
        -LocalPort $mailpitPort `
        -State Listen `
        -ErrorAction SilentlyContinue
    )
    $globalPortOwnerIds = @(
      $globalPortListeners |
        Select-Object -ExpandProperty OwningProcess -Unique
    )
    if ($globalPortOwnerIds.Count -ne 1 -or
        [int]$globalPortOwnerIds[0] -ne $Process.Id -or
        [bool](
          $globalPortListeners |
            Where-Object LocalAddress -notin @("127.0.0.1", "::1") |
            Select-Object -First 1
        )) {
      $mailpitPortOwnersValid = $false
      break
    }
  }
  if (-not $expectedUiListener -or
      -not $expectedSmtpListener -or
      $unexpectedListener -or
      -not $mailpitPortOwnersValid) {
    throw "Mailpit listener containment failed"
  }

  $unauthorizedStatus = Get-WebStatusCode `
    -Uri "$($config.mailpitUiBaseUrl)/api/v1/messages"
  $wrongCredential = [Convert]::ToBase64String(
    [System.Text.Encoding]::UTF8.GetBytes("invalid:invalid")
  )
  $wrongStatus = Get-WebStatusCode `
    -Uri "$($config.mailpitUiBaseUrl)/api/v1/messages" `
    -Headers @{ Authorization = "Basic $wrongCredential" }
  $basicCredential = [Convert]::ToBase64String(
    [System.Text.Encoding]::UTF8.GetBytes(
      "$($secrets.mailpitUiUsername):$($secrets.mailpitUiPassword)"
    )
  )
  $authorizedStatus = Get-WebStatusCode `
    -Uri "$($config.mailpitUiBaseUrl)/api/v1/messages" `
    -Headers @{ Authorization = "Basic $basicCredential" }
  if ($unauthorizedStatus -ne 401 -or
      $wrongStatus -ne 401 -or
      $authorizedStatus -ne 200) {
    throw "Mailpit UI/API authentication containment failed"
  }
}

function Protect-CodevalanchePath {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [Parameter(Mandatory = $true)][bool]$Directory
  )
  # Use a fresh DACL so a replaced file's audit data is never written back.
  # Reapplying a SACL would require SeSecurityPrivilege on normal user installs.
  $acl = if ($Directory) {
    New-Object System.Security.AccessControl.DirectorySecurity
  } else {
    New-Object System.Security.AccessControl.FileSecurity
  }
  $acl.SetAccessRuleProtection($true, $false)
  $inheritance = if ($Directory) {
    [System.Security.AccessControl.InheritanceFlags]"ContainerInherit, ObjectInherit"
  } else {
    [System.Security.AccessControl.InheritanceFlags]::None
  }
  $allow = [System.Security.AccessControl.AccessControlType]::Allow
  $fullControl = [System.Security.AccessControl.FileSystemRights]::FullControl
  foreach ($identity in @(
    [System.Security.Principal.WindowsIdentity]::GetCurrent().User,
    [System.Security.Principal.SecurityIdentifier]"S-1-5-18",
    [System.Security.Principal.SecurityIdentifier]"S-1-5-32-544"
  )) {
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
      $identity,
      $fullControl,
      $inheritance,
      [System.Security.AccessControl.PropagationFlags]::None,
      $allow
    )
    $acl.AddAccessRule($rule) | Out-Null
  }
  if ($Directory) {
    [System.IO.Directory]::SetAccessControl($Path, $acl)
  } else {
    [System.IO.File]::SetAccessControl($Path, $acl)
  }
}

function Write-AtomicProtectedText {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [Parameter(Mandatory = $true)][AllowEmptyString()][string]$Value
  )
  $destination = Assert-PathWithinInstallRoot -Path $Path
  $directory = Split-Path -Parent $destination
  $temporary = Join-Path $directory (
    ".$([System.IO.Path]::GetFileName($destination)).tmp-$([Guid]::NewGuid().ToString('N'))"
  )
  $backup = "$temporary.backup"
  $encoding = New-Object System.Text.UTF8Encoding($false)
  $committed = $false
  try {
    [System.IO.File]::WriteAllText($temporary, $Value, $encoding)
    Protect-CodevalanchePath -Path $temporary -Directory $false
    if (Test-Path -LiteralPath $destination -PathType Leaf) {
      try {
        [System.IO.File]::Replace($temporary, $destination, $backup, $true)
        Protect-CodevalanchePath -Path $destination -Directory $false
      } catch {
        $replaceError = $_
        if (Test-Path -LiteralPath $backup -PathType Leaf) {
          try {
            if (Test-Path -LiteralPath $destination -PathType Leaf) {
              [System.IO.File]::Replace($backup, $destination, $null, $true)
            } else {
              Move-Item -LiteralPath $backup -Destination $destination
            }
            Protect-CodevalanchePath -Path $destination -Directory $false
          } catch {
            throw (
              "$($replaceError.Exception.Message) Realm-state backup recovery " +
              "also failed; protected backup preserved at $backup"
            )
          }
        }
        throw $replaceError
      }
    } else {
      Move-Item -LiteralPath $temporary -Destination $destination
      Protect-CodevalanchePath -Path $destination -Directory $false
    }
    $committed = $true
    Remove-Item -LiteralPath $backup -Force -ErrorAction SilentlyContinue
  } finally {
    Remove-Item -LiteralPath $temporary -Force -ErrorAction SilentlyContinue
    if ($committed) {
      Remove-Item -LiteralPath $backup -Force -ErrorAction SilentlyContinue
    } elseif (Test-Path -LiteralPath $backup -PathType Leaf) {
      Protect-CodevalanchePath -Path $backup -Directory $false
    }
  }
}

function Write-KeycloakRealmMigrationState {
  $state = [ordered]@{
    version = 1
    realm = "creator"
    clientId = "creator-desktop"
    appliedRealmConfigVersion = $desiredRealmConfigVersion
    sourceSha256 = $keycloakRealmDefinitionSha256
    appliedAtUtc = [DateTimeOffset]::UtcNow.ToString("O")
  }
  Write-AtomicProtectedText `
    -Path $keycloakRealmStatePath `
    -Value ($state | ConvertTo-Json)
}

function Sync-CodevalancheKeycloakIosClient {
  $accessToken = $null
  $authorizationHeaders = $null
  try {
    $realmDefinition = Get-Content `
      -LiteralPath $keycloakRealmDefinitionPath `
      -Raw | ConvertFrom-Json
    $desiredClients = @(
      $realmDefinition.clients |
        Where-Object {
          $_.clientId -eq "creator-ios" -and
          $_.protocol -eq "openid-connect"
        }
    )
    if ($desiredClients.Count -ne 1) {
      throw "Codevalanche iOS realm client definition is not unique"
    }

    $keycloakOrigin = $expectedKeycloakOrigin
    $tokenResponse = Invoke-RestMethod `
      -Method Post `
      -Uri "$keycloakOrigin/realms/master/protocol/openid-connect/token" `
      -ContentType "application/x-www-form-urlencoded" `
      -Body @{
        client_id = "admin-cli"
        grant_type = "password"
        username = [string]$secrets.keycloakBootstrapAdminUsername
        password = [string]$secrets.keycloakBootstrapAdminPassword
      } `
      -TimeoutSec 10
    $accessToken = [string]$tokenResponse.access_token
    if ([string]::IsNullOrWhiteSpace($accessToken)) {
      throw "Keycloak admin token was not returned"
    }
    $authorizationHeaders = @{ Authorization = "Bearer $accessToken" }
    $adminBase = "$keycloakOrigin/admin/realms/creator"
    $clientResponse = Invoke-RestMethod `
      -Method Get `
      -Uri "$adminBase/clients?clientId=creator-ios" `
      -Headers $authorizationHeaders `
      -TimeoutSec 10
    $existingClients = @($clientResponse | ForEach-Object { $_ })
    if ($existingClients.Count -gt 1) {
      throw "Codevalanche iOS Keycloak client identity is not unique"
    }
    $clientJson = $desiredClients[0] | ConvertTo-Json -Depth 10
    if ($existingClients.Count -eq 0) {
      Invoke-RestMethod `
        -Method Post `
        -Uri "$adminBase/clients" `
        -Headers $authorizationHeaders `
        -ContentType "application/json" `
        -Body $clientJson `
        -TimeoutSec 10 | Out-Null
    } else {
      $clientUuid = [Uri]::EscapeDataString([string]$existingClients[0].id)
      if ([string]::IsNullOrWhiteSpace($clientUuid)) {
        throw "Codevalanche iOS Keycloak client identity is invalid"
      }
      Invoke-RestMethod `
        -Method Put `
        -Uri "$adminBase/clients/$clientUuid" `
        -Headers $authorizationHeaders `
        -ContentType "application/json" `
        -Body $clientJson `
        -TimeoutSec 10 | Out-Null
    }
  } catch {
    throw (
      "Codevalanche iOS Keycloak client reconciliation failed; " +
      "inspect the protected local Keycloak log"
    )
  } finally {
    $authorizationHeaders = $null
    $accessToken = $null
    $tokenResponse = $null
    $clientResponse = $null
  }
}

function Sync-CodevalancheKeycloakClientScopes {
  $accessToken = $null
  $authorizationHeaders = $null
  try {
    $keycloakOrigin = $expectedKeycloakOrigin
    $tokenResponse = Invoke-RestMethod `
      -Method Post `
      -Uri "$keycloakOrigin/realms/master/protocol/openid-connect/token" `
      -ContentType "application/x-www-form-urlencoded" `
      -Body @{
        client_id = "admin-cli"
        grant_type = "password"
        username = [string]$secrets.keycloakBootstrapAdminUsername
        password = [string]$secrets.keycloakBootstrapAdminPassword
      } `
      -TimeoutSec 10
    $accessToken = [string]$tokenResponse.access_token
    if ([string]::IsNullOrWhiteSpace($accessToken)) {
      throw "Keycloak admin token was not returned"
    }
    $authorizationHeaders = @{ Authorization = "Bearer $accessToken" }
    $adminBase = "$keycloakOrigin/admin/realms/creator"
    $clientResponse = Invoke-RestMethod `
      -Method Get `
      -Uri "$adminBase/clients?clientId=creator-desktop" `
      -Headers $authorizationHeaders `
      -TimeoutSec 10
    # Windows PowerShell 5.1 can preserve a JSON response array as one
    # pipeline object. Explicitly enumerate it before filtering/counting.
    $clients = @($clientResponse | ForEach-Object { $_ })
    $codevalancheClients = @(
      $clients |
        Where-Object {
          $_.clientId -eq "creator-desktop" -and
          $_.protocol -eq "openid-connect"
        }
    )
    if ($codevalancheClients.Count -ne 1 -or
        [string]::IsNullOrWhiteSpace([string]$codevalancheClients[0].id)) {
      throw "Codevalanche Keycloak client identity is not unique"
    }
    $clientUuid = [Uri]::EscapeDataString([string]$codevalancheClients[0].id)
    $scopeResponse = Invoke-RestMethod `
      -Method Get `
      -Uri "$adminBase/client-scopes" `
      -Headers $authorizationHeaders `
      -TimeoutSec 10
    $availableScopes = @($scopeResponse | ForEach-Object { $_ })
    $defaultScopeResponse = Invoke-RestMethod `
      -Method Get `
      -Uri "$adminBase/clients/$clientUuid/default-client-scopes" `
      -Headers $authorizationHeaders `
      -TimeoutSec 10
    $defaultScopes = @($defaultScopeResponse | ForEach-Object { $_ })
    $optionalScopeResponse = Invoke-RestMethod `
      -Method Get `
      -Uri "$adminBase/clients/$clientUuid/optional-client-scopes" `
      -Headers $authorizationHeaders `
      -TimeoutSec 10
    $optionalScopes = @($optionalScopeResponse | ForEach-Object { $_ })
    foreach ($scopeBinding in @(
      @{ Name = "profile"; Kind = "default" },
      @{ Name = "email"; Kind = "default" },
      @{ Name = "offline_access"; Kind = "optional" }
    )) {
      $scope = @(
        $availableScopes |
          Where-Object {
            $_.name -eq $scopeBinding.Name -and
            $_.protocol -eq "openid-connect"
          }
      )
      if ($scope.Count -ne 1 -or
          [string]::IsNullOrWhiteSpace([string]$scope[0].id)) {
        throw "Required Keycloak client scope is missing"
      }
      $scopeUuid = [Uri]::EscapeDataString([string]$scope[0].id)
      $wrongKind = if ($scopeBinding.Kind -eq "default") {
        "optional"
      } else {
        "default"
      }
      $wrongScopes = if ($wrongKind -eq "default") {
        $defaultScopes
      } else {
        $optionalScopes
      }
      if ($scopeBinding.Name -in @($wrongScopes.name)) {
        Invoke-RestMethod `
          -Method Delete `
          -Uri (
            "$adminBase/clients/$clientUuid/" +
            "$wrongKind-client-scopes/$scopeUuid"
          ) `
          -Headers $authorizationHeaders `
          -TimeoutSec 10 | Out-Null
      }
      $desiredScopes = if ($scopeBinding.Kind -eq "default") {
        $defaultScopes
      } else {
        $optionalScopes
      }
      if ($scopeBinding.Name -notin @($desiredScopes.name)) {
        Invoke-RestMethod `
          -Method Put `
          -Uri (
            "$adminBase/clients/$clientUuid/" +
            "$($scopeBinding.Kind)-client-scopes/$scopeUuid"
          ) `
          -Headers $authorizationHeaders `
          -ContentType "application/json" `
          -TimeoutSec 10 | Out-Null
      }
    }
    $defaultScopeResponse = Invoke-RestMethod `
      -Method Get `
      -Uri "$adminBase/clients/$clientUuid/default-client-scopes" `
      -Headers $authorizationHeaders `
      -TimeoutSec 10
    $defaultScopes = @($defaultScopeResponse | ForEach-Object { $_ })
    $optionalScopeResponse = Invoke-RestMethod `
      -Method Get `
      -Uri "$adminBase/clients/$clientUuid/optional-client-scopes" `
      -Headers $authorizationHeaders `
      -TimeoutSec 10
    $optionalScopes = @($optionalScopeResponse | ForEach-Object { $_ })
    foreach ($requiredDefaultScope in @("profile", "email")) {
      if ($requiredDefaultScope -notin @($defaultScopes.name) -or
          $requiredDefaultScope -in @($optionalScopes.name)) {
        throw "Required default Keycloak client scope was not attached"
      }
    }
    if ("offline_access" -notin @($optionalScopes.name) -or
        "offline_access" -in @($defaultScopes.name)) {
      throw "Required optional Keycloak client scope was not attached"
    }
  } catch {
    throw (
      "Codevalanche Keycloak client-scope reconciliation failed; " +
      "inspect the protected local Keycloak log"
    )
  } finally {
    $authorizationHeaders = $null
    $accessToken = $null
    $tokenResponse = $null
    $clientResponse = $null
    $scopeResponse = $null
    $defaultScopeResponse = $null
    $optionalScopeResponse = $null
  }
}

function Sync-CodevalancheKeycloakRealmExperience {
  # Realm config v2: the Codevalanche login theme plus operator-declared broker
  # reconciliation (GitHub and, when its SPI and credentials exist, Apple).
  # Broker credentials travel only to the loopback HTTPS admin API and are
  # never printed. A broker without both credentials stays disabled.
  $accessToken = $null
  $authorizationHeaders = $null
  try {
    # Never point the realm at a theme this Keycloak cannot serve: the login
    # page would break for every flow. The wrapper stages the theme on start,
    # so a missing staging means the running instance predates this starter.
    $stagedThemeMarker = Join-Path ([string]$config.keycloakHome) `
      "themes\codevalanche\login\theme.properties"
    if (-not (Test-Path -LiteralPath $stagedThemeMarker -PathType Leaf)) {
      throw (
        "the Codevalanche login theme is not staged in this Keycloak; " +
        "stop and start the local stack again"
      )
    }
    # A password policy naming a blacklist file that is not on disk would make
    # every password change fail. Refuse to set the policy before the file the
    # Keycloak starter stages is actually there.
    $stagedBlacklist = Join-Path ([string]$config.keycloakHome) `
      "data\password-blacklists\$codevalanchePasswordBlacklistFile"
    if (-not (Test-Path -LiteralPath $stagedBlacklist -PathType Leaf)) {
      throw (
        "the Codevalanche password blacklist is not staged in this Keycloak; " +
        "stop and start the local stack again"
      )
    }
    $keycloakOrigin = $expectedKeycloakOrigin
    $tokenResponse = Invoke-RestMethod `
      -Method Post `
      -Uri "$keycloakOrigin/realms/master/protocol/openid-connect/token" `
      -ContentType "application/x-www-form-urlencoded" `
      -Body @{
        client_id = "admin-cli"
        grant_type = "password"
        username = [string]$secrets.keycloakBootstrapAdminUsername
        password = [string]$secrets.keycloakBootstrapAdminPassword
      } `
      -TimeoutSec 10
    $accessToken = [string]$tokenResponse.access_token
    if ([string]::IsNullOrWhiteSpace($accessToken)) {
      throw "Keycloak admin token was not returned"
    }
    $authorizationHeaders = @{ Authorization = "Bearer $accessToken" }
    $adminBase = "$keycloakOrigin/admin/realms/creator"

    $realmRepresentation = Invoke-RestMethod `
      -Method Get `
      -Uri $adminBase `
      -Headers $authorizationHeaders `
      -TimeoutSec 10
    $realmChanged = $false
    if ([string]$realmRepresentation.loginTheme -ne "codevalanche") {
      # JSON-deserialized objects cannot grow properties by assignment; the
      # realm may have no loginTheme at all yet.
      $realmRepresentation | Add-Member `
        -NotePropertyName "loginTheme" `
        -NotePropertyValue "codevalanche" `
        -Force
      $realmChanged = $true
    }
    # v4: humane lifespans for email action links. The 300-second default
    # regularly outlives neither inbox latency nor the user's attention.
    if (-not $realmRepresentation.attributes) {
      $realmRepresentation | Add-Member `
        -NotePropertyName "attributes" `
        -NotePropertyValue ([pscustomobject]@{}) `
        -Force
    }
    foreach ($lifespanOverride in @(
      @{ Name = "actionTokenGeneratedByUserLifespan.reset-credentials"; Value = "1800" },
      @{ Name = "actionTokenGeneratedByUserLifespan.verify-email"; Value = "43200" }
    )) {
      $currentValue = [string]($realmRepresentation.attributes |
        Select-Object -ExpandProperty $lifespanOverride.Name -ErrorAction SilentlyContinue)
      if ($currentValue -ne $lifespanOverride.Value) {
        $realmRepresentation.attributes | Add-Member `
          -NotePropertyName $lifespanOverride.Name `
          -NotePropertyValue $lifespanOverride.Value `
          -Force
        $realmChanged = $true
      }
    }
    # v6: the password policy gains the offline blacklist. Realm import only
    # applies to a realm that does not exist yet, so an already-provisioned
    # realm receives the policy here.
    if ([string]$realmRepresentation.passwordPolicy -ne $codevalanchePasswordPolicy) {
      $realmRepresentation | Add-Member `
        -NotePropertyName "passwordPolicy" `
        -NotePropertyValue $codevalanchePasswordPolicy `
        -Force
      $realmChanged = $true
    }
    if ($realmChanged) {
      Invoke-RestMethod `
        -Method Put `
        -Uri $adminBase `
        -Headers $authorizationHeaders `
        -ContentType "application/json" `
        -Body ($realmRepresentation | ConvertTo-Json -Depth 20) `
        -TimeoutSec 10 | Out-Null
    }

    # Credentials resolve from the protected idp-brokers.json first, then the
    # process environment. The migration runs after the Keycloak launch block
    # restored its saved environment, so it must not rely on that block's
    # exports.
    $brokerDefinitions = @(
      @{
        Alias = "google"; ProviderId = "google"; TrustEmail = $true
        ClientId = (Resolve-BrokerCredential -Broker "google" -Property "clientId" -EnvironmentName "CODEVALANCHE_DEV_GOOGLE_IDP_CLIENT_ID")
        ClientSecret = (Resolve-BrokerCredential -Broker "google" -Property "clientSecret" -EnvironmentName "CODEVALANCHE_DEV_GOOGLE_IDP_CLIENT_SECRET")
        DefaultScope = "openid profile email"; RequiresSpi = $false
      },
      @{
        Alias = "github"; ProviderId = "github"; TrustEmail = $false
        ClientId = (Resolve-BrokerCredential -Broker "github" -Property "clientId" -EnvironmentName "CODEVALANCHE_DEV_GITHUB_IDP_CLIENT_ID")
        ClientSecret = (Resolve-BrokerCredential -Broker "github" -Property "clientSecret" -EnvironmentName "CODEVALANCHE_DEV_GITHUB_IDP_CLIENT_SECRET")
        DefaultScope = "read:user user:email"; RequiresSpi = $false
      },
      @{
        Alias = "apple"; ProviderId = "apple"; TrustEmail = $false
        ClientId = (Resolve-BrokerCredential -Broker "apple" -Property "clientId" -EnvironmentName "CODEVALANCHE_DEV_APPLE_IDP_CLIENT_ID")
        ClientSecret = (Resolve-BrokerCredential -Broker "apple" -Property "clientSecret" -EnvironmentName "CODEVALANCHE_DEV_APPLE_IDP_CLIENT_SECRET")
        DefaultScope = "name email"; RequiresSpi = $true
      }
    )
    foreach ($broker in $brokerDefinitions) {
      $brokerEnabled = (
        -not [string]::IsNullOrWhiteSpace($broker.ClientId) -and
        -not [string]::IsNullOrWhiteSpace($broker.ClientSecret)
      )
      $instanceUri = "$adminBase/identity-provider/instances/$($broker.Alias)"
      $existingInstance = $null
      try {
        $existingInstance = Invoke-RestMethod `
          -Method Get `
          -Uri $instanceUri `
          -Headers $authorizationHeaders `
          -TimeoutSec 10
      } catch {
        $existingInstance = $null
      }
      if ($existingInstance) {
        $existingInstance | Add-Member `
          -NotePropertyName "enabled" `
          -NotePropertyValue $brokerEnabled `
          -Force
        if ($brokerEnabled) {
          # An admin GET masks the stored secret; only write config when the
          # operator supplied fresh credentials, and grow absent properties
          # with Add-Member (plain assignment cannot create them).
          foreach ($configEntry in @(
            @{ Name = "clientId"; Value = $broker.ClientId },
            @{ Name = "clientSecret"; Value = $broker.ClientSecret },
            @{ Name = "defaultScope"; Value = $broker.DefaultScope }
          )) {
            $existingInstance.config | Add-Member `
              -NotePropertyName $configEntry.Name `
              -NotePropertyValue $configEntry.Value `
              -Force
          }
        }
        Invoke-RestMethod `
          -Method Put `
          -Uri $instanceUri `
          -Headers $authorizationHeaders `
          -ContentType "application/json" `
          -Body ($existingInstance | ConvertTo-Json -Depth 20) `
          -TimeoutSec 10 | Out-Null
        continue
      }
      if ($broker.RequiresSpi -and -not $brokerEnabled) {
        # Creating an instance for an absent SPI would break the login page;
        # without credentials there is nothing to offer anyway.
        continue
      }
      $newInstance = [ordered]@{
        alias = $broker.Alias
        providerId = $broker.ProviderId
        enabled = $brokerEnabled
        trustEmail = $broker.TrustEmail
        storeToken = $false
        config = [ordered]@{
          clientId = $broker.ClientId
          clientSecret = $broker.ClientSecret
          defaultScope = $broker.DefaultScope
        }
      }
      try {
        Invoke-RestMethod `
          -Method Post `
          -Uri "$adminBase/identity-provider/instances" `
          -Headers $authorizationHeaders `
          -ContentType "application/json" `
          -Body ($newInstance | ConvertTo-Json -Depth 20) `
          -TimeoutSec 10 | Out-Null
      } catch {
        if ($broker.RequiresSpi) {
          Write-Host (
            "The $($broker.Alias) identity provider was not created; its " +
            "provider SPI is not installed in this Keycloak."
          )
          continue
        }
        throw
      }
    }

    # Realm config v3 (recorded owner decision): the password is set directly
    # on the registration form instead of after email verification. Account
    # admission still requires the address to be verified, so the security
    # gate stays; only the moment the password is typed moves.
    $registrationExecutions = @(
      Invoke-RestMethod `
        -Method Get `
        -Uri "$adminBase/authentication/flows/registration/executions" `
        -Headers $authorizationHeaders `
        -TimeoutSec 10 |
        ForEach-Object { $_ }
    )
    $passwordExecution = $registrationExecutions |
      Where-Object { $_.providerId -eq "registration-password-action" } |
      Select-Object -First 1
    if (-not $passwordExecution) {
      throw "the registration flow has no password action to configure"
    }
    $passwordOnFormValue = "true"
    $existingConfigId = [string]$passwordExecution.authenticationConfig
    if ([string]::IsNullOrWhiteSpace($existingConfigId)) {
      $newExecutionConfig = [ordered]@{
        alias = "codevalanche-register-password-on-form"
        config = [ordered]@{
          always_set_password_on_register_form = $passwordOnFormValue
        }
      }
      Invoke-RestMethod `
        -Method Post `
        -Uri "$adminBase/authentication/executions/$([Uri]::EscapeDataString([string]$passwordExecution.id))/config" `
        -Headers $authorizationHeaders `
        -ContentType "application/json" `
        -Body ($newExecutionConfig | ConvertTo-Json -Depth 10) `
        -TimeoutSec 10 | Out-Null
    } else {
      $executionConfig = Invoke-RestMethod `
        -Method Get `
        -Uri "$adminBase/authentication/config/$([Uri]::EscapeDataString($existingConfigId))" `
        -Headers $authorizationHeaders `
        -TimeoutSec 10
      if (-not $executionConfig.config) {
        $executionConfig | Add-Member `
          -NotePropertyName "config" `
          -NotePropertyValue ([pscustomobject]@{}) `
          -Force
      }
      $executionConfig.config | Add-Member `
        -NotePropertyName "always_set_password_on_register_form" `
        -NotePropertyValue $passwordOnFormValue `
        -Force
      Invoke-RestMethod `
        -Method Put `
        -Uri "$adminBase/authentication/config/$([Uri]::EscapeDataString($existingConfigId))" `
        -Headers $authorizationHeaders `
        -ContentType "application/json" `
        -Body ($executionConfig | ConvertTo-Json -Depth 10) `
        -TimeoutSec 10 | Out-Null
    }
  } catch {
    throw (
      "Codevalanche Keycloak realm-experience reconciliation failed; " +
      "inspect the protected local Keycloak log"
    )
  } finally {
    $authorizationHeaders = $null
    $accessToken = $null
    $tokenResponse = $null
    $realmRepresentation = $null
  }
}

function Get-KeycloakEncodedCommand {
  param([Parameter(Mandatory = $true)][string]$ScriptPath)
  $escapedPath = [System.IO.Path]::GetFullPath($ScriptPath).Replace("'", "''")
  $command = "& '$escapedPath'"
  return [Convert]::ToBase64String(
    [System.Text.Encoding]::Unicode.GetBytes($command)
  )
}

function Test-ProcessDescendsFrom {
  param(
    [Parameter(Mandatory = $true)][int]$ProcessId,
    [Parameter(Mandatory = $true)]
    [System.Diagnostics.Process]$ExpectedAncestor
  )
  $expectedAncestorStart = (
    $ExpectedAncestor.StartTime.ToUniversalTime().ToString("O")
  )
  $currentProcessId = $ProcessId
  for ($hop = 0; $hop -lt 8; $hop++) {
    $current = Get-CimInstance `
      Win32_Process `
      -Filter "ProcessId = $currentProcessId" `
      -ErrorAction SilentlyContinue
    if (-not $current) {
      return $false
    }
    $parentProcessId = [int]$current.ParentProcessId
    if ($parentProcessId -eq $ExpectedAncestor.Id) {
      $liveAncestor = Get-Process `
        -Id $ExpectedAncestor.Id `
        -ErrorAction SilentlyContinue
      return [bool](
        $liveAncestor -and
        $liveAncestor.StartTime.ToUniversalTime().ToString("O") -eq
          $expectedAncestorStart
      )
    }
    if ($parentProcessId -le 0 -or $parentProcessId -eq $currentProcessId) {
      return $false
    }
    $currentProcessId = $parentProcessId
  }
  return $false
}

$accountsStartedHere = $false
$keycloakDatabaseStartedHere = $false
$mailpitStartedHere = $false
$keycloakStartedHere = $false
$keycloakJavaStartedHere = $false
$mailpit = $null
$keycloak = $null
$keycloakJava = $null
$mailpitRecordPath = Join-Path $runDir "mailpit.process.json"
$keycloakRecordPath = Join-Path $runDir "keycloak-wrapper.process.json"
$keycloakJavaRecordPath = Join-Path $runDir "keycloak-java.process.json"
$expectedJavaPath = Join-Path $config.javaHome "bin\java.exe"
$powershellPath = (Get-Command powershell.exe -CommandType Application | Select-Object -First 1).Source
$keycloakStartScript = Join-Path $PSScriptRoot "start-keycloak-dev.ps1"
$keycloakEncodedCommand = Get-KeycloakEncodedCommand -ScriptPath $keycloakStartScript

function Rollback-StartedComponents {
  $failures = @()
  if ($keycloakStartedHere) {
    if ($keycloak) {
      try {
        Stop-ExactStartedProcess `
          -Process $keycloak `
          -ExpectedExecutable $powershellPath
      } catch {
        $failures += $_.Exception.Message
      }
    }

    # The wrapper assigns itself and all descendants to a kill-on-close Job
    # Object before launching Keycloak. Only stop a Java process separately
    # when its ancestry was positively tied to this exact wrapper.
    if ($keycloakJavaStartedHere -and $keycloakJava) {
      try {
        Stop-ExactStartedProcess `
          -Process $keycloakJava `
          -ExpectedExecutable $expectedJavaPath
      } catch {
        $failures += $_.Exception.Message
      }
    }
    if ($failures.Count -eq 0) {
      Remove-Item `
        -LiteralPath $keycloakJavaRecordPath `
        -Force `
        -ErrorAction SilentlyContinue
      Remove-Item `
        -LiteralPath $keycloakRecordPath `
        -Force `
        -ErrorAction SilentlyContinue
    }
  }
  if ($mailpitStartedHere -and $mailpit) {
    try {
      Stop-ExactStartedProcess `
        -Process $mailpit `
        -ExpectedExecutable ([string]$config.mailpitPath)
      Remove-Item `
        -LiteralPath $mailpitRecordPath `
        -Force `
        -ErrorAction SilentlyContinue
    } catch {
      $failures += $_.Exception.Message
    }
  }
  if ($keycloakDatabaseStartedHere) {
    try {
      Stop-LocalPostgresForRollback `
        -Name "Keycloak" `
        -DataDirectory ([string]$config.keycloakData)
    } catch {
      $failures += $_.Exception.Message
    }
  }
  if ($accountsStartedHere) {
    try {
      Stop-LocalPostgresForRollback `
        -Name "Codevalanche Accounts" `
        -DataDirectory ([string]$config.accountsData)
    } catch {
      $failures += $_.Exception.Message
    }
  }
  return $failures
}

  try {
    Start-LocalPostgres `
      -Name "Codevalanche Accounts" `
      -DataDirectory ([string]$config.accountsData) `
      -Port ([int]$config.accountsPort) `
      -LogPath (Join-Path $logsDir "accounts-postgres.log") `
      -StartedHere ([ref]$accountsStartedHere)
    Start-LocalPostgres `
      -Name "Keycloak" `
      -DataDirectory ([string]$config.keycloakData) `
      -Port ([int]$config.keycloakDatabasePort) `
      -LogPath (Join-Path $logsDir "keycloak-postgres.log") `
      -StartedHere ([ref]$keycloakDatabaseStartedHere)

    $mailpitUiListening = Test-LoopbackListener -Port ([int]$config.mailpitUiPort)
    $mailpitSmtpListening = Test-LoopbackListener -Port ([int]$config.mailpitSmtpPort)
    if (-not $mailpitUiListening -and -not $mailpitSmtpListening) {
      $mailpitEnvironmentNames = @(
        "MP_UI_BIND_ADDR",
        "MP_SMTP_BIND_ADDR",
        "MP_DATABASE",
        "MP_DISABLE_VERSION_CHECK",
        "MP_UI_AUTH",
        "MP_UI_AUTH_FILE",
        "MP_UI_TLS_CERT",
        "MP_UI_TLS_KEY",
        "MP_SEND_API_AUTH",
        "MP_SEND_API_AUTH_FILE",
        "MP_SEND_API_AUTH_ACCEPT_ANY"
      )
      $previousMailpitEnvironment = @{}
      foreach ($environmentName in $mailpitEnvironmentNames) {
        $previousMailpitEnvironment[$environmentName] = (
          [Environment]::GetEnvironmentVariable($environmentName, "Process")
        )
      }
      try {
        $env:MP_UI_BIND_ADDR = "127.0.0.1:$($config.mailpitUiPort)"
        $env:MP_SMTP_BIND_ADDR = "127.0.0.1:$($config.mailpitSmtpPort)"
        $env:MP_DATABASE = Join-Path $config.installRoot "data\mailpit.db"
        $env:MP_DISABLE_VERSION_CHECK = "true"
        $env:MP_UI_AUTH = $null
        $env:MP_UI_AUTH_FILE = $mailpitUiAuthFile
        $env:MP_UI_TLS_CERT = [string]$config.tlsCert
        $env:MP_UI_TLS_KEY = [string]$config.tlsKey
        $env:MP_SEND_API_AUTH = $null
        $env:MP_SEND_API_AUTH_FILE = $null
        $env:MP_SEND_API_AUTH_ACCEPT_ANY = "false"
        $mailpit = Start-Process `
          -FilePath ([string]$config.mailpitPath) `
          -WindowStyle Hidden `
          -RedirectStandardOutput (Join-Path $logsDir "mailpit.stdout.log") `
          -RedirectStandardError (Join-Path $logsDir "mailpit.stderr.log") `
          -PassThru
        $mailpitStartedHere = $true
        Write-ProcessIdentity `
          -RecordPath $mailpitRecordPath `
          -Process $mailpit `
          -ExpectedExecutable ([string]$config.mailpitPath)
      } finally {
        foreach ($environmentName in $mailpitEnvironmentNames) {
          [Environment]::SetEnvironmentVariable(
            $environmentName,
            $previousMailpitEnvironment[$environmentName],
            "Process"
          )
        }
      }
      $mailpitReady = $false
      for ($attempt = 1; $attempt -le 30; $attempt++) {
        if (Test-MailpitReady) {
          $mailpitReady = $true
          break
        }
        Start-Sleep -Milliseconds 500
      }
      if (-not $mailpitReady) {
        throw "Mailpit did not expose healthy HTTPS UI and SMTP loopback listeners"
      }
    } elseif ($mailpitUiListening -and $mailpitSmtpListening) {
      $mailpit = Get-RecordedExactProcess `
        -RecordPath $mailpitRecordPath `
        -ExpectedExecutable ([string]$config.mailpitPath)
      if (-not $mailpit -or -not (Test-MailpitReady)) {
        throw "Mailpit ports are occupied by an incomplete or unowned local process"
      }
      Write-Host "The recorded Mailpit process is already healthy."
    } else {
      throw "Mailpit has only one of its required ports available"
    }
    Assert-MailpitContainment -Process $mailpit

    $keycloakPortListeners = @(
      Get-NetTCPConnection `
        -LocalPort ([int]$config.keycloakPort) `
        -State Listen `
        -ErrorAction SilentlyContinue
    )
    if ($keycloakPortListeners.Count -eq 0) {
      foreach ($reservedKeycloakPort in @(
        9000,
        [int]$config.keycloakProcessIdPort
      )) {
        if (Get-NetTCPConnection `
          -LocalPort $reservedKeycloakPort `
          -State Listen `
          -ErrorAction SilentlyContinue) {
          throw "Reserved Keycloak port $reservedKeycloakPort is already occupied"
        }
      }
      $keycloakEnvironmentNames = @(
        "JAVA_HOME",
        "PATH",
        "KEYCLOAK_HOME",
        "CODEVALANCHE_DEV_TLS_CERT_FILE",
        "CODEVALANCHE_DEV_TLS_KEY_FILE",
        "CODEVALANCHE_DEV_KEYCLOAK_BASE_URL",
        "CODEVALANCHE_DEV_SMTP_HOST",
        "CODEVALANCHE_DEV_SMTP_PORT",
        "CODEVALANCHE_DEV_GOOGLE_IDP_CLIENT_ID",
        "CODEVALANCHE_DEV_GOOGLE_IDP_CLIENT_SECRET",
        "CODEVALANCHE_DEV_GITHUB_IDP_CLIENT_ID",
        "CODEVALANCHE_DEV_GITHUB_IDP_CLIENT_SECRET",
        "CODEVALANCHE_DEV_APPLE_IDP_CLIENT_ID",
        "CODEVALANCHE_DEV_APPLE_IDP_CLIENT_SECRET",
        "KC_DB_URL",
        "KC_DB_USERNAME",
        "KC_DB_PASSWORD",
        "KC_BOOTSTRAP_ADMIN_USERNAME",
        "KC_BOOTSTRAP_ADMIN_PASSWORD",
        "JAVA_OPTS_APPEND"
      )
      $previousKeycloakEnvironment = @{}
      foreach ($environmentName in $keycloakEnvironmentNames) {
        $previousKeycloakEnvironment[$environmentName] = (
          [Environment]::GetEnvironmentVariable($environmentName, "Process")
        )
      }
      try {
        $env:JAVA_HOME = [string]$config.javaHome
        $env:PATH = (
          "$(Join-Path $config.javaHome 'bin');" +
          "$(Join-Path $config.postgresHome 'bin');$env:PATH"
        )
        $env:KEYCLOAK_HOME = [string]$config.keycloakHome
        $env:CODEVALANCHE_DEV_TLS_CERT_FILE = [string]$config.tlsCert
        $env:CODEVALANCHE_DEV_TLS_KEY_FILE = [string]$config.tlsKey
        $env:CODEVALANCHE_DEV_KEYCLOAK_BASE_URL = [string]$config.keycloakBaseUrl
        $env:CODEVALANCHE_DEV_SMTP_HOST = "127.0.0.1"
        $env:CODEVALANCHE_DEV_SMTP_PORT = [string]$config.mailpitSmtpPort
        # Feed operator-declared broker credentials to the Keycloak process so
        # a fresh realm import enables the matching identity providers. Only
        # complete pairs are exported; partial entries stay inert.
        foreach ($brokerEnvironmentName in @("GOOGLE", "GITHUB", "APPLE")) {
          $brokerKey = $brokerEnvironmentName.ToLowerInvariant()
          $brokerClientId = Resolve-BrokerCredential `
            -Broker $brokerKey `
            -Property "clientId" `
            -EnvironmentName "CODEVALANCHE_DEV_${brokerEnvironmentName}_IDP_CLIENT_ID"
          $brokerClientSecret = Resolve-BrokerCredential `
            -Broker $brokerKey `
            -Property "clientSecret" `
            -EnvironmentName "CODEVALANCHE_DEV_${brokerEnvironmentName}_IDP_CLIENT_SECRET"
          if ($brokerClientId -and $brokerClientSecret) {
            [Environment]::SetEnvironmentVariable(
              "CODEVALANCHE_DEV_${brokerEnvironmentName}_IDP_CLIENT_ID",
              $brokerClientId,
              "Process"
            )
            [Environment]::SetEnvironmentVariable(
              "CODEVALANCHE_DEV_${brokerEnvironmentName}_IDP_CLIENT_SECRET",
              $brokerClientSecret,
              "Process"
            )
          }
        }
        $env:KC_DB_URL = (
          "jdbc:postgresql://127.0.0.1:" +
          "$($config.keycloakDatabasePort)/keycloak"
        )
        $env:KC_DB_USERNAME = "creator_keycloak"
        $env:KC_DB_PASSWORD = [string]$secrets.keycloakDbPassword
        if ($realmMigrationRequired) {
          $env:KC_BOOTSTRAP_ADMIN_USERNAME = (
            [string]$secrets.keycloakBootstrapAdminUsername
          )
          $env:KC_BOOTSTRAP_ADMIN_PASSWORD = (
            [string]$secrets.keycloakBootstrapAdminPassword
          )
        } else {
          $env:KC_BOOTSTRAP_ADMIN_USERNAME = $null
          $env:KC_BOOTSTRAP_ADMIN_PASSWORD = $null
        }
        $env:JAVA_OPTS_APPEND = (
          "-DCoreEnvironmentBean.socketProcessIdPort=" +
          "$($config.keycloakProcessIdPort)"
        )
        $keycloak = Start-Process `
          -FilePath $powershellPath `
          -ArgumentList (
            "-NoProfile -NonInteractive -ExecutionPolicy Bypass " +
            "-EncodedCommand $keycloakEncodedCommand"
          ) `
          -WindowStyle Hidden `
          -RedirectStandardOutput (Join-Path $logsDir "keycloak.stdout.log") `
          -RedirectStandardError (Join-Path $logsDir "keycloak.stderr.log") `
          -PassThru
        $keycloakStartedHere = $true
        Write-ProcessIdentity `
          -RecordPath $keycloakRecordPath `
          -Process $keycloak `
          -ExpectedExecutable $powershellPath
      } finally {
        foreach ($environmentName in $keycloakEnvironmentNames) {
          [Environment]::SetEnvironmentVariable(
            $environmentName,
            $previousKeycloakEnvironment[$environmentName],
            "Process"
          )
        }
      }
    } else {
      Write-Host "Keycloak is already listening on $($config.keycloakPort)."
    }

    $discoveryUrl = (
      "$($config.keycloakBaseUrl)/realms/creator/" +
      ".well-known/openid-configuration"
    )
    $ready = $false
    $readinessDeadline = [DateTimeOffset]::UtcNow.AddSeconds(120)
    while ([DateTimeOffset]::UtcNow -lt $readinessDeadline) {
      if ($keycloakStartedHere -and $keycloak -and $keycloak.HasExited) {
        throw "Keycloak wrapper exited before readiness"
      }
      try {
        $discovery = Invoke-RestMethod -Uri $discoveryUrl -TimeoutSec 3
        if ($discovery.issuer -eq "$($config.keycloakBaseUrl)/realms/creator") {
          $ready = $true
          break
        }
      } catch {
        # The bounded readiness loop reports one sanitized error after timeout.
      }
      if ([DateTimeOffset]::UtcNow -lt $readinessDeadline) {
        Start-Sleep -Milliseconds 500
      }
    }
    if (-not $ready) {
      throw "Keycloak did not become ready; inspect the local Keycloak error log"
    }

    $httpsPortConnections = @(
      Get-NetTCPConnection `
        -LocalPort ([int]$config.keycloakPort) `
        -State Listen `
        -ErrorAction SilentlyContinue
    )
    $httpsOwnerIds = @(
      $httpsPortConnections |
        Select-Object -ExpandProperty OwningProcess -Unique
    )
    if ($httpsOwnerIds.Count -ne 1) {
      throw "Keycloak HTTPS listener does not have one exact owner"
    }
    $keycloakJavaOwnerId = [int]$httpsOwnerIds[0]
    $keycloakJavaCim = Get-CimInstance `
      Win32_Process `
      -Filter "ProcessId = $keycloakJavaOwnerId" `
      -ErrorAction Stop
    if (-not $keycloakJavaCim.ExecutablePath -or
        -not $keycloakJavaCim.CommandLine -or
        -not $keycloakJavaCim.CommandLine.Contains([string]$config.keycloakHome) -or
        -not (
          [System.IO.Path]::GetFullPath($keycloakJavaCim.ExecutablePath).Equals(
            [System.IO.Path]::GetFullPath($expectedJavaPath),
            [System.StringComparison]::OrdinalIgnoreCase
          )
        )) {
      throw "Keycloak HTTPS is not owned by the provisioned Java process"
    }
    $keycloakJava = Get-Process -Id $keycloakJavaOwnerId -ErrorAction Stop
    if ($keycloakStartedHere) {
      if (-not $keycloak -or -not (
        Test-ProcessDescendsFrom `
          -ProcessId $keycloakJava.Id `
          -ExpectedAncestor $keycloak
      )) {
        throw "New Keycloak Java process is not a descendant of this exact wrapper"
      }
      $keycloakJavaStartedHere = $true
      Write-ProcessIdentity `
        -RecordPath $keycloakJavaRecordPath `
        -Process $keycloakJava `
        -ExpectedExecutable $expectedJavaPath
    } else {
      $recordedKeycloakJava = Get-RecordedExactProcess `
        -RecordPath $keycloakJavaRecordPath `
        -ExpectedExecutable $expectedJavaPath `
        -ExpectedCommandFragment ([string]$config.keycloakHome)
      if (-not $recordedKeycloakJava -or
          $recordedKeycloakJava.Id -ne $keycloakJava.Id) {
        throw "Keycloak is ready but is not owned by this provisioned local stack"
      }
    }

    $keycloakListeners = @(
      Get-NetTCPConnection `
        -OwningProcess $keycloakJava.Id `
        -State Listen `
        -ErrorAction SilentlyContinue
    )
    $managementPortConnections = @(
      Get-NetTCPConnection `
        -LocalPort 9000 `
        -State Listen `
        -ErrorAction SilentlyContinue
    )
    $processIdPortConnections = @(
      Get-NetTCPConnection `
        -LocalPort ([int]$config.keycloakProcessIdPort) `
        -State Listen `
        -ErrorAction SilentlyContinue
    )
    $managementOwnerIds = @(
      $managementPortConnections |
        Select-Object -ExpandProperty OwningProcess -Unique
    )
    $unexpectedManagementOwner = (
      $managementOwnerIds.Count -ne 1 -or
      [int]$managementOwnerIds[0] -ne $keycloakJava.Id -or
      [bool](
        $managementPortConnections |
          Where-Object LocalAddress -notin @("127.0.0.1", "::1") |
          Select-Object -First 1
      )
    )
    $processIdOwnerIds = @(
      $processIdPortConnections |
        Select-Object -ExpandProperty OwningProcess -Unique
    )
    $unexpectedProcessIdOwner = (
      $processIdOwnerIds.Count -ne 1 -or
      [int]$processIdOwnerIds[0] -ne $keycloakJava.Id -or
      [bool](
        $processIdPortConnections |
          Where-Object LocalAddress -notin @("127.0.0.1", "::1") |
          Select-Object -First 1
      )
    )
    $expectedHttpsListener = $keycloakListeners |
      Where-Object {
        $_.LocalPort -eq [int]$config.keycloakPort -and
        $_.LocalAddress -in @("127.0.0.1", "::1")
      } |
      Select-Object -First 1
    $expectedManagementListener = $keycloakListeners |
      Where-Object {
        $_.LocalPort -eq 9000 -and
        $_.LocalAddress -in @("127.0.0.1", "::1")
      } |
      Select-Object -First 1
    $expectedProcessIdListener = $keycloakListeners |
      Where-Object {
        $_.LocalPort -eq [int]$config.keycloakProcessIdPort -and
        $_.LocalAddress -in @("127.0.0.1", "::1")
      } |
      Select-Object -First 1
    $unexpectedKeycloakListener = $keycloakListeners |
      Where-Object {
        $_.LocalAddress -notin @("127.0.0.1", "::1") -or
        $_.LocalPort -in @(8080, 7800, 57800) -or
        $_.LocalPort -notin @(
          [int]$config.keycloakPort,
          9000,
          [int]$config.keycloakProcessIdPort
        )
      } |
      Select-Object -First 1
    if (-not $expectedHttpsListener -or
        -not $expectedManagementListener -or
        -not $expectedProcessIdListener -or
        $unexpectedManagementOwner -or
        $unexpectedProcessIdOwner -or
        $unexpectedKeycloakListener) {
      $listenerSummary = (
        $keycloakListeners |
          Sort-Object LocalPort, LocalAddress |
          ForEach-Object {
            "$($_.LocalAddress):$($_.LocalPort)/pid=$($_.OwningProcess)"
          }
      ) -join ","
      $managementSummary = (
        $managementPortConnections |
          Sort-Object LocalAddress |
          ForEach-Object {
            "$($_.LocalAddress):$($_.LocalPort)/pid=$($_.OwningProcess)"
          }
      ) -join ","
      $processIdSummary = (
        $processIdPortConnections |
          Sort-Object LocalAddress |
          ForEach-Object {
            "$($_.LocalAddress):$($_.LocalPort)/pid=$($_.OwningProcess)"
          }
      ) -join ","
      throw (
        "Keycloak listener containment failed. Java listeners=[$listenerSummary] " +
        "management-port listeners=[$managementSummary] " +
        "process-id listeners=[$processIdSummary]"
      )
    }

    if ($realmMigrationRequired) {
      Sync-CodevalancheKeycloakIosClient
      Sync-CodevalancheKeycloakClientScopes
      Sync-CodevalancheKeycloakRealmExperience
      Write-KeycloakRealmMigrationState
      $realmMigrationRequired = $false
    }

    # Keycloak readiness can take up to two minutes. Revalidate every earlier
    # dependency immediately before reporting the complete stack as ready.
    Assert-PostgresListener `
      -Name "Codevalanche Accounts" `
      -DataDirectory ([string]$config.accountsData) `
      -Port ([int]$config.accountsPort)
    Assert-PostgresListener `
      -Name "Keycloak" `
      -DataDirectory ([string]$config.keycloakData) `
      -Port ([int]$config.keycloakDatabasePort)
    if (-not (Test-MailpitReady)) {
      throw "Mailpit became unavailable before final stack readiness"
    }
    Assert-MailpitContainment -Process $mailpit

    try {
      $keycloakHealth = Invoke-RestMethod `
        -Uri "https://127.0.0.1:9000/health/ready" `
        -TimeoutSec 3
      if ($keycloakHealth.status -ne "UP") {
        throw "unexpected management health status"
      }
    } catch {
      throw "Keycloak management health endpoint is not ready over local HTTPS"
    }

    Write-Host ""
    Write-Host "Codevalanche local accounts stack is ready."
    Write-Host "OIDC issuer: $($config.keycloakBaseUrl)/realms/creator"
    Write-Host "Verification inbox: $($config.mailpitUiBaseUrl)"
    Write-Host "Codevalanche database: 127.0.0.1:$($config.accountsPort)/creator_accounts"
  } catch {
    $startError = $_
    $rollbackFailures = @(Rollback-StartedComponents)
    if ($rollbackFailures.Count -gt 0) {
      throw (
        "$($startError.Exception.Message) Rollback also reported: " +
        ($rollbackFailures -join "; ")
      )
    }
    throw $startError
  }
} finally {
  if ($lifecycleLockAcquired) {
    $lifecycleMutex.ReleaseMutex()
  }
  $lifecycleMutex.Dispose()
}
