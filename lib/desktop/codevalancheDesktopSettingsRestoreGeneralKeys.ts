import {
  createDefaultCodevalancheDesktopCompanionSettings,
  normalizeCodevalancheDesktopCompanionSettings,
} from "./settings/index.ts"
import {
  createDefaultCodevalancheDesktopPowerSettings,
  createDefaultCodevalancheDesktopComputerUseSettings,
  createDefaultCodevalancheDesktopBrowserSettings,
  createDefaultCodevalancheNotificationSettings,
  normalizeCodevalancheDesktopPowerSettings,
  normalizeCodevalancheDesktopComputerUseSettings,
  normalizeCodevalancheDesktopBrowserSettings,
  normalizeCodevalancheNotificationSettings,
  type CodevalancheDesktopBrowserSettings,
  type CodevalancheNotificationSettings,
} from "./codevalancheDesktopSettings.ts"
import {
  createDefaultCodevalancheDesktopLocalizationSettings,
  normalizeCodevalancheDesktopLocalizationSettings,
  type CodevalancheDesktopLocalizationSettings,
} from "./localization/codevalancheDesktopLocalizationSettings.ts"
import {
  createDefaultCodevalancheDesktopArchiveSettings,
  normalizeCodevalancheDesktopArchiveSettings,
} from "./settings/index.ts"
import {
  createCodevalancheDesktopUpdateSettings,
  createDefaultCodevalancheDesktopUpdateSettings,
  normalizeCodevalancheDesktopUpdateSettings,
} from "./updates/codevalancheDesktopUpdateAutoDownload.ts"
import {
  createDefaultCodevalancheDesktopComposerSettings,
  normalizeCodevalancheDesktopComposerSettings,
  type CodevalancheDesktopComposerSettings,
} from "./settings/index.ts"
import type { CodevalancheDesktopSettingsPreferenceKey } from "./codevalancheDesktopSettingsRestoreModel.ts"
import { translateCodevalancheSettings as settingsT } from "../localization/codevalancheSettingsLocalization.ts"
import type { CodevalancheSettingsTranslationKey } from "../localization/codevalancheSettingsLocaleKeys.ts"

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

// Every word on the Restore defaults card is Settings copy, read when the
// plan is built, so the list speaks the language the person chose (owner,
// 3 Nov 2026). Stored values the person typed are shown as they are.
export function formatBoolean(value: unknown): string {
  return value === true ? settingsT("settings.plugins.state.on")
    : value === false ? settingsT("settings.localModels.runtime.guardrails.off")
      : settingsT("settings.restore.value.notSet")
}

export function formatText(value: unknown): string {
  if (value === undefined) return settingsT("settings.restore.value.notSet")
  if (value === null) return settingsT("settings.localModels.modelSettings.automatic")
  if (typeof value === "string") return value.trim() === "" ? settingsT("settings.restore.value.empty") : value
  return String(value)
}

// ---------------------------------------------------------------------------
// General - notifications
// ---------------------------------------------------------------------------

const NOTIFICATION_FREQUENCY_LABELS: Readonly<Record<string, CodevalancheSettingsTranslationKey>> = Object.freeze({
  always: "settings.surface.always",
  unfocused: "settings.surface.onlyWhenUnfocused",
  never: "settings.surface.never",
})

function formatNotificationFrequency(value: unknown): string {
  const key = NOTIFICATION_FREQUENCY_LABELS[String(value)]
  return key ? settingsT(key) : formatText(value)
}

function notificationKey(
  field: keyof CodevalancheNotificationSettings,
  labelKey: CodevalancheSettingsTranslationKey,
  format: (value: unknown) => string,
): CodevalancheDesktopSettingsPreferenceKey {
  const path = `notifications.${field}`
  return {
    id: path,
    get label() { return settingsT(labelKey) },
    store: "desktopSettings",
    ownsPath: (candidate) => candidate === path || candidate === "notifications.phoneNotificationsDefaultMigration", // #92 marker the normalizer stamps
    read: (scope) => normalizeCodevalancheNotificationSettings(scope.desktopSettings.notifications)[field],
    write: (scope, value) => ({
      ...scope,
      desktopSettings: {
        ...scope.desktopSettings,
        notifications: {
          ...normalizeCodevalancheNotificationSettings(scope.desktopSettings.notifications),
          [field]: value,
        } as CodevalancheNotificationSettings,
      },
    }),
    resolveDefault: () => ({
      state: "resolved",
      value: createDefaultCodevalancheNotificationSettings()[field],
      // Not "hardcoded": this IS the shipped product default, and there is
      // nothing about this machine that could make it another value.
      provenance: settingsT("settings.restore.source.newInstalls"),
    }),
    format,
  }
}

