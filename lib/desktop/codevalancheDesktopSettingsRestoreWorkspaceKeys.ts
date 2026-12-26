import {
  CODEVALANCHE_DESKTOP_LOCAL_AI_ROLES,
} from "./codevalancheDesktopLocalAiCatalog.ts"
import {
  createDefaultCodevalancheDesktopDiffSettings,
  createDefaultCodevalancheDesktopGitSettings,
  normalizeCodevalancheDesktopGitSettings,
  type CodevalancheDesktopGitSettings,
  createDefaultCodevalancheDesktopTerminalSettings,
  type CodevalancheDesktopIntegratedShellPreference,
  type CodevalancheDesktopLocalAiRole,
} from "./codevalancheDesktopSettings.ts"
import { CODEVALANCHE_VOICE_DICTATION_LANGUAGES } from "../codevalanche/voice/codevalancheVoiceTranscriptionContract.ts"
import {
  createDefaultCodevalancheDesktopVoiceSettings,
  normalizeCodevalancheDesktopVoiceSettings,
  type CodevalancheDesktopVoiceSettings,
} from "./voice/codevalancheDesktopVoiceSettings.ts"
import { codevalancheInstallDefaultThemeState } from "../ui/codevalancheInstallDefaultTheme.ts"
import { type CodevalancheThemeState } from "../ui/theme-state.ts"
import { translateCodevalancheSettings as settingsT } from "../localization/codevalancheSettingsLocalization.ts"
import type { CodevalancheSettingsTranslationKey } from "../localization/codevalancheSettingsLocaleKeys.ts"
import {
  CODEVALANCHE_ACTIVITY_INBOX_DEFAULT_PREFERENCES,
  CODEVALANCHE_ACTIVITY_INBOX_MODULE_IDS,
  type CodevalancheActivityInboxModuleId,
  type CodevalancheActivityInboxPreferences,
} from "../ui/activity-inbox-preferences.ts"
import {
  EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP,
  countCodevalancheKeyboardOverrides,
  type CodevalancheKeyboardKeymap,
} from "../ui/keyboard-keymap.ts"
import type { CodevalancheDesktopSettingsPreferenceKey } from "./codevalancheDesktopSettingsRestoreModel.ts"
import { formatBoolean, formatText } from "./codevalancheDesktopSettingsRestoreGeneralKeys.ts"

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// The stores a preference can live in
// ---------------------------------------------------------------------------
// Voice used to be a fifth store — the dictation route in this window's local
// storage. Since 2026-09-23 every voice preference lives in the settings file
// (`desktopSettings.voice`), so its keys below restore through that store.
// ---------------------------------------------------------------------------
// Capability evidence
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Preference keys
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Value helpers
// ---------------------------------------------------------------------------

export function formatList(value: unknown): string {
  if (!Array.isArray(value) || value.length === 0) return settingsT("settings.restore.value.empty")
  return value.join(", ")
}

// ---------------------------------------------------------------------------
// Local Models - the hardware-dependent defaults
// ---------------------------------------------------------------------------

const LOCAL_AI_ROLE_MODEL_LABELS: Readonly<Record<CodevalancheDesktopLocalAiRole, CodevalancheSettingsTranslationKey>> = {
  coder: "settings.restore.label.roleCoder",
  architect: "settings.restore.label.roleArchitect",
  quick: "settings.restore.label.roleQuick",
  product: "settings.restore.label.roleProduct",
}

