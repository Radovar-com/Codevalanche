import { CODEVALANCHE_SETTINGS_LOCALE_KEY_DEFINITIONS } from "../../../../lib/localization/codevalancheSettingsLocaleKeys.ts"
import { CODEVALANCHE_LOCALE_KEY_DEFINITIONS } from "../../../../lib/localization/codevalancheLocaleKeys.ts"
import { CODEVALANCHE_SETTINGS_GROUPS } from "./codevalancheSettingsSchema.ts"
import type { CodevalancheDesktopSettingsSection } from "../../_components/codevalancheDesktopSettingsPanelModel.ts"

/** Search owns no copy: every term is resolved from the same shipped bundles as the controls. */
const SECTION_PREFIXES = {
  // General also holds conversation naming, the next-message suggestion and the
  // terminal command row (bug hunt 1.1.10: search could not find the first two
  // and sent the third to the Git page).
  general: ["settings.language.label", "settings.languageAndTime.title", "settings.timeFormat.", "settings.conversations.", "settings.prediction.",
    "settings.terminal.title", "settings.terminal.hint", "settings.terminal.add"],
  profile: ["settings.profile."],
  appearance: ["settings.appearance."],
  shortcuts: ["settings.shortcuts.", "shortcuts.", "settings.quickAsk."],
  companion: ["settings.companion."],
  voice: ["settings.voice.", "studio.dictationWords.title"],
  plugins: ["settings.plugins."],
  // The Git page's shell group; the terminal command row is General's.
  sourceControl: ["settings.git.", "settings.terminal.integratedShell", "settings.terminal.integratedshell", "settings.terminal.sectionTitle", "settings.sourceControl."],
  activityInbox: ["settings.activityInbox."],
  archive: ["settings.archive."],
  import: ["settings.import."],
  computerUse: ["settings.computerUse."],
  browser: ["settings.browser."],
  connections: ["settings.connections.", "settings.mobileBridge."],
  power: ["power.", "settings.power."],
  feedback: ["settings.feedback."],
  about: ["settings.about.", "settings.updates."],
  setupGuide: ["settings.setupGuide."],
} satisfies Partial<Record<CodevalancheDesktopSettingsSection, readonly string[]>>

const ALL_KEYS: readonly string[] = (CODEVALANCHE_SETTINGS_LOCALE_KEY_DEFINITIONS as readonly { key: string }[])
  .map(({ key }) => key).concat(CODEVALANCHE_LOCALE_KEY_DEFINITIONS.map(({ key }) => key))

export const CODEVALANCHE_SETTINGS_SEARCH_KEYS = Object.fromEntries(
  Object.entries(SECTION_PREFIXES).map(([section, prefixes]) => [section, [...new Set([
    ...ALL_KEYS.filter(key => prefixes.some(prefix => key.startsWith(prefix))),
    ...(section === "general" ? ["settings.surface.fullName", "settings.surface.avatar", "settings.surface.email", "settings.general.account.title"] : []),
    ...Object.values(CODEVALANCHE_SETTINGS_GROUPS).filter(group => group.section === section)
      .flatMap(group => group.fields.filter(field => field.visible).map(field => field.labelKey)),
  ])]]),
) as Partial<Record<CodevalancheDesktopSettingsSection, readonly string[]>>

export function buildCodevalancheSettingsRowSearchTerms(translate: (key: string) => string, allow: (section: string, key: string) => boolean = () => true) {
  return Object.fromEntries(Object.entries(CODEVALANCHE_SETTINGS_SEARCH_KEYS).map(([section, keys]) => [
    section, keys!.filter(key => allow(section, key)).map(key => translate(key)).join(" "),
  ])) as Partial<Record<CodevalancheDesktopSettingsSection, string>>
}
