# One-time portable Codevalanche Accounts infrastructure setup for Windows.
#
# Installs pinned, SHA-256-verified tools under the current user's LocalAppData,
# initializes TWO PostgreSQL 16 clusters, provisions the exact database
# contracts, and creates a locally trusted HTTPS certificate for Keycloak.
# Nothing is uploaded, published, or installed as a Windows service.

[CmdletBinding()]
param(
  [string]$InstallRoot = (
    Join-Path $env:LOCALAPPDATA "Codevalanche\AccountsInfra"
  ),
  [switch]$PreserveFailedSetup,
  [string]$ArtifactCacheRoot
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

$lifecycleMutex = New-Object System.Threading.Mutex(
  $false,
  "Local\CodevalancheAccountsInfrastructureLifecycleV1"
)
$lifecycleLockAcquired = $false
$stagingRootCreated = $false
$stagingRenamed = $false
$setupCommitted = $false
$rootCaAddedToWindowsTrust = $false
$rootCaThumbprint = ""
$installRootFull = ""
$installParent = ""
$setupEnvironmentNames = @(
  "JAVA_HOME",
  "PATH",
  "CAROOT",
  "CODEVALANCHE_LOCAL_SECRETS_FILE",
  "CODEVALANCHE_LOCAL_ACCOUNTS_PG_PORT",
  "CODEVALANCHE_LOCAL_KEYCLOAK_PG_PORT"
)
$previousSetupEnvironment = @{}
foreach ($environmentName in $setupEnvironmentNames) {
  $previousSetupEnvironment[$environmentName] = (
    [Environment]::GetEnvironmentVariable($environmentName, "Process")
  )
}

try {
  try {
    $lifecycleLockAcquired = $lifecycleMutex.WaitOne(0)
  } catch [System.Threading.AbandonedMutexException] {
    $lifecycleLockAcquired = $true
  }
  if (-not $lifecycleLockAcquired) {
    throw "Another Codevalanche accounts setup/start/stop operation is already running"
  }

$repoRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot ".."))
$finalInstallRootFull = [System.IO.Path]::GetFullPath($InstallRoot)
$finalManifestPath = Join-Path $finalInstallRootFull "install-manifest.json"

if (Test-Path -LiteralPath $finalManifestPath) {
  throw "Codevalanche local accounts infrastructure is already installed at $finalInstallRootFull"
}
if (Test-Path -LiteralPath $finalInstallRootFull) {
  throw "Refusing to overwrite an existing install root: $finalInstallRootFull"
}

foreach ($port in @(5432, 5433, 8443, 9000, 9001, 1025, 8025)) {
  if (Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue) {
    throw "Required local port $port is already in use"
  }
}

$nodeCommand = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $nodeCommand) {
  throw "Node.js 24+ is required before Codevalanche local accounts setup"
}
Push-Location $repoRoot
try {
  & $nodeCommand.Source -e (
    "const major=Number(process.versions.node.split('.')[0]);" +
    "if(!Number.isSafeInteger(major)||major<24)process.exit(2);" +
    "require.resolve('pg');"
  )
  if ($LASTEXITCODE -ne 0) {
    throw "Node.js 24+ and the repository pg dependency are required before setup"
  }
} finally {
  Pop-Location
}

$installParent = Split-Path -Parent $finalInstallRootFull
$installLeaf = Split-Path -Leaf $finalInstallRootFull
New-Item -ItemType Directory -Path $installParent -Force | Out-Null
$installRootFull = Join-Path $installParent (
  ".$installLeaf.staging-$([Guid]::NewGuid().ToString('N'))"
)
$manifestPath = Join-Path $installRootFull "install-manifest.json"

function New-RandomSecret {
  $bytes = New-Object byte[] 32
  $generator = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try {
    $generator.GetBytes($bytes)
  } finally {
    $generator.Dispose()
  }
  return [Convert]::ToBase64String($bytes).TrimEnd("=").Replace("+", "-").Replace("/", "_")
}

function Write-Utf8NoBom {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [Parameter(Mandatory = $true)][AllowEmptyString()][string]$Value
  )
  $encoding = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($Path, $Value, $encoding)
}

