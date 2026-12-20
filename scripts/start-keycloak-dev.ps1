# Codevalanche - local Keycloak starter (Windows, HTTPS only).
#
# This script starts an already-provisioned local stack. It never downloads or
# installs dependencies. Use setup-codevalanche-accounts-local.ps1 for the one-time
# portable installation.

$ErrorActionPreference = "Stop"

Write-Host "Codevalanche - Keycloak local HTTPS starter"

$java = Get-Command java -ErrorAction SilentlyContinue
if (-not $java) {
  Write-Host "BLOCKED: Java 21 was not found on PATH."
  Write-Host "Run scripts/setup-codevalanche-accounts-local.ps1 or configure JAVA_HOME/PATH."
  exit 1
}

$javaVersionLine = (& java --version 2>&1 | Select-Object -First 1)
if (-not ($javaVersionLine -match '(?:openjdk|java)\s+(\d+)')) {
  Write-Host "BLOCKED: could not determine the Java version: $javaVersionLine"
  exit 1
}
if ([int]$Matches[1] -lt 21) {
  Write-Host "BLOCKED: Keycloak 26.7 requires the provisioned Java 21 runtime."
  exit 1
}

$kcBat = if ($env:KEYCLOAK_HOME) {
  Join-Path $env:KEYCLOAK_HOME "bin\kc.bat"
} else {
  $null
}
if (-not $kcBat -or -not (Test-Path -LiteralPath $kcBat -PathType Leaf)) {
  Write-Host "BLOCKED: KEYCLOAK_HOME is unset or bin\kc.bat is missing."
  Write-Host "Run scripts/setup-codevalanche-accounts-local.ps1 first."
  exit 1
}