function localAiRoleKey(role: CodevalancheDesktopLocalAiRole): CodevalancheDesktopSettingsPreferenceKey {
  const path = `localAiRoleDefaults.${role}`
  return {
    id: path,
    get label() { return settingsT(LOCAL_AI_ROLE_MODEL_LABELS[role]) },
    store: "desktopSettings",
    ownsPath: (candidate) => candidate === path,
    read: (scope) => scope.desktopSettings.localAiRoleDefaults?.[role],
    write: (scope, value) => ({
      ...scope,
      desktopSettings: {
        ...scope.desktopSettings,
        localAiRoleDefaults: {
          ...(scope.desktopSettings.localAiRoleDefaults ?? {}),
          [role]: value as string,
        },
      },
    }),
    resolveDefault: (evidence) => {
      const admitted = evidence.admittedLocalAgentModels[0]
      if (!admitted) {
        // L2-G: the same gate (no admitted agent-qualification record), said
        // in plain words through the Settings bundles. It used to be an English
        // literal that talked about "records" and what Codevalanche "cannot say".
        return {
          state: "unresolved",
          reason: settingsT("settings.restore.noLocalModelPassedAgentTest"),
        }
      }
      return {
        state: "resolved",
        value: admitted.modelId,
        provenance: `${admitted.label} — ${admitted.provenance}`,
      }
    },
    format: (value) => formatText(value),
  }
}

export const LOCAL_AI_KEYS: readonly CodevalancheDesktopSettingsPreferenceKey[] = [
  ...CODEVALANCHE_DESKTOP_LOCAL_AI_ROLES.map(localAiRoleKey),
  {
    id: "localAiCodingModelIds",
    get label() { return settingsT("settings.restore.label.codingModels") },
    store: "desktopSettings",
    ownsPath: (path) => path === "localAiCodingModelIds" || path.startsWith("localAiCodingModelIds["),
    read: (scope) => scope.desktopSettings.localAiCodingModelIds ?? [],
    write: (scope, value) => ({
      ...scope,
      desktopSettings: { ...scope.desktopSettings, localAiCodingModelIds: value as readonly string[] },
    }),
    resolveDefault: () => ({
      state: "resolved",
      value: [],
      provenance: settingsT("settings.restore.source.noCodingModels"),
    }),
    format: (value) => (Array.isArray(value) && value.length === 0 ? settingsT("settings.restore.value.noneEnabled") : formatList(value)),
  },
]

// ---------------------------------------------------------------------------
// Voice
// ---------------------------------------------------------------------------

function formatVoiceRoute(value: unknown): string {
  // Groq and OpenAI are names; only "this computer" is words.
  return value === "local" ? settingsT("settings.voice.route.local.label")
    : value === "groq" ? "Groq" : value === "openai" ? "OpenAI" : formatText(value)
}

function formatVoiceDictationLanguage(value: unknown): string {
  if (value === "auto") return settingsT("settings.voice.detectAutomatically")
  return CODEVALANCHE_VOICE_DICTATION_LANGUAGES.find((entry) => entry.value === value)?.endonym ?? formatText(value)
}

/**
 * One key per Settings > Voice preference, each a leaf under `voice.*`. The
 * block is normalized on every write, so a key can only ever write a value
 * the voice settings accept; `voice` itself is claimed as well because a key
 * written into a file that never had the block creates it whole.
 */
function voicePreferenceKey<K extends keyof CodevalancheDesktopVoiceSettings>(input: {
  readonly field: K
  readonly label: CodevalancheSettingsTranslationKey
  readonly format: (value: unknown) => string
}): CodevalancheDesktopSettingsPreferenceKey {
  return {
    id: `voice.${input.field}`,
    get label() { return settingsT(input.label) },
    store: "desktopSettings",
    ownsPath: (path) => path === `voice.${input.field}` || path === "voice"
      || path === "voice.turnEndSilenceDefaultMigration", // the 900 → 700 ms marker the normalizer stamps
    read: (scope) => normalizeCodevalancheDesktopVoiceSettings(scope.desktopSettings.voice)[input.field],
    write: (scope, value) => ({
      ...scope,
      desktopSettings: {
        ...scope.desktopSettings,
        voice: normalizeCodevalancheDesktopVoiceSettings({
          ...normalizeCodevalancheDesktopVoiceSettings(scope.desktopSettings.voice),
          [input.field]: value,
        }),
      },
    }),
    resolveDefault: () => ({
      state: "resolved",
      value: createDefaultCodevalancheDesktopVoiceSettings()[input.field],
      provenance: settingsT("settings.restore.source.newInstalls"),
    }),
    format: input.format,
  }
}

