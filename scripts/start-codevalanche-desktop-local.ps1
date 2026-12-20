# Starts a packaged/unpacked Codevalanche Desktop against the trusted local accounts
# stack. The database password remains in the ACL-protected external env file.

[CmdletBinding()]
param(
  [string]$InstallRoot = (
    Join-Path $env:LOCALAPPDATA "Codevalanche\AccountsInfra"
  ),
  [string]$ExecutablePath = (
    Join-Path $env:LOCALAPPDATA "Programs\Creator Desktop\Codevalanche\Codevalanche.exe"
  ),
  [switch]$SkipInfrastructureStart,
  [switch]$TestProfile
)

$ErrorActionPreference = "Stop"
$installRootFull = [System.IO.Path]::GetFullPath($InstallRoot)
$configPath = Join-Path $installRootFull "local-infra.json"
if (-not (Test-Path -LiteralPath $configPath -PathType Leaf)) {
  throw "Codevalanche local accounts infrastructure is not installed at $installRootFull"
}
$config = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json

$executableFull = [System.IO.Path]::GetFullPath($ExecutablePath)
if (-not (Test-Path -LiteralPath $executableFull -PathType Leaf)) {
  throw "Codevalanche executable not found: $executableFull"
}
if (-not $config.desktopEnvPath -or
    -not (Test-Path -LiteralPath ([string]$config.desktopEnvPath) -PathType Leaf)) {
  throw "Codevalanche local account environment file is missing"
}

if (-not $SkipInfrastructureStart) {
  # Keycloak needs database/admin secrets in its launch environment. Keep
  # those variables inside a child shell so Codevalanche Desktop cannot inherit
  # identity-server credentials.
  & powershell.exe `
    -NoProfile `
    -ExecutionPolicy Bypass `
    -File (Join-Path $PSScriptRoot "start-codevalanche-accounts-local.ps1") `
    -InstallRoot $installRootFull
  if ($LASTEXITCODE -ne 0) {
    throw "Codevalanche local accounts infrastructure failed to start"
  }
}

$launcherEnvironmentNames = @(
  "NODE_USE_SYSTEM_CA",
  "CODEVALANCHE_DESKTOP_ENV_FILE",
  "CODEVALANCHE_DESKTOP_TAURI_AUTH_MODE",
  "CODEVALANCHE_DESKTOP_TAURI_USER_DATA_DIR",
  "CODEVALANCHE_ACCOUNTS_MODE"
)
$previousLauncherEnvironment = @{}
foreach ($environmentName in $launcherEnvironmentNames) {
  $previousLauncherEnvironment[$environmentName] = (
    [Environment]::GetEnvironmentVariable($environmentName, "Process")
  )
}
try {
  $env:NODE_USE_SYSTEM_CA = "1"
  $env:CODEVALANCHE_DESKTOP_ENV_FILE = [string]$config.desktopEnvPath
  $env:CODEVALANCHE_DESKTOP_TAURI_AUTH_MODE = "accounts"
  $env:CODEVALANCHE_ACCOUNTS_MODE = "oidc"
  if ($TestProfile) {
    $env:CODEVALANCHE_DESKTOP_TAURI_USER_DATA_DIR = Join-Path $installRootFull "data\desktop-e2e-profile"
  }
  Start-Process -FilePath $executableFull
} finally {
  foreach ($environmentName in $launcherEnvironmentNames) {
    [Environment]::SetEnvironmentVariable(
      $environmentName,
      $previousLauncherEnvironment[$environmentName],
      "Process"
    )
  }
}
Write-Host "Codevalanche started with local accounts enabled."