/**
 * Language and time, in the settings file rather than in local storage.
 *
 * Both restore to "follow this machine", which is what a first launch gets. It
 * is a real restore rather than a write: `read` normalizes, so a settings file
 * that never carried a `localization` block reads as the default already and
 * the key is excluded from the plan instead of adding a block nobody asked for.
 */
function localizationKey(
  field: keyof CodevalancheDesktopLocalizationSettings,
  labelKey: CodevalancheSettingsTranslationKey,
  format: (value: unknown) => string,
): CodevalancheDesktopSettingsPreferenceKey {
  const path = `localization.${field}`
  return {
    id: path,
    get label() { return settingsT(labelKey) },
    store: "desktopSettings",
    ownsPath: (candidate) => candidate === path,
    read: (scope) => normalizeCodevalancheDesktopLocalizationSettings(scope.desktopSettings.localization)[field],
    write: (scope, value) => ({
      ...scope,
      desktopSettings: {
        ...scope.desktopSettings,
        localization: {
          ...normalizeCodevalancheDesktopLocalizationSettings(scope.desktopSettings.localization),
          [field]: value,
        } as CodevalancheDesktopLocalizationSettings,
      },
    }),
    resolveDefault: () => ({
      state: "resolved",
      value: createDefaultCodevalancheDesktopLocalizationSettings()[field],
      provenance: settingsT("settings.restore.source.followMachine"),
    }),
    format,
  }
}

/**
 * The Composer rows on General (owner, 3 Nov 2026: Restore defaults puts them
 * back too). Only the field itself is written: a settings file saved by an
 * older build keeps whatever else its composer block carries, and the run
 * limits, which Settings no longer shows, are not this card's to reset.
 */
function composerKey(
  field: keyof CodevalancheDesktopComposerSettings,
  labelKey: CodevalancheSettingsTranslationKey,
  format: (value: unknown) => string,
  provenanceKey: CodevalancheSettingsTranslationKey = "settings.restore.source.newInstalls",
): CodevalancheDesktopSettingsPreferenceKey {
  const path = `composer.${field}`
  return {
    id: path,
    get label() { return settingsT(labelKey) },
    store: "desktopSettings",
    ownsPath: (candidate) => candidate === path,
    read: (scope) => normalizeCodevalancheDesktopComposerSettings(scope.desktopSettings.composer)[field],
    write: (scope, value) => ({
      ...scope,
      desktopSettings: {
        ...scope.desktopSettings,
        composer: {
          ...(scope.desktopSettings.composer ?? createDefaultCodevalancheDesktopComposerSettings()),
          [field]: value,
        } as CodevalancheDesktopComposerSettings,
      },
    }),
    resolveDefault: () => ({
      state: "resolved",
      value: createDefaultCodevalancheDesktopComposerSettings()[field],
      provenance: settingsT(provenanceKey),
    }),
    format,
  }
}

function formatFollowUpBehavior(value: unknown): string {
  return value === "steer" ? settingsT("settings.surface.followUpBehaviorSteerOption")
    : value === "queue" ? settingsT("settings.surface.followUpBehaviorQueueOption")
      : formatText(value)
}