$tlsCert = $env:CODEVALANCHE_DEV_TLS_CERT_FILE
$tlsKey = $env:CODEVALANCHE_DEV_TLS_KEY_FILE
if (-not $tlsCert -or -not (Test-Path -LiteralPath $tlsCert -PathType Leaf)) {
  Write-Host "BLOCKED: CODEVALANCHE_DEV_TLS_CERT_FILE does not name a certificate PEM file."
  exit 1
}
if (-not $tlsKey -or -not (Test-Path -LiteralPath $tlsKey -PathType Leaf)) {
  Write-Host "BLOCKED: CODEVALANCHE_DEV_TLS_KEY_FILE does not name a private-key PEM file."
  exit 1
}
# Keycloak's picocli layer treats backslashes as escape characters even on
# Windows. Forward-slash absolute paths preserve drive letters and spaces.
$tlsCertCli = [System.IO.Path]::GetFullPath($tlsCert).Replace("\", "/")
$tlsKeyCli = [System.IO.Path]::GetFullPath($tlsKey).Replace("\", "/")

$keycloakBaseUrl = if ($env:CODEVALANCHE_DEV_KEYCLOAK_BASE_URL) {
  $env:CODEVALANCHE_DEV_KEYCLOAK_BASE_URL.TrimEnd("/")
} else {
  "https://localhost:8443"
}
try {
  $keycloakUri = [Uri]$keycloakBaseUrl
} catch {
  Write-Host "BLOCKED: CODEVALANCHE_DEV_KEYCLOAK_BASE_URL is not a valid absolute URI."
  exit 1
}
if (-not $keycloakUri.IsAbsoluteUri -or $keycloakUri.Scheme -ne "https") {
  Write-Host "BLOCKED: the Keycloak base URL must use HTTPS."
  exit 1
}
if ($keycloakUri.AbsolutePath -ne "/") {
  Write-Host "BLOCKED: the Keycloak base URL must be an origin without a path."
  exit 1
}

foreach ($requiredDatabaseVariable in @(
  "KC_DB_URL",
  "KC_DB_USERNAME",
  "KC_DB_PASSWORD"
)) {
  $value = [Environment]::GetEnvironmentVariable($requiredDatabaseVariable)
  if ([string]::IsNullOrWhiteSpace($value)) {
    Write-Host "BLOCKED: $requiredDatabaseVariable is required for persistent Keycloak storage."
    Write-Host "Keycloak is intentionally not allowed to fall back to its dev-file database."
    exit 1
  }
}
if ($env:KC_DB_URL -match 'creator_accounts') {
  Write-Host "BLOCKED: Keycloak must use its own PostgreSQL cluster/database."
  exit 1
}
$env:KC_DB = "postgres"

$bootstrapAdminUsernameConfigured = -not [string]::IsNullOrWhiteSpace(
  $env:KC_BOOTSTRAP_ADMIN_USERNAME
)
$bootstrapAdminPasswordConfigured = -not [string]::IsNullOrWhiteSpace(
  $env:KC_BOOTSTRAP_ADMIN_PASSWORD
)
if ($bootstrapAdminUsernameConfigured -xor $bootstrapAdminPasswordConfigured) {
  Write-Host "BLOCKED: bootstrap-admin username and password must be supplied together."
  exit 1
}

$realmSource = Join-Path $PSScriptRoot "..\infra\keycloak\codevalanche-realm.json"
if (-not (Test-Path -LiteralPath $realmSource -PathType Leaf)) {
  Write-Host "BLOCKED: realm file not found at $realmSource"
  exit 1
}
$importDir = Join-Path $env:KEYCLOAK_HOME "data\import"
New-Item -ItemType Directory -Force -Path $importDir | Out-Null
$legacyImport = Join-Path $importDir "codevalanche-realm.json"
if (Test-Path -LiteralPath $legacyImport) {
  if ((Get-FileHash -LiteralPath $legacyImport).Hash -ne (Get-FileHash -LiteralPath $realmSource).Hash) {
    throw "Unexpected legacy realm import; inspect it before starting Keycloak"
  }
  Remove-Item -LiteralPath $legacyImport
}
Copy-Item -LiteralPath $realmSource -Destination (
  Join-Path $importDir "creator-realm.json"
) -Force

# Stage the Codevalanche login theme. Keycloak scans KEYCLOAK_HOME\themes at start,
# so a repository copy keeps the deployed theme in lockstep with the checkout.
$themeSource = Join-Path $PSScriptRoot "..\infra\keycloak\themes\codevalanche"
if (-not (Test-Path -LiteralPath $themeSource -PathType Container)) {
  Write-Host "BLOCKED: Codevalanche login theme not found at $themeSource"
  exit 1
}
$themeDestinationRoot = Join-Path $env:KEYCLOAK_HOME "themes"
$themeDestination = Join-Path $themeDestinationRoot "codevalanche"
New-Item -ItemType Directory -Force -Path $themeDestinationRoot | Out-Null
if (Test-Path -LiteralPath $themeDestination) {
  Remove-Item -LiteralPath $themeDestination -Recurse -Force
}
Copy-Item -LiteralPath $themeSource -Destination $themeDestination -Recurse
# Keycloak persists gzip variants of theme resources under data\tmp and keys
# them by a version segment that is stable across restarts. Stale entries
# there would keep serving the OLD css/js to every gzip-capable client (all
# real browsers) even after the theme above was restaged, so the cache goes
# whenever the theme is staged. It is regenerated on first request.
$gzipCache = Join-Path $env:KEYCLOAK_HOME "data\tmp\kc-gzip-cache"
if (Test-Path -LiteralPath $gzipCache) {
  Remove-Item -LiteralPath $gzipCache -Recurse -Force
}
Write-Host "Codevalanche login theme staged into KEYCLOAK_HOME\themes."

# Stage the offline password blacklist. The realm's passwordBlacklist policy
# resolves file names against KEYCLOAK_HOME\data\password-blacklists, so the
# repository copy is the single source of truth for what counts as a known
# leaked/common password. The check runs entirely on the identity host: no
# password or hash ever leaves the machine.
$blacklistSource = Join-Path $PSScriptRoot "..\infra\keycloak\password-blacklists"
if (Test-Path -LiteralPath $blacklistSource -PathType Container) {
  $blacklistFiles = @(
    Get-ChildItem -LiteralPath $blacklistSource -Filter "*.txt" -File
  )
  if ($blacklistFiles.Count -gt 0) {
    $blacklistDestination = Join-Path $env:KEYCLOAK_HOME "data\password-blacklists"
    New-Item -ItemType Directory -Force -Path $blacklistDestination | Out-Null
    foreach ($blacklistFile in $blacklistFiles) {
      Copy-Item -LiteralPath $blacklistFile.FullName -Destination (
        Join-Path $blacklistDestination $blacklistFile.Name
      ) -Force
    }
    Write-Host "Staged $($blacklistFiles.Count) password blacklist file(s)."
  }
}

# Stage optional provider SPI jars (for example an Apple identity-provider
# extension) from the repository into this Keycloak. Keycloak rebuilds its
# provider registry on start when the providers directory changes. Only jars
# the operator committed or placed in infra/keycloak/providers are staged;
# this script still never downloads anything.
$providerSource = Join-Path $PSScriptRoot "..\infra\keycloak\providers"
if (Test-Path -LiteralPath $providerSource -PathType Container) {
  $providerJars = @(
    Get-ChildItem -LiteralPath $providerSource -Filter "*.jar" -File
  )
  if ($providerJars.Count -gt 0) {
    $providerDestination = Join-Path $env:KEYCLOAK_HOME "providers"
    New-Item -ItemType Directory -Force -Path $providerDestination | Out-Null
    foreach ($providerJar in $providerJars) {
      Copy-Item -LiteralPath $providerJar.FullName -Destination (
        Join-Path $providerDestination $providerJar.Name
      ) -Force
    }
    Write-Host "Staged $($providerJars.Count) provider SPI jar(s) into KEYCLOAK_HOME\providers."
  }
}

if (-not $env:CODEVALANCHE_DEV_SMTP_HOST) {
  $env:CODEVALANCHE_DEV_SMTP_HOST = "127.0.0.1"
}
if (-not $env:CODEVALANCHE_DEV_SMTP_PORT) {
  $env:CODEVALANCHE_DEV_SMTP_PORT = "1025"
}

if ($env:CODEVALANCHE_DEV_GOOGLE_IDP_CLIENT_ID -and
    $env:CODEVALANCHE_DEV_GOOGLE_IDP_CLIENT_SECRET) {
  $env:CODEVALANCHE_DEV_GOOGLE_IDP_ENABLED = "true"
  Write-Host "Google brokering: enabled."
} else {
  $env:CODEVALANCHE_DEV_GOOGLE_IDP_ENABLED = "false"
  $env:CODEVALANCHE_DEV_GOOGLE_IDP_CLIENT_ID = ""
  $env:CODEVALANCHE_DEV_GOOGLE_IDP_CLIENT_SECRET = ""
  Write-Host "Google brokering: disabled (credentials are not configured)."
}

if ($env:CODEVALANCHE_DEV_GITHUB_IDP_CLIENT_ID -and
    $env:CODEVALANCHE_DEV_GITHUB_IDP_CLIENT_SECRET) {
  $env:CODEVALANCHE_DEV_GITHUB_IDP_ENABLED = "true"
  Write-Host "GitHub brokering: enabled."
} else {
  $env:CODEVALANCHE_DEV_GITHUB_IDP_ENABLED = "false"
  $env:CODEVALANCHE_DEV_GITHUB_IDP_CLIENT_ID = ""
  $env:CODEVALANCHE_DEV_GITHUB_IDP_CLIENT_SECRET = ""
  Write-Host "GitHub brokering: disabled (credentials are not configured)."
}

$env:KC_HEALTH_ENABLED = "true"
$env:KC_HTTP_ENABLED = "false"

if (-not $env:JAVA_OPTS_APPEND -or
    $env:JAVA_OPTS_APPEND -notmatch (
      '-DCoreEnvironmentBean\.' +
      'socketProcessIdPort=\d+'
    )) {
  Write-Host "BLOCKED: Narayana process-id must use a pinned loopback listener."
  exit 1
}

# Keep the wrapper and every Keycloak descendant in a Windows Job Object.
# If lifecycle rollback force-stops this wrapper, Windows atomically terminates
# its cmd/java descendants as the last job handle closes.
if (-not ("CodevalancheKeycloakProcessJob" -as [type])) {
  Add-Type -TypeDefinition @"
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;

public static class CodevalancheKeycloakProcessJob
{
    private const int JobObjectExtendedLimitInformation = 9;
    private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;

    [StructLayout(LayoutKind.Sequential)]
    private struct IO_COUNTERS
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateJobObject(
        IntPtr jobAttributes,
        string name
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(
        IntPtr job,
        int infoType,
        IntPtr info,
        uint infoLength
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(
        IntPtr job,
        IntPtr process
    );

    public static IntPtr CreateAndAssignCurrentProcess()
    {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero)
        {
            throw new Win32Exception(Marshal.GetLastWin32Error());
        }

        var limits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        limits.BasicLimitInformation.LimitFlags =
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        int length = Marshal.SizeOf(typeof(
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        ));
        IntPtr pointer = Marshal.AllocHGlobal(length);
        try
        {
            Marshal.StructureToPtr(limits, pointer, false);
            if (!SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                pointer,
                (uint)length
            ))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error());
            }
        }
        finally
        {
            Marshal.FreeHGlobal(pointer);
        }

        if (!AssignProcessToJobObject(
            job,
            Process.GetCurrentProcess().Handle
        ))
        {
            throw new Win32Exception(Marshal.GetLastWin32Error());
        }
        return job;
    }
}
"@
}
# Deliberately keep this handle open for the wrapper lifetime. Windows closes
# it during process teardown and applies KILL_ON_JOB_CLOSE to all descendants.
$keycloakJobHandle = [CodevalancheKeycloakProcessJob]::CreateAndAssignCurrentProcess()
if ($keycloakJobHandle -eq [IntPtr]::Zero) {
  throw "Could not create the Keycloak lifecycle Job Object"
}

$issuer = "$keycloakBaseUrl/realms/creator"
Write-Host "Realm staged as creator-realm.json."
Write-Host "Starting Keycloak at $keycloakBaseUrl (issuer: $issuer)..."
Write-Host "Existing realms are not overwritten by --import-realm."

& $kcBat start `
  --import-realm `
  --cache=local `
  --spi-theme--static-max-age=-1 `
  --spi-theme--cache-themes=false `
  --spi-theme--cache-templates=false `
  --http-enabled=false `
  --http-host=127.0.0.1 `
  --http-management-host=127.0.0.1 `
  --https-port=$($keycloakUri.Port) `
  --https-certificate-file="$tlsCertCli" `
  --https-certificate-key-file="$tlsKeyCli" `
  --hostname="$keycloakBaseUrl"
exit $LASTEXITCODE