// ---------------------------------------------------------------------------
// Git (formerly Source Control, and Terminal folded into it on 17 Oct 2026) -
// how a diff reads, the Git preferences, and which shell the next terminal runs
// ---------------------------------------------------------------------------

export const TERMINAL_KEYS: readonly CodevalancheDesktopSettingsPreferenceKey[] = [
  {
    id: "terminal.integratedShell",
    get label() { return settingsT("settings.navigation.integratedTerminalShell") },
    store: "desktopSettings",
    ownsPath: (path) => path === "terminal.integratedShell",
    read: (scope) => scope.desktopSettings.terminal?.integratedShell ?? "auto",
    write: (scope, value) => ({
      ...scope,
      desktopSettings: {
        ...scope.desktopSettings,
        terminal: {
          ...createDefaultCodevalancheDesktopTerminalSettings(),
          ...scope.desktopSettings.terminal,
          integratedShell: value as CodevalancheDesktopIntegratedShellPreference,
        },
      },
    }),
    // "Auto" is the default precisely because it is the only value that is true on every
    // machine: a named shell is a claim about what is installed here, and restoring to a
    // claim this PC cannot honour would be the fabricated-capability failure.
    resolveDefault: () => ({
      state: "resolved",
      value: createDefaultCodevalancheDesktopTerminalSettings().integratedShell,
      provenance: settingsT("settings.restore.source.terminalAuto"),
    }),
    format: (value) => formatText(value),
  },
]

export const SOURCE_CONTROL_KEYS: readonly CodevalancheDesktopSettingsPreferenceKey[] = [
  {
    id: "diff.ignoreWhitespaceByDefault",
    get label() { return settingsT("settings.sourceControl.ignoreWhitespaceLabel") },
    store: "desktopSettings",
    ownsPath: (path) => path === "diff.ignoreWhitespaceByDefault",
    read: (scope) => scope.desktopSettings.diff?.ignoreWhitespaceByDefault ?? false,
    write: (scope, value) => ({
      ...scope,
      desktopSettings: {
        ...scope.desktopSettings,
        diff: { ignoreWhitespaceByDefault: value === true },
      },
    }),
    resolveDefault: () => ({
      state: "resolved",
      value: createDefaultCodevalancheDesktopDiffSettings().ignoreWhitespaceByDefault,
      provenance: settingsT("settings.restore.source.newInstalls"),
    }),
    format: (value) => formatBoolean(value),
  },
  // Git preferences (branch prefix, pull request defaults, watch-and-fix).
  // Every one is a leaf under `git.*`, so a restore of Source Control can
  // reach all of them and nothing else; the app-wide default is the product
  // default and per-workspace overrides live in the workspace, untouched here.
  ...([
    ["branchPrefix", "settings.git.branchPrefixLabel"],
    ["pullRequestMergeMethod", "settings.git.mergeMethodLabel"],
    ["forcePushWithLease", "settings.git.forcePushWithLeaseLabel"],
    ["createDraftPullRequests", "settings.git.createDraftLabel"],
    ["watchAndFixPullRequests", "settings.git.watchAndFixLabel"],
    ["autoMergeWhenReady", "settings.git.autoMergeLabel"],
    ["watchInstructions", "settings.git.watchInstructionsLabel"],
    ["commitInstructions", "settings.git.commitInstructionsLabel"],
    ["pullRequestInstructions", "settings.git.pullRequestInstructionsLabel"],
  ] as const).map(([field, label]) => gitPreferenceKey(field, label)),
]