function Protect-CodevalanchePath {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [Parameter(Mandatory = $true)][bool]$Directory
  )
  # Build a fresh DACL instead of round-tripping the file's complete security
  # descriptor. File.Replace can preserve audit data (SACL) whose reapplication
  # requires SeSecurityPrivilege even for the owning interactive user.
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
  $propagation = [System.Security.AccessControl.PropagationFlags]::None
  $allow = [System.Security.AccessControl.AccessControlType]::Allow
  $fullControl = [System.Security.AccessControl.FileSystemRights]::FullControl
  $identities = @(
    [System.Security.Principal.WindowsIdentity]::GetCurrent().User,
    [System.Security.Principal.SecurityIdentifier]"S-1-5-18",
    [System.Security.Principal.SecurityIdentifier]"S-1-5-32-544"
  )
  foreach ($identity in $identities) {
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
      $identity,
      $fullControl,
      $inheritance,
      $propagation,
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

function Get-VerifiedArtifact {
  param(
    [Parameter(Mandatory = $true)][string]$Name,
    [Parameter(Mandatory = $true)][string]$Url,
    [Parameter(Mandatory = $true)][string]$Sha256,
    [string]$KnownCachePath
  )
  $destination = Join-Path $downloadsDir $Name
  if ($ArtifactCacheRoot) {
    $cachedArtifact = Join-Path $ArtifactCacheRoot $Name
    if (Test-Path -LiteralPath $cachedArtifact -PathType Leaf) { $KnownCachePath = $cachedArtifact }
  }
  if (-not (Test-Path -LiteralPath $destination -PathType Leaf)) {
    if ($KnownCachePath -and (Test-Path -LiteralPath $KnownCachePath -PathType Leaf)) {
      Copy-Item -LiteralPath $KnownCachePath -Destination $destination
    } else {
      Write-Host "Downloading $Name..."
      & curl.exe -L --fail --show-error --output $destination $Url
      if ($LASTEXITCODE -ne 0) {
        throw "Download failed for $Name"
      }
    }
  }
  $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $destination).Hash.ToLowerInvariant()
  if ($actual -ne $Sha256.ToLowerInvariant()) {
    throw "SHA-256 mismatch for $Name (expected $Sha256, received $actual)"
  }
  return $destination
}

function Invoke-Checked {
  param(
    [Parameter(Mandatory = $true)][scriptblock]$Command,
    [Parameter(Mandatory = $true)][string]$Failure
  )
  & $Command
  if ($LASTEXITCODE -ne 0) {
    throw $Failure
  }
}

function Stop-LocalPostgres {
  param([string]$DataDirectory)
  if (Test-Path -LiteralPath (Join-Path $DataDirectory "postmaster.pid")) {
    & $pgCtl -D $DataDirectory -m fast stop | Out-Null
    return $LASTEXITCODE -eq 0
  }
  return $true
}

New-Item -ItemType Directory -Path $installRootFull | Out-Null
$stagingRootCreated = $true
Protect-CodevalanchePath -Path $installRootFull -Directory $true
$downloadsDir = Join-Path $installRootFull "downloads"
$toolsDir = Join-Path $installRootFull "tools"
$dataDir = Join-Path $installRootFull "data"
$logsDir = Join-Path $installRootFull "logs"
$secretsDir = Join-Path $installRootFull "secrets"
$pkiDir = Join-Path $installRootFull "pki"
$stateDir = Join-Path $installRootFull "state"
foreach ($directory in @(
  $downloadsDir,
  $toolsDir,
  $dataDir,
  $logsDir,
  $secretsDir,
  $pkiDir,
  $stateDir
)) {
  New-Item -ItemType Directory -Path $directory | Out-Null
}
Protect-CodevalanchePath -Path $dataDir -Directory $true
Protect-CodevalanchePath -Path $logsDir -Directory $true
Protect-CodevalanchePath -Path $secretsDir -Directory $true
Protect-CodevalanchePath -Path $pkiDir -Directory $true
Protect-CodevalanchePath -Path $stateDir -Directory $true