export const GENERAL_KEYS: readonly CodevalancheDesktopSettingsPreferenceKey[] = [
  localizationKey("uiLocale", "settings.language.label", (value) =>
    value === "system" ? settingsT("settings.language.option.system") : formatText(value)),
  localizationKey("timeFormat", "settings.timeFormat.label", (value) =>
    value === "system" ? settingsT("settings.timeFormat.option.system") : formatText(value)),
  notificationKey("enabled", "settings.surface.enableNotifications", formatBoolean),
  notificationKey("approvalRequests", "settings.surface.needsMyApproval", formatNotificationFrequency),
  notificationKey("agentFinished", "settings.surface.agentFinished", formatNotificationFrequency),
  notificationKey("failures", "settings.surface.somethingFailed", formatNotificationFrequency),
  notificationKey("systemNotifications", "settings.surface.systemNotifications", formatBoolean),
  notificationKey("phoneNotifications", "settings.surface.phoneNotifications", formatBoolean),
  notificationKey("sound", "settings.surface.sound", formatBoolean),
  notificationKey("soundWatchedOnly", "settings.surface.soundWatchedOnly", formatBoolean),
  notificationKey("soundFinished", "settings.surface.soundFinished", formatBoolean),
  notificationKey("soundDecision", "settings.surface.soundDecision", formatBoolean),
  notificationKey("soundBlocked", "settings.surface.soundBlocked", formatBoolean),
  notificationKey("soundMission", "settings.surface.soundMission", formatBoolean),
  notificationKey("soundLaunch", "settings.surface.soundLaunch", formatBoolean),
  notificationKey("soundVolume", "settings.surface.soundVolume", formatText),
  notificationKey("hideSensitiveDetails", "settings.surface.hideSensitiveDetails", formatBoolean),
  composerKey("nextMessageSuggestion", "settings.prediction.label", (value) =>
    value === null ? settingsT("settings.localModels.modelSettings.automatic") : formatBoolean(value),
  "settings.restore.source.composerSuggestion"),
  composerKey("conversationTitleInstructions", "settings.conversations.naming", formatText),
  composerKey("followUpBehavior", "settings.surface.defaultFollowUpBehavior", formatFollowUpBehavior),
  composerKey("autoContinueNonCriticalQuestions", "settings.common.automaticallyContinueNonCriticalQuestions", formatBoolean),
  composerKey("autoContinueWaitMinutes", "settings.common.waitBeforeContinuing", (value) =>
    typeof value === "number" ? `${value} ${settingsT("settings.surface.minutes")}` : formatText(value)),
]

// ---------------------------------------------------------------------------
// Performance & Power
// ---------------------------------------------------------------------------

/**
 * One key, and restoring it can only ever turn the request OFF — the product
 * default is off, so a restore here never starts asking Windows for anything.
 */
export const POWER_KEYS: readonly CodevalancheDesktopSettingsPreferenceKey[] = [
  {
    id: "power.keepAwakeDuringActiveTasks",
    get label() { return settingsT("settings.navigation.keepThisPcAwakeDuringActiveTasks") },
    store: "desktopSettings",
    // The container path is claimed too, because writing the normalized block
    // over a legacy one that carried unknown members changes `power` itself.
    // The block holds exactly this one preference, so claiming it grants nothing
    // beyond what the key already owns.
    ownsPath: (path) => path === "power.keepAwakeDuringActiveTasks" || path === "power",
    read: (scope) =>
      normalizeCodevalancheDesktopPowerSettings(scope.desktopSettings.power)
        .keepAwakeDuringActiveTasks,
    write: (scope, value) => ({
      ...scope,
      desktopSettings: {
        ...scope.desktopSettings,
        power: {
          ...normalizeCodevalancheDesktopPowerSettings(scope.desktopSettings.power),
          keepAwakeDuringActiveTasks: value === true,
        },
      },
    }),
    resolveDefault: () => ({
      state: "resolved",
      value: createDefaultCodevalancheDesktopPowerSettings().keepAwakeDuringActiveTasks,
      provenance: settingsT("settings.restore.source.newInstalls"),
    }),
    format: formatBoolean,
  },
]

export const COMPUTER_USE_KEYS: readonly CodevalancheDesktopSettingsPreferenceKey[] = [
  {
    id: "computerUse.enabled",
    get label() { return settingsT("settings.computerUse.enableTitle") },
    store: "desktopSettings",
    ownsPath: (path) => path === "computerUse.enabled" || path === "computerUse",
    read: (scope) =>
      normalizeCodevalancheDesktopComputerUseSettings(scope.desktopSettings.computerUse).enabled,
    write: (scope, value) => ({
      ...scope,
      desktopSettings: {
        ...scope.desktopSettings,
        computerUse: {
          ...normalizeCodevalancheDesktopComputerUseSettings(scope.desktopSettings.computerUse),
          enabled: value === true,
        },
      },
    }),
    resolveDefault: () => ({
      state: "resolved",
      value: createDefaultCodevalancheDesktopComputerUseSettings().enabled,
      provenance: settingsT("settings.restore.source.computerUseOff"),
    }),
    format: formatBoolean,
  },
]

