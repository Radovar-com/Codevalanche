/** Pure release facts; this module may also be imported by renderer contracts. */
export function codevalancheDesktopUpdatePlatform(platform: string) {
  const releaseTarget = platform === "win32" || platform === "windows" ? "windows" as const
    : platform === "darwin" || platform === "macos" ? "macos" as const : null
  return {
    releaseTarget,
    automaticInstallAvailable: releaseTarget === "windows",
    buildScript: releaseTarget === "windows" ? "desktop:tauri:build:windows" as const
      : releaseTarget === "macos" ? "desktop:tauri:build:macos" as const : null,
    // Existing readiness exceptions, not a claim that a native updater exists.
    manualReleaseOptionalRequirementIds: ["code_signing", "release_feed", "auto_update_install", "mac_notarization"] as readonly string[],
  }
}
