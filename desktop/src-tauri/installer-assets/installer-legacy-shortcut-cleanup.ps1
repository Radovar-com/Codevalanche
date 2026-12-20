$ErrorActionPreference = "Stop"

function Get-CodevalancheInstallerEnvironmentPath {
  param([Parameter(Mandatory = $true)][string]$Name)

  $value = [Environment]::GetEnvironmentVariable($Name, "Process")
  if ([String]::IsNullOrWhiteSpace($value) -or -not [IO.Path]::IsPathRooted($value)) {
    return $null
  }
  try {
    return [IO.Path]::GetFullPath($value)
  }
  catch {
    return $null
  }
}

$desktopPath = Get-CodevalancheInstallerEnvironmentPath "CODEVALANCHE_DESKTOP_LEGACY_SHORTCUT_DESKTOP"
$appDataPath = Get-CodevalancheInstallerEnvironmentPath "CODEVALANCHE_DESKTOP_LEGACY_SHORTCUT_APPDATA"
$localAppDataPath = Get-CodevalancheInstallerEnvironmentPath "CODEVALANCHE_DESKTOP_LEGACY_SHORTCUT_LOCALAPPDATA"
$installRoot = Get-CodevalancheInstallerEnvironmentPath "CODEVALANCHE_DESKTOP_LEGACY_SHORTCUT_INSTALL_ROOT"

# Missing or malformed installer roots make cleanup a no-op. The migration is
# optional; an uncertain path must never widen into deleting a user shortcut.
if (-not $desktopPath -or -not $appDataPath -or -not $localAppDataPath -or -not $installRoot) {
  exit 0
}

$legacyInstallRoot = [IO.Path]::GetFullPath(
  [IO.Path]::Combine($localAppDataPath, "Programs", "Creator Desktop")
)
$legacyInstallPrefix = $legacyInstallRoot.TrimEnd("\") + "\"
$exactLegacyExecutables = @(
  [IO.Path]::GetFullPath([IO.Path]::Combine($installRoot, "Codevalanche Desktop.exe")),
  [IO.Path]::GetFullPath([IO.Path]::Combine($installRoot, "Creator Desktop.exe"))
)
$startMenuPrograms = [IO.Path]::GetFullPath(
  [IO.Path]::Combine($appDataPath, "Microsoft", "Windows", "Start Menu", "Programs")
)
$candidates = @(
  [IO.Path]::Combine($desktopPath, "Electron.lnk"),
  [IO.Path]::Combine($desktopPath, "Codevalanche Desktop.lnk"),
  [IO.Path]::Combine($desktopPath, "Creator Desktop.lnk"),
  [IO.Path]::Combine($startMenuPrograms, "Electron.lnk"),
  [IO.Path]::Combine($startMenuPrograms, "Codevalanche Desktop.lnk"),
  [IO.Path]::Combine($startMenuPrograms, "Creator Desktop.lnk")
)

$shell = $null
$removed = 0
try {
  $shell = New-Object -ComObject WScript.Shell
  foreach ($candidateValue in $candidates) {
    if (-not [IO.File]::Exists($candidateValue)) {
      continue
    }
    try {
      $candidate = [IO.Path]::GetFullPath($candidateValue)
      $shortcut = $shell.CreateShortcut($candidate)
      $targetValue = [Environment]::ExpandEnvironmentVariables([string]$shortcut.TargetPath)
      if ([String]::IsNullOrWhiteSpace($targetValue) -or -not [IO.Path]::IsPathRooted($targetValue)) {
        continue
      }
      $target = [IO.Path]::GetFullPath($targetValue)
      if ([IO.File]::Exists($target)) {
        continue
      }
      $isUnderRecognizedLegacyRoot = $target.StartsWith(
        $legacyInstallPrefix,
        [StringComparison]::OrdinalIgnoreCase
      )
      $isExactRecognizedLegacyExecutable = $false
      foreach ($exactLegacyExecutable in $exactLegacyExecutables) {
        if ([String]::Equals($target, $exactLegacyExecutable, [StringComparison]::OrdinalIgnoreCase)) {
          $isExactRecognizedLegacyExecutable = $true
          break
        }
      }
      if (-not $isUnderRecognizedLegacyRoot -and -not $isExactRecognizedLegacyExecutable) {
        continue
      }
      [IO.File]::Delete($candidate)
      if (-not [IO.File]::Exists($candidate)) {
        $removed += 1
      }
    }
    catch {
      # One unreadable shortcut never authorizes a broader cleanup attempt.
    }
  }
}
catch {
  # WScript.Shell may be unavailable on a locked-down host. Leave every
  # shortcut untouched and let installation continue.
}
finally {
  if ($shell) {
    [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($shell)
  }
}

Write-Output "removed=$removed"
exit 0