/**
 * Companion — the three PREFERENCES, and deliberately not the play record.
 *
 * Wins and streaks are something the user DID, not something they configured;
 * "Restore defaults" is for settings, the same way it does not delete
 * conversations from the App Archive section. Clearing the record is its own
 * explicit button inside Settings > Companion, where it says what it clears.
 * The imported sprite sheet is left alone for the same reason: it is content
 * the user brought, not a preference this product chose for them.
 */
export const COMPANION_KEYS: readonly CodevalancheDesktopSettingsPreferenceKey[] = [
  {
    id: "companion.enabled",
    get label() { return settingsT("settings.restore.label.companionEnabled") },
    store: "desktopSettings",
    ownsPath: (path) => path === "companion.enabled" || path === "companion",
    read: (scope) =>
      normalizeCodevalancheDesktopCompanionSettings(scope.desktopSettings.companion).enabled,
    write: (scope, value) => ({
      ...scope,
      desktopSettings: {
        ...scope.desktopSettings,
        companion: {
          ...normalizeCodevalancheDesktopCompanionSettings(scope.desktopSettings.companion),
          enabled: value === true,
        },
      },
    }),
    resolveDefault: () => ({
      state: "resolved",
      value: createDefaultCodevalancheDesktopCompanionSettings().enabled,
      provenance: settingsT("settings.restore.source.companionShown"),
    }),
    format: formatBoolean,
  },
  {
    id: "companion.petId",
    get label() { return settingsT("settings.companion.title") },
    store: "desktopSettings",
    ownsPath: (path) => path === "companion.petId" || path === "companion",
    read: (scope) =>
      normalizeCodevalancheDesktopCompanionSettings(scope.desktopSettings.companion).petId,
    write: (scope, value) => ({
      ...scope,
      desktopSettings: {
        ...scope.desktopSettings,
        companion: normalizeCodevalancheDesktopCompanionSettings({
          ...normalizeCodevalancheDesktopCompanionSettings(scope.desktopSettings.companion),
          petId: typeof value === "string" ? value : "",
        }),
      },
    }),
    resolveDefault: () => ({
      state: "resolved",
      value: createDefaultCodevalancheDesktopCompanionSettings().petId,
      provenance: settingsT("settings.restore.source.companion"),
    }),
    format: formatText,
  },
  {
    id: "companion.sounds",
    get label() { return settingsT("settings.restore.label.companionSounds") },
    store: "desktopSettings",
    ownsPath: (path) => path === "companion.sounds" || path === "companion",
    read: (scope) =>
      normalizeCodevalancheDesktopCompanionSettings(scope.desktopSettings.companion).sounds,
    write: (scope, value) => ({
      ...scope,
      desktopSettings: {
        ...scope.desktopSettings,
        companion: {
          ...normalizeCodevalancheDesktopCompanionSettings(scope.desktopSettings.companion),
          sounds: value === true,
        },
      },
    }),
    resolveDefault: () => ({
      state: "resolved",
      value: createDefaultCodevalancheDesktopCompanionSettings().sounds,
      provenance: settingsT("settings.restore.source.companionSilent"),
    }),
    format: formatBoolean,
  },
]

// ---------------------------------------------------------------------------
// Browser - the preferences, never the browsing data or the remembered sites
// ---------------------------------------------------------------------------

/**
 * Restoring Browser puts the switches and modes back; it does not clear the
 * browsing history or the download list (those are data, cleared by their own
 * button) and it does not forget remembered site answers (a per-site answer is
 * a decision the user made about a site, the same way a Computer Use grant is
 * not a preference).
 */
