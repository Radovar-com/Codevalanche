# Upgrades an existing Codevalanche Accounts local installation in place.
# The upgrade is intentionally fail-closed and never prints generated secrets.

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

function New-RandomSecret {
  $bytes = New-Object byte[] 32
  $generator = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try {
    $generator.GetBytes($bytes)
  } finally {
    $generator.Dispose()
  }
  return [Convert]::ToBase64String($bytes).
    TrimEnd("=").
    Replace("+", "-").
    Replace("/", "_")
}

function Protect-CodevalanchePath {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [Parameter(Mandatory = $true)][bool]$Directory
  )
  # Use a fresh DACL so File.Replace cannot make us round-trip a SACL. Writing
  # audit rules requires SeSecurityPrivilege and must not be needed for upgrades.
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

function Write-AtomicProtectedText {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [Parameter(Mandatory = $true)][AllowEmptyString()][string]$Value
  )
  $destination = Assert-PathWithinInstallRoot -Path $Path
  $directory = Split-Path -Parent $destination
  if (-not (Test-Path -LiteralPath $directory -PathType Container)) {
    throw "Protected destination directory does not exist: $directory"
  }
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
              [System.IO.File]::Replace(
                $backup,
                $destination,
                $null,
                $true
              )
            } else {
              Move-Item -LiteralPath $backup -Destination $destination
            }
            Protect-CodevalanchePath -Path $destination -Directory $false
          } catch {
            throw (
              "$($replaceError.Exception.Message) The protected backup was " +
              "preserved because destination recovery also failed: $backup"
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
      # A failed recovery must keep the only known-good copy, protected and
      # explicitly named in the thrown error for operator recovery.
      Protect-CodevalanchePath -Path $backup -Directory $false
    }
  }
}