function gitPreferenceKey(
  field: keyof CodevalancheDesktopGitSettings,
  labelKey: CodevalancheSettingsTranslationKey,
): CodevalancheDesktopSettingsPreferenceKey {
  return {
    id: `git.${field}`,
    get label() { return settingsT(labelKey) },
    store: "desktopSettings",
    ownsPath: (path) => path === `git.${field}`,
    read: (scope) => normalizeCodevalancheDesktopGitSettings(scope.desktopSettings.git)[field],
    write: (scope, value) => ({
      ...scope,
      desktopSettings: {
        ...scope.desktopSettings,
        git: normalizeCodevalancheDesktopGitSettings({
          ...normalizeCodevalancheDesktopGitSettings(scope.desktopSettings.git),
          [field]: value,
        }),
      },
    }),
    resolveDefault: () => ({
      state: "resolved",
      value: createDefaultCodevalancheDesktopGitSettings()[field],
      provenance: settingsT("settings.restore.source.newInstalls"),
    }),
    format: (value) => (typeof value === "boolean" ? formatBoolean(value) : formatText(value)),
  }
}

// The voice-mode shortcut is not here: it is the `voice-mode` row of the
// keyboard registry, restored with every other binding under Shortcuts.
export const VOICE_KEYS: readonly CodevalancheDesktopSettingsPreferenceKey[] = [
  voicePreferenceKey({ field: "route", label: "settings.restore.label.voiceRoute", format: formatVoiceRoute }),
  voicePreferenceKey({ field: "cloudFallback", label: "settings.restore.label.voiceCloudFallback", format: formatBoolean }),
  voicePreferenceKey({ field: "dictationLanguage", label: "settings.voice.languageYouSpeak", format: formatVoiceDictationLanguage }),
  voicePreferenceKey({ field: "readRepliesAloud", label: "settings.voice.readRepliesAloud", format: formatBoolean }),
  voicePreferenceKey({
    field: "voiceURI",
    label: "settings.voice.title",
    format: (value) => (value === null ? settingsT("settings.restore.value.matchMyLanguage") : formatText(value)),
  }),
  voicePreferenceKey({ field: "speakingRate", label: "settings.voice.speakingSpeed", format: (value) => `${formatText(value)}×` }),
  voicePreferenceKey({ field: "stopWhenInterrupted", label: "settings.voice.stopWhenInterrupted", format: formatBoolean }),
  voicePreferenceKey({
    field: "turnEndSilenceMs",
    label: "settings.restore.label.turnEndSilence",
    format: (value) => (typeof value === "number"
      ? settingsT("settings.restore.value.seconds", { seconds: (value / 1000).toFixed(1) })
      : formatText(value)),
  }),
]

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

export const IMPORT_KEYS: readonly CodevalancheDesktopSettingsPreferenceKey[] = [
  {
    id: "import.autosyncEnabled",
    get label() { return settingsT("settings.restore.label.importAutosync") },
    store: "import",
    ownsPath: (path) => path === "autosyncEnabled",
    read: (scope) => scope.import.autosyncEnabled,
    write: (scope, value) => ({ ...scope, import: { autosyncEnabled: value as boolean } }),
    describeUnreadable: (scope) => (scope.import.autosyncEnabled === null
      ? settingsT("settings.restore.importNotRead")
      : null),
    resolveDefault: () => ({
      state: "resolved",
      value: false,
      provenance: settingsT("settings.restore.source.importOff"),
    }),
    format: (value) => (value === null ? settingsT("settings.setup.check.privacy.notRead") : formatBoolean(value)),
  },
]

// ---------------------------------------------------------------------------
// Appearance
// ---------------------------------------------------------------------------

function appearanceKey(
  field: keyof CodevalancheThemeState,
  labelKey: CodevalancheSettingsTranslationKey,
  format: (value: unknown) => string,
): CodevalancheDesktopSettingsPreferenceKey {
  return {
    id: `appearance.${field}`,
    get label() { return settingsT(labelKey) },
    store: "appearance",
    ownsPath: (path) => path === field || path.startsWith(`${field}.`) || path.startsWith(`${field}[`),
    read: (scope) => scope.appearance[field],
    write: (scope, value) => ({
      ...scope,
      appearance: { ...scope.appearance, [field]: value } as CodevalancheThemeState,
    }),
    resolveDefault: () => ({
      state: "resolved",
      value: codevalancheInstallDefaultThemeState()[field],
      provenance: settingsT("settings.restore.source.paletteAndTypography"),
    }),
    format,
  }
}