function browserPreferenceKey<K extends keyof CodevalancheDesktopBrowserSettings>(input: {
  field: K
  label: CodevalancheSettingsTranslationKey
  provenance: CodevalancheSettingsTranslationKey
  format: (value: unknown) => string
}): CodevalancheDesktopSettingsPreferenceKey {
  return {
    id: `browser.${input.field}`,
    get label() { return settingsT(input.label) },
    store: "desktopSettings",
    ownsPath: (path) => path === `browser.${input.field}` || path === "browser",
    read: (scope) => normalizeCodevalancheDesktopBrowserSettings(scope.desktopSettings.browser)[input.field],
    write: (scope, value) => ({
      ...scope,
      desktopSettings: {
        ...scope.desktopSettings,
        browser: normalizeCodevalancheDesktopBrowserSettings({
          ...normalizeCodevalancheDesktopBrowserSettings(scope.desktopSettings.browser),
          [input.field]: value,
        }),
      },
    }),
    resolveDefault: () => ({
      state: "resolved",
      value: createDefaultCodevalancheDesktopBrowserSettings()[input.field],
      provenance: settingsT(input.provenance),
    }),
    format: input.format,
  }
}

// The Browser card is rendered (it was not before 2026-09-23), so its values are
// shown in the words the Browser page uses, never the stored codes.
function formatBrowserLinkDestination(value: unknown): string {
  return value === "in_app" ? settingsT("settings.browser.destination.in_app")
    : value === "default_browser" ? settingsT("settings.browser.destination.default_browser") : formatText(value)
}

function formatBrowserAnnotationScreenshots(value: unknown): string {
  return value === "always" ? settingsT("settings.browser.annotation.always")
    : value === "ask" ? settingsT("settings.browser.annotation.ask")
      : value === "never" ? settingsT("settings.browser.annotation.never") : formatText(value)
}

function formatBrowserConsentMode(value: unknown): string {
  return value === "ask" ? settingsT("settings.browser.consent.ask")
    : value === "allow" ? settingsT("settings.browser.consent.allow")
      : value === "block" ? settingsT("settings.browser.consent.block") : formatText(value)
}

function formatBrowserDownloadDirectory(value: unknown): string {
  return value === "" ? settingsT("settings.restore.value.downloadsFolder") : formatText(value)
}

// No master-switch key: the switch was retired (owner decision 2026-09-23).
// The agent may use the built-in browser; "Opening websites" decides per site.
export const BROWSER_KEYS: readonly CodevalancheDesktopSettingsPreferenceKey[] = [
  browserPreferenceKey({ field: "webLinkDestination", label: "settings.browser.webLinks", provenance: "settings.restore.source.webLinks", format: formatBrowserLinkDestination }),
  browserPreferenceKey({ field: "localLinkDestination", label: "settings.browser.localLinks", provenance: "settings.restore.source.localLinks", format: formatBrowserLinkDestination }),
  browserPreferenceKey({ field: "showFullUrl", label: "settings.browser.showFullUrlTitle", provenance: "settings.restore.source.trimmedAddress", format: formatBoolean }),
  browserPreferenceKey({ field: "annotationScreenshots", label: "settings.browser.annotationTitle", provenance: "settings.restore.source.annotationScreenshot", format: formatBrowserAnnotationScreenshots }),
  browserPreferenceKey({ field: "downloadDirectory", label: "settings.browser.downloadLocationTitle", provenance: "settings.restore.source.downloadsFolder", format: formatBrowserDownloadDirectory }),
  browserPreferenceKey({ field: "askWhereToSaveDownloads", label: "settings.browser.askWhereToSaveTitle", provenance: "settings.restore.source.saveWithoutAsking", format: formatBoolean }),
  browserPreferenceKey({ field: "openWebsites", label: "settings.browser.openWebsitesTitle", provenance: "settings.restore.source.openWebsites", format: formatBrowserConsentMode }),
  browserPreferenceKey({ field: "downloads", label: "settings.browser.downloadsTitle", provenance: "settings.restore.source.noAgentDownloads", format: formatBrowserConsentMode }),
]

// ---------------------------------------------------------------------------
// App Archive - the automation, never the archived conversations
// ---------------------------------------------------------------------------