function Set-JsonProperty {
  param(
    [Parameter(Mandatory = $true)][psobject]$Object,
    [Parameter(Mandatory = $true)][string]$Name,
    $Value
  )
  if ($Object.PSObject.Properties.Name -contains $Name) {
    $Object.$Name = $Value
  } else {
    $Object | Add-Member -NotePropertyName $Name -NotePropertyValue $Value
  }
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
  $configVersion = 0
  if (-not ($config.PSObject.Properties.Name -contains "version") -or
      -not [int]::TryParse([string]$config.version, [ref]$configVersion)) {
    throw "Local infrastructure config version is invalid"
  }
  $supportedConfigVersions = @(1, 2, 3, 4, 5)
  if ($configVersion -gt 5) {
    throw "Local infrastructure config is newer than this upgrader supports"
  }
  if ($configVersion -notin $supportedConfigVersions) {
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
    "keycloakBaseUrl",
    "keycloakPort",
    "mailpitPath",
    "mailpitSmtpPort",
    "mailpitUiPort",
    "tlsCert",
    "tlsKey",
    "secretsPath",
    "desktopEnvPath"
  )) {
    if (-not ($config.PSObject.Properties.Name -contains $requiredConfigProperty) -or
        [string]::IsNullOrWhiteSpace([string]$config.$requiredConfigProperty)) {
      throw "Local infrastructure config is missing $requiredConfigProperty"
    }
  }
  if (-not $config.installRoot -or -not (
    [System.IO.Path]::GetFullPath([string]$config.installRoot).Equals(
      $installRootFull,
      [System.StringComparison]::OrdinalIgnoreCase
    )
  )) {
    throw "Local infrastructure config installRoot does not match the requested install"
  }
  foreach ($configuredPortName in @(
    "accountsPort",
    "keycloakDatabasePort",
    "keycloakPort",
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
  $keycloakUri = [Uri]([string]$config.keycloakBaseUrl)
  if (-not $keycloakUri.IsAbsoluteUri -or
      $keycloakUri.Scheme -ne "https" -or
      $keycloakUri.Host -ne "localhost" -or
      $keycloakUri.Port -ne [int]$config.keycloakPort -or
      $keycloakUri.AbsolutePath -ne "/" -or
      -not [string]::IsNullOrEmpty($keycloakUri.UserInfo) -or
      -not [string]::IsNullOrEmpty($keycloakUri.Query) -or
      -not [string]::IsNullOrEmpty($keycloakUri.Fragment)) {
    throw "Keycloak base URL must be the configured local HTTPS origin"
  }
  $secretsPath = Assert-PathWithinInstallRoot -Path ([string]$config.secretsPath)
  if (-not (Test-Path -LiteralPath $secretsPath -PathType Leaf)) {
    throw "Local infrastructure secrets file is missing"
  }

  $ports = @(
    [int]$config.accountsPort,
    [int]$config.keycloakDatabasePort,
    [int]$config.keycloakPort,
    [int]$config.mailpitSmtpPort,
    [int]$config.mailpitUiPort
  ) | Select-Object -Unique
  foreach ($port in $ports) {
    if (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) {
      throw "Stop the Codevalanche local accounts stack before upgrading (port $port is active)"
    }
  }

  $secrets = Get-Content -LiteralPath $secretsPath -Raw | ConvertFrom-Json
  foreach ($requiredSecretProperty in @(
    "accountsPostgresPassword",
    "codevalancheOwnerPassword",
    "codevalancheAppPassword",
    "codevalancheMaintenancePassword",
    "keycloakPostgresPassword",
    "keycloakDbPassword",
    "keycloakBootstrapAdminUsername",
    "keycloakBootstrapAdminPassword"
  )) {
    if (-not ($secrets.PSObject.Properties.Name -contains $requiredSecretProperty) -or
        [string]::IsNullOrWhiteSpace([string]$secrets.$requiredSecretProperty)) {
      throw "Local infrastructure secrets are missing $requiredSecretProperty"
    }
  }
  $mailpitUiUsername = if (
    $secrets.PSObject.Properties.Name -contains "mailpitUiUsername" -and
    -not [string]::IsNullOrWhiteSpace([string]$secrets.mailpitUiUsername)
  ) {
    [string]$secrets.mailpitUiUsername
  } else {
    "creator-local"
  }
  $mailpitUiPassword = if (
    $secrets.PSObject.Properties.Name -contains "mailpitUiPassword" -and
    -not [string]::IsNullOrWhiteSpace([string]$secrets.mailpitUiPassword)
  ) {
    [string]$secrets.mailpitUiPassword
  } else {
    New-RandomSecret
  }
  if ($mailpitUiUsername.Contains(":") -or $mailpitUiPassword.Contains(":")) {
    throw "Mailpit local UI credentials contain an unsupported colon"
  }

  Set-JsonProperty `
    -Object $secrets `
    -Name "mailpitUiUsername" `
    -Value $mailpitUiUsername
  Set-JsonProperty `
    -Object $secrets `
    -Name "mailpitUiPassword" `
    -Value $mailpitUiPassword

  $secretsDirectory = Split-Path -Parent $secretsPath
  $mailpitUiAuthFile = Join-Path $secretsDirectory "mailpit-ui.htpasswd"
  Write-AtomicProtectedText `
    -Path $mailpitUiAuthFile `
    -Value ("${mailpitUiUsername}:$mailpitUiPassword" + [Environment]::NewLine)
  Write-AtomicProtectedText `
    -Path $secretsPath `
    -Value ($secrets | ConvertTo-Json -Depth 5)

  $configuredRealmVersion = 0
  if ($config.PSObject.Properties.Name -contains "keycloakRealmConfigVersion") {
    if (-not [int]::TryParse(
      [string]$config.keycloakRealmConfigVersion,
      [ref]$configuredRealmVersion
    ) -or $configuredRealmVersion -lt 1) {
      throw "Keycloak realm config version is invalid"
    }
    if ($configuredRealmVersion -gt 1) {
      throw "Keycloak realm config is newer than this upgrader supports"
    }
  }
  $stateDirectory = Join-Path $installRootFull "state"
  if (-not (Test-Path -LiteralPath $stateDirectory -PathType Container)) {
    New-Item -ItemType Directory -Path $stateDirectory | Out-Null
  }
  Protect-CodevalanchePath -Path $stateDirectory -Directory $true
  $keycloakRealmStatePath = Assert-PathWithinInstallRoot -Path (
    Join-Path $stateDirectory "keycloak-realm-config.json"
  )

  Set-JsonProperty -Object $config -Name "version" -Value 5
  Set-JsonProperty `
    -Object $config `
    -Name "keycloakProcessIdPort" `
    -Value 9001
  if (
    $config.PSObject.Properties.Name -contains
      "keycloakTransactionStatusPort"
  ) {
    $config.PSObject.Properties.Remove("keycloakTransactionStatusPort")
  }
  Set-JsonProperty `
    -Object $config `
    -Name "mailpitUiAuthFile" `
    -Value $mailpitUiAuthFile
  Set-JsonProperty `
    -Object $config `
    -Name "mailpitUiBaseUrl" `
    -Value "https://localhost:$([int]$config.mailpitUiPort)"
  Set-JsonProperty `
    -Object $config `
    -Name "keycloakRealmConfigVersion" `
    -Value 1
  Set-JsonProperty `
    -Object $config `
    -Name "keycloakRealmStatePath" `
    -Value $keycloakRealmStatePath
  Write-AtomicProtectedText `
    -Path $configPath `
    -Value ($config | ConvertTo-Json -Depth 5)

  Write-Host "Codevalanche local accounts infrastructure upgraded to config version 5."
  Write-Host "Mailpit UI/API now requires HTTPS and local credentials."
  Write-Host "No secret was printed."
} finally {
  if ($lifecycleLockAcquired) {
    $lifecycleMutex.ReleaseMutex()
  }
  $lifecycleMutex.Dispose()
}
