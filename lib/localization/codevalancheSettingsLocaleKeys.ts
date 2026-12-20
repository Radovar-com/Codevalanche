import { CODEVALANCHE_SUPABASE_LOCALE_KEY_DEFINITIONS } from "./codevalancheSupabaseLocaleKeys.ts"
import { CODEVALANCHE_VERCEL_LOCALE_KEYS } from "./codevalancheVercelLocaleKeys.ts"
import { CODEVALANCHE_SETTINGS_RESTORE_LOCALE_KEY_DEFINITIONS } from "./codevalancheSettingsRestoreLocaleKeys.ts"
import { SETTINGS_GENERAL_CONNECTIONS_AND_IMPORT_LOCALE_KEYS } from "./settingsLocaleKeys/generalConnectionsAndImport.ts"
import { SETTINGS_MODEL_PROVIDER_AND_NAVIGATION_LOCALE_KEYS } from "./settingsLocaleKeys/modelProviderAndNavigation.ts"
import { SETTINGS_RESTORE_SETUP_AND_SURFACE_LOCALE_KEYS } from "./settingsLocaleKeys/restoreSetupAndSurface.ts"
import { SETTINGS_CONNECTION_AND_ACTIVITY_ACTIONS_LOCALE_KEYS } from "./settingsLocaleKeys/connectionAndActivityActions.ts"
import { SETTINGS_SHORTCUT_COMMANDS_LOCALE_KEYS } from "./settingsLocaleKeys/shortcutCommands.ts"
import { SETTINGS_IMPORT_RESULTS_AND_APPEARANCE_LOCALE_KEYS } from "./settingsLocaleKeys/importResultsAndAppearance.ts"
import { SETTINGS_CLI_VOICE_AND_FEEDBACK_LOCALE_KEYS } from "./settingsLocaleKeys/cliVoiceAndFeedback.ts"
import { SETTINGS_MODEL_LIBRARY_AND_COMPUTER_USE_LOCALE_KEYS } from "./settingsLocaleKeys/modelLibraryAndComputerUse.ts"
import { SETTINGS_BROWSER_PLUGINS_AND_GIT_LOCALE_KEYS } from "./settingsLocaleKeys/browserPluginsAndGit.ts"
import { SETTINGS_COMPANION_PLUGINS_AND_DIAGNOSTICS_LOCALE_KEYS } from "./settingsLocaleKeys/companionPluginsAndDiagnostics.ts"
import { SETTINGS_LIMITS_AI_CONNECTIONS_AND_STORAGE_LOCALE_KEYS } from "./settingsLocaleKeys/limitsAiConnectionsAndStorage.ts"

export const CODEVALANCHE_SETTINGS_LOCALE_KEY_DEFINITIONS = [
  ...CODEVALANCHE_SUPABASE_LOCALE_KEY_DEFINITIONS,
  ...CODEVALANCHE_VERCEL_LOCALE_KEYS,
  ...CODEVALANCHE_SETTINGS_RESTORE_LOCALE_KEY_DEFINITIONS,
  ...SETTINGS_GENERAL_CONNECTIONS_AND_IMPORT_LOCALE_KEYS,
  ...SETTINGS_MODEL_PROVIDER_AND_NAVIGATION_LOCALE_KEYS,
  ...SETTINGS_RESTORE_SETUP_AND_SURFACE_LOCALE_KEYS,
  ...SETTINGS_CONNECTION_AND_ACTIVITY_ACTIONS_LOCALE_KEYS,
  ...SETTINGS_SHORTCUT_COMMANDS_LOCALE_KEYS,
  ...SETTINGS_IMPORT_RESULTS_AND_APPEARANCE_LOCALE_KEYS,
  ...SETTINGS_CLI_VOICE_AND_FEEDBACK_LOCALE_KEYS,
  ...SETTINGS_MODEL_LIBRARY_AND_COMPUTER_USE_LOCALE_KEYS,
  ...SETTINGS_BROWSER_PLUGINS_AND_GIT_LOCALE_KEYS,
  ...SETTINGS_COMPANION_PLUGINS_AND_DIAGNOSTICS_LOCALE_KEYS,
  ...SETTINGS_LIMITS_AI_CONNECTIONS_AND_STORAGE_LOCALE_KEYS,
] as const

export type CodevalancheSettingsLocaleKey =
  (typeof CODEVALANCHE_SETTINGS_LOCALE_KEY_DEFINITIONS)[number]["key"]

export type CodevalancheSettingsTranslationKey = CodevalancheSettingsLocaleKey
  | "common.reset"
  | "common.tryAgain"
  | "time.relative.now"
  | "time.relative.minutesAgo"
  | "time.relative.hoursAgo"
  | "time.relative.daysAgo"

export function asCodevalancheSettingsTranslationKey(key: string): CodevalancheSettingsTranslationKey {
  // This is the explicit escape hatch for keys assembled from a closed runtime
  // registry. Unknown values intentionally flow to the core translator, whose
  // missing-key contract renders the exact key visibly instead of crashing.
  // Literal call sites still use the strict union on settingsT directly.
  return key as CodevalancheSettingsTranslationKey
}