$postgresArchive = Get-VerifiedArtifact `
  -Name "postgresql-16.14-2-windows-x64-binaries.zip" `
  -Url "https://get.enterprisedb.com/postgresql/postgresql-16.14-2-windows-x64-binaries.zip" `
  -Sha256 "8a7f54c1968d5d49bdcd3f66b1291f736c74b8cb6a26e9874771fcc7837dbf38" `
  -KnownCachePath (Join-Path $env:TEMP "postgresql-16.14-2-windows-x64-binaries.zip")
$jdkArchive = Get-VerifiedArtifact `
  -Name "OpenJDK21U-jdk_x64_windows_hotspot_21.0.12_8.zip" `
  -Url "https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.12%2B8/OpenJDK21U-jdk_x64_windows_hotspot_21.0.12_8.zip" `
  -Sha256 "9ba963ee2371874a74185d18bc7bb2ab9407df7683300855ed7606e0662321d0"
$keycloakArchive = Get-VerifiedArtifact `
  -Name "keycloak-26.7.0.zip" `
  -Url "https://github.com/keycloak/keycloak/releases/download/26.7.0/keycloak-26.7.0.zip" `
  -Sha256 "e63bd0167199c0092b8a4d22cc137e6b7a70e0089070f6f7799b1be504b69a8a"