/**
 * Two keys, and NEITHER of them touches a conversation.
 *
 * This section used to declare `kind: "none"` with the reason "App Archive
 * lists archived conversations", and that reason is still true of the LIST. It
 * is no longer true of the section, which now also carries the auto-archive
 * automation — two preferences that decide whether a sweep runs and after how
 * long, and nothing about which rows are currently archived.
 *
 * The distinction is enforced, not asserted. The claimed paths are exactly
 * `archive.autoArchiveInactiveConversations` and `archive.archiveAfterDays`
 * (plus the container, for the same normalization reason the power block claims
 * `power`), so a restore can turn the automation off and put the threshold back
 * to seven days — and the apply-time diff refuses the moment such a write is
 * seen reaching anything else. Restoring never archives, never unarchives, and
 * never deletes: it cannot, because no key in this section can read or write a
 * conversation ledger at all.
 *
 * Restoring is also SAFE IN ONE DIRECTION ONLY, by construction: the product
 * default for the toggle is OFF, so a restore here can never START sweeping
 * somebody's conversations.
 */
export const ARCHIVE_KEYS: readonly CodevalancheDesktopSettingsPreferenceKey[] = [
  {
    id: "archive.autoArchiveInactiveConversations",
    get label() { return settingsT("settings.restore.label.autoArchive") },
    store: "desktopSettings",
    ownsPath: (path) => path === "archive.autoArchiveInactiveConversations" || path === "archive",
    read: (scope) =>
      normalizeCodevalancheDesktopArchiveSettings(scope.desktopSettings.archive)
        .autoArchiveInactiveConversations,
    write: (scope, value) => ({
      ...scope,
      desktopSettings: {
        ...scope.desktopSettings,
        archive: {
          ...normalizeCodevalancheDesktopArchiveSettings(scope.desktopSettings.archive),
          autoArchiveInactiveConversations: value === true,
        },
      },
    }),
    resolveDefault: () => ({
      state: "resolved",
      value: createDefaultCodevalancheDesktopArchiveSettings().autoArchiveInactiveConversations,
      provenance: settingsT("settings.restore.source.autoArchiveOff"),
    }),
    format: formatBoolean,
  },
  {
    id: "archive.archiveAfterDays",
    get label() { return settingsT("settings.archive.after.label") },
    store: "desktopSettings",
    ownsPath: (path) => path === "archive.archiveAfterDays" || path === "archive",
    read: (scope) =>
      normalizeCodevalancheDesktopArchiveSettings(scope.desktopSettings.archive).archiveAfterDays,
    write: (scope, value) => ({
      ...scope,
      desktopSettings: {
        ...scope.desktopSettings,
        archive: {
          ...normalizeCodevalancheDesktopArchiveSettings(scope.desktopSettings.archive),
          archiveAfterDays: value as number,
        },
      },
    }),
    resolveDefault: () => ({
      state: "resolved",
      value: createDefaultCodevalancheDesktopArchiveSettings().archiveAfterDays,
      provenance: settingsT("settings.restore.source.newInstalls"),
    }),
    format: (value) => (typeof value === "number" ? settingsT("settings.restore.value.days", { count: value }) : formatText(value)),
  },
]

// ---------------------------------------------------------------------------
// Automations - one visibility preference, and nothing that runs
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// About - updates download in the background and install at quit (owner, 10 Oct 2026)
// ---------------------------------------------------------------------------

export const ABOUT_KEYS: readonly CodevalancheDesktopSettingsPreferenceKey[] = [
  {
    id: "updates.automaticDownload",
    get label() { return settingsT("settings.updates.automaticDownload.label") },
    store: "desktopSettings",
    // The migration marker travels with the choice; it is part of this key.
    ownsPath: (path) =>
      path === "updates.automaticDownload" || path === "updates.automaticDownloadMigration" || path === "updates",
    read: (scope) =>
      normalizeCodevalancheDesktopUpdateSettings(scope.desktopSettings.updates).automaticDownload,
    write: (scope, value) => ({
      ...scope,
      desktopSettings: {
        ...scope.desktopSettings,
        updates: createCodevalancheDesktopUpdateSettings(value === true, scope.desktopSettings.updates),
      },
    }),
    resolveDefault: () => ({
      state: "resolved",
      value: createDefaultCodevalancheDesktopUpdateSettings().automaticDownload,
      provenance: settingsT("settings.restore.source.updatesOn"),
    }),
    format: formatBoolean,
  },
]
