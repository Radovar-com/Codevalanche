import type { CodevalancheDesktopSettingsSection } from "../../app/studio/_components/codevalancheDesktopSettingsPanelModel"

/** Only sections audited for browser use may be enabled by host capabilities. */
type BrowserRemotePcSettingsSection = "sourceControl" | "archive"
export type BrowserRemoteSettingsPolicy = {
  readonly platform: "browser"
  /** Root supplies these only when the gateway implements the section's reads/writes. */
  readonly pcSections: readonly BrowserRemotePcSettingsSection[]
  readonly composer?: boolean
  readonly modelPreferences?: boolean
}
export type CodevalancheSettingsSectionPolicy = BrowserRemoteSettingsPolicy | { readonly platform: "desktop" }

export function isBrowserRemoteSettingsPolicy(policy?: CodevalancheSettingsSectionPolicy): policy is BrowserRemoteSettingsPolicy {
  return policy?.platform === "browser"
}

export function isCodevalancheSettingsSectionAllowed(section: CodevalancheDesktopSettingsSection, policy?: CodevalancheSettingsSectionPolicy): boolean {
  if (!isBrowserRemoteSettingsPolicy(policy)) return true
  switch (section) {
    case "general":
    case "appearance":
    case "shortcuts":
    case "activityInbox":
      return true // viewer-local preferences
    case "sourceControl":
    case "archive":
      return policy.pcSections.includes(section)
    default:
      return false // native setup, credentials, installation and connection administration
  }
}

export function resolveCodevalancheSettingsSection(section: CodevalancheDesktopSettingsSection, policy?: CodevalancheSettingsSectionPolicy): CodevalancheDesktopSettingsSection {
  return isCodevalancheSettingsSectionAllowed(section, policy) ? section : "general"
}

export function isCodevalancheSettingsSearchEntryAllowed(id: string, section: CodevalancheDesktopSettingsSection, policy?: CodevalancheSettingsSectionPolicy): boolean {
  if (!isCodevalancheSettingsSectionAllowed(section, policy)) return false
  if (!isBrowserRemoteSettingsPolicy(policy)) return true
  // General in the browser contains viewer language and explicitly enabled PC preferences.
  if (id === "user-account" || id === "notifications") return false
  if (id === "composer-behavior") return policy.composer === true
  return true
}

export function codevalancheSettingsPreferenceScope(section: CodevalancheDesktopSettingsSection, policy?: CodevalancheSettingsSectionPolicy): "viewer" | "pc" {
  return isBrowserRemoteSettingsPolicy(policy) && ["general", "appearance", "shortcuts", "activityInbox"].includes(section) ? "viewer" : "pc"
}