$mailpitArchive = Get-VerifiedArtifact `
  -Name "mailpit-windows-amd64.zip" `
  -Url "https://github.com/axllent/mailpit/releases/download/v1.30.0/mailpit-windows-amd64.zip" `
  -Sha256 "f0862cb24ce52735c7d73d6a6ebe6752aea933f9deba6ccbb064ca562ee0ad98"
$mkcertExe = Get-VerifiedArtifact `
  -Name "mkcert-v1.4.4-windows-amd64.exe" `
  -Url "https://github.com/FiloSottile/mkcert/releases/download/v1.4.4/mkcert-v1.4.4-windows-amd64.exe" `
  -Sha256 "d2660b50a9ed59eada480750561c96abc2ed4c9a38c6a24d93e30e0977631398" `
  -KnownCachePath (Join-Path $env:TEMP "codevalanche-mkcert-v1.4.4-windows-amd64.exe")

Write-Host "Extracting verified tools..."
$postgresExtract = Join-Path $toolsDir "postgresql-16.14"
$jdkExtract = Join-Path $toolsDir "jdk-21.0.12"
$keycloakExtract = Join-Path $toolsDir "keycloak-26.7.0"
$mailpitExtract = Join-Path $toolsDir "mailpit-1.30.0"
Expand-Archive -LiteralPath $postgresArchive -DestinationPath $postgresExtract
Expand-Archive -LiteralPath $jdkArchive -DestinationPath $jdkExtract
Expand-Archive -LiteralPath $keycloakArchive -DestinationPath $keycloakExtract
Expand-Archive -LiteralPath $mailpitArchive -DestinationPath $mailpitExtract
Copy-Item -LiteralPath $mkcertExe -Destination (Join-Path $toolsDir "mkcert.exe")

$postgresHome = Join-Path $postgresExtract "pgsql"
$javaHome = Get-ChildItem -LiteralPath $jdkExtract -Directory |
  Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName "bin\java.exe") } |
  Select-Object -First 1 -ExpandProperty FullName
$keycloakHome = Get-ChildItem -LiteralPath $keycloakExtract -Directory |
  Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName "bin\kc.bat") } |
  Select-Object -First 1 -ExpandProperty FullName
$mailpitPath = Get-ChildItem -LiteralPath $mailpitExtract -Recurse -Filter "mailpit.exe" |
  Select-Object -First 1 -ExpandProperty FullName
$pgBin = Join-Path $postgresHome "bin"
$initdb = Join-Path $pgBin "initdb.exe"
$pgCtl = Join-Path $pgBin "pg_ctl.exe"
$psql = Join-Path $pgBin "psql.exe"
foreach ($requiredPath in @(
  $javaHome,
  $keycloakHome,
  $mailpitPath,
  $initdb,
  $pgCtl,
  $psql
)) {
  if (-not $requiredPath -or -not (Test-Path -LiteralPath $requiredPath)) {
    throw "Verified archive is missing an expected executable: $requiredPath"
  }
}

$secrets = [ordered]@{
  accountsPostgresPassword = New-RandomSecret
  codevalancheOwnerPassword = New-RandomSecret
  codevalancheAppPassword = New-RandomSecret
  codevalancheMaintenancePassword = New-RandomSecret
  keycloakPostgresPassword = New-RandomSecret
  keycloakDbPassword = New-RandomSecret
  keycloakBootstrapAdminUsername = "codevalanche-admin"
  keycloakBootstrapAdminPassword = New-RandomSecret
  mailpitUiUsername = "creator-local"
  mailpitUiPassword = New-RandomSecret
}
$secretsPath = Join-Path $secretsDir "local-secrets.json"
Write-Utf8NoBom -Path $secretsPath -Value ($secrets | ConvertTo-Json)
Protect-CodevalanchePath -Path $secretsPath -Directory $false
$mailpitUiAuthFile = Join-Path $secretsDir "mailpit-ui.htpasswd"
Write-Utf8NoBom `
  -Path $mailpitUiAuthFile `
  -Value (
    "$($secrets.mailpitUiUsername):$($secrets.mailpitUiPassword)" +
    [Environment]::NewLine
  )
Protect-CodevalanchePath -Path $mailpitUiAuthFile -Directory $false

$accountsData = Join-Path $dataDir "accounts-postgres"
$keycloakData = Join-Path $dataDir "keycloak-postgres"
$accountsPwFile = Join-Path $secretsDir "accounts-initdb.pw"
$keycloakPwFile = Join-Path $secretsDir "keycloak-initdb.pw"
Write-Utf8NoBom -Path $accountsPwFile -Value $secrets.accountsPostgresPassword
Write-Utf8NoBom -Path $keycloakPwFile -Value $secrets.keycloakPostgresPassword
Protect-CodevalanchePath -Path $accountsPwFile -Directory $false
Protect-CodevalanchePath -Path $keycloakPwFile -Directory $false

try {
  Invoke-Checked -Failure "Codevalanche Accounts initdb failed" -Command {
    & $initdb `
      -D $accountsData `
      -U postgres `
      --pwfile=$accountsPwFile `
      --auth-host=scram-sha-256 `
      --auth-local=scram-sha-256 `
      --encoding=UTF8 `
      --no-locale
  }
  Invoke-Checked -Failure "Keycloak initdb failed" -Command {
    & $initdb `
      -D $keycloakData `
      -U postgres `
      --pwfile=$keycloakPwFile `
      --auth-host=scram-sha-256 `
      --auth-local=scram-sha-256 `
      --encoding=UTF8 `
      --no-locale
  }
} finally {
  Remove-Item -LiteralPath $accountsPwFile -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $keycloakPwFile -Force -ErrorAction SilentlyContinue
}

$env:JAVA_HOME = $javaHome
$env:PATH = "$(Join-Path $javaHome 'bin');$pgBin;$env:PATH"
$env:CAROOT = Join-Path $pkiDir "ca"
$localMkcert = Join-Path $toolsDir "mkcert.exe"
$tlsCert = Join-Path $pkiDir "creator-local.crt.pem"
$tlsKey = Join-Path $pkiDir "creator-local.key.pem"
New-Item -ItemType Directory -Path $env:CAROOT | Out-Null
Protect-CodevalanchePath -Path $env:CAROOT -Directory $true
Invoke-Checked -Failure "Localhost TLS certificate generation failed" -Command {
  & $localMkcert `
    -cert-file $tlsCert `
    -key-file $tlsKey `
    localhost `
    127.0.0.1 `
    "::1"
}