function appearancePackKey(
  variant: "light" | "dark",
): readonly CodevalancheDesktopSettingsPreferenceKey[] {
  return [
    {
      id: `appearance.codeThemeIds.${variant}`,
      get label() { return settingsT(variant === "light" ? "settings.appearance.lightTheme" : "settings.appearance.darkTheme") },
      store: "appearance",
      ownsPath: (path) => path === `codeThemeIds.${variant}`,
      read: (scope) => scope.appearance.codeThemeIds[variant],
      write: (scope, value) => ({
        ...scope,
        appearance: {
          ...scope.appearance,
          codeThemeIds: { ...scope.appearance.codeThemeIds, [variant]: value as string },
        },
      }),
      resolveDefault: () => ({
        state: "resolved",
        value: codevalancheInstallDefaultThemeState().codeThemeIds[variant],
        provenance: settingsT("settings.restore.source.palette"),
      }),
      format: (value) => formatText(value),
    },
    {
      id: `appearance.seeds.${variant}`,
      get label() { return settingsT(variant === "light" ? "settings.restore.label.lightPack" : "settings.restore.label.darkPack") },
      store: "appearance",
      ownsPath: (path) => path === `seeds.${variant}` || path.startsWith(`seeds.${variant}.`),
      read: (scope) => scope.appearance.seeds[variant],
      write: (scope, value) => ({
        ...scope,
        appearance: {
          ...scope.appearance,
          seeds: { ...scope.appearance.seeds, [variant]: value as CodevalancheThemeState["seeds"]["light"] },
        },
      }),
      resolveDefault: () => ({
        state: "resolved",
        value: codevalancheInstallDefaultThemeState().seeds[variant],
        provenance: settingsT("settings.restore.source.palette"),
      }),
      format: (value) => {
        const seeds = value as CodevalancheThemeState["seeds"]["light"] | undefined
        if (!seeds) return settingsT("settings.restore.value.notSet")
        return settingsT("settings.restore.value.packSeeds", { accent: seeds.accent, surface: seeds.surface, ink: seeds.ink, contrast: seeds.contrast })
      },
    },
  ]
}

export const APPEARANCE_KEYS: readonly CodevalancheDesktopSettingsPreferenceKey[] = [
  appearanceKey("preference", "settings.appearance.rows.mode.label", (value) => formatText(value)),
  ...appearancePackKey("light"),
  ...appearancePackKey("dark"),
  appearanceKey("systemUiFont", "settings.restore.label.systemUiFont", formatBoolean),
  appearanceKey("uiDensity", "settings.appearance.rows.uiDensity.label", (value) => formatText(value)),
  appearanceKey("chatFontSizePx", "settings.appearance.rows.chatFontSize.label", (value) => settingsT("settings.restore.value.pixels", { size: String(value) })),
  appearanceKey("terminalFontSizePx", "settings.appearance.rows.terminalFontSize.label", (value) => settingsT("settings.restore.value.pixels", { size: String(value) })),
  appearanceKey("terminalFontFamily", "settings.restore.label.terminalFont", (value) =>
    value === "" ? settingsT("settings.restore.value.codeFontStack") : formatText(value)),
  appearanceKey("nativeFontSmoothing", "settings.appearance.rows.nativeFontSmoothing.label", formatBoolean),
  // Time format is NOT here any more. It moved to General > Language and time
  // and now lives in the settings file, so restoring Appearance must not reach
  // it: `theme-state.timestampFormat` is a projection of that file, and
  // resetting a projection would put the two out of step until the next
  // language change pushed the real value back.
]

// ---------------------------------------------------------------------------
// Activity Inbox
// ---------------------------------------------------------------------------

