import type { CodevalancheDesktopSettingsSection } from "../../_components/codevalancheDesktopSettingsPanelModel"
import { isCodevalancheSettingsSectionAllowed, type CodevalancheSettingsSectionPolicy } from "../../../../lib/browser-remote/browserRemoteSettingsPolicy.ts"

export function deferredSectionState(
  section: CodevalancheDesktopSettingsSection,
  selected: CodevalancheDesktopSettingsSection,
  visited: ReadonlySet<CodevalancheDesktopSettingsSection>,
  policy?: CodevalancheSettingsSectionPolicy,
) {
  const active = selected === section
  return { active, mounted: isCodevalancheSettingsSectionAllowed(section, policy) && (active || visited.has(section)) }
}