$rootCaPath = Join-Path $env:CAROOT "rootCA.pem"
if (-not (Test-Path -LiteralPath $rootCaPath -PathType Leaf)) {
  throw "mkcert did not create the expected local root CA"
}
$rootCertificate = New-Object `
  System.Security.Cryptography.X509Certificates.X509Certificate2($rootCaPath)
try {
  $rootCaThumbprint = $rootCertificate.Thumbprint
} finally {
  $rootCertificate.Dispose()
}
Protect-CodevalanchePath -Path $tlsKey -Directory $false

$accountsLog = Join-Path $logsDir "accounts-postgres.log"
$keycloakDbLog = Join-Path $logsDir "keycloak-postgres.log"
$provisionError = $null
try {
  Invoke-Checked -Failure "Codevalanche Accounts PostgreSQL did not start" -Command {
    & $pgCtl `
      -D $accountsData `
      -l $accountsLog `
      -o "-p 5432 -h 127.0.0.1" `
      start
  }
  Invoke-Checked -Failure "Keycloak PostgreSQL did not start" -Command {
    & $pgCtl `
      -D $keycloakData `
      -l $keycloakDbLog `
      -o "-p 5433 -h 127.0.0.1" `
      start
  }

  $env:CODEVALANCHE_LOCAL_SECRETS_FILE = $secretsPath
  $env:CODEVALANCHE_LOCAL_ACCOUNTS_PG_PORT = "5432"
  $env:CODEVALANCHE_LOCAL_KEYCLOAK_PG_PORT = "5433"
  Invoke-Checked -Failure "Codevalanche local PostgreSQL provisioning failed" -Command {
    & node `
      --experimental-strip-types `
      --experimental-specifier-resolution=node `
      (Join-Path $repoRoot "scripts\provision-codevalanche-accounts-local.mts")
  }
} catch {
  $provisionError = $_
} finally {
  $accountsStopped = Stop-LocalPostgres -DataDirectory $accountsData
  $keycloakStopped = Stop-LocalPostgres -DataDirectory $keycloakData
}
if (-not $accountsStopped -or -not $keycloakStopped) {
  if ($provisionError) {
    throw (
      "$($provisionError.Exception.Message) One or more local PostgreSQL " +
      "clusters also did not stop cleanly"
    )
  }
  throw "One or more local PostgreSQL clusters did not stop cleanly"
}
if ($provisionError) {
  throw $provisionError
}

$desktopEnvPath = Join-Path $secretsDir "codevalanche-desktop.env"
$desktopEnv = @(
  "CODEVALANCHE_ACCOUNTS_ENABLED=1"
  "CODEVALANCHE_DATABASE_URL=postgresql://creator_app:$($secrets.codevalancheAppPassword)@127.0.0.1:5432/creator_accounts"
  "CODEVALANCHE_OIDC_ISSUER_URL=https://localhost:8443/realms/creator"
  "CODEVALANCHE_OIDC_CLIENT_ID=creator-desktop"
  "CODEVALANCHE_OIDC_SCOPES=openid profile email offline_access"
  "CODEVALANCHE_OIDC_REGISTRATION_PATH=/protocol/openid-connect/registrations"
  "CODEVALANCHE_OIDC_ENABLED_BROKERS="
) -join [Environment]::NewLine
Write-Utf8NoBom -Path $desktopEnvPath -Value (
  $desktopEnv + [Environment]::NewLine
)
Protect-CodevalanchePath -Path $desktopEnvPath -Directory $false

function Convert-ToFinalInstallPath {
  param([Parameter(Mandatory = $true)][string]$StagingPath)
  $resolved = [System.IO.Path]::GetFullPath($StagingPath)
  $stagingPrefix = $installRootFull.TrimEnd(
    [System.IO.Path]::DirectorySeparatorChar
  ) + [System.IO.Path]::DirectorySeparatorChar
  if (-not $resolved.StartsWith(
    $stagingPrefix,
    [System.StringComparison]::OrdinalIgnoreCase
  )) {
    throw "Cannot map a path outside the protected setup staging root"
  }
  $relative = $resolved.Substring($stagingPrefix.Length)
  return Join-Path $finalInstallRootFull $relative
}