/**
 * The Activity overlay's visibility document, restorable as one preference.
 *
 * ONE KEY FOR EIGHTEEN MODULES, on purpose. A user restoring this section is
 * saying "put the overlay back the way it shipped", not "put Sources back";
 * eighteen rows in the confirmation would bury that sentence in a list nobody
 * reads. The claim is still exact — `modules` and nothing else — so the
 * apply-time diff still refuses if this write ever reaches `panelDefaultOpen`,
 * which is a separate key because it is a separate question.
 *
 * Nothing in this store is user DATA: it holds booleans about which sections of
 * one overlay are shown. No pin, no note, no recap and no conversation lives
 * here, so restoring it cannot destroy anything the user wrote.
 */
function countVisibleActivityInboxModules(value: unknown): number {
  const modules = value as Partial<Record<CodevalancheActivityInboxModuleId, boolean>> | undefined
  if (!modules) return 0
  return CODEVALANCHE_ACTIVITY_INBOX_MODULE_IDS.filter((moduleId) => modules[moduleId] === true).length
}

export const ACTIVITY_INBOX_KEYS: readonly CodevalancheDesktopSettingsPreferenceKey[] = [
  {
    id: "activityInbox.modules",
    get label() { return settingsT("settings.restore.label.activityModules") },
    store: "activityInbox",
    ownsPath: (path) => path === "modules" || path.startsWith("modules."),
    read: (scope) => scope.activityInbox.modules,
    write: (scope, value) => ({
      ...scope,
      activityInbox: {
        ...scope.activityInbox,
        modules: value as CodevalancheActivityInboxPreferences["modules"],
      },
    }),
    resolveDefault: () => ({
      state: "resolved",
      value: CODEVALANCHE_ACTIVITY_INBOX_DEFAULT_PREFERENCES.modules,
      provenance: settingsT("settings.restore.source.newInstalls"),
    }),
    format: (value) => settingsT("settings.restore.value.sectionsShown", {
      shown: countVisibleActivityInboxModules(value),
      total: CODEVALANCHE_ACTIVITY_INBOX_MODULE_IDS.length,
    }),
  },
  {
    id: "activityInbox.panelDefaultOpen",
    get label() { return settingsT("settings.restore.label.activityReopen") },
    store: "activityInbox",
    ownsPath: (path) => path === "panelDefaultOpen",
    read: (scope) => scope.activityInbox.panelDefaultOpen,
    write: (scope, value) => ({
      ...scope,
      activityInbox: { ...scope.activityInbox, panelDefaultOpen: value as boolean },
    }),
    resolveDefault: () => ({
      state: "resolved",
      value: CODEVALANCHE_ACTIVITY_INBOX_DEFAULT_PREFERENCES.panelDefaultOpen,
      provenance: settingsT("settings.restore.source.activityClosed"),
    }),
    format: formatBoolean,
  },
]

// ---------------------------------------------------------------------------
// Shortcuts
// ---------------------------------------------------------------------------

export const SHORTCUTS_KEYS: readonly CodevalancheDesktopSettingsPreferenceKey[] = [
  {
    /**
     * The whole store, and that is safe here BECAUSE the store holds nothing
     * else: `normalizeCodevalancheKeyboardKeymap` keeps only rebindable row ids
     * mapped to chords. There is no credential, no path and no conversation for
     * a wildcard claim to swallow.
     */
    id: "shortcuts.overrides",
    get label() { return settingsT("settings.restore.label.customKeyBindings") },
    store: "shortcuts",
    ownsPath: () => true,
    read: (scope) => scope.shortcuts,
    write: (scope, value) => ({ ...scope, shortcuts: value as CodevalancheKeyboardKeymap }),
    resolveDefault: () => ({
      state: "resolved",
      value: EMPTY_CODEVALANCHE_KEYBOARD_KEYMAP,
      provenance: settingsT("settings.restore.source.shippedBindings"),
    }),
    format: (value) => {
      const count = countCodevalancheKeyboardOverrides((value ?? {}) as CodevalancheKeyboardKeymap)
      if (count === 0) return settingsT("settings.restore.value.noOverrides")
      return settingsT("settings.restore.value.customBindings", { count })
    },
  },
]