$localConfig = [ordered]@{
  version = 5
  installRoot = $finalInstallRootFull
  repoRoot = $repoRoot
  postgresHome = (Convert-ToFinalInstallPath $postgresHome)
  accountsData = (Convert-ToFinalInstallPath $accountsData)
  accountsPort = 5432
  keycloakData = (Convert-ToFinalInstallPath $keycloakData)
  keycloakDatabasePort = 5433
  javaHome = (Convert-ToFinalInstallPath $javaHome)
  keycloakHome = (Convert-ToFinalInstallPath $keycloakHome)
  keycloakBaseUrl = "https://localhost:8443"
  keycloakPort = 8443
  keycloakProcessIdPort = 9001
  keycloakRealmConfigVersion = 1
  keycloakRealmStatePath = (
    Convert-ToFinalInstallPath (
      Join-Path $stateDir "keycloak-realm-config.json"
    )
  )
  mailpitPath = (Convert-ToFinalInstallPath $mailpitPath)
  mailpitSmtpPort = 1025
  mailpitUiPort = 8025
  mailpitUiBaseUrl = "https://localhost:8025"
  mailpitUiAuthFile = (Convert-ToFinalInstallPath $mailpitUiAuthFile)
  tlsCert = (Convert-ToFinalInstallPath $tlsCert)
  tlsKey = (Convert-ToFinalInstallPath $tlsKey)
  secretsPath = (Convert-ToFinalInstallPath $secretsPath)
  desktopEnvPath = (Convert-ToFinalInstallPath $desktopEnvPath)
}
$configPath = Join-Path $installRootFull "local-infra.json"
Write-Utf8NoBom -Path $configPath -Value ($localConfig | ConvertTo-Json)
Protect-CodevalanchePath -Path $configPath -Directory $false

$manifest = [ordered]@{
  version = 1
  installedAt = [DateTimeOffset]::UtcNow.ToString("O")
  components = [ordered]@{
    postgresql = @{
      version = "16.14-2"
      sha256 = "8a7f54c1968d5d49bdcd3f66b1291f736c74b8cb6a26e9874771fcc7837dbf38"
    }
    temurin = @{
      version = "21.0.12+8"
      sha256 = "9ba963ee2371874a74185d18bc7bb2ab9407df7683300855ed7606e0662321d0"
    }
    keycloak = @{
      version = "26.7.0"
      sha256 = "e63bd0167199c0092b8a4d22cc137e6b7a70e0089070f6f7799b1be504b69a8a"
    }
    mailpit = @{
      version = "1.30.0"
      sha256 = "f0862cb24ce52735c7d73d6a6ebe6752aea933f9deba6ccbb064ca562ee0ad98"
    }
    mkcert = @{
      version = "1.4.4"
      sha256 = "d2660b50a9ed59eada480750561c96abc2ed4c9a38c6a24d93e30e0977631398"
    }
  }
  secretsPrinted = $false
  windowsServiceInstalled = $false
}
Write-Utf8NoBom -Path $manifestPath -Value (
  $manifest | ConvertTo-Json -Depth 5
)

$keytool = Join-Path $javaHome "bin\keytool.exe"
$javaCaAlias = "codevalanche-local-accounts-ca-$($rootCaThumbprint.ToLowerInvariant())"
Invoke-Checked -Failure "Local CA import into the provisioned Java trust store failed" -Command {
  & $keytool `
    -importcert `
    -noprompt `
    -trustcacerts `
    -alias $javaCaAlias `
    -file $rootCaPath `
    -cacerts `
    -storepass changeit
}
Invoke-Checked -Failure "Provisioned Java trust store did not retain the local CA" -Command {
  & $keytool `
    -list `
    -alias $javaCaAlias `
    -cacerts `
    -storepass changeit *> $null
}

Write-Host ""
Write-Host "Windows will ask you to trust the dedicated Codevalanche local development CA."
Write-Host "Review the Security Warning and choose Yes to continue the one-time setup."
$rootCertificate = New-Object `
  System.Security.Cryptography.X509Certificates.X509Certificate2($rootCaPath)
$rootStore = New-Object `
  System.Security.Cryptography.X509Certificates.X509Store(
    "Root",
    [System.Security.Cryptography.X509Certificates.StoreLocation]::CurrentUser
  )
try {
  $rootStore.Open(
    [System.Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite
  )
  $alreadyTrusted = $rootStore.Certificates.Find(
    [System.Security.Cryptography.X509Certificates.X509FindType]::FindByThumbprint,
    $rootCaThumbprint,
    $false
  )
  if ($alreadyTrusted.Count -eq 0) {
    $rootStore.Add($rootCertificate)
    $rootCaAddedToWindowsTrust = $true
  }
  $verifiedTrust = $rootStore.Certificates.Find(
    [System.Security.Cryptography.X509Certificates.X509FindType]::FindByThumbprint,
    $rootCaThumbprint,
    $false
  )
  if ($verifiedTrust.Count -eq 0) {
    throw "Windows CurrentUser Root store did not retain the local CA"
  }
} finally {
  $rootStore.Close()
  $rootCertificate.Dispose()
}

$finalInstallLeaf = Split-Path -Leaf $finalInstallRootFull
Rename-Item -LiteralPath $installRootFull -NewName $finalInstallLeaf
$stagingRenamed = $true
if (-not (Test-Path -LiteralPath $finalManifestPath -PathType Leaf)) {
  throw "Codevalanche local accounts staging commit did not produce the final manifest"
}
$finalConfigPath = Join-Path $finalInstallRootFull "local-infra.json"
$setupCommitted = $true

Write-Host ""
Write-Host "Codevalanche local accounts infrastructure installed and provisioned."
Write-Host "Config: $finalConfigPath"
Write-Host "No secret was printed. No Windows service was installed."
Write-Host "Next: powershell -File scripts/start-codevalanche-accounts-local.ps1"
} catch {
  $setupError = $_
  $cleanupFailures = @()

  if ($rootCaAddedToWindowsTrust -and $rootCaThumbprint) {
    $cleanupStore = New-Object `
      System.Security.Cryptography.X509Certificates.X509Store(
        "Root",
        [System.Security.Cryptography.X509Certificates.StoreLocation]::CurrentUser
      )
    try {
      $cleanupStore.Open(
        [System.Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite
      )
      $trustedCertificates = $cleanupStore.Certificates.Find(
        [System.Security.Cryptography.X509Certificates.X509FindType]::FindByThumbprint,
        $rootCaThumbprint,
        $false
      )
      foreach ($trustedCertificate in $trustedCertificates) {
        $cleanupStore.Remove($trustedCertificate)
      }
    } catch {
      $cleanupFailures += "could not remove the newly trusted local CA"
    } finally {
      $cleanupStore.Close()
    }
  }

  if ($PreserveFailedSetup -and $stagingRootCreated -and -not $setupCommitted) {
    Write-Host "Failed setup retained for diagnosis (services stopped, credentials ACL-protected): $installRootFull"
  }
  if ($stagingRootCreated -and -not $setupCommitted -and -not $PreserveFailedSetup) {
    $cleanupTarget = if ($stagingRenamed) {
      $finalInstallRootFull
    } else {
      $installRootFull
    }
    try {
      $cleanupTargetFull = [System.IO.Path]::GetFullPath($cleanupTarget)
      $cleanupParentFull = [System.IO.Path]::GetFullPath(
        (Split-Path -Parent $cleanupTargetFull)
      )
      if (-not $cleanupParentFull.Equals(
        [System.IO.Path]::GetFullPath($installParent),
        [System.StringComparison]::OrdinalIgnoreCase
      )) {
        throw "cleanup target escaped the intended install parent"
      }
      $validTarget = if ($stagingRenamed) {
        $cleanupTargetFull.Equals(
          $finalInstallRootFull,
          [System.StringComparison]::OrdinalIgnoreCase
        )
      } else {
        (Split-Path -Leaf $cleanupTargetFull).StartsWith(
          ".$installLeaf.staging-",
          [System.StringComparison]::OrdinalIgnoreCase
        )
      }
      if (-not $validTarget) {
        throw "cleanup target did not match the setup-owned staging path"
      }
      if (Test-Path -LiteralPath $cleanupTargetFull) {
        Remove-Item -LiteralPath $cleanupTargetFull -Recurse -Force
      }
    } catch {
      $cleanupFailures += "could not remove the setup-owned staging directory"
    }
  }

  if ($cleanupFailures.Count -gt 0) {
    throw (
      "$($setupError.Exception.Message) Setup rollback also reported: " +
      ($cleanupFailures -join "; ")
    )
  }
  throw $setupError
} finally {
  foreach ($environmentName in $setupEnvironmentNames) {
    [Environment]::SetEnvironmentVariable(
      $environmentName,
      $previousSetupEnvironment[$environmentName],
      "Process"
    )
  }
  if ($lifecycleLockAcquired) {
    $lifecycleMutex.ReleaseMutex()
  }
  $lifecycleMutex.Dispose()
}
